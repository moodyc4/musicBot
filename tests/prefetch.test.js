import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { BoundedPrefetchBuffer } from "../dist/prefetch.js";

const immediate = () => new Promise((resolve) => setImmediate(resolve));

test("prefetch buffer keeps its warm prefix capped and then streams all bytes", async () => {
	const source = new PassThrough();
	const buffer = new BoundedPrefetchBuffer(source, 128);
	const payload = Buffer.alloc(512, 0x41);
	source.end(payload);
	await immediate();

	assert.ok(buffer.bufferedBytes > 0);
	assert.ok(buffer.bufferedBytes <= 128);
	const chunks = [];
	for await (const chunk of buffer.toReadable()) chunks.push(chunk);
	assert.deepEqual(Buffer.concat(chunks), payload);
	assert.equal(buffer.bufferedBytes, 0);
});

test("cancel releases buffered data and destroys its source", () => {
	const source = new PassThrough();
	const buffer = new BoundedPrefetchBuffer(source, 32);
	source.write(Buffer.alloc(64));
	buffer.cancel();

	assert.equal(buffer.bufferedBytes, 0);
	assert.equal(source.destroyed, true);
});

test("prefetch buffer forwards upstream failures after buffered audio", async () => {
	const source = new PassThrough();
	const buffer = new BoundedPrefetchBuffer(source, 64);
	source.write(Buffer.alloc(16, 0x42));
	await immediate();
	source.destroy(new Error("source failed"));
	await immediate();

	const readable = buffer.toReadable();
	const chunks = [];
	await assert.rejects(async () => {
		for await (const chunk of readable) chunks.push(chunk);
	}, /source failed/);
	assert.deepEqual(Buffer.concat(chunks), Buffer.alloc(16, 0x42));
});
