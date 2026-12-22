import assert from "node:assert/strict";
import test from "node:test";
import { parsePrefixCommand, parseQueuePositions } from "../dist/commands.js";

test("prefix command names are case-insensitive while arguments retain case", () => {
	assert.deepEqual(parsePrefixCommand("'PLAY MiXeD Search"), {
		command: "play",
		argumentParts: ["MiXeD", "Search"],
		request: "MiXeD Search",
	});
	assert.deepEqual(parsePrefixCommand("'RM 2"), {
		command: "rm",
		argumentParts: ["2"],
		request: "2",
	});
	assert.deepEqual(parsePrefixCommand("'SEARCH Pink Floyd"), {
		command: "search",
		argumentParts: ["Pink", "Floyd"],
		request: "Pink Floyd",
	});
});

test("prefix parser ignores messages without a prefix or command", () => {
	assert.equal(parsePrefixCommand("play Song"), undefined);
	assert.equal(parsePrefixCommand("'   "), undefined);
});

test("queue positions parse singles, inclusive ranges, and compound separators", () => {
	assert.deepEqual(parseQueuePositions("1-3, 5 7-8", 10), { positions: [1, 2, 3, 5, 7, 8] });
	assert.deepEqual(parseQueuePositions("4-4", 10), { positions: [4] });
	assert.deepEqual(parseQueuePositions("1-3, 3 2", 10), { positions: [1, 2, 3] });
});

test("queue position parsing rejects malformed, descending, non-positive, and out-of-bounds input", () => {
	for (const input of ["", ",1", "1,", "1,,2", "2-1", "0", "-1", "one", "1-11"]) {
		assert.ok(parseQueuePositions(input, 10).error, `expected ${input} to be rejected`);
	}
});