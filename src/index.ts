import { config } from "dotenv";
import { performance } from "node:perf_hooks";
import {
	ActivityType,
	Client,
	Events,
	GatewayIntentBits,
	PermissionsBitField,
	type GuildMember,
	type VoiceBasedChannel,
	type MessageCreateOptions,
} from "discord.js";
import { MediaRequestError, resolveTracks } from "./media.js";
import { GuildQueues } from "./queue.js";
import { PlaybackManager } from "./playback.js";
import { QueuePanelManager } from "./panel.js";
import { logger } from "./logger.js";

config({ path: [".env", "secret.env"] });

const token = process.env.DISCORD_TOKEN;

if (!token) {
	throw new Error("DISCORD_TOKEN is missing. Set it in your environment or .env file.");
}

const client = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildVoiceStates,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.MessageContent,
	],
});
const queues = new GuildQueues();
const playback = new PlaybackManager(queues);
const panels = new QueuePanelManager(queues, playback, client);

function commandErrorMessage(error: unknown): string {
	if (error instanceof MediaRequestError) return error.message;
	if (error instanceof Error && error.message.startsWith("I couldn’t connect to that voice channel.")) {
		return error.message;
	}
	return "The command failed unexpectedly. Please try again; the details were logged.";
}

function getMissingVoicePermissions(channel: VoiceBasedChannel, botMember: GuildMember | null | undefined): string[] {
	if (!botMember) return ["View Channel", "Connect", "Speak"];
	const permissions = channel.permissionsFor(botMember);
	const requiredPermissions: [bigint, string][] = [
		[PermissionsBitField.Flags.ViewChannel, "View Channel"],
		[PermissionsBitField.Flags.Connect, "Connect"],
		[PermissionsBitField.Flags.Speak, "Speak"],
	];
	return requiredPermissions.filter(([permission]) => !permissions?.has(permission)).map(([, label]) => label);
}

client.once(Events.ClientReady, (readyClient) => {
	readyClient.user.setPresence({
		activities: [{ name: "Project Zomboid", type: ActivityType.Playing }],
		status: "online",
	});
	console.log("Music Bot Online.");
});

client.on(Events.Error, (error) => {
	logger.error("Discord client error", error);
});

