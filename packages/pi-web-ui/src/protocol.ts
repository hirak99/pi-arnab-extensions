/**
 * Wire protocol shared by the hub, the Pi bridge extension, and the browser.
 *
 * Everything is JSON over WebSocket:
 *  - bridge  <-> hub      over a Unix domain socket (never a network port)
 *  - browser <-> hub      over the public listener, authenticated by session cookie
 *
 * The browser UI is plain JavaScript and mirrors these shapes by hand, so keep
 * changes here additive.
 */

export const PROTOCOL_VERSION = 1;

/** Longest `[Re: …]` title (ellipsis included) the agent sees when you reply to a message. */
export const REPLY_TITLE_MAX = 120;

/**
 * Shortens one line of text to at most `max` characters, cutting at a word
 * boundary and ending with "…". A hard cut is used only when the first half of
 * the allowance has no space (for example a long path or URL).
 */
export function excerpt(text: string, max = REPLY_TITLE_MAX): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	const window = flat.slice(0, max - 1);
	const space = window.lastIndexOf(" ");
	const cut = space >= (max - 1) / 2 ? window.slice(0, space) : window;
	return `${cut.trimEnd()}…`;
}

// ─── Chat model ──────────────────────────────────────────────────────────────

export type MessageRole = "user" | "assistant" | "tool" | "note" | "image";

export type MessageOrigin = "web" | "discord" | "terminal" | "other";

export interface MessageAuthor {
	/** Web user id, Discord id, or "terminal". */
	id: string;
	/** Name shown in the UI and used for prompt attribution. */
	name: string;
	origin: MessageOrigin;
}

export interface ImageRef {
	id: string;
	mediaType: string;
	filename?: string;
	bytes: number;
}

export interface ChatMessage {
	id: string;
	/** Per-agent monotonic sequence number; the ordering and unread cursor. */
	seq: number;
	ts: string;
	role: MessageRole;
	/** Present for user messages. */
	author?: MessageAuthor;
	/** Markdown. Tool label for `tool`, caption for `image`. */
	text: string;
	image?: ImageRef;
	/** Set on a user message that replies to a flagged or highlighted message. */
	replyTo?: { messageId: string; title: string };
}

// ─── Marks (flags, highlights, bookmarks) ────────────────────────────────────

/**
 * flag:      the agent asked for a review (web_request_review); needs the human's attention.
 * highlight: the agent highlighted a result (web_highlight); worth keeping visible.
 * bookmark:  a human marked any message; private to that user.
 */
export type MarkKind = "flag" | "highlight" | "bookmark";

export interface Mark {
	id: string;
	agentKey: string;
	messageId: string;
	kind: MarkKind;
	title: string;
	/** Short preview of the marked message, shown on the board. */
	preview: string;
	/** Web user id, or "agent" for tag-created marks. */
	by: string;
	/** Owner of a bookmark; undefined for shared marks. */
	owner?: string;
	/** Web user ids a flag or highlight is for; undefined means everyone. */
	to?: string[];
	at: string;
	state: "set" | "cleared";
	clearedBy?: string;
	clearedAt?: string;
}

// ─── Agents ──────────────────────────────────────────────────────────────────

export type AgentState = "busy" | "idle" | "offline";

/** Live status reported by the bridge (all optional; merged by the hub). */
export interface AgentStatus {
	busy?: boolean;
	/** Short description of current work, e.g. the running tool. */
	activity?: string | null;
	model?: string | null;
	thinking?: string | null;
	contextPercent?: number | null;
	jobs?: number;
	watches?: number;
	subagents?: number;
}

export interface AgentSummary {
	/** Pi session id: stable across /reload and resume. */
	key: string;
	/** Original registered name (always shown). */
	name: string;
	/** Display alias set in the UI; never changes the registration. */
	alias?: string;
	teams: string[];
	cwd?: string;
	registryId?: string;
	state: AgentState;
	/** True while the bridge is connected, i.e. the chat can reach the agent. */
	connected: boolean;
	activity?: string;
	model?: string;
	thinking?: string;
	contextPercent?: number;
	jobs: number;
	watches: number;
	subagents: number;
	idleSince?: string;
	lastMessageAt?: string;
	// Per-viewer fields:
	flags: number;
	flagTitle?: string;
	highlights: number;
	unread: number;
	pinned: boolean;
}

// ─── Bridge <-> hub ──────────────────────────────────────────────────────────

