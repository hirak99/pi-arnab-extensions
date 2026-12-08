import { TOOL_DETAIL_MAX, excerpt } from "../protocol.ts";
import type { MessageAuthor, PromptFromWeb } from "../protocol.ts";

/** Compact tool chip text for the feed. Only paths are shown; commands and output never are. */
/** 250000 -> "250k", 1500000 -> "1.5m"; for the compaction limit. */
export function formatLimit(tokens: number): string {
	if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}m`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(Math.round(tokens));
}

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
		case "team_send_message":
			return "📨 team message";
		case "team_reply":
			return "📨 ↩ reply";
		case "team_broadcast": {
			const teams = Array.isArray(record.teams) ? record.teams.filter((team): team is string => typeof team === "string").map((team) => team.slice(0, 30)) : [];
			// Agents are named by the hub, which knows the registry; here only how many.
			const agents = Array.isArray(record.agents) ? record.agents.filter((id) => typeof id === "string").length : 0;
			const parts = [...teams.slice(0, 6), ...(agents ? [`${agents} agent${agents === 1 ? "" : "s"}`] : [])];
			return `📨 → ${parts.length ? parts.join(", ") : record.all === true ? "everyone" : "broadcast"}`;
		}
		default:
			return `⚙️ ${toolName}`;
	}
}

/** Arguments that carry whole bodies of text (file contents, message text): only their size is shown. */
const BODY_KEYS = new Set(["content", "newText", "oldText", "edits", "text", "body", "message", "prompt", "input", "data", "script", "code"]);
const SHORT_STRING = 200;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);

function describeArg(key: string, value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") {
		if (BODY_KEYS.has(key) || value.length > SHORT_STRING) return `${key}: (${value.length} chars)`;
		return `${key}: ${JSON.stringify(value)}`;
	}
	if (typeof value === "number" || typeof value === "boolean" || value === null) return `${key}: ${String(value)}`;
	if (Array.isArray(value)) {
		// A short list of short strings (team names, ids) is shown as it is; anything else only by size.
		const shown = value.every((item) => typeof item === "string" && item.length <= 60) ? JSON.stringify(value) : "";
		return shown && shown.length <= 200 ? `${key}: ${shown}` : `${key}: (${value.length} item${value.length === 1 ? "" : "s"})`;
	}
	return `${key}: {…}`;
}

/** Team messaging tools: their message text is shown (cut), since reading it is the point of clicking the chip. */
const TEAM_MESSAGE_TOOLS = new Set(["team_send_message", "team_reply", "team_broadcast"]);
const TEAM_TEXT_MAX = 700;

/**
 * What the chip shows when clicked: the exact command for `bash`, otherwise the arguments one per line.
 * Long or body-like values (file contents, message text) are reduced to their size, so a write or a team
 * message never leaves the machine through here. The hub shortens and scrubs the result again.
 */
export function toolDetail(toolName: string, args: unknown): string | undefined {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
	const record = args as Record<string, unknown>;
	const lines: string[] = [];
	if (toolName === "bash" && typeof record.command === "string") lines.push(record.command);
	for (const [key, value] of Object.entries(record).slice(0, 16)) {
		if (toolName === "bash" && key === "command") continue;
		const line = describeArg(key, value);
		if (line) lines.push(clip(line, 300));
	}
	if (TEAM_MESSAGE_TOOLS.has(toolName) && typeof record.text === "string" && record.text.trim()) {
		// Replace the size-only line with the text itself, after a blank line.
		const at = lines.findIndex((line) => line.startsWith("text: ("));
		if (at >= 0) lines.splice(at, 1);
		lines.push("", clip(record.text.trim(), TEAM_TEXT_MAX));
	}
	const text = lines.join("\n").trim();
	return text ? clip(text, TOOL_DETAIL_MAX) : undefined;
}

/**
 * The text the agent receives for a web message, attributed like Discord's
 * `[Name (id: <id>)]: ...`. A reply to a flagged item is prefixed `[Re: <title>]`.
 */
export function formatWebPrompt(prompt: Pick<PromptFromWeb, "author" | "text" | "replyTo">): string {
	const name = prompt.author.name.replace(/[\r\n\[\]]/g, " ").trim() || prompt.author.id;
	const id = prompt.author.id.replace(/[^\w.-]/g, "");
	const attribution = `[${name} (id: ${id})]`;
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

/** The longest body sent with a notification; the hub keeps NOTE_BODY_MAX. */
const NOTE_BODY_SEND = 4000;

/** The text of a notification (a custom message's content is a string or a list of parts), cut to a size the hub keeps. */
export function noteBody(content: unknown): string | undefined {
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text as string).join("")
				: "";
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	return trimmed.length > NOTE_BODY_SEND ? `${trimmed.slice(0, NOTE_BODY_SEND)}\n… (${trimmed.length - NOTE_BODY_SEND} more characters)` : trimmed;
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
