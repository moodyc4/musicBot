import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	StringSelectMenuBuilder,
	StringSelectMenuOptionBuilder,
	type ButtonInteraction,
	type Interaction,
	type StringSelectMenuInteraction,
	type TextBasedChannel,
	type Client,
} from "discord.js";
import type { GuildQueues } from "./queue.js";
import type { PlaybackManager } from "./playback.js";
import { logger } from "./logger.js";

interface PanelRegistration {
	channelId: string;
	messageId: string;
}

interface QueuePanelOptions {
	expirationMs?: number;
	refreshDebounceMs?: number;
}

interface SelectedItem {
	kind: "current" | "pending";
	queueId: string;
}

export class QueuePanelManager {
	private readonly panels = new Map<string, PanelRegistration>();
	private readonly pages = new Map<string, number>();
	private readonly selections = new Map<string, SelectedItem>();
	private readonly expirationTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly expirationMs: number;
	private readonly refreshDebounceMs: number;
	private readonly unsubscribeQueue: () => void;
	private readonly unsubscribePlayback: () => void;

	constructor(
		private readonly queues: GuildQueues,
		private readonly playback: PlaybackManager,
		private readonly client: Client,
		options: QueuePanelOptions = {},
	) {
		this.expirationMs = options.expirationMs ?? 15 * 60 * 1000;
		this.refreshDebounceMs = options.refreshDebounceMs ?? 150;
		this.unsubscribeQueue = queues.onChange((guildId) => this.scheduleRefresh(guildId));
		this.unsubscribePlayback = playback.onChange((guildId) => this.scheduleRefresh(guildId));
	}

	dispose(): void {
		this.unsubscribeQueue();
		this.unsubscribePlayback();
		for (const timer of this.expirationTimers.values()) clearTimeout(timer);
		for (const timer of this.refreshTimers.values()) clearTimeout(timer);
		this.expirationTimers.clear();
		this.refreshTimers.clear();
	}

	private scheduleRefresh(guildId: string): void {
		if (!this.panels.has(guildId)) return;
		this.resetExpiration(guildId);
		const previous = this.refreshTimers.get(guildId);
		if (previous) clearTimeout(previous);
		const timer = setTimeout(() => {
			this.refreshTimers.delete(guildId);
			void this.refresh(guildId);
		}, this.refreshDebounceMs);
		timer.unref?.();
		this.refreshTimers.set(guildId, timer);
	}

	private resetExpiration(guildId: string): void {
		const previous = this.expirationTimers.get(guildId);
		if (previous) clearTimeout(previous);
		const registration = this.panels.get(guildId);
		if (!registration) return;
		const timer = setTimeout(() => void this.expire(guildId, registration), this.expirationMs);
		timer.unref?.();
		this.expirationTimers.set(guildId, timer);
	}

	private async expire(guildId: string, registration: PanelRegistration): Promise<void> {
		if (this.panels.get(guildId) !== registration) return;
		this.clearPanelState(guildId);
		const channel = await this.fetchChannel(guildId, registration.channelId);
		if (!channel) return;
		try {
			const message = await channel.messages.fetch(registration.messageId);
			await message.delete();
		} catch (error) {
			logger.warn(`Could not delete expired queue panel in guild ${guildId}.`);
			logger.error("Queue panel expiry delete failed", error);
		}
	}

	private clearPanelState(guildId: string): void {
		this.panels.delete(guildId);
		const expirationTimer = this.expirationTimers.get(guildId);
		if (expirationTimer) clearTimeout(expirationTimer);
		this.expirationTimers.delete(guildId);
		const refreshTimer = this.refreshTimers.get(guildId);
		if (refreshTimer) clearTimeout(refreshTimer);
		this.refreshTimers.delete(guildId);
		this.pages.delete(guildId);
		this.selections.delete(guildId);
	}

	async ensure(guildId: string, channel: TextBasedChannel): Promise<boolean> {
		const existing = this.panels.get(guildId);
		if (existing) {
			const channelMatches = existing.channelId === channel.id;
			if (channelMatches) {
				if (await this.refresh(guildId, channel)) return true;
			}
		}

		const payload = this.buildPayload(guildId);
		if (!("send" in channel)) return false;
		try {
			const message = await channel.send(payload);
			this.clearPanelState(guildId);
			this.panels.set(guildId, { channelId: channel.id, messageId: message.id });
			this.resetExpiration(guildId);
			return true;
		} catch (error) {
			logger.warn(`Could not create queue panel in guild ${guildId}: missing channel permissions or an unavailable message target.`);
			logger.error("Queue panel send failed", error);
			return false;
		}
	}

