import { execFile } from "node:child_process";

export interface Track {
	id?: string;
	title: string;
	author: string;
	url: string;
}

export class MediaRequestError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MediaRequestError";
	}
}

type YtDlpEntry = {
	id?: unknown;
	title?: unknown;
	fulltitle?: unknown;
	uploader?: unknown;
	channel?: unknown;
	webpage_url?: unknown;
	original_url?: unknown;
	url?: unknown;
	extractor_key?: unknown;
	extractor?: unknown;
};

type YtDlpResult = YtDlpEntry & { entries?: Array<YtDlpEntry | null> };

function nonEmptyString(...values: unknown[]): string | undefined {
	return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function canonicalUrl(entry: YtDlpEntry, fallbackUrl?: string): string | undefined {
	const url = nonEmptyString(entry.webpage_url, entry.original_url);
	if (url) return url;

	const extractor = nonEmptyString(entry.extractor_key, entry.extractor)?.toLowerCase();
	const id = nonEmptyString(entry.id);
	if (id && extractor?.includes("youtube")) {
		return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
	}

	const entryUrl = nonEmptyString(entry.url);
	if (entryUrl?.startsWith("https://") || entryUrl?.startsWith("http://")) {
		return entryUrl;
	}
	return fallbackUrl;
}

function toTrack(entry: YtDlpEntry, fallbackUrl?: string): Track | undefined {
	const url = canonicalUrl(entry, fallbackUrl);
	if (!url) return undefined;

	return {
		title: nonEmptyString(entry.title, entry.fulltitle) ?? "Untitled track",
		author: nonEmptyString(entry.uploader, entry.channel) ?? "Unknown artist",
		url,
	};
}

function runYtDlp(args: string[]): Promise<string> {
	const executable = process.env.YTDLP_PATH ?? "yt-dlp";
	return new Promise((resolve, reject) => {
		execFile(executable, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (error, stdout, stderr) => {
			if (error) {
				const processError = error as NodeJS.ErrnoException;
				if (processError.code === "ENOENT") {
					reject(new MediaRequestError("yt-dlp is not installed or could not be found. Install it or set YTDLP_PATH."));
					return;
				}
				if (processError.code === "ETIMEDOUT") {
					reject(new MediaRequestError("The media lookup timed out. Please try again."));
					return;
				}
				const details = stderr.trim().replace(/\s+/g, " ").slice(0, 400);
				reject(new MediaRequestError("yt-dlp could not process that media. Check the URL/search and try again.", {
					cause: details ? new Error(details, { cause: error }) : error,
				}));
				return;
			}
			resolve(stdout);
		});
	});
}

export function ytDlpRuntimeArgs(): string[] {
	return ["--js-runtimes", process.env.YTDLP_JS_RUNTIME?.trim() || "deno"];
}

export function mediaAuthenticationArgs(): string[] {
	const args: string[] = [];
	const cookies = process.env.YTDLP_COOKIES?.trim();
	if (cookies) args.push("--cookies", cookies);
	const browser = process.env.YTDLP_COOKIES_FROM_BROWSER?.trim();
	if (browser) args.push("--cookies-from-browser", browser);
	return args;
}

/** Build the streaming yt-dlp arguments; audio-only is preferred, with muxed fallback. */
export function playbackYtDlpArgs(trackUrl: string): string[] {
	return [
		"--quiet", "--no-warnings", "--no-playlist",
		"--format", "bestaudio/best",
		"--format-sort", "acodec:opus",
		"--output", "-",
		...ytDlpRuntimeArgs(),
		...mediaAuthenticationArgs(),
		"--", trackUrl,
	];
}

/** Resolve a URL or search phrase into tracks without downloading media. */
export async function resolveTracks(request: string): Promise<Track[]> {
	const normalizedRequest = request.trim();
	if (!normalizedRequest) throw new MediaRequestError("Provide a video URL or search phrase.");

	const output = await runYtDlp([
		"--dump-single-json",
		"--no-warnings",
		"--ignore-errors",
		"--flat-playlist",
		"--default-search",
		"ytsearch1",
		...ytDlpRuntimeArgs(),
		...mediaAuthenticationArgs(),
		"--",
		normalizedRequest,
	]);

	let result: YtDlpResult;
	try {
		result = JSON.parse(output) as YtDlpResult;
	} catch {
		throw new MediaRequestError("yt-dlp returned invalid media information. Try a different URL or search phrase.");
	}

	const tracks = Array.isArray(result.entries)
		? result.entries.flatMap((entry) => {
			if (!entry) return [];
			const track = toTrack(entry);
			return track ? [track] : [];
		})
		: [toTrack(result, normalizedRequest)].filter((track): track is Track => track !== undefined);

	if (tracks.length === 0) throw new MediaRequestError("No playable tracks were found for that request.");
	return tracks;
}

/** Resolve a fresh direct audio URL immediately before playback. */
export async function resolveStreamUrl(trackUrl: string): Promise<string> {
	const output = await runYtDlp([
		"--get-url",
		"--no-warnings",
		"--no-playlist",
		"--format",
		"bestaudio/best",
		...ytDlpRuntimeArgs(),
		...mediaAuthenticationArgs(),
		"--",
		trackUrl,
	]);
	const streamUrl = output.trim().split(/\r?\n/, 1)[0];
	if (!streamUrl || (!streamUrl.startsWith("https://") && !streamUrl.startsWith("http://"))) {
		throw new MediaRequestError("yt-dlp could not find an audio stream for this track.");
	}
	return streamUrl;
}

/** Resolve a search phrase into track candidates without downloading media. */
export async function resolveSearchCandidates(request: string, limit = 5): Promise<Track[]> {
	const normalizedRequest = request.trim();
	if (!normalizedRequest) throw new MediaRequestError("Provide a video URL or search phrase.");

	const prefixedLimit = normalizedRequest.match(/^ytsearch(\d+):(.*)$/s);
	const effectiveLimit = prefixedLimit
		? Math.max(1, Math.min(5, Number(prefixedLimit[1])))
		: Math.min(5, Math.max(3, Math.floor(limit)));
	const ytSearchArgument = prefixedLimit?.[0] ?? `ytsearch${effectiveLimit}:${normalizedRequest}`;
	const output = await runYtDlp([
		"--dump-single-json",
		"--no-warnings",
		"--ignore-errors",
		"--flat-playlist",
		...ytDlpRuntimeArgs(),
		...mediaAuthenticationArgs(),
		"--",
		ytSearchArgument,
	]);

	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw new MediaRequestError("yt-dlp returned invalid media information. Try a different search phrase.");
	}

	let entries: YtDlpEntry[];
	if (Array.isArray(parsed)) {
		entries = parsed.filter((entry): entry is YtDlpEntry => typeof entry === "object" && entry !== null);
		if (entries.length === 0) return [];
	} else if (typeof parsed === "object" && parsed !== null) {
		const result = parsed as YtDlpResult;
		entries = Array.isArray(result.entries)
			? result.entries.filter((entry): entry is YtDlpEntry => entry !== null)
			: [result];
	} else {
		return [];
	}

	const candidates: Track[] = entries.slice(0, effectiveLimit).flatMap((entry) => {
		const id = nonEmptyString(entry.id) ?? "";
		const title = nonEmptyString(entry.title, entry.fulltitle) ?? "";
		const author = nonEmptyString(entry.uploader, entry.channel) ?? "";
		if (!id && !title && !author) return [{ id: "", title: "", author: "" } as Track];

		const url = canonicalUrl(entry);
		const candidate = { id, title, author } as Track;
		if (url) {
			Object.defineProperty(candidate, "url", { value: url, enumerable: false, writable: false, configurable: false });
		} else {
			Object.defineProperty(candidate, "url", { value: "", enumerable: false, writable: false, configurable: false });
		}
		return [candidate];
	});

	return candidates;
}