client.on(Events.MessageCreate, async (message) => {
	if (message.author.bot || !message.guildId || !message.content.startsWith("'")) return;

	const [command, ...argumentParts] = message.content.slice(1).trim().split(/\s+/);
	if (!command) return;
	const normalizedCommand = command.toLowerCase();
	const request = argumentParts.join(" ");
	const notify = async (payload: string | MessageCreateOptions): Promise<void> => {
		try {
			await message.reply(typeof payload === "string"
				? { content: payload, allowedMentions: { parse: [] } }
				: { ...payload, allowedMentions: { parse: [] } });
		} catch (error) {
			logger.error("Could not send a command response", error);
		}
	};
	const voiceChannel = message.member?.voice.channel;
	const guildId = message.guildId;
	const botMember = message.guild?.members.me;
	if (botMember) {
		const sendPermission = message.channel.isThread()
			? PermissionsBitField.Flags.SendMessagesInThreads
			: PermissionsBitField.Flags.SendMessages;
		const textPermissions = botMember.permissionsIn(message.channelId);
		const requiredTextPermissions = [
			PermissionsBitField.Flags.ViewChannel,
			sendPermission,
			PermissionsBitField.Flags.EmbedLinks,
		];
		if (!textPermissions?.has(requiredTextPermissions)) {
			const missing = requiredTextPermissions.filter((permission) => !textPermissions?.has(permission));
			const missingLabels = missing.map((permission) => {
				if (permission === PermissionsBitField.Flags.ViewChannel) return "View Channel";
				if (permission === sendPermission) return message.channel.isThread() ? "Send Messages in Threads" : "Send Messages";
				return "Embed Links";
			});
			logger.warn(`Cannot respond to '${normalizedCommand}' in channel ${message.channelId}: missing ${missingLabels.join(" and ")}.`);
			return;
		}
	}

	try {
		switch (normalizedCommand) {
		case "help":
			await notify([
				"**Music bot commands** (prefix: `'`)",
				"`'play <URL or search>` (`'p`, `'a`, `'add`) — queue and play tracks",
				"`'join` (`'j`) / `'leave` — connect or disconnect",
				"`'skip` (`'s`, `'sk`), `'pause`, `'resume`, `'stop` — playback controls",
				"`'queue` (`'q`) — open the interactive queue panel",
				"`'remove <number>` (`'r`, `'rm`) — remove a pending track",
			].join("\n"));
			return;
		case "play":
		case "p":
		case "a":
		case "add": {
			if (!voiceChannel) {
				await notify("You need to be in a voice channel first.");
				return;
			}
			const missingVoicePermissions = getMissingVoicePermissions(voiceChannel, botMember);
			if (missingVoicePermissions.length > 0) {
				await notify(`I need **${missingVoicePermissions.join("** and **")}** permission${missingVoicePermissions.length === 1 ? "" : "s"} in **${voiceChannel.name}** to play audio.`);
				return;
			}
			if (request) {
				await notify("**Processing...**");
				const startupStartedAt = performance.now();
				const [tracks] = await Promise.all([
					resolveTracks(request).then((resolvedTracks) => {
						logger.info(`Media lookup completed in ${Math.round(performance.now() - startupStartedAt)} ms.`);
						return resolvedTracks;
					}),
					playback.connect(guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, notify).then(() => {
						logger.info(`Voice connection became ready in ${Math.round(performance.now() - startupStartedAt)} ms.`);
					}),
				]);
				const queueLength = queues.enqueue(guildId, tracks);
				const preview = tracks.slice(0, 3).map(({ title, author }) => `• ${title} — ${author}`).join("\n");
				const additionalCount = tracks.length - 3;
				const suffix = additionalCount > 0 ? `\n…and ${additionalCount} more.` : "";
				await notify(`Added ${tracks.length} track${tracks.length === 1 ? "" : "s"} to this server’s queue (${queueLength} pending).\n${preview}${suffix}`);
				await panels.refresh(guildId, message.channel);
			} else if (queues.size(guildId) === 0) {
				await notify("The queue is empty.");
				return;
			} else {
				await playback.connect(guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, notify);
			}
			playback.start(guildId);
			await panels.refresh(guildId, message.channel);
			return;
		}
		case "join":
		case "j": {
			if (!voiceChannel) {
				await notify("You need to be in a voice channel first.");
				return;
			}
			const missingVoicePermissions = getMissingVoicePermissions(voiceChannel, botMember);
			if (missingVoicePermissions.length > 0) {
				await notify(`I need **${missingVoicePermissions.join("** and **")}** permission${missingVoicePermissions.length === 1 ? "" : "s"} in **${voiceChannel.name}** to join.`);
				return;
			}
			await playback.connect(guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, notify);
			await notify(`Joined **${voiceChannel.name}**.`);
			return;
		}
		case "leave":
			if (playback.disconnect(guildId)) {
				await notify("Left the voice channel.");
				await panels.refresh(guildId, message.channel);
			} else await notify("I’m not connected to a voice channel.");
			return;
		case "skip":
		case "s":
		case "sk":
			if (playback.skip(guildId)) {
				await notify("*Skipped.*");
				await panels.refresh(guildId, message.channel);
			} else await notify("There is no track to skip.");
			return;
		case "pause":
			if (playback.pause(guildId)) {
				await notify("*Paused.*");
				await panels.refresh(guildId, message.channel);
			} else await notify("There is nothing playing to pause.");
			return;
		case "resume":
			if (playback.resume(guildId)) {
				await notify("*Resumed.*");
				await panels.refresh(guildId, message.channel);
			} else await notify("Nothing is paused.");
			return;
		case "stop":
			if (playback.stop(guildId)) {
				await notify("*Stopped playback.* The queued tracks are kept.");
				await panels.refresh(guildId, message.channel);
			} else await notify("Nothing is playing.");
			return;
		case "queue":
		case "q": {
			const created = await panels.ensure(guildId, message.channel);
			if (!created) await notify("I can’t open the queue panel here. I need **View Channel**, **Send Messages**, and **Embed Links** in this channel.");
			return;
		}
		case "remove":
		case "r":
		case "rm": {
			const position = Number(argumentParts[0]);
			if (!Number.isInteger(position) || position < 1) {
				await notify("Specify a pending queue position, such as `'remove 2`.");
				return;
			}
			const removed = queues.removeAt(guildId, position - 1);
			if (removed) await notify(`Removed **${removed.title}** from the queue.`);
			else await notify("That queue position does not exist.");
			await panels.refresh(guildId, message.channel);
			return;
		}
		default:
			return;
		}
	} catch (error) {
		logger.error(`Command '${normalizedCommand}' failed`, error);
		await notify(commandErrorMessage(error));
	}
});

client.on(Events.InteractionCreate, async (interaction) => {
	try {
		await panels.handle(interaction);
	} catch (error) {
		logger.error("Queue panel interaction failed", error);
	}
});

client.login(token).catch((error: unknown) => {
	logger.error("Failed to log in to Discord", error);
	client.destroy();
	void logger.flush().finally(() => {
		process.exitCode = 1;
	});
});

process.on("unhandledRejection", (reason: unknown) => {
	logger.error("Unhandled promise rejection", reason);
});

process.on("uncaughtException", (error: Error) => {
	const errno = error as NodeJS.ErrnoException;
	if (errno.code === "EPIPE") {
		logger.warn("Ignored an expected broken media pipeline (EPIPE).");
		return;
	}
	logger.error("Uncaught exception; shutting down", error);
	client.destroy();
	void logger.flush().finally(() => process.exit(1));
});