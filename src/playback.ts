import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
	AudioPlayerStatus,
	createAudioPlayer,
	createAudioResource,
	entersState,
	joinVoiceChannel,
	NoSubscriberBehavior,
	StreamType,
	VoiceConnectionStatus,
	type DiscordGatewayAdapterCreator,
	type VoiceConnection,
	type AudioPlayer,
} from "@discordjs/voice";
import { EmbedBuilder, type MessageCreateOptions } from "discord.js";
import { classifyYtDlpError, playbackYtDlpArgs, sanitizeYtDlpDetails, ytDlpErrorMessage } from "./media.js";
import type { Track } from "./media.js";
import { GuildQueues, type QueuedTrack } from "./queue.js";
import { logger } from "./logger.js";
import { BoundedPrefetchBuffer } from "./prefetch.js";

type Notify = (payload: string | MessageCreateOptions) => Promise<unknown>;

export function buildNowPlayingPayload(track: { title?: unknown; author?: unknown; url?: unknown }): MessageCreateOptions {
	const title = typeof track.title === "string" && track.title.trim()
		? track.title.trim().slice(0, 256)
		: "Unknown track";
	const author = typeof track.author === "string" && track.author.trim()
		? track.author.trim().slice(0, 4096)
		: "Unknown artist";

	const embed = new EmbedBuilder()
		.setAuthor({ name: "Now Playing" })
		.setTitle(title)
		.setDescription(author)
		.setColor(0x5865F2);

	if (typeof track.url === "string") {
		const url = track.url.trim();
		try {
			const parsed = new URL(url);
			if ((parsed.protocol === "http:" || parsed.protocol === "https:") && url.length <= 2048) {
				embed.setURL(url);
			}
		} catch {
			// Keep the embed non-linking when the track URL is missing or invalid.
		}
	}

	return { embeds: [embed], allowedMentions: { parse: [] } };
}

async function notifySafely(notify: Notify, payload: string | MessageCreateOptions): Promise<void> {
	try {
		await notify(payload);
	} catch (error) {
		logger.error("Could not send a playback status message", error);
	}
}

interface GuildPlaybackSession {
	connection: VoiceConnection;
	player: AudioPlayer;
	voiceChannelId: string;
	notify: Notify;
	currentTrack?: QueuedTrack;
	starting: boolean;
	stopped: boolean;
	skipRequested: boolean;
	activePipeline?: PlaybackPipeline;
	prefetchedPipeline?: PlaybackPipeline;
}

interface PendingAutoLeave {
	channelId: string;
	getHumanMemberCount: () => number;
	timer: ReturnType<typeof setTimeout>;
}

export function countHumanMembers(members: Iterable<{ user: { bot: boolean } }>): number {
	let count = 0;
	for (const member of members) {
		if (!member.user.bot) count++;
	}
	return count;
}

export class AutoLeaveController {
	private readonly pending = new Map<string, PendingAutoLeave>();

	constructor(
		private readonly isCurrentSession: (guildId: string, channelId: string) => boolean,
		private readonly disconnect: (guildId: string) => void,
		private readonly gracePeriodMs = 60_000,
	) {}

	update(
		guildId: string,
		channelId: string,
		humanMemberCount: number,
		getHumanMemberCount: () => number = () => humanMemberCount,
	): void {
		if (humanMemberCount > 0) {
			this.cancel(guildId);
			return;
		}
		const existing = this.pending.get(guildId);
		if (existing?.channelId === channelId) return;
		this.cancel(guildId);

		const pending: PendingAutoLeave = {
			channelId,
			getHumanMemberCount,
			timer: setTimeout(() => {
				if (this.pending.get(guildId) !== pending) return;
				this.pending.delete(guildId);
				if (this.isCurrentSession(guildId, channelId) && pending.getHumanMemberCount() === 0) this.disconnect(guildId);
			}, this.gracePeriodMs),
		};
		pending.timer.unref?.();
		this.pending.set(guildId, pending);
	}

	cancel(guildId: string): void {
		const pending = this.pending.get(guildId);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pending.delete(guildId);
	}
}

