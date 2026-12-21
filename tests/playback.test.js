import assert from "node:assert/strict";
import test from "node:test";
import { buildNowPlayingPayload } from "../dist/playback.js";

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
