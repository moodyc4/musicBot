import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { logger } from "../dist/logger.js";

async function withLogFile(run) {
	const directory = await mkdtemp(join(tmpdir(), "music-bot-log-test-"));
	const logPath = join(directory, "nested", "test.log");
	const previousLogFile = process.env.LOG_FILE;
	process.env.LOG_FILE = logPath;
	try {
		await run(logPath);
	} finally {
		await logger.flush();
		if (previousLogFile === undefined) delete process.env.LOG_FILE;
		else process.env.LOG_FILE = previousLogFile;
		await rm(directory, { recursive: true, force: true });
	}
}

test("logger appends timestamps and error causes with private file permissions", async () => {
	await withLogFile(async (logPath) => {
		const originalError = console.error;
		const originalWarn = console.warn;
		console.error = () => {};
		console.warn = () => {};
		try {
			logger.error("test failure", new Error("outer failure", { cause: new Error("root failure") }));
			logger.warn("permission warning");
			await logger.flush();
		} finally {
			console.error = originalError;
			console.warn = originalWarn;
		}

		const contents = await readFile(logPath, "utf8");
		assert.match(contents, /\d{4}-\d{2}-\d{2}T.* ERROR test failure/);
		assert.match(contents, /Caused by: Error: root failure/);
		assert.match(contents, / WARN permission warning/);
		assert.equal((await stat(logPath)).mode & 0o777, 0o600);
	});
});

test("logger rotates the active file and keeps bounded archives", async () => {
	await withLogFile(async (logPath) => {
		const originalError = console.error;
		console.error = () => {};
		try {
			const { mkdir } = await import("node:fs/promises");
			await mkdir(dirname(logPath), { recursive: true });
			await writeFile(logPath, "x".repeat(5 * 1024 * 1024));
			logger.error("after rotation");
			await logger.flush();

			assert.equal((await stat(`${logPath}.1`)).size, 5 * 1024 * 1024);
			assert.match(await readFile(logPath, "utf8"), /ERROR after rotation/);
		} finally {
			console.error = originalError;
		}
	});
});
