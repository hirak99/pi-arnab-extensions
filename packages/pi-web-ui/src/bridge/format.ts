import { excerpt } from "../protocol.ts";
import type { MessageAuthor, PromptFromWeb } from "../protocol.ts";

/** Compact tool chip text for the feed. Only paths are shown; commands and output never are. */
export function toolLabel(toolName: string, args: unknown): string {
	const record = args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const path = typeof record.path === "string" && record.path.trim() ? ` ${record.path.trim().slice(0, 120)}` : "";
	switch (toolName) {
		case "bash":
			return "🔧 running a command";
		case "read":
			return `📄 reading${path}`;
		case "edit":
			return `✏️ editing${path}`;
		case "write":
			return `📝 writing${path}`;
		case "grep":
			return `🔍 searching${path ? ` in${path}` : ""}`;
		case "find":
			return `🔎 finding files${path ? ` in${path}` : ""}`;
		case "ls":
			return `📁 listing${path}`;
		default:
			return `⚙️ ${toolName}`;
	}
}

/**
 * The text the agent receives for a web message, attributed like Discord's
 * `[Name (<id>)]: ...`. A reply to a flagged item is prefixed `[Re: <title>]`.
 */
export function formatWebPrompt(prompt: Pick<PromptFromWeb, "author" | "text" | "replyTo">): string {
	const name = prompt.author.name.replace(/[\r\n\[\]]/g, " ").trim() || prompt.author.id;
	const id = prompt.author.id.replace(/[^\w.-]/g, "");
	const attribution = `[${name} (${id})]`;
	const reply = prompt.replyTo ? `[Re: ${excerpt(prompt.replyTo.title.replace(/[\r\n\]]/g, " "))}] ` : "";
	return `${attribution}: ${reply}${prompt.text}`;
}

/**
 * Classifies a user message that Pi saw but the web UI did not inject. Discord
 * prompts carry a `[Name (<@id>)]: ` prefix; everything else came from the terminal.
 */
export function classifyForeignUserText(text: string): { author: MessageAuthor; text: string } {
	const match = /^\[(?:(.{1,64}?) \()?<@!?(\d{5,25})>\)?\]: ([\s\S]*)$/.exec(text);
	if (match) {
		const [, name, id, body] = match;
		return { author: { id: id as string, name: name ?? "Discord user", origin: "discord" }, text: body as string };
	}
	return { author: { id: "terminal", name: "Terminal", origin: "terminal" }, text };
}

export function customNoteText(customType: unknown, details: unknown): string {
	const type = typeof customType === "string" && customType.trim() ? customType.trim().slice(0, 60) : "notification";
	const record = details !== null && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
	const pick = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) return value.trim().slice(0, 60);
		}
		return undefined;
	};
	const parts = [pick("senderName", "description", "name"), pick("status")].filter((part): part is string => part !== undefined);
	return `🔔 ${type}${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
}

export const TAG_GUIDELINE =
	"When the web UI is connected, start a line with `[Review Needed] <short title>` when you need the user's decision or review, or `[Highlight] <short title>` for a key result worth keeping; use these tags sparingly, at the start of a line outside code blocks.";
