import { spawn, type ChildProcess } from "node:child_process";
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
import { mediaAuthenticationArgs, ytDlpRuntimeArgs } from "./media.js";
import type { Track } from "./media.js";
import { GuildQueues, type QueuedTrack } from "./queue.js";
import { logger } from "./logger.js";

type Notify = (message: string) => Promise<unknown>;

async function notifySafely(notify: Notify, message: string): Promise<void> {
	try {
		await notify(message);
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
	ffmpeg?: ChildProcess;
	ytDlp?: ChildProcess;
}

export class PlaybackManager {
	private readonly sessions = new Map<string, GuildPlaybackSession>();

	constructor(private readonly queues: GuildQueues) {}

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
			this.terminatePipeline(session);
			session.currentTrack = undefined;
			if (!session.stopped) void this.playNext(guildId);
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

				const ytDlpPath = process.env.YTDLP_PATH ?? "yt-dlp";
				const ytDlp = spawn(ytDlpPath, [
					"--quiet", "--no-warnings", "--no-playlist",
					"--format", "bestaudio/best",
					"--output", "-",
					...ytDlpRuntimeArgs(),
					...mediaAuthenticationArgs(),
					"--", candidate.url,
				], { stdio: ["ignore", "pipe", "pipe"] });
				session.ytDlp = ytDlp;
				let ytDlpStderr = "";
				ytDlp.stderr?.on("data", (chunk: Buffer) => {
					ytDlpStderr = (ytDlpStderr + chunk.toString("utf8")).slice(-8000);
				});
				ytDlp.on("error", (error) => {
					logger.error(`Unable to start yt-dlp in guild ${guildId}`, error);
					if (session.ytDlp === ytDlp) session.ytDlp = undefined;
					session.player.stop(true);
				});

				const ffmpegPath = process.env.FFMPEG_PATH ?? "ffmpeg";
				const ffmpeg = spawn(ffmpegPath, [
					"-hide_banner", "-loglevel", "error",
					"-i", "pipe:0",
					"-vn", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1",
				], { stdio: ["pipe", "pipe", "pipe"] });
				session.ffmpeg = ffmpeg;
				ytDlp.stdout!.pipe(ffmpeg.stdin!);
				ytDlp.stdout!.on("error", (error: NodeJS.ErrnoException) => {
					if (error.code !== "EPIPE") logger.error(`yt-dlp output stream error in guild ${guildId}`, error);
				});
				ffmpeg.stdin!.on("error", (error: NodeJS.ErrnoException) => {
					if (error.code !== "EPIPE") logger.error(`FFmpeg input stream error in guild ${guildId}`, error);
				});
				let ffmpegStderr = "";
				ffmpeg.stderr?.on("data", (chunk: Buffer) => {
					ffmpegStderr = (ffmpegStderr + chunk.toString("utf8")).slice(-8000);
				});
				ffmpeg.on("error", (error) => {
					logger.error(`Unable to start FFmpeg in guild ${guildId}`, error);
					if (session.ffmpeg === ffmpeg) session.ffmpeg = undefined;
					ytDlp.kill("SIGTERM");
					if (this.sessions.get(guildId) === session && !session.stopped) {
						session.player.stop(true);
						void notifySafely(session.notify, (error as NodeJS.ErrnoException).code === "ENOENT"
							? "FFmpeg isn’t installed or couldn’t be found. Install it or set FFMPEG_PATH."
							: "FFmpeg could not start; I’ll try the next queued track.");
					}
				});
				ffmpeg.on("close", (code) => {
					const wasCurrentPipeline = session.ffmpeg === ffmpeg;
					if (wasCurrentPipeline) session.ffmpeg = undefined;
					if (wasCurrentPipeline && code !== 0 && code !== null && this.sessions.get(guildId) === session && !session.stopped) {
						const details = ffmpegStderr.trim().replace(/https?:\/\/[^\s]+/gi, "<redacted-stream-url>").replace(/\s+/g, " ").slice(-1200);
						logger.error(`FFmpeg exited with code ${code} in guild ${guildId}${details ? `: ${details}` : ""}`);
						session.player.stop(true);
					}
				});
				ytDlp.on("close", (code) => {
					const wasCurrentPipeline = session.ytDlp === ytDlp;
					if (wasCurrentPipeline) session.ytDlp = undefined;
					if (wasCurrentPipeline && code !== 0 && code !== null && this.sessions.get(guildId) === session && !session.stopped) {
						const details = ytDlpStderr.trim().replace(/https?:\/\/[^\s]+/gi, "<redacted-stream-url>").replace(/\s+/g, " ").slice(-1200);
						logger.error(`yt-dlp exited with code ${code} in guild ${guildId}${details ? `: ${details}` : ""}`);
						session.player.stop(true);
					}
				});

				session.currentTrack = candidate;
				session.player.play(createAudioResource(ffmpeg.stdout!, {
					inputType: StreamType.Raw,
					metadata: candidate,
				}));
				await notifySafely(session.notify, `**Now Playing:** ${candidate.author} — [${candidate.title}](${candidate.url})`);
				return;
			}
		} finally {
			session.starting = false;
			if (!session.stopped && this.sessions.get(guildId) === session && session.player.state.status === AudioPlayerStatus.Idle && this.queues.size(guildId) > 0) {
				void this.playNext(guildId);
			}
		}
	}

	pause(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		return session?.player.pause() ?? false;
	}

	resume(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		return session?.player.unpause() ?? false;
	}

	skip(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session) return false;
		if (session.player.state.status !== AudioPlayerStatus.Idle) {
			this.terminatePipeline(session);
			session.player.stop(true);
			return true;
		}
		if (session.starting) {
			session.skipRequested = true;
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
		this.terminatePipeline(session);
		session.player.stop(true);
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
		this.terminatePipeline(session);
		session.player.stop(true);
		return true;
	}

	currentTrack(guildId: string): QueuedTrack | undefined {
		return this.sessions.get(guildId)?.currentTrack;
	}

	disconnect(guildId: string): boolean {
		const session = this.sessions.get(guildId);
		if (!session) return false;
		session.stopped = true;
		this.terminatePipeline(session);
		session.player.stop(true);
		session.connection.destroy();
		this.sessions.delete(guildId);
		return true;
	}

	private terminatePipeline(session: GuildPlaybackSession): void {
		session.ytDlp?.stdout?.destroy();
		session.ffmpeg?.stdin?.destroy();
		session.ytDlp?.kill("SIGTERM");
		session.ffmpeg?.kill("SIGTERM");
		session.ytDlp = undefined;
		session.ffmpeg = undefined;
	}
}