	async refresh(guildId: string, channelHint?: TextBasedChannel): Promise<boolean> {
		const scheduledRefresh = this.refreshTimers.get(guildId);
		if (scheduledRefresh) clearTimeout(scheduledRefresh);
		this.refreshTimers.delete(guildId);
		const registration = this.panels.get(guildId);
		if (!registration) return false;
		const channel = channelHint ?? await this.fetchChannel(guildId, registration.channelId);
		if (!channel) return false;
		try {
			const message = await channel.messages.fetch(registration.messageId);
			await message.edit(this.buildPayload(guildId));
			return true;
		} catch {
			this.clearPanelState(guildId);
			return false;
		}
	}

	async handle(interaction: Interaction): Promise<boolean> {
		if (!interaction.inGuild() || (!interaction.isButton() && !interaction.isStringSelectMenu())) return false;
		if (!interaction.customId.startsWith("queue:v1:")) return false;
		const guildId = interaction.guildId;
		const registration = this.panels.get(guildId);
		if (!registration || interaction.channelId !== registration.channelId || interaction.message.id !== registration.messageId) {
			await interaction.reply({ content: "This queue panel is no longer active.", ephemeral: true });
			return true;
		}

		await interaction.deferUpdate();
		const action = interaction.customId.slice("queue:v1:".length);

		if (interaction.isStringSelectMenu()) {
			await this.handleSelection(guildId, interaction);
			await this.refresh(guildId, interaction.channel ?? undefined);
			return true;
		}
		await this.handleButton(guildId, interaction, action);
		await this.refresh(guildId, interaction.channel ?? undefined);
		return true;
	}

	private async fetchChannel(guildId: string, channelId: string): Promise<TextBasedChannel | undefined> {
		void guildId;
		try {
			const channel = await this.client.channels.fetch(channelId);
			return channel?.isTextBased() ? channel as TextBasedChannel : undefined;
		} catch {
			return undefined;
		}
	}

	private async handleSelection(guildId: string, interaction: StringSelectMenuInteraction): Promise<void> {
		const value = interaction.values[0];
		if (!value) return;
		const [kind, queueId] = value.split(":", 2);
		if ((kind === "current" || kind === "pending") && queueId) {
			this.selections.set(guildId, { kind, queueId });
		}
	}

	private async handleButton(guildId: string, interaction: ButtonInteraction, action: string): Promise<void> {
		switch (action) {
		case "pause":
			this.playback.pause(guildId);
			break;
		case "resume":
			this.playback.resume(guildId);
			break;
		case "skip":
			this.playback.skip(guildId);
			break;
		case "stop":
			this.playback.stop(guildId);
			break;
		case "clear":
			this.queues.clear(guildId);
			break;
		case "shuffle":
			this.queues.shuffle(guildId);
			break;
		case "prev":
			this.pages.set(guildId, Math.max(0, (this.pages.get(guildId) ?? 0) - 1));
			break;
		case "next":
			this.pages.set(guildId, (this.pages.get(guildId) ?? 0) + 1);
			break;
		case "remove": {
			const selected = this.selections.get(guildId);
			if (!selected) break;
			if (selected.kind === "current") this.playback.removeCurrent(guildId, selected.queueId);
			else this.queues.removeById(guildId, selected.queueId);
			this.selections.delete(guildId);
			break;
		}
		case "move-up":
		case "move-down":
		case "play-next":
		case "play-last": {
			const selected = this.selections.get(guildId);
			if (!selected || selected.kind !== "pending") break;
			const pending = this.queues.list(guildId);
			const index = pending.findIndex((track) => track.queueId === selected.queueId);
			if (index < 0) break;
			const destination = action === "play-next" ? 0
				: action === "play-last" ? pending.length - 1
					: action === "move-up" ? index - 1 : index + 1;
			if (destination !== index) this.queues.move(guildId, selected.queueId, destination);
			break;
		}
		}
		void interaction;
	}

