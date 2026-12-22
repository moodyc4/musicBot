import { config } from "dotenv";
import { performance } from "node:perf_hooks";
import {
	ActivityType,
	Client,
	Events,
	GatewayIntentBits,
	PermissionsBitField,
	ActionRowBuilder,
	StringSelectMenuBuilder,
	StringSelectMenuOptionBuilder,
	type GuildMember,
	type VoiceBasedChannel,
	type MessageCreateOptions,
} from "discord.js";
import { MediaRequestError, resolveSearchCandidates, resolveTracks } from "./media.js";
import { isDirectMediaRequest, parseSearchReply, SearchSessionManager, type SearchSession } from "./search.js";
import { GuildQueues } from "./queue.js";
import { countHumanMembers, PlaybackManager } from "./playback.js";
import { QueuePanelManager } from "./panel.js";
import { logger } from "./logger.js";
import { parsePrefixCommand, parseQueuePositions } from "./commands.js";

config({ path: ".env" });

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
const searchSessions = new SearchSessionManager({ timeoutMs: 30_000 });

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

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
	if (oldState.channelId === newState.channelId) return;
	const affectedChannelIds = new Set([oldState.channelId, newState.channelId]);
	for (const channelId of affectedChannelIds) {
		if (!channelId) continue;
		const channel = newState.guild.channels.cache.get(channelId);
		const getHumanMemberCount = () => channel?.isVoiceBased()
			? countHumanMembers(channel.members.values())
			: 0;
		playback.updateVoiceChannelOccupancy(newState.guild.id, channelId, getHumanMemberCount(), getHumanMemberCount);
	}
});