interface PlaybackPipeline {
	track: QueuedTrack;
	ytDlp: ChildProcess;
	ffmpeg: ChildProcess;
	buffer: BoundedPrefetchBuffer;
	streamType: StreamType;
	failure?: Error;
	ytDlpStderr: string;
	ffmpegStderr: string;
	failureHandled: boolean;
	createdAt: number;
	activatedAt?: number;
	playingLogged: boolean;
	prefetchHit: boolean;
}

const PREFETCH_BUFFER_BYTES = 384 * 1024;

function supportsLibopus(ffmpegPath: string): boolean {
	try {
		const result = spawnSync(ffmpegPath, ["-hide_banner", "-encoders"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 5_000,
		});
		return result.status === 0 && `${result.stdout ?? ""}${result.stderr ?? ""}`.includes("libopus");
	} catch {
		return false;
	}
}

export class PlaybackManager {
	private readonly sessions = new Map<string, GuildPlaybackSession>();
	private readonly changeListeners = new Set<(guildId: string) => void>();
	private readonly autoLeave: AutoLeaveController;
	private readonly ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
	private readonly useLibopus = supportsLibopus(this.ffmpegPath);

	constructor(private readonly queues: GuildQueues) {
		this.autoLeave = new AutoLeaveController(
			(guildId, channelId) => this.sessions.get(guildId)?.voiceChannelId === channelId,
			(guildId) => this.disconnect(guildId),
		);
		queues.onChange((guildId) => {
			const session = this.sessions.get(guildId);
			if (session && !session.starting) this.reconcilePrefetch(session);
		});
	}

	onChange(listener: (guildId: string) => void): () => void {
		this.changeListeners.add(listener);
		return () => this.changeListeners.delete(listener);
	}

	updateVoiceChannelOccupancy(
		guildId: string,
		channelId: string,
		humanMemberCount: number,
		getHumanMemberCount?: () => number,
	): void {
		if (this.sessions.get(guildId)?.voiceChannelId !== channelId) return;
		this.autoLeave.update(guildId, channelId, humanMemberCount, getHumanMemberCount);
	}

	private notifyChanged(guildId: string): void {
		for (const listener of this.changeListeners) listener(guildId);
	}

