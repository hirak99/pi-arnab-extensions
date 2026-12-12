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

import type { ModelOption, ModelPreset } from "./model-picker.ts";
import type { TmuxHint } from "./tmux.ts";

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

/** What the console knows about one tool call, shown when its chip is clicked. Never the output. */
export type ToolState = "running" | "ok" | "error" | "ended";

export interface ToolInfo {
	callId: string;
	name: string;
	/** The exact command or arguments, shortened and scrubbed (see hub/scrub.ts). */
	detail?: string;
	/** Replaces the chip text once more is known (a reply learns its recipient when it finishes). */
	label?: string;
	/** Confirmed model references (or the Agent tool's resolved display name). */
	subagentModels?: string[];
	/** `ended`: the agent stopped (or disconnected) before reporting how the call finished. */
	state: ToolState;
	durationMs?: number;
}

/** Longest tool detail the hub keeps. */
export const TOOL_DETAIL_MAX = 1024;

/** Longest body kept for a notification note (team message, job or watch notification). */
export const NOTE_BODY_MAX = 4096;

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
	/** Present on `tool` messages from a bridge that reports tool calls. */
	tool?: ToolInfo;
	/** Present on a `note` made from a notification: the full text, shown when the note is clicked. */
	body?: string;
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
	/** Start of the marked message as markdown (line breaks kept), shown on the board. */
	preview: string;
	/** Web user id, or "agent" for tag-created marks. */
	by: string;
	/** Owner of a bookmark; undefined for shared marks. */
	owner?: string;
	/**
	 * Web user ids a flag or highlight is for; `["all"]` (or undefined, on older
	 * marks and human highlights) means everyone.
	 */
	to?: string[];
	at: string;
	/**
	 * Stored: "cleared" means closed for everyone (bookmarks, human highlights,
	 * older marks). Sent to a browser: the state for that viewer.
	 */
	state: "set" | "cleared";
	clearedBy?: string;
	clearedAt?: string;
	/** Stored on agent marks: when each user cleared it for themselves. Never sent to browsers. */
	clears?: Record<string, string>;
	/** A flag is answered, for everyone, when someone replies to it. */
	answeredBy?: string;
	answeredAt?: string;
	/** Sent to a browser only: the viewer is an addressee (or it is for everyone). */
	forYou?: boolean;
	/** Sent to a browser only: it closed for this viewer because the flag was answered. */
	answered?: boolean;
}

// ─── Agents ──────────────────────────────────────────────────────────────────

/**
 * busy:    the agent's own turn is running (with or without subagents).
 * waiting: its own turn is idle but subagents are running, so tokens are still being used.
 * idle:    nothing is using tokens (background jobs and watchers are plain processes).
 */
export type AgentState = "busy" | "waiting" | "idle" | "offline";

/** One running job, watcher or subagent, as shown in the status lists. */
export interface StatusItem {
	/** Job or watcher name, or the subagent's description. */
	name: string;
	/** Extra context: a watcher's mode and interval, or a subagent's type. */
	detail?: string;
	/** Effective provider/model-id of a running subagent, once reported. */
	model?: string;
	/** Epoch milliseconds the item started, when known. */
	startedAt?: number;
	/** Nesting depth of a subagent (1 = started by the main agent). */
	depth?: number;
	/** Tokens a subagent has used so far (input + output, cache reads excluded). */
	tokens?: number;
}

/** At most this many items per list are kept; the counts always cover everything. */
export const STATUS_ITEMS_MAX = 10;

export type TaskState = "pending" | "in_progress" | "completed";

/** One task from the agent's task list (the pi-tasks plugin), as shown in the Tasks list. */
export interface TaskItem {
	id: string;
	subject: string;
	state: TaskState;
	/** Open tasks this one waits for. */
	blockedBy?: string[];
	owner?: string;
}

/** At most this many tasks are kept per agent: open ones first, then the most recent completed. */
export const TASK_ITEMS_MAX = 20;

// ─── Server stats ────────────────────────────────────────────────────────────

export type StatLevel = "ok" | "warn" | "crit";

/** One gauge of a stats source: a quota window, CPU load, GPU temperature... */
export interface StatMeter {
	id: string;
	label: string;
	value: number;
	/** Shown after the value, e.g. "%" or "°C". */
	unit?: string;
	/** Full scale for the bar; 100 when the unit is "%". */
	max?: number;
	/** Where the value is heading by its reset, for quotas. */
	projected?: number;
	/** ISO time the meter resets. */
	resetsAt?: string;
	/** Computed by the hub from the source's warnAt / critAt. */
	level: StatLevel;
	/** The meter a pinned chip shows for its source. */
	primary?: boolean;
}

