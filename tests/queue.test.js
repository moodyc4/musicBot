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

test("removeAt removes only valid zero-based positions", () => {
	const queues = new GuildQueues();
	queues.enqueue("guild-a", [track("one"), track("two"), track("three")]);

	assert.equal(queues.removeAt("guild-a", 1)?.title, "two");
	assert.deepEqual(queues.list("guild-a").map(({ title }) => title), ["one", "three"]);
	assert.equal(queues.removeAt("guild-a", -1), undefined);
	assert.equal(queues.removeAt("guild-a", 5), undefined);
	assert.equal(queues.removeAt("guild-a", 0.5), undefined);
});
