import { execFile } from "node:child_process";

export interface Track {
	id?: string;
	title: string;
	author: string;
	url: string;
}

export type YtDlpErrorCode =
	| "EXE_NOT_FOUND"
	| "TIMEOUT"
	| "AGE_RESTRICTED"
	| "LOGIN_REQUIRED"
	| "BOT_CHECK"
	| "RATE_LIMITED"
	| "FORBIDDEN"
	| "UNAVAILABLE"
	| "GEO_RESTRICTED"
	| "LIVE_UNAVAILABLE"
	| "NETWORK_ERROR"
	| "UNSUPPORTED"
	| "INVALID_OUTPUT"
	| "UNKNOWN";

export class MediaRequestError extends Error {
	readonly code: YtDlpErrorCode;

	constructor(message: string, options?: ErrorOptions & { code?: YtDlpErrorCode }) {
		super(message, options);
		this.name = "MediaRequestError";
		this.code = options?.code ?? "UNKNOWN";
	}
}

export function classifyYtDlpError(details: string): YtDlpErrorCode {
	const text = details.toLowerCase();
	if (/age[- ]restricted|age restriction|confirm (?:your )?age|age verification/.test(text)) return "AGE_RESTRICTED";
	if (/sign in.*(?:not a bot|bot)|not a bot|automated requests?|please (?:check|confirm).*browser|client.*(?:reject|denied|blocked)|http error 403.*(?:bot|client)/.test(text)) return "BOT_CHECK";
	if (/login required|log.?in (?:to|and)|sign in (?:to|and)|cookies.*(?:logged|login)|authentication required|private video.*(?:login|sign)|members-only/.test(text)) return "LOGIN_REQUIRED";
	if (/http error 429|too many requests|rate.?limit/.test(text)) return "RATE_LIMITED";
	if (/http error 403|403 forbidden|forbidden|permission denied|access denied|not authorized|unauthorized/.test(text)) return "FORBIDDEN";
	if (/geo.?restricted|not available in (?:your|this) (?:country|region)|blocked in (?:your|this)|geo[- ]blocking/.test(text)) return "GEO_RESTRICTED";
	if (/livestream.*(?:unavailable|not started|not active)|(?:premiere|live).*(?:not started|offline|unavailable|not active)/.test(text)) return "LIVE_UNAVAILABLE";
	if (/private video|video is private|video unavailable|content unavailable|removed by the uploader|deleted|private playlist|this video is no longer available|this content is unavailable/.test(text)) return "UNAVAILABLE";
	if (/timed? out|timeout|etimedout|connection reset|network is unreachable|couldn.t resolve|name or service not known|temporary failure in name resolution|tls|ssl.*(?:error|handshake)|connection refused|econnrefused|en?e?t?unreach/.test(text)) return "NETWORK_ERROR";
	if (/unsupported url|no supported formats|no suitable formats|could not extract|unable to download webpage|unsupported site|cannot find.*extractor/.test(text)) return "UNSUPPORTED";
	return "UNKNOWN";
}

export function ytDlpErrorMessage(code: YtDlpErrorCode): string {
	switch (code) {
		case "EXE_NOT_FOUND": return "yt-dlp is not installed or could not be found. Install it or set YTDLP_PATH.";
		case "TIMEOUT": return "The media lookup timed out. Please try again.";
		case "AGE_RESTRICTED": return "This media is age-restricted. Configure yt-dlp cookies for an authorized account or choose another track.";
		case "LOGIN_REQUIRED": return "This media requires an authenticated account. Configure YTDLP_COOKIES or YTDLP_COOKIES_FROM_BROWSER.";
		case "BOT_CHECK": return "YouTube rejected the automated client. Configure a valid yt-dlp cookies file or update yt-dlp and try again.";
		case "RATE_LIMITED": return "YouTube is rate-limiting requests. Wait a moment and try again.";
		case "FORBIDDEN": return "YouTube or the media host denied access (HTTP 403). Configure valid cookies or try another track.";
		case "UNAVAILABLE": return "That media is private, deleted, or unavailable.";
		case "GEO_RESTRICTED": return "That media is blocked in this region or by the configured network.";
		case "LIVE_UNAVAILABLE": return "That livestream is unavailable or has not started yet.";
		case "NETWORK_ERROR": return "Could not reach the media host. Check network and DNS connectivity, then try again.";
		case "UNSUPPORTED": return "yt-dlp does not support this URL or could not find a playable media format.";
		case "INVALID_OUTPUT": return "yt-dlp returned invalid media information. Try a different URL or search phrase.";
		default: return "yt-dlp could not process that media. Check the URL/search and try again.";
	}
}

export function sanitizeYtDlpDetails(details: string, limit = 400): string {
	return details
		.replace(/https?:\/\/[^\s]+/gi, "<redacted-url>")
		.replace(/(?:cookie|authorization|x-goog-authuser|bearer)\s*[=:]\s*[^\s,;]+/gi, "<redacted-auth>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, limit);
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
					reject(new MediaRequestError(ytDlpErrorMessage("EXE_NOT_FOUND"), { code: "EXE_NOT_FOUND", cause: error }));
					return;
				}
				if (processError.code === "ETIMEDOUT") {
					reject(new MediaRequestError(ytDlpErrorMessage("TIMEOUT"), { code: "TIMEOUT", cause: error }));
					return;
				}

				const rawDetails = [stderr, stdout].filter((value) => value?.trim()).join("\n");
				const details = sanitizeYtDlpDetails(rawDetails, 400);
				const processNetworkCode = /^E(?:CONNREFUSED|CONNRESET|HOSTUNREACH|NETUNREACH|TIMEDOUT|AI_AGAIN)$/i.test(processError.code ?? "")
					|| /^(?:EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)$/i.test(processError.code ?? "");
				const code = processNetworkCode ? "NETWORK_ERROR" : classifyYtDlpError(details || processError.message);
				reject(new MediaRequestError(ytDlpErrorMessage(code), {
					code,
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
	const args = [
		"--quiet", "--no-warnings", "--no-playlist",
		"--format", "bestaudio/best",
		"--retries", "3", "--fragment-retries", "3", "--retry-sleep", "2",
	];
	const extractorArgs = process.env.YTDLP_EXTRACTOR_ARGS?.trim();
	if (extractorArgs) args.push("--extractor-args", extractorArgs);
	args.push(
		"--output", "-",
		...ytDlpRuntimeArgs(),
		...mediaAuthenticationArgs(),
		"--", trackUrl,
	);
	return args;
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
		throw new MediaRequestError(ytDlpErrorMessage("INVALID_OUTPUT"), { code: "INVALID_OUTPUT" });
	}

	const tracks = Array.isArray(result.entries)
		? result.entries.flatMap((entry) => {
			if (!entry) return [];
			const track = toTrack(entry);
			return track ? [track] : [];
		})
		: [toTrack(result, normalizedRequest)].filter((track): track is Track => track !== undefined);

	if (tracks.length === 0) throw new MediaRequestError("No playable tracks were found for that request.", { code: "UNAVAILABLE" });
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
		throw new MediaRequestError("yt-dlp could not find an audio stream for this track.", { code: "INVALID_OUTPUT" });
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
		throw new MediaRequestError(ytDlpErrorMessage("INVALID_OUTPUT"), { code: "INVALID_OUTPUT" });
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
		const url = canonicalUrl(entry);
		if (!url) return [];
		return [{
			id,
			title: title || "Untitled track",
			author: author || "Unknown artist",
			url,
		}];
	});

	return candidates;
}
