import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MediaRequestError, playbackYtDlpArgs, resolveSearchCandidates, resolveStreamUrl, resolveTracks } from "../dist/media.js";

async function withFakeYtDlp(output, run) {
	const directory = await mkdtemp(join(tmpdir(), "music-bot-test-"));
	const executable = join(directory, "yt-dlp-fixture");
	const previousExecutable = process.env.YTDLP_PATH;
	const previousOutput = process.env.YTDLP_TEST_OUTPUT;

	try {
		await writeFile(executable, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nif (process.env.YTDLP_TEST_ARGS_PATH) writeFileSync(process.env.YTDLP_TEST_ARGS_PATH, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(process.env.YTDLP_TEST_OUTPUT ?? "");\n`);
		await chmod(executable, 0o755);
		process.env.YTDLP_PATH = executable;
		process.env.YTDLP_TEST_OUTPUT = output;
		await run();
	} finally {
		if (previousExecutable === undefined) delete process.env.YTDLP_PATH;
		else process.env.YTDLP_PATH = previousExecutable;
		if (previousOutput === undefined) delete process.env.YTDLP_TEST_OUTPUT;
		else process.env.YTDLP_TEST_OUTPUT = previousOutput;
		await rm(directory, { recursive: true, force: true });
	}
}

test("resolveTracks normalizes playlist entries and skips unavailable entries", async () => {
	const metadata = {
		entries: [
			{ id: "video-1", title: "First", uploader: "Artist", extractor_key: "Youtube" },
			null,
			{ webpage_url: "https://example.com/second", fulltitle: "Second" },
		],
	};
	await withFakeYtDlp(JSON.stringify(metadata), async () => {
		const tracks = await resolveTracks("search text; not a shell command");
		assert.deepEqual(tracks, [
			{ title: "First", author: "Artist", url: "https://www.youtube.com/watch?v=video-1" },
			{ title: "Second", author: "Unknown artist", url: "https://example.com/second" },
		]);
	});
});

test("search input is passed as one literal argument, not through a shell", async () => {
	const directory = await mkdtemp(join(tmpdir(), "music-bot-args-test-"));
	const argsPath = join(directory, "args.json");
	const previousArgsPath = process.env.YTDLP_TEST_ARGS_PATH;
	try {
		process.env.YTDLP_TEST_ARGS_PATH = argsPath;
		await withFakeYtDlp(JSON.stringify({ id: "video-1", title: "Result", webpage_url: "https://example.com/watch" }), async () => {
			await resolveTracks("literal; $(do-not-run)");
		});
		const args = JSON.parse(await readFile(argsPath, "utf8"));
		assert.equal(args.at(-1), "literal; $(do-not-run)");
		assert.equal(args.at(-2), "--");
	} finally {
		if (previousArgsPath === undefined) delete process.env.YTDLP_TEST_ARGS_PATH;
		else process.env.YTDLP_TEST_ARGS_PATH = previousArgsPath;
		await rm(directory, { recursive: true, force: true });
	}
});

test("resolveStreamUrl accepts a valid fresh HTTP audio URL", async () => {
	await withFakeYtDlp("https://media.example/audio?token=redacted\n", async () => {
		assert.equal(await resolveStreamUrl("https://example.com/watch"), "https://media.example/audio?token=redacted");
	});
});

test("playback yt-dlp arguments prefer audio-only and retain the compatible fallback", () => {
	const args = playbackYtDlpArgs("https://example.com/watch?v=audio-test");
	const formatIndex = args.indexOf("--format");
	assert.equal(args[formatIndex + 1], "bestaudio/best");
	const formatSortIndex = args.indexOf("--format-sort");
	assert.equal(args[formatSortIndex + 1], "acodec:opus");
	assert.equal(args.includes("--no-playlist"), true);
	assert.equal(args.at(-2), "--");
	assert.equal(args.at(-1), "https://example.com/watch?v=audio-test");
	assert.equal(args.includes("bestaudio*"), false);
	const extractorArgsIndex = args.indexOf("--extractor-args");
	assert.equal(args[extractorArgsIndex + 1], "youtube:player_client=android,web_safari");
	assert.equal(args.includes("--retries"), true);
});

test("invalid requests and malformed yt-dlp output return safe errors", async () => {
	await assert.rejects(resolveTracks("   "), MediaRequestError);
	await withFakeYtDlp("not json", async () => {
		await assert.rejects(resolveTracks("query"), /invalid media information/);
	});
	await withFakeYtDlp("", async () => {
		await assert.rejects(resolveStreamUrl("https://example.com/watch"), /could not find an audio stream/);
	});
});

test("resolveSearchCandidates extracts video IDs and titles from various yt-dlp outputs", async () => {
	const metadata = {
		entries: [
			{ id: "video-1", title: "First Result", uploader: "Artist", extractor_key: "Youtube" },
			{ id: "video-2", title: "Second Result", uploader: "Artist", extractor_key: "Youtube" },
		],
	};
	await withFakeYtDlp(JSON.stringify(metadata), async () => {
		const candidates = await resolveSearchCandidates("search text");
		assert.deepEqual(candidates, [
			{ id: "video-1", title: "First Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-1" },
			{ id: "video-2", title: "Second Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-2" },
		]);
	});
});

test("search with ytsearchN prefix limits results to N candidates", async () => {
	const metadata = {
		entries: [
			{ id: "video-1", title: "First Result", uploader: "Artist", extractor_key: "Youtube" },
			{ id: "video-2", title: "Second Result", uploader: "Artist", extractor_key: "Youtube" },
			{ id: "video-3", title: "Third Result", uploader: "Artist", extractor_key: "Youtube" },
		],
	};
	await withFakeYtDlp(JSON.stringify(metadata), async () => {
		const candidates = await resolveSearchCandidates("ytsearch2:search text");
		assert.deepEqual(candidates, [
			{ id: "video-1", title: "First Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-1" },
			{ id: "video-2", title: "Second Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-2" },
		]);
	});
});

test("search with malformed or empty results is handled gracefully", async () => {
	await withFakeYtDlp("[]", async () => {
		const candidates = await resolveSearchCandidates("search text");
		assert.deepEqual(candidates, []);
	});
	await withFakeYtDlp("[{}]", async () => {
		const candidates = await resolveSearchCandidates("search text");
		assert.deepEqual(candidates, []);
	});
});

test("resolveSearchCandidates normalizes up to five candidates and uses ytsearchN", async () => {
	const metadata = {
		entries: [
			{ id: "video-1", title: "First", uploader: "Artist 1", extractor_key: "Youtube" },
			null,
			{ webpage_url: "https://example.com/second", fulltitle: "Second", channel: "Artist 2" },
		],
	};
	const directory = await mkdtemp(join(tmpdir(), "music-bot-search-test-"));
	const argsPath = join(directory, "args.json");
	const previousArgsPath = process.env.YTDLP_TEST_ARGS_PATH;
	try {
		process.env.YTDLP_TEST_ARGS_PATH = argsPath;
		await withFakeYtDlp(JSON.stringify(metadata), async () => {
			const tracks = await resolveSearchCandidates("literal; $(do-not-run)");
			assert.deepEqual(tracks, [
				{ id: "video-1", title: "First", author: "Artist 1", url: "https://www.youtube.com/watch?v=video-1" },
				{ id: "", title: "Second", author: "Artist 2", url: "https://example.com/second" },
			]);
		});
		const args = JSON.parse(await readFile(argsPath, "utf8"));
		assert.equal(args.at(-1), "ytsearch5:literal; $(do-not-run)");
		assert.equal(args.at(-2), "--");
	} finally {
		if (previousArgsPath === undefined) delete process.env.YTDLP_TEST_ARGS_PATH;
		else process.env.YTDLP_TEST_ARGS_PATH = previousArgsPath;
		await rm(directory, { recursive: true, force: true });
	}
});

test("search with ytsearchN prefix limits results to N candidates", async () => {
	const metadata = {
		entries: [
			{ id: "video-1", title: "First Result", uploader: "Artist", extractor_key: "Youtube" },
			{ id: "video-2", title: "Second Result", uploader: "Artist", extractor_key: "Youtube" },
			{ id: "video-3", title: "Third Result", uploader: "Artist", extractor_key: "Youtube" },
		],
	};
	await withFakeYtDlp(JSON.stringify(metadata), async () => {
		const candidates = await resolveSearchCandidates("ytsearch2:search text");
		assert.deepEqual(candidates, [
			{ id: "video-1", title: "First Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-1" },
			{ id: "video-2", title: "Second Result", author: "Artist", url: "https://www.youtube.com/watch?v=video-2" },
		]);
	});
});

test("resolveSearchCandidates bounds limits from three to five", async () => {
	await withFakeYtDlp(JSON.stringify({ entries: [
		{ id: "one", title: "One", extractor_key: "Youtube" },
		{ id: "two", title: "Two", extractor_key: "Youtube" },
		{ id: "three", title: "Three", extractor_key: "Youtube" },
		{ id: "four", title: "Four", extractor_key: "Youtube" },
		{ id: "five", title: "Five", extractor_key: "Youtube" },
		{ id: "six", title: "Six", extractor_key: "Youtube" },
	] }), async () => {
		assert.equal((await resolveSearchCandidates("query", 1)).length, 3);
		assert.equal((await resolveSearchCandidates("query", 99)).length, 5);
	});
});

test("resolveSearchCandidates rejects empty, malformed, and result-free searches", async () => {
	await assert.rejects(resolveSearchCandidates("   "), MediaRequestError);
	await withFakeYtDlp("not json", async () => {
		await assert.rejects(resolveSearchCandidates("query"), /invalid media information/);
	});
	await withFakeYtDlp(JSON.stringify({ entries: [null] }), async () => {
		assert.deepEqual(await resolveSearchCandidates("query"), []);
	});
});