	private buildPayload(guildId: string): {
		embeds: EmbedBuilder[];
		components: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[];
	} {
		const current = this.playback.currentTrack(guildId);
		const pending = this.queues.list(guildId);
		const selected = this.selections.get(guildId);
		const selectedIsCurrent = selected?.kind === "current" && current?.queueId === selected.queueId;
		const selectedIndex = selected?.kind === "pending" ? pending.findIndex((track) => track.queueId === selected.queueId) : -1;
		if (selected && !selectedIsCurrent && selectedIndex < 0) this.selections.delete(guildId);
		const pageSize = 10;
		const totalPages = Math.max(1, Math.ceil(pending.length / pageSize));
		const page = Math.min(this.pages.get(guildId) ?? 0, totalPages - 1);
		this.pages.set(guildId, page);
		const start = page * pageSize;
		const visible = pending.slice(start, start + pageSize);

		const embed = new EmbedBuilder()
			.setTitle("Music Queue")
			.setColor(this.playback.isPaused(guildId) ? 0xF1C40F : 0x5865F2)
			.setFooter({ text: `${pending.length} pending track${pending.length === 1 ? "" : "s"} • Page ${page + 1}/${totalPages}` });

		if (current) {
			embed.addFields({ name: this.playback.isPaused(guildId) ? "Paused" : "Now playing", value: `${current.author} — [${current.title}](${current.url})`.slice(0, 1024) });
		} else {
			embed.addFields({ name: "Now playing", value: "Nothing is playing." });
		}

		if (visible.length > 0) {
			embed.addFields({
				name: "Up next",
				value: visible.map((track, offset) => `${start + offset + 1}. ${track.author} — [${track.title}](${track.url})`).join("\n").slice(0, 1024),
			});
		} else {
			embed.addFields({ name: "Up next", value: "The queue is empty." });
		}
		const paused = this.playback.isPaused(guildId);
		const transport = new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId("queue:v1:" + (paused ? "resume" : "pause")).setLabel(paused ? "Resume" : "Pause").setStyle(ButtonStyle.Primary).setDisabled(!this.playback.isPlaying(guildId) && !paused),
			new ButtonBuilder().setCustomId("queue:v1:skip").setLabel("Skip").setStyle(ButtonStyle.Secondary).setDisabled(!current),
			new ButtonBuilder().setCustomId("queue:v1:stop").setLabel("Stop").setStyle(ButtonStyle.Danger),
			new ButtonBuilder().setCustomId("queue:v1:clear").setLabel("Clear").setStyle(ButtonStyle.Danger).setDisabled(pending.length === 0),
			new ButtonBuilder().setCustomId("queue:v1:shuffle").setLabel("Shuffle").setStyle(ButtonStyle.Secondary).setDisabled(pending.length < 2),
		);

		const options: StringSelectMenuOptionBuilder[] = [];
		if (current) {
			const option = new StringSelectMenuOptionBuilder().setLabel(`Current: ${current.title}`.slice(0, 100)).setValue(`current:${current.queueId}`);
			if (selected?.kind === "current" && selected.queueId === current.queueId) option.setDefault(true);
			options.push(option);
		}
		for (const track of visible) {
			const option = new StringSelectMenuOptionBuilder().setLabel(track.title.slice(0, 100)).setDescription(track.author.slice(0, 100)).setValue(`pending:${track.queueId}`);
			if (selected?.kind === "pending" && selected.queueId === track.queueId) option.setDefault(true);
			options.push(option);
		}

		const rows: ActionRowBuilder<ButtonBuilder | StringSelectMenuBuilder>[] = [transport];
		if (options.length > 0) {
			const removeMenu = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
				new StringSelectMenuBuilder().setCustomId("queue:v1:select").setPlaceholder("Select a track to manage").addOptions(options),
			);
			rows.push(removeMenu);
		}

		const actions = new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId("queue:v1:move-up").setEmoji("⬆️").setStyle(ButtonStyle.Secondary).setDisabled(selectedIndex <= 0),
			new ButtonBuilder().setCustomId("queue:v1:move-down").setEmoji("⬇️").setStyle(ButtonStyle.Secondary).setDisabled(selectedIndex < 0 || selectedIndex >= pending.length - 1),
			new ButtonBuilder().setCustomId("queue:v1:remove").setLabel("Remove selected").setStyle(ButtonStyle.Danger).setDisabled(!selectedIsCurrent && selectedIndex < 0),
			new ButtonBuilder().setCustomId("queue:v1:prev").setEmoji("⬅️").setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
			new ButtonBuilder().setCustomId("queue:v1:next").setEmoji("➡️").setStyle(ButtonStyle.Secondary).setDisabled(page >= totalPages - 1),
		);
		rows.push(actions);

		const priorities = new ActionRowBuilder<ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId("queue:v1:play-next").setLabel("Play next").setStyle(ButtonStyle.Primary).setDisabled(selectedIndex <= 0),
			new ButtonBuilder().setCustomId("queue:v1:play-last").setLabel("Play last").setStyle(ButtonStyle.Primary).setDisabled(selectedIndex < 0 || selectedIndex >= pending.length - 1),
		);
		rows.push(priorities);

		return { embeds: [embed], components: rows };
	}
}