client.on(Events.MessageCreate, async (message) => {
	if (message.author.bot || !message.guildId) return;

	const activeSearch = searchSessions.get(message.guildId, message.channelId, message.author.id);
	if (activeSearch) {
		const normalized = message.content.trim().toLowerCase().replace(/\s+/g, " ");
		const reply = parseSearchReply(normalized, activeSearch.candidates.length);
		const recognizedAttempt = /^\d+$/.test(normalized) || normalized === "cancel" || normalized === "c";
		if (recognizedAttempt) {
			searchSessions.reset(activeSearch, (expired) => { void deleteSearchPrompt(expired, message.channelId); });
		}

		if (reply.kind === "cancel") {
			searchSessions.dispose(message.guildId, message.channelId, message.author.id);
			await deleteSearchPrompt(activeSearch, message.channelId);
			await message.reply({ content: "Search cancelled.", allowedMentions: { parse: [] } }).catch((error) => logger.error("Could not send search cancellation reply", error));
			return;
		}
		if (reply.kind === "selected") {
			const candidate = activeSearch.candidates[reply.index];
			if (!candidate) return;
			searchSessions.dispose(message.guildId, message.channelId, message.author.id);
			await deleteSearchPrompt(activeSearch, message.channelId);
			try {
				const voiceChannel = message.member?.voice.channel;
				if (!voiceChannel) {
					await message.reply({ content: "You need to be in a voice channel first.", allowedMentions: { parse: [] } });
					return;
				}
				const missingVoicePermissions = getMissingVoicePermissions(voiceChannel, message.guild?.members.me);
				if (missingVoicePermissions.length > 0) {
					await message.reply({ content: `I need **${missingVoicePermissions.join("** and **")}** permission${missingVoicePermissions.length === 1 ? "" : "s"} in **${voiceChannel.name}** to play audio.`, allowedMentions: { parse: [] } });
					return;
				}
				await playback.connect(message.guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, async (payload) => {
					await message.reply({ ...(typeof payload === "string" ? { content: payload } : payload), allowedMentions: { parse: [] } }).catch((error) => logger.error("Could not send search playback response", error));
				});
				const queueLength = queues.enqueue(message.guildId, [candidate]);
				playback.start(message.guildId);
				await message.reply({ content: `Added **${candidate.title}** — ${candidate.author} to this server’s queue (${queueLength} pending).`, allowedMentions: { parse: [] } });
				await panels.refresh(message.guildId, message.channel);
			} catch (error) {
				logger.error("Search candidate selection failed", error);
				await message.reply({ content: commandErrorMessage(error), allowedMentions: { parse: [] } }).catch((replyError) => logger.error("Could not send search selection error", replyError));
			}
			return;
		}
		if (/^\d+$/.test(normalized)) {
			await message.reply({ content: `Choose a number from 1 to ${activeSearch.candidates.length}, or reply \`cancel\`.`, allowedMentions: { parse: [] } }).catch((error) => logger.error("Could not send out-of-range search reply", error));
		}
		return;
	}

	const parsedCommand = parsePrefixCommand(message.content);
	if (!parsedCommand) return;
	const { command: normalizedCommand, argumentParts, request } = parsedCommand;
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
				"`'play <URL or search>` (`'p`, `'a`, `'add`) — play a URL or automatically choose the first search result",
				"`'search <query>` — choose a track from search results",
				"`'join` (`'j`) / `'leave` — connect or disconnect",
				"`'skip` (`'s`, `'sk`), `'pause`, `'resume`, `'stop` — playback controls",
				"`'queue` (`'q`) — open the interactive queue panel",
				"`'remove <positions/ranges>` (`'r`, `'rm`) — remove pending tracks (e.g. `1-3, 5`)",
			].join("\n"));
			return;
		case "play":
		case "p":
		case "a":
		case "add":
		case "search": {
			if (normalizedCommand === "search" && !request) {
				await notify("Usage: `'search <query>`.");
				return;
			}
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
				if (normalizedCommand === "search" && isDirectMediaRequest(request)) {
					await notify("`'search` accepts search text only. Use `'play <URL>` for direct media links.");
					return;
				}
				await notify("**Processing...**");
				if (normalizedCommand === "search" || !isDirectMediaRequest(request)) {
					const candidates = (await resolveSearchCandidates(request, 5)).filter((candidate) => candidate.url.trim().length > 0);
					if (candidates.length === 0) {
						await notify("No playable search results were found. Try a different query.");
						return;
					}
					if (normalizedCommand !== "search") {
						const candidate = candidates[0]!;
						const startupStartedAt = performance.now();
						await playback.connect(guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, notify);
						logger.info(`Voice connection became ready in ${Math.round(performance.now() - startupStartedAt)} ms.`);
						const queueLength = queues.enqueue(guildId, [candidate]);
						playback.start(guildId);
						await notify(`Added **${candidate.title}** — ${candidate.author} to this server’s queue (${queueLength} pending).`);
						await panels.refresh(guildId, message.channel);
						return;
					}

					const content = candidates.map((candidate, index) => `**${index + 1}.** ${candidate.author} — ${candidate.title}`).join("\n") + "\n\nReply with a number or `cancel`/`c`.";
					const options = candidates.map((candidate, index) =>
						new StringSelectMenuOptionBuilder()
							.setLabel(candidate.title.slice(0, 100))
							.setDescription(candidate.author.slice(0, 100))
							.setValue(String(index)),
					);
					const session = searchSessions.create(guildId, message.channelId, message.author.id, candidates, (expired) => {
						void deleteSearchPrompt(expired, message.channelId);
					});
					const menu = new StringSelectMenuBuilder()
						.setCustomId(`search:v1:${session.id}:select`)
						.setPlaceholder("Choose a track")
						.addOptions(options);
					let prompt;
					try {
						prompt = await message.reply({
							content,
							allowedMentions: { parse: [] },
							components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
						});
					} catch (error) {
						searchSessions.dispose(guildId, message.channelId, message.author.id);
						throw error;
					}
					searchSessions.setPromptMessage(session, prompt.id);
					return;
				}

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
			const parsedPositions = parseQueuePositions(argumentParts.join(" "), queues.size(guildId));
			if (!parsedPositions.positions) {
				await notify(parsedPositions.error);
				return;
			}
			const removed = queues.removeAtMany(guildId, parsedPositions.positions.map((position) => position - 1));
			if (!removed) {
				await notify("The queue changed before those tracks could be removed. Please try again.");
				return;
			}
			if (removed.length === 1) await notify(`Removed **${removed[0]!.title}** from the queue.`);
			else await notify(`Removed **${removed.length} tracks** from the queue.`);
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
		if (interaction.inGuild() && interaction.isStringSelectMenu() && interaction.customId.startsWith("search:v1:")) {
			const parts = interaction.customId.split(":");
			const sessionId = parts[2];
			const session = sessionId ? searchSessions.getById(sessionId) : undefined;
			if (!session
				|| interaction.guildId !== session.guildId
				|| interaction.channelId !== session.channelId
				|| interaction.user.id !== session.requesterId
				|| !session.promptMessageId
				|| interaction.message.id !== session.promptMessageId) {
				await interaction.reply({ content: "This search prompt is no longer active.", ephemeral: true });
				return;
			}

			const index = Number(interaction.values[0]);
			const candidate = Number.isInteger(index) ? session.candidates[index] : undefined;
			if (!candidate) {
				await interaction.reply({ content: "That search candidate is no longer available.", ephemeral: true });
				return;
			}

			await interaction.deferUpdate();
			searchSessions.dispose(session.guildId, session.channelId, session.requesterId);
			await deleteSearchPrompt(session, interaction.channelId);
			const member = interaction.member as GuildMember;
			const voiceChannel = member.voice.channel;
			if (!voiceChannel) {
				await interaction.followUp({ content: "You need to be in a voice channel first.", ephemeral: true });
				return;
			}
			const missingVoicePermissions = getMissingVoicePermissions(voiceChannel, interaction.guild?.members.me);
			if (missingVoicePermissions.length > 0) {
				await interaction.followUp({ content: `I need **${missingVoicePermissions.join("** and **")}** permission${missingVoicePermissions.length === 1 ? "" : "s"} in **${voiceChannel.name}** to play audio.`, ephemeral: true });
				return;
			}
			await playback.connect(session.guildId, voiceChannel.id, voiceChannel.guild.voiceAdapterCreator, async (payload) => {
				const content = typeof payload === "string" ? payload : "Playback status updated.";
				await interaction.followUp({ content, ephemeral: true }).catch((error) => logger.error("Could not send search menu playback response", error));
			});
			const queueLength = queues.enqueue(session.guildId, [candidate]);
			playback.start(session.guildId);
			await interaction.followUp({ content: `Added **${candidate.title}** — ${candidate.author} to this server’s queue (${queueLength} pending).`, ephemeral: true });
			await panels.refresh(session.guildId, interaction.channel ?? undefined);
			return;
		}
		await panels.handle(interaction);
	} catch (error) {
		logger.error("Queue panel or search interaction failed", error);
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

async function deleteSearchPrompt(session: SearchSession, channelId: string): Promise<void> {
	if (!session.promptMessageId) return;
	try {
		const channel = await client.channels.fetch(channelId);
		if (!channel?.isTextBased() || !("messages" in channel)) return;
		const prompt = await channel.messages.fetch(session.promptMessageId);
		await prompt.delete();
	} catch (error) {
		logger.warn(`Could not delete expired or completed search prompt in guild ${session.guildId}.`);
		logger.error("Search prompt delete failed", error);
	}
}