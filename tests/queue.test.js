import assert from "node:assert/strict";
import test from "node:test";
import { GuildQueues } from "../dist/queue.js";

const track = (title) => ({
	title,
	author: "Test artist",
	url: `https://example.com/${encodeURIComponent(title)}`,
});

test("queues preserve order and remain isolated by guild", () => {
	const queues = new GuildQueues();
	assert.equal(queues.enqueue("guild-a", [track("one"), track("two")]), 2);
	assert.equal(queues.size("guild-b"), 0);
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["one", "two"]);
	assert.equal(queues.dequeue("guild-a")?.title, "one");
	assert.equal(queues.dequeue("guild-a")?.title, "two");
	assert.equal(queues.size("guild-a"), 0);
});

test("enqueue preserves a non-enumerable search candidate URL", () => {
	const candidate = { id: "video-1", title: "Search result", author: "Test artist" };
	Object.defineProperty(candidate, "url", { value: "https://example.com/search-result", enumerable: false });
	const queues = new GuildQueues();

	queues.enqueue("guild-a", [candidate]);
	assert.equal(queues.list("guild-a")[0].url, "https://example.com/search-result");
});

test("removeAt removes only valid zero-based positions", () => {
	const queues = new GuildQueues();
	queues.enqueue("guild-a", [track("one"), track("two"), track("three")]);

	assert.equal(queues.removeAt("guild-a", 1)?.title, "two");
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["one", "three"]);
	assert.equal(queues.removeAt("guild-a", -1), undefined);
	assert.equal(queues.removeAt("guild-a", 5), undefined);
	assert.equal(queues.removeAt("guild-a", 0.5), undefined);
});

test("removeAtMany removes a validated set of indexes atomically", () => {
	const queues = new GuildQueues();
	const changes = [];
	queues.onChange((guildId) => changes.push(guildId));
	queues.enqueue("guild-a", [track("one"), track("two"), track("three"), track("four")]);
	changes.length = 0;

	assert.equal(queues.removeAtMany("guild-a", [0, 9]), undefined);
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["one", "two", "three", "four"]);
	assert.deepEqual(queues.removeAtMany("guild-a", [0, 2, 2]).map(({ title }) => title), ["three", "one"]);
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["two", "four"]);
	assert.deepEqual(changes, ["guild-a"]);
});

test("clear and shuffle only mutate pending guild queues", () => {
	const queues = new GuildQueues();
	queues.enqueue("guild-a", [track("one"), track("two"), track("three")]);
	queues.enqueue("guild-b", [track("other")]);

	assert.equal(queues.shuffle("guild-a"), 3);
	const shuffled = queues.list("guild-a").map(({ title }) => title).sort();
	assert.deepEqual(shuffled, ["one", "three", "two"]);
	assert.equal(queues.size("guild-b"), 1);
	assert.equal(queues.clear("guild-a"), 3);
	assert.equal(queues.size("guild-a"), 0);
	assert.equal(queues.clear("guild-a"), 0);
});

test("tracks have stable IDs for remove and move operations", () => {
	const queues = new GuildQueues();
	queues.enqueue("guild-a", [track("one"), track("two"), track("three")]);
	const [one, two, three] = queues.list("guild-a");

	assert.equal(queues.move("guild-a", three.queueId, 0)?.title, "three");
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["three", "one", "two"]);
	assert.equal(queues.removeById("guild-a", one.queueId)?.title, "one");
	assert.equal(queues.removeById("guild-a", "missing"), undefined);
	assert.equal(queues.move("guild-a", two.queueId, 99), undefined);
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["three", "two"]);
});

test("queue changes notify playback observers for pending-order updates", () => {
	const queues = new GuildQueues();
	const changedGuilds = [];
	const unsubscribe = queues.onChange((guildId) => changedGuilds.push(guildId));
	queues.enqueue("guild-a", [track("one"), track("two")]);
	const [one, two] = queues.list("guild-a");
	queues.move("guild-a", two.queueId, 0);
	queues.removeById("guild-a", one.queueId);
	queues.clear("guild-a");
	unsubscribe();
	queues.enqueue("guild-b", [track("other")]);

	assert.deepEqual(changedGuilds, ["guild-a", "guild-a", "guild-a", "guild-a"]);
});
