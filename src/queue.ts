import { randomUUID } from "node:crypto";
import type { Track } from "./media.js";

export interface QueuedTrack extends Track {
	queueId: string;
}

/** Keeps independent pending tracks for each Discord guild. */
export class GuildQueues {
	private readonly queues = new Map<string, QueuedTrack[]>();

	enqueue(guildId: string, tracks: readonly Track[]): number {
		const queue = this.queues.get(guildId) ?? [];
		const queued = tracks.map((track) => ({ ...track, queueId: randomUUID() }));
		queue.push(...queued);
		this.queues.set(guildId, queue);
		return queue.length;
	}

	list(guildId: string): readonly QueuedTrack[] {
		return [...(this.queues.get(guildId) ?? [])];
	}

	dequeue(guildId: string): QueuedTrack | undefined {
		const queue = this.queues.get(guildId);
		const track = queue?.shift();
		if (queue?.length === 0) this.queues.delete(guildId);
		return track;
	}

	removeAt(guildId: string, index: number): QueuedTrack | undefined {
		const queue = this.queues.get(guildId);
		if (!queue || !Number.isInteger(index) || index < 0 || index >= queue.length) return undefined;

		const [track] = queue.splice(index, 1);
		if (queue.length === 0) this.queues.delete(guildId);
		return track;
	}

	removeById(guildId: string, queueId: string): QueuedTrack | undefined {
		const queue = this.queues.get(guildId);
		if (!queue) return undefined;
		const index = queue.findIndex((track) => track.queueId === queueId);
		if (index < 0) return undefined;
		return this.removeAt(guildId, index);
	}

	move(guildId: string, queueId: string, toIndex: number): QueuedTrack | undefined {
		const queue = this.queues.get(guildId);
		if (!queue || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= queue.length) return undefined;
		const fromIndex = queue.findIndex((track) => track.queueId === queueId);
		if (fromIndex < 0) return undefined;
		const [track] = queue.splice(fromIndex, 1);
		if (!track) return undefined;
		queue.splice(toIndex, 0, track);
		return track;
	}

	clear(guildId: string): number {
		const queue = this.queues.get(guildId);
		if (!queue) return 0;
		const count = queue.length;
		this.queues.delete(guildId);
		return count;
	}

	shuffle(guildId: string): number {
		const queue = this.queues.get(guildId);
		if (!queue) return 0;
		for (let index = queue.length - 1; index > 0; index -= 1) {
			const other = Math.floor(Math.random() * (index + 1));
			[queue[index], queue[other]] = [queue[other]!, queue[index]!];
		}
		return queue.length;
	}

	size(guildId: string): number {
		return this.queues.get(guildId)?.length ?? 0;
	}
}
