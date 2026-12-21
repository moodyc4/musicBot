export interface ParsedPrefixCommand {
	command: string;
	argumentParts: string[];
	request: string;
}

export type ParsedQueuePositions =
	| { positions: number[]; error?: never }
	| { positions?: never; error: string };

export function parsePrefixCommand(content: string): ParsedPrefixCommand | undefined {
	if (!content.startsWith("'")) return undefined;
	const [command, ...argumentParts] = content.slice(1).trim().split(/\s+/);
	if (!command) return undefined;
	return {
		command: command.toLowerCase(),
		argumentParts,
		request: argumentParts.join(" "),
	};
}

/** Parse one-based queue positions and inclusive ascending ranges. */
export function parseQueuePositions(input: string, maxPosition: number): ParsedQueuePositions {
	const value = input.trim();
	if (!value) return { error: "Specify one or more pending queue positions, such as `'rm 2` or `'rm 1-3, 5`." };
	if (/(^|,)\s*(,|$)/.test(value)) {
		return { error: "Separate queue positions with spaces or commas; empty entries are not allowed." };
	}

	const tokens = value.split(/[\s,]+/);
	const positions = new Set<number>();
	for (const token of tokens) {
		const match = /^(\d+)(?:-(\d+))?$/.exec(token);
		if (!match) return { error: `Invalid queue position or range: **${token}**. Use positive positions such as \`1-3, 5\`.` };
		const start = Number(match[1]);
		const end = match[2] === undefined ? start : Number(match[2]);
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) {
			return { error: "Queue positions must be positive whole numbers." };
		}
		if (end < start) return { error: "Queue ranges must be ascending, such as `1-3`." };
		if (end > maxPosition) return { error: `Queue position **${end}** does not exist; there are **${maxPosition}** pending tracks.` };
		for (let position = start; position <= end; position += 1) positions.add(position);
	}
	return { positions: [...positions].sort((left, right) => left - right) };
}