// The slash-command menu's contents (no DOM, so it is unit tested).

export const COMMANDS = [
	{ name: "/model", args: "[name]", help: "Show, list, or switch the model" },
	{ name: "/thinking", args: "[level]", help: "Show or set the thinking level" },
	{ name: "/reload", args: "", help: "Reload extensions, skills, and context files" },
	{ name: "/compact", args: "[instructions]", help: "Compact the conversation to free context (agent must be idle)" },
	{ name: "/compact-at", args: "[250k|off|default|global 250k]", help: "Show or set the token limit that triggers compaction (this session, or the default with global)", needs: "compactAt" },
	{ name: "/stop", args: "", help: "Interrupt the agent's current work" },
	{ name: "/help", args: "", help: "List available commands" },
];

/**
 * Commands whose name starts with what is typed. A command that belongs to an optional extension
 * (`needs`: a field of the agent's status) is offered only when the agent reports having it.
 */
export function matchCommands(query, agent) {
	return COMMANDS.filter((c) => c.name.slice(1).startsWith(query) && (!c.needs || agent?.[c.needs] !== undefined));
}
