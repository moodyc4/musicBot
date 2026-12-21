import { Readable } from "node:stream";

/** A bounded prefix buffer that pauses upstream until playback consumes it. */
export class BoundedPrefetchBuffer {
	private readonly chunks: Buffer[] = [];
	private readonly onReadable = (): void => this.fillBuffer();
	private readonly onEnd = (): void => {
		this.ended = true;
		this.source.off("readable", this.onReadable);
	};
	private readonly onError = (error: Error): void => {
		this.failure = error;
		this.source.off("readable", this.onReadable);
	};
	private ended = false;
	private consumed = false;
	private failure?: Error;
	bufferedBytes = 0;

	constructor(private readonly source: Readable, readonly maxBytes: number) {
		this.source.pause();
		this.source.on("readable", this.onReadable);
		this.source.once("end", this.onEnd);
		this.source.once("error", this.onError);
		this.fillBuffer();
	}

	toReadable(): Readable {
		if (this.consumed) throw new Error("Prefetch buffer can only be consumed once.");
		this.consumed = true;
		this.source.off("readable", this.onReadable);
		const chunks = this.chunks.splice(0);
		this.bufferedBytes = 0;
		const source = this.source;
		const failure = this.failure;
		return Readable.from((async function* () {
			for (const chunk of chunks) yield chunk;
			if (failure) throw failure;
			for await (const chunk of source) yield chunk as Buffer;
		})(), { objectMode: false });
	}

	cancel(): void {
		this.source.off("readable", this.onReadable);
		this.source.off("end", this.onEnd);
		this.source.off("error", this.onError);
		this.chunks.length = 0;
		this.bufferedBytes = 0;
		if (!this.source.destroyed) this.source.destroy();
	}

	private fillBuffer(): void {
		while (!this.ended && !this.failure && this.bufferedBytes < this.maxBytes) {
			const availableBytes = Math.min(this.maxBytes - this.bufferedBytes, this.source.readableLength);
			if (availableBytes === 0) break;
			const chunk = this.source.read(availableBytes) as Buffer | null;
			if (!chunk) break;
			this.chunks.push(chunk);
			this.bufferedBytes += chunk.length;
		}
		if (this.bufferedBytes >= this.maxBytes) {
			this.source.off("readable", this.onReadable);
			this.source.pause();
		}
	}
}