export type BridgeToHub =
	| {
			type: "hello";
			protocol: number;
			sessionId: string;
			cwd: string;
			pid: number;
			status?: AgentStatus;
	  }
	| { type: "status"; status: AgentStatus }
	| { type: "message"; role: "user" | "assistant" | "note"; text: string; author?: MessageAuthor }
	| { type: "tool"; label: string }
	/** web_request_review / web_highlight: post a card and mark it. Answered by `flagResult`. */
	| { type: "flag"; requestId: string; kind: "flag" | "highlight"; title: string; details?: string; to?: string[] }
	/** web_list_users. Answered by `usersResult`. */
	| { type: "listUsers"; requestId: string }
	| {
			type: "image";
			mediaType: string;
			filename?: string;
			caption?: string;
			dataBase64: string;
	  };

export interface PromptFromWeb {
	type: "prompt";
	/** Hub message id of the user message, for correlation. */
	messageId: string;
	author: MessageAuthor;
	text: string;
	replyTo?: { title: string };
}

export type HubToBridge =
	| PromptFromWeb
	| { type: "welcome"; protocol: number }
	| { type: "error"; message: string }
	| { type: "flagResult"; requestId: string; ok: boolean; error?: string }
	| { type: "usersResult"; requestId: string; users: Array<{ id: string; displayName: string }> };

/** Longest title accepted for a flag or highlight; titles appear in `[Re: …]` quotes. */
export const MARK_TITLE_MAX = 100;
/** Longest details body accepted for a flag or highlight. */
export const MARK_DETAILS_MAX = 20_000;

// ─── Browser <-> hub ─────────────────────────────────────────────────────────

export interface UserInfo {
	id: string;
	displayName: string;
}

export type HubToBrowser =
	| { type: "hello"; user: UserInfo; protocol: number; /** Display names of every user, keyed by id, to label marks set by others. */ users?: Record<string, string> }
	| { type: "agents"; agents: AgentSummary[]; teams: string[] }
	| {
			type: "history";
			agentKey: string;
			messages: ChatMessage[];
			marks: Mark[];
			/** True when older messages exist before the first returned one. */
			hasMore: boolean;
			/** True for a reply to `older`; the client prepends instead of replacing. */
			older?: boolean;
	  }
	| { type: "message"; agentKey: string; message: ChatMessage }
	| { type: "marks"; agentKey: string; marks: Mark[] }
	| { type: "error"; message: string };

export type BrowserToHub =
	| { type: "open"; agentKey: string }
	| { type: "older"; agentKey: string; beforeSeq: number }
	| {
			type: "send";
			agentKey: string;
			text: string;
			/** Message being replied to; its flag is cleared unless `keepMark`. */
			replyToMessageId?: string;
			keepMark?: boolean;
	  }
	| { type: "mark"; agentKey: string; messageId: string; kind: "bookmark" | "highlight"; on: boolean }
	| { type: "clearMark"; markId: string }
	| { type: "pin"; agentKey: string; on: boolean }
	| { type: "alias"; agentKey: string; alias: string }
	| { type: "read"; agentKey: string; upToSeq: number };

// ─── Tags ────────────────────────────────────────────────────────────────────

export interface ParsedTag {
	kind: "flag" | "highlight";
	title: string;
	/** Zero-based line index of the tag line in the message text. */
	line: number;
}

const TAG_LINE = /^\s{0,3}\[(Review Needed|Highlight)\][ \t]*(.*)$/i;
const FENCE = /^\s{0,3}(```|~~~)/;
const MAX_TITLE = 120;

/**
 * Finds a `[Review Needed] title` or `[Highlight] title` line in assistant
 * text. The tag must start a line and sit outside code fences, so prose or
 * code that merely mentions the tag does not create a mark. A flag wins over a
 * highlight when a message contains both.
 */
export function parseTags(text: string): ParsedTag | undefined {
	let fence: string | undefined;
	let found: ParsedTag | undefined;
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const fenceMatch = FENCE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (fence === undefined) fence = marker;
			else if (fence === marker) fence = undefined;
			continue;
		}
		if (fence !== undefined) continue;
		const match = TAG_LINE.exec(line);
		if (!match) continue;
		const kind = match[1]?.toLowerCase() === "highlight" ? "highlight" : "flag";
		const title = (match[2] ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_TITLE) || "Untitled";
		if (!found || (found.kind === "highlight" && kind === "flag")) found = { kind, title, line: index };
		if (found.kind === "flag") break;
	}
	return found;
}