/** One configured stats source and its latest good reading. */
export interface StatSource {
	id: string;
	label: string;
	/** Shown as a chip in the header; the rest only in the stats panel. */
	pinned: boolean;
	meters: StatMeter[];
	note?: string;
	/** ISO time of the last good reading; absent before the first one. */
	updatedAt?: string;
	/** The last attempt failed: the meters are the previous good ones. */
	stale: boolean;
	/** Short reason for a failed attempt. */
	error?: string;
}

/** Bounds the hub enforces, so a long config cannot take over the screen. */
export const STAT_LIMITS = { sources: 12, pinned: 3, meters: 4, sourceLabel: 16, meterLabel: 24 } as const;

/** Live status reported by the bridge (all optional; merged by the hub). */
export interface AgentStatus {
	/** The bridge supports the structured model picker. */
	modelPicker?: boolean;
	/** This root interactive bridge supports a graceful shutdown request. */
	sessionClose?: boolean;
	busy?: boolean;
	/** Pi is blocked on an extension UI prompt. Sent as false to clear merged status. */
	waitingForInput?: boolean;
	/** Short description of current work, e.g. the running tool. */
	activity?: string | null;
	model?: string | null;
	thinking?: string | null;
	contextPercent?: number | null;
	/** Pi's estimate of the tokens in context, null/absent when unknown (just after a compaction). */
	contextTokens?: number | null;
	contextWindow?: number | null;
	/** pi-compact-at's limit in tokens; null when that extension is loaded with no limit set; absent when it is not loaded. */
	compactAt?: number | null;
	/** True when compactAt is pi-compact-at's default (its config file), not the session's own limit. */
	compactAtDefault?: boolean;
	jobs?: number;
	watches?: number;
	subagents?: number;
	jobItems?: StatusItem[];
	watchItems?: StatusItem[];
	subagentItems?: StatusItem[];
	/** Open (pending or in progress) and completed task counts, and the list behind them. */
	tasks?: number;
	tasksDone?: number;
	taskItems?: TaskItem[];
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
	/** What this user may do with the agent: read it (view) or also talk to it (chat). Agents they may not see are never listed. */
	access: "view" | "chat";
	/** An unregistered interactive session, not a remembered team agent. */
	ephemeral?: true;
	/** The hub launched this ephemeral session in a built-in Scratch workspace. */
	scratch?: true;
	canCloseSession?: true;
	/** The viewer can open the connected tmux terminal with their existing chat access. */
	terminal?: true;
	state: AgentState;
	/** True while the bridge is connected, i.e. the chat can reach the agent. */
	connected: boolean;
	/** A live Pi prompt is open, independently of turn or subagent state. */
	waitingForInput?: true;
	activity?: string;
	model?: string;
	thinking?: string;
	modelPicker?: boolean;
	contextPercent?: number;
	contextTokens?: number;
	contextWindow?: number;
	/** See AgentStatus.compactAt. */
	compactAt?: number | null;
	compactAtDefault?: boolean;
	jobs: number;
	watches: number;
	subagents: number;
	/** Open and completed tasks, and the list behind them (at most TASK_ITEMS_MAX). */
	tasks: number;
	tasksDone: number;
	taskItems?: TaskItem[];
	/** What is running, for tooltips and the status lists (at most STATUS_ITEMS_MAX each). */
	jobItems?: StatusItem[];
	watchItems?: StatusItem[];
	subagentItems?: StatusItem[];
	idleSince?: string;
	lastMessageAt?: string;
	// Per-viewer fields:
	flags: number;
	flagTitle?: string;
	highlights: number;
	/** This viewer's own open bookmarks on the agent (bookmarks are private, so never anyone else's). */
	bookmarks: number;
	unread: number;
	pinned: boolean;
	/**
	 * Muted by this user: `unread` is reported as 0. Open reviews and highlights still
	 * count, and muting survives the user talking to the agent.
	 */
	muted?: boolean;
}

// ─── Bridge <-> hub ──────────────────────────────────────────────────────────

export type ModelRequest =
	| { type: "modelCatalog"; requestId: string }
	| { type: "modelApply"; requestId: string; preset: ModelPreset };

export type ModelReply =
	| { type: "modelCatalogResult"; requestId: string; ok: true; models: ModelOption[]; current?: ModelPreset; stale: boolean }
	| { type: "modelApplyResult"; requestId: string; ok: true; current: ModelPreset }
	| { type: "modelCatalogResult" | "modelApplyResult"; requestId: string; ok: false; error: string };

