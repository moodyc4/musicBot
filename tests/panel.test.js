import assert from "node:assert/strict";
import test from "node:test";
import { QueuePanelManager } from "../dist/panel.js";
import { GuildQueues } from "../dist/queue.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const track = (title) => ({
	title,
	author: "Test artist",
	url: `https://example.com/${encodeURIComponent(title)}`,
});

function makePanel({ expirationMs = 100, refreshDebounceMs = 5, currentTrack } = {}) {
	const queues = new GuildQueues();
	const playbackListeners = new Set();
	const playback = {
		onChange(listener) {
			playbackListeners.add(listener);
			return () => playbackListeners.delete(listener);
		},
		currentTrack: () => currentTrack,
		isPaused: () => false,
		isPlaying: () => Boolean(currentTrack),
		pause: () => false,
		resume: () => false,
		skip: () => false,
		stop: () => false,
		removeCurrent: () => false,
	};
	const edits = [];
	let deleted = 0;
	let sentPayload;
	const message = {
		id: "panel-message",
		edit: async (payload) => edits.push(payload),
		delete: async () => { deleted += 1; },
	};
	const channel = {
		id: "text-channel",
		isTextBased: () => true,
		send: async (payload) => { sentPayload = payload; return message; },
		messages: { fetch: async () => message },
	};
	const client = { channels: { fetch: async () => channel } };
	const panel = new QueuePanelManager(queues, playback, client, { expirationMs, refreshDebounceMs });
	return { queues, playbackListeners, panel, channel, edits, getDeleted: () => deleted, getSentPayload: () => sentPayload };
}

test("queue changes coalesce into an automatic panel refresh", async () => {
	const { queues, panel, channel, edits } = makePanel();
	assert.equal(await panel.ensure("guild-a", channel), true);
	queues.enqueue("guild-a", [track("one")]);
	queues.enqueue("guild-a", [track("two")]);
	await wait(20);
	assert.equal(edits.length, 1);
	panel.dispose();
});

test("playback changes refresh the panel automatically", async () => {
	const { playbackListeners, panel, channel, edits } = makePanel();
	assert.equal(await panel.ensure("guild-a", channel), true);
	for (const listener of playbackListeners) listener("guild-a");
	await wait(20);
	assert.equal(edits.length, 1);
	panel.dispose();
});

test("queue activity extends expiry, then deletes the panel message", async () => {
	const { queues, panel, channel, getDeleted } = makePanel({ expirationMs: 50, refreshDebounceMs: 5 });
	assert.equal(await panel.ensure("guild-a", channel), true);
	await wait(30);
	queues.enqueue("guild-a", [track("one")]);
	await wait(30);
	assert.equal(getDeleted(), 0);
	await wait(40);
	assert.equal(getDeleted(), 1);
	panel.dispose();
});

test("selection remains marked in the paged menu without a redundant selected-track field", async () => {
	const currentTrack = { ...track("current"), queueId: "current-id" };
	const { queues, panel, channel, edits } = makePanel({ currentTrack });
	queues.enqueue("guild-a", Array.from({ length: 26 }, (_, index) => track(`track-${index + 1}`)));
	assert.equal(await panel.ensure("guild-a", channel), true);
	const visibleTrack = queues.list("guild-a")[0];
	await panel.handle({
		inGuild: () => true,
		isButton: () => false,
		isStringSelectMenu: () => true,
		customId: "queue:v1:select",
		guildId: "guild-a",
		channelId: channel.id,
		message: { id: "panel-message" },
		channel,
		values: [`pending:${visibleTrack.queueId}`],
		deferUpdate: async () => {},
	});
	const latest = edits.at(-1);
	const embed = latest.embeds[0].toJSON();
	const menu = latest.components[1].toJSON().components[0];
	assert.equal(menu.options.length, 11);
	assert.equal(menu.options.find((option) => option.value === `pending:${visibleTrack.queueId}`).default, true);
	assert.equal(embed.fields.some((field) => field.name === "Selected track"), false);
	panel.dispose();
});

