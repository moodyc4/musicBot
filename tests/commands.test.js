import assert from "node:assert/strict";
import test from "node:test";
import { parsePrefixCommand } from "../dist/commands.js";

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
});

test("prefix parser ignores messages without a prefix or command", () => {
	assert.equal(parsePrefixCommand("play Song"), undefined);
	assert.equal(parsePrefixCommand("'   "), undefined);
});