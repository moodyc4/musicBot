import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ARCHIVES = 3;
let writeChain: Promise<void> = Promise.resolve();

function getLogPath(): string {
	return resolve(process.env.LOG_FILE ?? "logs/music-bot.log");
}

function formatError(error: unknown, seen = new Set<unknown>()): string {
	if (!(error instanceof Error)) return String(error);
	if (seen.has(error)) return "[Circular error cause]";
	seen.add(error);
	const cause = "cause" in error ? formatError(error.cause, seen) : undefined;
	return [error.stack ?? `${error.name}: ${error.message}`, cause ? `Caused by: ${cause}` : undefined]
		.filter(Boolean)
		.join("\n");
}

async function rotateIfNeeded(): Promise<void> {
	const logPath = getLogPath();
	try {
		const info = await stat(logPath);
		if (info.size < MAX_FILE_BYTES) return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}

	await rename(`${logPath}.${MAX_ARCHIVES - 1}`, `${logPath}.${MAX_ARCHIVES}`).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	for (let index = MAX_ARCHIVES - 2; index >= 1; index--) {
		await rename(`${logPath}.${index}`, `${logPath}.${index + 1}`).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
	await rename(logPath, `${logPath}.1`);
}

async function appendLog(level: "ERROR" | "WARN" | "INFO", message: string, error?: unknown): Promise<void> {
	const logPath = getLogPath();
	const details = error === undefined ? "" : `\n${formatError(error)}`;
	const entry = `${new Date().toISOString()} ${level} ${message}${details}\n`;
	await mkdir(dirname(logPath), { recursive: true });
	await rotateIfNeeded();
	await appendFile(logPath, entry, { encoding: "utf8", mode: 0o600 });
}

function enqueue(level: "ERROR" | "WARN" | "INFO", message: string, error?: unknown): void {
	writeChain = writeChain
		.then(() => appendLog(level, message, error))
		.catch((loggingError: unknown) => {
			console.error("Failed to write bot logfile:", loggingError);
		});
}

export const logger = {
	info(message: string): void {
		console.info(message);
		enqueue("INFO", message);
	},
	error(message: string, error?: unknown): void {
		console.error(message, error ?? "");
		enqueue("ERROR", message, error);
	},
	warn(message: string, error?: unknown): void {
		console.warn(message, error ?? "");
		enqueue("WARN", message, error);
	},
	async flush(): Promise<void> {
		await writeChain;
	},
};

export const logFilePath = getLogPath;
