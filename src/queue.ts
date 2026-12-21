import type { Track } from "./media.js";

/** Keeps independent pending tracks for each Discord guild. */
export class GuildQueues {
	private readonly queues = new Map<string, Track[]>();

	enqueue(guildId: string, tracks: readonly Track[]): number {
		const queue = this.queues.get(guildId) ?? [];
		queue.push(...tracks);
		this.queues.set(guildId, queue);
		return queue.length;
	}

	list(guildId: string): readonly Track[] {
		return [...(this.queues.get(guildId) ?? [])];
	}

	dequeue(guildId: string): Track | undefined {
		const queue = this.queues.get(guildId);
		const track = queue?.shift();
		if (queue?.length === 0) this.queues.delete(guildId);
		return track;
	}

	removeAt(guildId: string, index: number): Track | undefined {
		const queue = this.queues.get(guildId);
		if (!queue || !Number.isInteger(index) || index < 0 || index >= queue.length) return undefined;

		const [track] = queue.splice(index, 1);
		if (queue.length === 0) this.queues.delete(guildId);
		return track;
	}

	size(guildId: string): number {
		return this.queues.get(guildId)?.length ?? 0;
	}
}