export type SessionCloseReply = {
	type: "sessionCloseResult";
	requestId: string;
} & ({ ok: true } | { ok: false; reason: "busy" | "registered" | "unavailable" });

export type BridgeToHub =
	| ModelReply
	| SessionCloseReply
	| {
			type: "hello";
			protocol: number;
			sessionId: string;
			cwd: string;
			pid: number;
			status?: AgentStatus;
			/** This root TUI/RPC session may be shown even before registering. */
			ephemeral?: true;
			/** This exact session was launched in a built-in Scratch workspace. */
			scratch?: true;
			/** Root TUI's tmux hint, verified by the hub before use. */
			tmux?: TmuxHint;
	  }
	| { type: "status"; status: AgentStatus }
	| { type: "message"; role: "user" | "assistant" | "note"; text: string; author?: MessageAuthor; body?: string }
	| { type: "tool"; label: string; toolCallId?: string; toolName?: string; detail?: string }
	| { type: "toolModels"; toolCallId: string; models: string[] }
	| { type: "toolEnd"; toolCallId: string; isError?: boolean; durationMs?: number; /** team_reply: id of the agent the reply went to, from the tool result. */ target?: string }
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
	| ModelRequest
	| { type: "sessionClose"; requestId: string; expiresAt: number }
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

export const TERMINAL_KEYS = ["Up", "Down", "Left", "Right", "Enter", "Escape", "Tab", "Backspace"] as const;
export type TerminalKey = typeof TERMINAL_KEYS[number];
export const TERMINAL_TEXT_MAX_BYTES = 256;

interface TerminalChannel {
	agentKey: string;
	requestId: string;
}

export type TerminalRequest = TerminalChannel & (
	| { type: "terminalOpen" | "terminalClose" }
	| { type: "terminalControl"; on: boolean }
	| { type: "terminalKey"; key: TerminalKey }
	| { type: "terminalText"; text: string }
);

export type TerminalUpdate = TerminalChannel & (
	| { type: "terminalState"; status: "open"; control: "available" | "yours" | "busy" }
	| { type: "terminalState"; status: "closed"; error?: string }
	| { type: "terminalScreen"; text: string }
);

export type HubToBrowser =
	| TerminalUpdate
	| (ModelReply & { agentKey: string })
	| { type: "modelFavorites"; favorites: ModelPreset[] }
	| { type: "hello"; user: UserInfo; protocol: number; /** Display names of every user, keyed by id, to label marks set by others. */ users?: Record<string, string>; modelFavorites?: ModelPreset[] }
	| { type: "agents"; agents: AgentSummary[]; teams: string[]; sessionControls?: { profiles: Array<{ id: string; label: string }> } }
	| { type: "sessionControlResult"; requestId: string; action: "start" | "close"; ok: boolean; agentKey?: string; error?: string }
	| { type: "stats"; sources: StatSource[] }
	| { type: "toolUpdate"; agentKey: string; messageId: string; tool: ToolInfo }
	| {
			type: "history";
			agentKey: string;
			messages: ChatMessage[];
			marks: Mark[];
			/** True when older messages exist before the first returned one. */
			hasMore: boolean;
			/** True for a reply to `older`; the client prepends instead of replacing. */
			older?: boolean;
			/** True when newer messages exist after the last returned one (a window in the middle of the history). */
			hasNewer?: boolean;
			/** True for a reply to `newer`; the client appends. */
			newer?: boolean;
			/** Set on a reply to `around`: the window replaces the loaded messages and this message is shown. */
			around?: string;
	  }
	| { type: "message"; agentKey: string; message: ChatMessage }
	| { type: "marks"; agentKey: string; marks: Mark[] }
	| { type: "error"; message: string };

export type BrowserToHub =
	| TerminalRequest
	| (ModelRequest & { agentKey: string })
	| { type: "startSession"; requestId: string; profileId: string }
	| { type: "closeSession"; requestId: string; agentKey: string }
	| { type: "modelFavorite"; preset: ModelPreset; on: boolean }
	| { type: "refreshStats" }
	| { type: "open"; agentKey: string }
	| { type: "older"; agentKey: string; beforeSeq: number }
	/** The messages after `afterSeq`, for scrolling down from a window in the middle of the history. */
	| { type: "newer"; agentKey: string; afterSeq: number }
	/** A window of the history around one message, for jumping to a message that is not loaded. */
	| { type: "around"; agentKey: string; messageId: string }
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
	| { type: "mute"; agentKey: string; on: boolean }
	| { type: "alias"; agentKey: string; alias: string }
	| { type: "read"; agentKey: string; upToSeq: number };