test("Play next and Play last reorder the selected pending track and arrow controls render", async () => {
	const { queues, panel, channel, edits, getSentPayload } = makePanel();
	queues.enqueue("guild-a", [track("one"), track("two"), track("three")]);
	assert.equal(await panel.ensure("guild-a", channel), true);

	const initialRows = getSentPayload().components.map((row) => row.toJSON());
	assert.equal(initialRows.length, 4);
	assert.deepEqual(initialRows[2].components.map((button) => button.emoji?.name), ["⬆️", "⬇️", undefined, "⬅️", "➡️"]);
	assert.deepEqual(initialRows[3].components.map((button) => button.label), ["Play next", "Play last"]);

	const selected = queues.list("guild-a")[1];
	const interaction = async (customId, values) => panel.handle({
		inGuild: () => true,
		isButton: () => !values,
		isStringSelectMenu: () => Boolean(values),
		customId,
		guildId: "guild-a",
		channelId: channel.id,
		message: { id: "panel-message" },
		channel,
		...(values ? { values } : {}),
		deferUpdate: async () => {},
	});

	await interaction("queue:v1:select", [`pending:${selected.queueId}`]);
	await interaction("queue:v1:play-next");
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["two", "one", "three"]);
	let rows = edits.at(-1).components.map((row) => row.toJSON());
	assert.equal(rows[3].components[0].disabled, true);
	assert.equal(rows[3].components[1].disabled, false);

	await interaction("queue:v1:play-last");
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["one", "three", "two"]);
	rows = edits.at(-1).components.map((row) => row.toJSON());
	assert.equal(rows[3].components[0].disabled, false);
	assert.equal(rows[3].components[1].disabled, true);
	panel.dispose();
});

test("queue pages contain ten tracks and the next page starts at track eleven", async () => {
	const { queues, panel, channel, edits, getSentPayload } = makePanel();
	queues.enqueue("guild-a", Array.from({ length: 26 }, (_, index) => track(`track-${index + 1}`)));
	assert.equal(await panel.ensure("guild-a", channel), true);

	const initial = getSentPayload();
	const firstUpNext = initial.embeds[0].toJSON().fields.find((field) => field.name === "Up next").value;
	const firstMenu = initial.components[1].toJSON().components[0];
	assert.equal(firstMenu.options.length, 10);
	assert.match(firstUpNext, /track-1/);
	assert.match(firstUpNext, /track-10/);
	assert.doesNotMatch(firstUpNext, /track-11/);

	await panel.handle({
		inGuild: () => true,
		isButton: () => true,
		isStringSelectMenu: () => false,
		customId: "queue:v1:next",
		guildId: "guild-a",
		channelId: channel.id,
		message: { id: "panel-message" },
		channel,
		deferUpdate: async () => {},
	});

	const nextPage = edits.at(-1);
	const nextUpNext = nextPage.embeds[0].toJSON().fields.find((field) => field.name === "Up next").value;
	const nextMenu = nextPage.components[1].toJSON().components[0];
	assert.equal(nextMenu.options.length, 10);
	assert.match(nextUpNext, /track-11/);
	assert.match(nextUpNext, /track-20/);
	assert.doesNotMatch(nextUpNext, /track-21/);
	assert.equal(nextMenu.options[0].value, `pending:${queues.list("guild-a")[10].queueId}`);
	panel.dispose();
});

test("components from an obsolete panel message are rejected", async () => {
	const { panel, channel } = makePanel();
	assert.equal(await panel.ensure("guild-a", channel), true);
	let replied = false;
	await panel.handle({
		inGuild: () => true,
		isButton: () => true,
		isStringSelectMenu: () => false,
		customId: "queue:v1:clear",
		guildId: "guild-a",
		channelId: channel.id,
		message: { id: "old-panel-message" },
		reply: async () => { replied = true; },
	});
	assert.equal(replied, true);
	panel.dispose();
});