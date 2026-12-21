import { randomUUID } from "node:crypto";

import type { Track } from "./media.js";

export type SearchReply =
	| { kind: "selected"; index: number }
	| { kind: "cancel" }
	| { kind: "invalid" };

export interface SearchSession {
	id: string;
	guildId: string;
	channelId: string;
	requesterId: string;
	promptMessageId?: string;
	candidates: readonly Track[];
	expiresAt: number;
	timeout: ReturnType<typeof setTimeout>;
	disposeCollector?: () => void;
}

export interface SearchSessionOptions {
	timeoutMs?: number;
}

export function isDirectMediaRequest(request: string): boolean {
	return /^https?:\/\/\S+/i.test(request.trim());
}

export function parseSearchReply(text: string, candidateCount: number): SearchReply {
	const normalized = text.trim().toLowerCase().replace(/\s+/g, " ");
	if (normalized === "cancel" || normalized === "c") return { kind: "cancel" };
	if (/^\d+$/.test(normalized)) {
		const index = Number(normalized) - 1;
		if (Number.isInteger(index) && index >= 0 && index < candidateCount) {
			return { kind: "selected", index };
		}
	}
	return { kind: "invalid" };
}

export class SearchSessionManager {
	private readonly sessions = new Map<string, SearchSession>();
	private readonly timeoutMs: number;

	constructor(options: SearchSessionOptions = {}) {
		this.timeoutMs = options.timeoutMs ?? 30_000;
	}

	private key(guildId: string, channelId: string, requesterId: string): string {
		return `${guildId}:${channelId}:${requesterId}`;
	}

	create(guildId: string, channelId: string, requesterId: string, candidates: readonly Track[], onExpire: (session: SearchSession) => void): SearchSession {
		this.clear(guildId, channelId, requesterId);
		const key = this.key(guildId, channelId, requesterId);
		let session!: SearchSession;
		const timeout = setTimeout(() => {
			if (this.sessions.get(key) !== session) return;
			this.dispose(guildId, channelId, requesterId);
			onExpire(session);
		}, this.timeoutMs);
		timerUnref(timeout);
		session = {
			id: randomUUID(),
			guildId,
			channelId,
			requesterId,
			candidates,
			expiresAt: Date.now() + this.timeoutMs,
			timeout,
		};
		this.sessions.set(key, session);
		return session;
	}

	get(guildId: string, channelId: string, requesterId: string): SearchSession | undefined {
		return this.sessions.get(this.key(guildId, channelId, requesterId));
	}

	getById(sessionId: string): SearchSession | undefined {
		for (const session of this.sessions.values()) {
			if (session.id === sessionId) return session;
		}
		return undefined;
	}

	reset(session: SearchSession, onExpire: (session: SearchSession) => void): void {
		clearTimeout(session.timeout);
		let timeout = setTimeout(() => {
			if (this.sessions.get(this.key(session.guildId, session.channelId, session.requesterId)) !== session) return;
			this.dispose(session.guildId, session.channelId, session.requesterId);
			onExpire(session);
		}, this.timeoutMs);
		timerUnref(timeout);
		session.timeout = timeout;
		session.expiresAt = Date.now() + this.timeoutMs;
	}

	setPromptMessage(session: SearchSession, messageId: string): void {
		session.promptMessageId = messageId;
	}

	setCollector(session: SearchSession, disposeCollector: () => void): void {
		session.disposeCollector = disposeCollector;
	}

	clear(guildId: string, channelId: string, requesterId: string): boolean {
		const session = this.sessions.get(this.key(guildId, channelId, requesterId));
		if (!session) return false;
		this.dispose(guildId, channelId, requesterId);
		return true;
	}

	dispose(guildId: string, channelId: string, requesterId: string): void {
		const key = this.key(guildId, channelId, requesterId);
		const session = this.sessions.get(key);
		if (!session) return;
		clearTimeout(session.timeout);
		session.disposeCollector?.();
		this.sessions.delete(key);
	}

	disposeAll(): void {
		for (const session of this.sessions.values()) {
			clearTimeout(session.timeout);
			session.disposeCollector?.();
		}
		this.sessions.clear();
	}
}

function timerUnref(timeout: ReturnType<typeof setTimeout>): void {
	(timeout as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
}
