/**
 * How the web tools look in the Pi terminal. Pi's default row shows a tool call as
 * truncated JSON, which hides what the agent asked a person to review; these
 * functions give each call a one-line summary and show the card text itself.
 * They are pure (a style adapter is passed in) so they can be tested without Pi's TUI.
 */

export interface Style {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export type WebTool = "web_request_review" | "web_highlight" | "web_list_users" | "web_send_image";

interface ToolArgs {
	title?: unknown;
	details?: unknown;
	to?: unknown;
	path?: unknown;
	base64?: unknown;
	filename?: unknown;
	caption?: unknown;
}

interface ToolResultLike {
	content?: Array<{ type?: string; text?: string }>;
	details?: { ok?: boolean; error?: string; users?: Array<{ id: string; displayName: string }> };
}

const TITLE_MAX = 90;
/** Collapsed rows show this much of the card text, wrapped by the terminal and never cut mid-line; the rest is expandable. */
const COLLAPSED_DETAIL_LINES = 12;
const COLLAPSED_DETAIL_CHARS = 1500;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function oneLine(value: string, max: number): string {
	const flat = value.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function addressees(to: unknown): string {
	const list = typeof to === "string" ? [to] : Array.isArray(to) ? to.filter((entry): entry is string => typeof entry === "string") : [];
	return list.map((id) => `@${id.trim().replace(/^@/, "")}`).join(" ");
}

/** The call row: what the agent is doing, in one line. */
export function renderCallText(tool: WebTool, args: ToolArgs | undefined, style: Style): string {
	const a = args ?? {};
	switch (tool) {
		case "web_request_review":
		case "web_highlight": {
			const review = tool === "web_request_review";
			const head = style.fg("toolTitle", style.bold(review ? "⚑ Review requested" : "★ Highlight"));
			const title = oneLine(text(a.title), TITLE_MAX);
			const to = addressees(a.to);
			return `${head}${title ? ` ${style.fg("accent", title)}` : ""}${to ? ` ${style.fg("muted", `→ ${to}`)}` : ""}`;
		}
		case "web_list_users":
			return style.fg("toolTitle", style.bold("👥 List web UI users"));
		case "web_send_image": {
			const name = oneLine(text(a.filename) || text(a.path) || (a.base64 ? "(image data)" : ""), 60);
			const caption = oneLine(text(a.caption), 60);
			return `${style.fg("toolTitle", style.bold("🖼 Send image"))}${name ? ` ${style.fg("accent", name)}` : ""}${caption ? ` ${style.fg("muted", `“${caption}”`)}` : ""}`;
		}
	}
}

export interface ResultOptions {
	expanded: boolean;
	isPartial: boolean;
	/** Formats the "expand" key hint; omitted when unavailable. */
	expandHint?: string;
}

/** The result row: the outcome, and for reviews and highlights the card text. */
export function renderResultText(tool: WebTool, args: ToolArgs | undefined, result: ToolResultLike, options: ResultOptions, style: Style): string {
	if (options.isPartial) return style.fg("warning", "sending to the web UI…");
	const details = result.details ?? {};
	if (details.ok === false) {
		const reason = oneLine(text(details.error) || text(result.content?.[0]?.text) || "failed", 300);
		return style.fg("error", `✗ ${reason}`);
	}
	if (tool === "web_list_users") {
		const users = details.users ?? [];
		return `${style.fg("success", `✓ ${users.length} user${users.length === 1 ? "" : "s"}`)}${users.length ? ` ${style.fg("muted", users.map((u) => `${u.id} (${u.displayName})`).join(", "))}` : ""}`;
	}
	if (tool === "web_send_image") return style.fg("success", "✓ image sent");

	const to = addressees(args?.to);
	const done = style.fg("success", tool === "web_request_review" ? "✓ posted to the web UI; the answer will arrive as a [Re: …] message" : "✓ highlighted in the web UI");
	const lines = text(args?.details).split(/\r?\n/).map((line) => line.trimEnd());
	while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
	let shown = lines;
	let hidden = 0;
	if (!options.expanded) {
		let used = 0;
		shown = [];
		for (const line of lines) {
			if (shown.length >= COLLAPSED_DETAIL_LINES || (shown.length > 0 && used + line.length > COLLAPSED_DETAIL_CHARS)) break;
			shown.push(line);
			used += line.length;
		}
		hidden = lines.length - shown.length;
	}
	const body = shown.map((line) => style.fg("dim", `  ${line}`));
	if (hidden > 0) body.push(style.fg("muted", `  … ${hidden} more line${hidden === 1 ? "" : "s"}${options.expandHint ? ` (${options.expandHint})` : ""}`));
	return [`${done}${to ? ` ${style.fg("muted", to)}` : ""}`, ...body].join("\n");
}
