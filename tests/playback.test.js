import assert from "node:assert/strict";
import test from "node:test";
import { AutoLeaveController, buildNowPlayingPayload, countHumanMembers, ytDlpPlaybackErrorMessage } from "../dist/playback.js";

function wait(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function serializedEmbed(track) {
	const payload = buildNowPlayingPayload(track);
	assert.equal(payload.embeds?.length, 1);
	assert.deepEqual(payload.allowedMentions, { parse: [] });
	assert.equal("content" in payload, false);
	return payload.embeds[0].toJSON();
}

test("Now Playing payload is a compact linked embed", () => {
	const embed = serializedEmbed({
		title: "  Test Track  ",
		author: "  Test Artist  ",
		url: "https://example.com/watch?v=1",
	});

	assert.equal(embed.author.name, "Now Playing");
	assert.equal(embed.title, "Test Track");
	assert.equal(embed.description, "Test Artist");
	assert.equal(embed.url, "https://example.com/watch?v=1");
	assert.equal(embed.thumbnail, undefined);
	assert.equal(embed.image, undefined);
});

test("Now Playing payload uses fallbacks and omits missing or invalid links", () => {
	const missing = serializedEmbed({ title: "  ", author: null, url: "" });
	assert.equal(missing.title, "Unknown track");
	assert.equal(missing.description, "Unknown artist");
	assert.equal(missing.url, undefined);

	const invalid = serializedEmbed({ title: "Track", author: "Artist", url: "not a url" });
	assert.equal(invalid.title, "Track");
	assert.equal(invalid.description, "Artist");
	assert.equal(invalid.url, undefined);
});

test("auto-leave ignores bots and disconnects when no humans remain", async () => {
	let disconnects = 0;
	const members = [{ user: { bot: true } }];
	const controller = new AutoLeaveController(() => true, () => disconnects++, 10);
	const getHumanMemberCount = () => countHumanMembers(members);

	assert.equal(getHumanMemberCount(), 0);
	controller.update("guild", "voice", getHumanMemberCount(), getHumanMemberCount);
	await wait(30);
	assert.equal(disconnects, 1);
});

test("auto-leave is canceled when a human returns during the grace period", async () => {
	let disconnects = 0;
	const controller = new AutoLeaveController(() => true, () => disconnects++, 15);
	controller.update("guild", "voice", 0);
	controller.update("guild", "voice", 1);
	await wait(35);
	assert.equal(disconnects, 0);
});

test("auto-leave rechecks occupancy when the grace period expires", async () => {
	let disconnects = 0;
	let humanMemberCount = 0;
	const controller = new AutoLeaveController(() => true, () => disconnects++, 10);
	controller.update("guild", "voice", 0, () => humanMemberCount);
	humanMemberCount = 1;
	await wait(30);
	assert.equal(disconnects, 0);
});

test("stale auto-leave timers do not disconnect a replaced session", async () => {
	let disconnects = 0;
	let activeChannelId = "new-voice";
	const controller = new AutoLeaveController(
		(_guildId, channelId) => activeChannelId === channelId,
		() => disconnects++,
		10,
	);
	controller.update("guild", "old-voice", 0);
	await wait(30);
	assert.equal(disconnects, 0);
});

test("playback yt-dlp notifications describe access failures safely", () => {
	const age = ytDlpPlaybackErrorMessage("Sign in to confirm your age https://example.com/secret");
	assert.match(age, /age-restricted/);
	assert.doesNotMatch(age, /https?:\/\//);

	const bot = ytDlpPlaybackErrorMessage("Sign in to confirm you're not a bot");
	assert.match(bot, /automated client/);

	assert.equal(
		ytDlpPlaybackErrorMessage("unexpected extractor error"),
		"Playback failed; I’ll try the next queued track.",
	);
});
