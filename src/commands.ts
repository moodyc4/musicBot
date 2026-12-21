export interface ParsedPrefixCommand {
	command: string;
	argumentParts: string[];
	request: string;
}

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