	async connect(
		guildId: string,
		voiceChannelId: string,
		adapterCreator: DiscordGatewayAdapterCreator,
		notify: Notify,
	): Promise<void> {
		const existing = this.sessions.get(guildId);
		if (existing && existing.voiceChannelId === voiceChannelId && existing.connection.state.status !== VoiceConnectionStatus.Destroyed && existing.connection.state.status !== VoiceConnectionStatus.Disconnected) {
			existing.notify = notify;
			await this.waitUntilReady(existing.connection);
			return;
		}

		if (existing) this.disconnect(guildId);

		const connection = joinVoiceChannel({
			channelId: voiceChannelId,
			guildId,
			adapterCreator,
			selfDeaf: true,
		});
		const session: GuildPlaybackSession = {
			connection,
			player: createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } }),
			voiceChannelId,
			notify,
			starting: false,
			stopped: false,
			skipRequested: false,
		};
		this.sessions.set(guildId, session);
		connection.subscribe(session.player);
		connection.on("stateChange", (oldState, newState) => {
			const details = "closeCode" in newState
				? `, WebSocket close code ${newState.closeCode}`
				: "reason" in newState
					? `, disconnect reason ${newState.reason}`
					: "";
			logger.warn(`Voice connection in guild ${guildId} changed ${oldState.status} -> ${newState.status}${details}`);
		});

		session.player.on(AudioPlayerStatus.Idle, () => {
			this.cancelActivePipeline(session);
			session.currentTrack = undefined;
			this.notifyChanged(guildId);
			if (!session.stopped) void this.playNext(guildId);
		});
		session.player.on(AudioPlayerStatus.Playing, () => {
			const pipeline = session.activePipeline;
			if (!pipeline || pipeline.playingLogged) return;
			pipeline.playingLogged = true;
			const elapsedMs = Math.round(performance.now() - (pipeline.activatedAt ?? pipeline.createdAt));
			logger.info(`Playback reached Playing in guild ${guildId} after ${elapsedMs} ms (prefetch ${pipeline.prefetchHit ? "hit" : "miss"}).`);
		});
		session.player.on("error", (error) => {
			logger.error(`Audio player error in guild ${guildId}`, error);
			void notifySafely(session.notify, "Playback encountered an error; I’ll try the next queued track.");
			session.player.stop(true);
		});
		try {
			await this.waitUntilReady(connection);
		} catch (error) {
			const state = connection.state;
			const stateDetails = "closeCode" in state
				? `Current state: ${state.status}, WebSocket close code ${state.closeCode}.`
				: "reason" in state
					? `Current state: ${state.status}, disconnect reason ${state.reason}.`
					: `Current state: ${state.status}.`;
			logger.error(`Voice connection to channel ${voiceChannelId} in guild ${guildId} did not become ready. ${stateDetails}`, error);
			if (this.sessions.get(guildId) === session) this.disconnect(guildId);
			throw new Error("I couldn’t establish a voice connection within 20 seconds. Check my View Channel, Connect, and Speak permissions (including channel overrides), then retry. If they’re correct, check Discord voice/network connectivity.", { cause: error });
		}
	}

	private async waitUntilReady(connection: VoiceConnection): Promise<void> {
		await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
	}

	start(guildId: string): void {
		const session = this.sessions.get(guildId);
		if (!session) throw new Error("Join a voice channel before starting playback.");
		session.stopped = false;
		void this.playNext(guildId);
	}

	private async playNext(guildId: string): Promise<void> {
		const session = this.sessions.get(guildId);
		if (!session || session.stopped || session.starting || session.player.state.status !== AudioPlayerStatus.Idle) return;

		session.starting = true;
		try {
			let track = this.queues.dequeue(guildId);
			while (track && !session.stopped && this.sessions.get(guildId) === session) {
				const candidate = track;
				if (session.stopped || this.sessions.get(guildId) !== session) return;
				if (session.skipRequested) {
					session.skipRequested = false;
					track = this.queues.dequeue(guildId);
					continue;
				}

				let pipeline = session.prefetchedPipeline?.track.queueId === candidate.queueId
					? session.prefetchedPipeline
					: undefined;
				if (session.prefetchedPipeline && session.prefetchedPipeline !== pipeline) this.cancelPrefetchedPipeline(session);
				session.prefetchedPipeline = undefined;
				if (pipeline?.failure) {
					this.cancelPipeline(pipeline);
					pipeline = undefined;
				}
				pipeline ??= this.createPipeline(session, candidate);
				if (!pipeline) {
					session.player.stop(true);
					track = this.queues.dequeue(guildId);
					continue;
				}
				session.activePipeline = pipeline;
				pipeline.activatedAt = performance.now();
				session.currentTrack = candidate;
				this.notifyChanged(guildId);
				session.player.play(createAudioResource(pipeline.buffer.toReadable(), {
					inputType: pipeline.streamType,
					metadata: candidate,
				}));
				await notifySafely(session.notify, buildNowPlayingPayload(candidate));
				return;
			}
		} finally {
			session.starting = false;
			this.reconcilePrefetch(session);
			if (!session.stopped && this.sessions.get(guildId) === session && session.player.state.status === AudioPlayerStatus.Idle && this.queues.size(guildId) > 0) {
				void this.playNext(guildId);
			}
		}
	}

	private createPipeline(session: GuildPlaybackSession, track: QueuedTrack, prefetched = false): PlaybackPipeline | undefined {
		const guildId = track.queueId;
		if (typeof track.url !== "string" || !/^https?:\/\//i.test(track.url.trim())) {
			logger.error(`Cannot start playback for queue item ${guildId}: track URL is missing or invalid.`);
			void notifySafely(session.notify, "That track has no usable URL; I’ll try the next queued track.");
			return undefined;
		}
		const ytDlpPath = process.env.YTDLP_PATH ?? "yt-dlp";
		let ytDlp: ChildProcess;
		try {
			ytDlp = spawn(ytDlpPath, playbackYtDlpArgs(track.url), { stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			logger.error(`Unable to start yt-dlp for queue item ${guildId}`, error);
			return undefined;
		}
		let ffmpeg: ChildProcess;
		const ffmpegArgs = this.useLibopus
			? [
				"-hide_banner", "-loglevel", "error",
				"-i", "pipe:0",
				"-vn", "-c:a", "libopus", "-application", "audio", "-frame_duration", "20",
				"-f", "ogg", "pipe:1",
			]
			: [
				"-hide_banner", "-loglevel", "error",
				"-i", "pipe:0",
				"-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1",
			];
		try {
			ffmpeg = spawn(this.ffmpegPath, ffmpegArgs, { stdio: ["pipe", "pipe", "pipe"] });
		} catch (error) {
			logger.error(`Unable to start FFmpeg for queue item ${guildId}`, error);
			ytDlp.kill("SIGTERM");
			return undefined;
		}

		const pipeline: PlaybackPipeline = {
			track,
			ytDlp,
			ffmpeg,
			buffer: new BoundedPrefetchBuffer(ffmpeg.stdout!, PREFETCH_BUFFER_BYTES),
			streamType: this.useLibopus ? StreamType.OggOpus : StreamType.Raw,
			ytDlpStderr: "",
			ffmpegStderr: "",
			failureHandled: false,
			createdAt: performance.now(),
			playingLogged: false,
			prefetchHit: prefetched,
		};
		ytDlp.stdout!.pipe(ffmpeg.stdin!);
		ytDlp.stderr?.on("data", (chunk: Buffer) => {
			pipeline.ytDlpStderr = (pipeline.ytDlpStderr + chunk.toString("utf8")).slice(-8000);
		});
		ffmpeg.stderr?.on("data", (chunk: Buffer) => {
			pipeline.ffmpegStderr = (pipeline.ffmpegStderr + chunk.toString("utf8")).slice(-8000);
		});
		ytDlp.stdout!.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE") this.failPipeline(session, pipeline, "yt-dlp output stream error", error);
		});
		ffmpeg.stdin!.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE") this.failPipeline(session, pipeline, "FFmpeg input stream error", error);
		});
		ytDlp.on("error", (error) => this.failPipeline(session, pipeline, "Unable to start yt-dlp", error));
		ffmpeg.on("error", (error) => this.failPipeline(session, pipeline, "Unable to start FFmpeg", error));
		ytDlp.on("close", (code) => {
			if (code !== 0 && code !== null) this.failPipeline(session, pipeline, `yt-dlp exited with code ${code}`);
		});
		ffmpeg.on("close", (code) => {
			if (code !== 0 && code !== null) this.failPipeline(session, pipeline, `FFmpeg exited with code ${code}`);
		});
		return pipeline;
	}

	private failPipeline(session: GuildPlaybackSession, pipeline: PlaybackPipeline, message: string, error?: Error): void {
		if (pipeline.failureHandled) return;
		pipeline.failureHandled = true;
		pipeline.failure = error ?? new Error(message);
		const isActive = session.activePipeline === pipeline;
		const isPrefetched = session.prefetchedPipeline === pipeline;
		if (!isActive && !isPrefetched) return;
		const stderr = pipeline.ytDlpStderr || pipeline.ffmpegStderr;
		const details = sanitizeYtDlpDetails(stderr, 1200);
		logger.error(`${message} in guild ${session.connection.joinConfig.guildId}${details ? `: ${details}` : ""}`, error);
		if (!isActive) {
			pipeline.buffer.cancel();
			pipeline.ytDlp.kill("SIGTERM");
			pipeline.ffmpeg.kill("SIGTERM");
			return;
		}
		this.cancelActivePipeline(session);
		if (this.sessions.get(session.connection.joinConfig.guildId) === session && !session.stopped) {
			void notifySafely(session.notify, (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
				? "FFmpeg or yt-dlp isn’t installed or couldn’t be found. Check the configured executable paths."
				: pipeline.ytDlpStderr
					? ytDlpPlaybackErrorMessage(pipeline.ytDlpStderr)
					: "Playback failed; I’ll try the next queued track.");
			session.player.stop(true);
		}
	}

	private reconcilePrefetch(session: GuildPlaybackSession): void {
		if (!session.activePipeline || session.stopped || this.sessions.get(session.connection.joinConfig.guildId) !== session) {
			this.cancelPrefetchedPipeline(session);
			return;
		}
		const nextTrack = this.queues.list(session.connection.joinConfig.guildId)[0];
		if (!nextTrack) {
			this.cancelPrefetchedPipeline(session);
			return;
		}
		if (session.prefetchedPipeline?.track.queueId === nextTrack.queueId) return;
		this.cancelPrefetchedPipeline(session);
		session.prefetchedPipeline = this.createPipeline(session, nextTrack, true);
	}

	private cancelActivePipeline(session: GuildPlaybackSession): void {
		const pipeline = session.activePipeline;
		session.activePipeline = undefined;
		if (pipeline) this.cancelPipeline(pipeline);
	}

	private cancelPrefetchedPipeline(session: GuildPlaybackSession): void {
		const pipeline = session.prefetchedPipeline;
		session.prefetchedPipeline = undefined;
		if (pipeline) this.cancelPipeline(pipeline);
	}

	private cancelPipeline(pipeline: PlaybackPipeline): void {
		pipeline.buffer.cancel();
		pipeline.ytDlp.stdout?.destroy();
		pipeline.ffmpeg.stdin?.destroy();
		if (pipeline.ytDlp.exitCode === null && pipeline.ytDlp.signalCode === null) pipeline.ytDlp.kill("SIGTERM");
		if (pipeline.ffmpeg.exitCode === null && pipeline.ffmpeg.signalCode === null) pipeline.ffmpeg.kill("SIGTERM");
	}

	pause(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		const changed = session?.player.pause() ?? false;
		if (changed) this.notifyChanged(guildId);
		return changed;
	}

	resume(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		const changed = session?.player.unpause() ?? false;
		if (changed) this.notifyChanged(guildId);
		return changed;
	}

	skip(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session) return false;
		if (session.player.state.status !== AudioPlayerStatus.Idle) {
			this.cancelActivePipeline(session);
			session.player.stop(true);
			this.notifyChanged(guildId);
			return true;
		}
		if (session.starting) {
			session.skipRequested = true;
			this.notifyChanged(guildId);
			return true;
		}
		if (this.queues.size(guildId) > 0) {
			void this.playNext(guildId);
			return true;
		}
		return false;
	}

	stop(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session || (session.player.state.status === AudioPlayerStatus.Idle && !session.starting)) return false;
		session.stopped = true;
		this.cancelActivePipeline(session);
		this.cancelPrefetchedPipeline(session);
		session.player.stop(true);
		this.notifyChanged(guildId);
		return true;
	}

	isPaused(guildId: string): boolean {
		return this.sessions.get(guildId)?.player.state.status === AudioPlayerStatus.Paused;
	}

	isPlaying(guildId: string): boolean {
		const status = this.sessions.get(guildId)?.player.state.status;
		return status === AudioPlayerStatus.Playing || status === AudioPlayerStatus.Buffering;
	}

	removeCurrent(guildId: string, queueId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session?.currentTrack || session.currentTrack.queueId !== queueId) return false;
		session.stopped = false;
		session.currentTrack = undefined;
		this.cancelActivePipeline(session);
		session.player.stop(true);
		this.notifyChanged(guildId);
		return true;
	}

	currentTrack(guildId: string): QueuedTrack | undefined {
		return this.sessions.get(guildId)?.currentTrack;
	}

	disconnect(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session) return false;
		this.autoLeave.cancel(guildId);
		session.stopped = true;
		this.cancelActivePipeline(session);
		this.cancelPrefetchedPipeline(session);
		session.player.stop(true);
		session.connection.destroy();
		this.sessions.delete(guildId);
		this.notifyChanged(guildId);
		return true;
	}

}

export function ytDlpPlaybackErrorMessage(details: string): string {
	const code = classifyYtDlpError(details);
	if (code === "UNKNOWN") return "Playback failed; I’ll try the next queued track.";
	return `${ytDlpErrorMessage(code)} I’ll try the next queued track.`;
}
