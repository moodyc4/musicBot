import assert from "node:assert/strict";
import test from "node:test";
import { isDirectMediaRequest, parseSearchReply, SearchSessionManager } from "../dist/search.js";

const tracks = [
	{ title: "One", author: "Artist", url: "https://example.com/1" },
	{ title: "Two", author: "Artist", url: "https://example.com/2" },
	{ title: "Three", author: "Artist", url: "https://example.com/3" },
];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("parses valid numeric and cancellation replies", () => {
	assert.deepEqual(parseSearchReply(" 2 ", 3), { kind: "selected", index: 1 });
	assert.deepEqual(parseSearchReply("cancel", 3), { kind: "cancel" });
	assert.deepEqual(parseSearchReply(" C ", 3), { kind: "cancel" });
	assert.deepEqual(parseSearchReply("4", 3), { kind: "invalid" });
	assert.deepEqual(parseSearchReply("hello", 3), { kind: "invalid" });
});

test("distinguishes direct media URLs from plain searches", () => {
	assert.equal(isDirectMediaRequest("https://youtube.com/watch?v=one"), true);
	assert.equal(isDirectMediaRequest("http://example.com/list"), true);
	assert.equal(isDirectMediaRequest("a great song"), false);
});

test("scopes sessions by guild, channel, and requester", () => {
	const manager = new SearchSessionManager({ timeoutMs: 1000 });
	const first = manager.create("guild-a", "channel-a", "user-a", tracks, () => {});
	assert.equal(manager.get("guild-a", "channel-a", "user-a"), first);
	assert.equal(manager.get("guild-b", "channel-a", "user-a"), undefined);
	assert.equal(manager.get("guild-a", "channel-b", "user-a"), undefined);
	assert.equal(manager.get("guild-a", "channel-a", "user-b"), undefined);
	assert.equal(manager.getById(first.id), first);
	manager.disposeAll();
});

test("replacing a prompt disposes the previous session", () => {
	const manager = new SearchSessionManager({ timeoutMs: 1000 });
	const oldSession = manager.create("guild-a", "channel-a", "user-a", tracks, () => {});
	const newSession = manager.create("guild-a", "channel-a", "user-a", tracks, () => {});
	assert.notEqual(oldSession.id, newSession.id);
	assert.equal(manager.getById(oldSession.id), undefined);
	assert.equal(manager.getById(newSession.id), newSession);
	manager.disposeAll();
});

test("session expires after configured inactivity", async () => {
	const manager = new SearchSessionManager({ timeoutMs: 20 });
	let expired;
	const session = manager.create("guild-a", "channel-a", "user-a", tracks, (value) => { expired = value; });
	await wait(35);
	assert.equal(expired, session);
	assert.equal(manager.get("guild-a", "channel-a", "user-a"), undefined);
	manager.disposeAll();
});

test("reset postpones inactivity and dispose clears stale sessions", async () => {
	const manager = new SearchSessionManager({ timeoutMs: 25 });
	let expired;
	const session = manager.create("guild-a", "channel-a", "user-a", tracks, (value) => { expired = value; });
	await wait(15);
	manager.reset(session, (value) => { expired = value; });
	await wait(15);
	assert.equal(expired, undefined);
	assert.equal(manager.get("guild-a", "channel-a", "user-a"), session);
	manager.dispose("guild-a", "channel-a", "user-a");
	await wait(30);
	assert.equal(expired, undefined);
});
