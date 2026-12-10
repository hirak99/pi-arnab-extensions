import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { REPLY_TITLE_MAX, excerpt } from "../protocol.ts";
import { MAX_MODEL_FAVORITES, parseModelPreset, type ModelPreset } from "../model-picker.ts";
import type { ChatMessage, ImageRef, Mark, MarkKind, ToolInfo } from "../protocol.ts";
import type { ConsolePaths } from "../config.ts";

const AGENT_KEY = /^[A-Za-z0-9_-]{8,80}$/;
const MAX_MARKS = 5000;
/** A tool-call chip is one short line, so it uses a fraction of the history budget of a chat message. */
export const TOOL_CHIP_WEIGHT = 0.1;

/** History budget used by one message: chat messages count 1, tool-call chips a tenth. */
export function messageWeight(message: ChatMessage): number {
	return message.role === "tool" ? TOOL_CHIP_WEIGHT : 1;
}

function historyWeight(messages: ChatMessage[]): number {
	let total = 0;
	for (const message of messages) total += messageWeight(message);
	return total;
}
/** Cleared marks (reviewed flags, removed highlights/bookmarks) disappear this long after being cleared. */
export const CLEARED_TTL_MS = 24 * 60 * 60 * 1000;
/** An agent that left the team registry and has been offline this long loses its history and state. */
export const STALE_AGENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** `lastSeen` is persisted only when it moves by more than this, so idle polling does not rewrite the file. */
const LAST_SEEN_PERSIST_MS = 60 * 60 * 1000;
/** Flat one-line previews (reply quotes, titles of marks made from a message). */
const PREVIEW_CHARS = 160;
/** Board cards show the start of the message as markdown, so line breaks are kept and the limit is higher. */
const CARD_PREVIEW_CHARS = 500;

export function isValidAgentKey(key: unknown): key is string {
	return typeof key === "string" && AGENT_KEY.test(key);
}

export interface KnownAgent {
	name: string;
	cwd?: string | undefined;
	registryId?: string | undefined;
	teams?: string[] | undefined;
	/** An eligible TUI/RPC session currently classified as unregistered. */
	ephemeral?: true | undefined;
	/** Reserved display label for a built-in Scratch session, including while registered. */
	scratchName?: string;
	disconnectedAt?: number | undefined;
	lastSeen: string;
}

interface UserPrefs {
	pins: string[];
	/** Agents this user muted (unread is silenced); absent in older state files. */
	muted?: string[];
	lastRead: Record<string, number>;
	modelFavorites?: ModelPreset[];
}

interface PersistedState {
	marks: Mark[];
	users: Record<string, UserPrefs>;
	aliases: Record<string, string>;
	agents: Record<string, KnownAgent>;
}

export interface NewMessage {
	role: ChatMessage["role"];
	text: string;
	author?: ChatMessage["author"];
	image?: ImageRef;
	replyTo?: ChatMessage["replyTo"];
	tool?: ChatMessage["tool"];
	body?: string;
	ts?: string;
}

function emptyState(): PersistedState {
	return { marks: [], users: {}, aliases: {}, agents: {} };
}

const TAG_LINE = /^\s{0,3}\[(Review Needed|Highlight)\]/i;

/** One line of body text with the [Review Needed]/[Highlight] tag lines removed. */
function flattenBody(text: string): string {
	return text
		.split(/\r?\n/)
		.filter((line) => !TAG_LINE.test(line))
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();
}

export function previewOf(text: string): string {
	const flat = flattenBody(text);
	return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS - 1)}…` : flat;
}

/**
 * The start of a message as markdown for a board card: line breaks stay, so lists, code and
 * display math keep their shape. A long message is cut at a line or word boundary, and before
 * a `$$` that the cut would leave open.
 */
export function cardPreviewOf(text: string): string {
	const body = text
		.split(/\r?\n/)
		.filter((line) => !TAG_LINE.test(line))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	if (body.length <= CARD_PREVIEW_CHARS) return body;
	let head = body.slice(0, CARD_PREVIEW_CHARS);
	const floor = CARD_PREVIEW_CHARS * 0.6;
	const lineBreak = head.lastIndexOf("\n");
	const space = head.lastIndexOf(" ");
	head = head.slice(0, lineBreak > floor ? lineBreak : space > floor ? space : head.length);
	if ((head.match(/\$\$/g) ?? []).length % 2 === 1) head = head.slice(0, head.lastIndexOf("$$"));
	return `${head.trimEnd()}…`;
}

/** Quote shown as `[Re: …]` when replying to an unmarked message: cut at a word boundary. */
export function replyExcerpt(text: string): string {
	return excerpt(flattenBody(text), REPLY_TITLE_MAX) || "message";
}

/**
 * Durable hub state. Chat history is an append-only JSONL file per agent (trimmed
 * when it grows well past the configured maximum); everything else (marks, per-user
 * pins and read cursors, aliases, remembered agents) is one small JSON file saved
 * atomically after a short debounce.
 */
export class HubStore {
	private readonly paths: ConsolePaths;
	private maxMessages: number;
	private state: PersistedState = emptyState();
	private histories = new Map<string, ChatMessage[]>();
	private chains = new Map<string, Promise<void>>();
	private saveTimer: NodeJS.Timeout | undefined;
	private dirty = false;

	constructor(paths: ConsolePaths, maxMessages: number) {
		this.paths = paths;
		this.maxMessages = maxMessages;
	}

	setMaxMessages(max: number): void {
		this.maxMessages = max;
	}

	private serialize<T>(name: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.chains.get(name) ?? Promise.resolve();
		const result = previous.then(operation, operation);
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		this.chains.set(name, settled);
		void settled.then(() => {
			if (this.chains.get(name) === settled) this.chains.delete(name);
		});
		return result;
	}

	async load(): Promise<void> {
		await mkdir(this.paths.history, { recursive: true, mode: 0o700 });
		await mkdir(this.paths.images, { recursive: true, mode: 0o700 });
		await chmod(this.paths.state, 0o700).catch(() => undefined);
		try {
			const raw = JSON.parse(await readFile(this.paths.stateFile, "utf8")) as Partial<PersistedState>;
			this.state = {
				marks: Array.isArray(raw.marks) ? raw.marks : [],
				users: raw.users && typeof raw.users === "object" ? raw.users : {},
				aliases: raw.aliases && typeof raw.aliases === "object" ? raw.aliases : {},
				agents: raw.agents && typeof raw.agents === "object" ? raw.agents : {},
			};
		} catch {
			this.state = emptyState();
		}
		for (const entry of await readdir(this.paths.history)) {
			if (!entry.endsWith(".jsonl")) continue;
			const key = basename(entry, ".jsonl");
			if (isValidAgentKey(key)) await this.history(key);
		}
	}

	// ── history ────────────────────────────────────────────────────────────────

	private historyFile(key: string): string {
		if (!isValidAgentKey(key)) throw new Error("invalid agent key");
		return join(this.paths.history, `${key}.jsonl`);
	}

	private async history(key: string): Promise<ChatMessage[]> {
		const cached = this.histories.get(key);
		if (cached) return cached;
		const messages: ChatMessage[] = [];
		try {
			const text = await readFile(this.historyFile(key), "utf8");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				try {
					const parsed = JSON.parse(line) as ChatMessage & { patch?: unknown };
					if (typeof parsed?.id === "string" && typeof parsed.seq === "number") messages.push(parsed);
					else if (typeof parsed?.patch === "string" && parsed.tool) {
						// A tool call finished after its chip was written: apply the update. A chip trimmed away is ignored.
						for (let i = messages.length - 1; i >= 0; i--) {
							const target = messages[i] as ChatMessage;
							if (target.id !== parsed.patch) continue;
							if (target.tool) target.tool = { ...target.tool, ...parsed.tool };
							break;
						}
					}
				} catch {
					// A torn final line from a crash is dropped.
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const raced = this.histories.get(key);
		if (raced) return raced;
		this.histories.set(key, messages);
		return messages;
	}

	agentKeysWithHistory(): string[] {
		return [...this.histories.keys()];
	}

	async appendMessage(key: string, input: NewMessage): Promise<ChatMessage> {
		const messages = await this.history(key);
		const message: ChatMessage = {
			id: randomUUID(),
			seq: (messages[messages.length - 1]?.seq ?? 0) + 1,
			ts: input.ts ?? new Date().toISOString(),
			role: input.role,
			text: input.text,
			...(input.author ? { author: input.author } : {}),
			...(input.image ? { image: input.image } : {}),
			...(input.replyTo ? { replyTo: input.replyTo } : {}),
			...(input.tool ? { tool: input.tool } : {}),
			...(input.body ? { body: input.body } : {}),
		};
		messages.push(message);
		const file = this.historyFile(key);
		// Decide on trimming and capture the file contents synchronously, so each queued
		// write reflects exactly the state right after this message (later messages are
		// pushed to memory before their own queued writes run).
		let snapshot: string | undefined;
		let droppedImages: string[] = [];
		if (historyWeight(messages) > Math.ceil(this.maxMessages * 1.25)) {
			// Drop from the front until the remaining history fits the budget.
			let keepFrom = 0;
			let weight = historyWeight(messages);
			while (keepFrom < messages.length - 1 && weight > this.maxMessages) weight -= messageWeight(messages[keepFrom++] as ChatMessage);
			const dropped = messages.splice(0, keepFrom);
			droppedImages = dropped.flatMap((m) => (m.image ? [m.image.id] : []));
			snapshot = `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`;
		}
		const line = `${JSON.stringify(message)}\n`;
		await this.serialize(`history:${key}`, async () => {
			await mkdir(this.paths.history, { recursive: true, mode: 0o700 });
			if (snapshot === undefined) {
				await appendFile(file, line, { mode: 0o600 });
				return;
			}
			const temp = `${file}.${process.pid}.tmp`;
			await writeFile(temp, snapshot, { mode: 0o600 });
			await rename(temp, file);
			// Images of messages that just left the history would otherwise stay on disk forever.
			for (const id of droppedImages) await this.deleteImage(id);
		});
		return message;
	}

	/**
	 * Updates how a tool call finished. Looks only at the newest messages (a call finishes soon after it starts),
	 * records the change as one appended line, and returns the updated message, or undefined when there is nothing to update.
	 */
	async patchTool(key: string, callId: string, changeOrFn: Partial<ToolInfo> | ((tool: ToolInfo) => Partial<ToolInfo>), onlyIf?: (tool: ToolInfo) => boolean): Promise<ChatMessage | undefined> {
		const messages = await this.history(key);
		let target: ChatMessage | undefined;
		for (let i = messages.length - 1; i >= 0 && i >= messages.length - 1000; i--) {
			const candidate = messages[i] as ChatMessage;
			if (candidate.tool?.callId === callId) {
				target = candidate;
				break;
			}
		}
		if (!target?.tool || (onlyIf && !onlyIf(target.tool))) return undefined;
		const change = typeof changeOrFn === "function" ? changeOrFn(target.tool) : changeOrFn;
		target.tool = { ...target.tool, ...change };
		const line = `${JSON.stringify({ patch: target.id, tool: change })}\n`;
		await this.serialize(`history:${key}`, async () => {
			await mkdir(this.paths.history, { recursive: true, mode: 0o700 });
			await appendFile(this.historyFile(key), line, { mode: 0o600 });
		});
		return target;
	}

	/** Tool calls still marked running among the newest messages (used when an agent stops or disconnects). */
	async runningTools(key: string): Promise<string[]> {
		const messages = await this.history(key);
		return messages.slice(-300).flatMap((m) => (m.tool?.state === "running" ? [m.tool.callId] : []));
	}

	async tail(key: string, limit = 200): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
		const messages = await this.history(key);
		return { messages: messages.slice(-limit), hasMore: messages.length > limit };
	}

	async older(key: string, beforeSeq: number, limit = 100): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
		const messages = (await this.history(key)).filter((message) => message.seq < beforeSeq);
		return { messages: messages.slice(-limit), hasMore: messages.length > limit };
	}

	/** The messages after `afterSeq`, oldest first, at most `limit`. */
	async newer(key: string, afterSeq: number, limit = 100): Promise<{ messages: ChatMessage[]; hasNewer: boolean }> {
		const messages = await this.history(key);
		// Sequence numbers ascend, so the first newer message is found from the end.
		let start = messages.length;
		while (start > 0 && (messages[start - 1] as ChatMessage).seq > afterSeq) start--;
		return { messages: messages.slice(start, start + limit), hasNewer: messages.length > start + limit };
	}

	/** A window around one message (`before` messages before it, `after` after it), or undefined when it is no longer in the history. */
	async around(key: string, id: string, before = 60, after = 60): Promise<{ messages: ChatMessage[]; hasMore: boolean; hasNewer: boolean } | undefined> {
		const messages = await this.history(key);
		const index = messages.findIndex((message) => message.id === id);
		if (index < 0) return undefined;
		const start = Math.max(0, index - before);
		const end = Math.min(messages.length, index + after + 1);
		return { messages: messages.slice(start, end), hasMore: start > 0, hasNewer: end < messages.length };
	}

	async getMessage(key: string, id: string): Promise<ChatMessage | undefined> {
		return (await this.history(key)).find((message) => message.id === id);
	}

	async lastSeq(key: string): Promise<number> {
		const messages = await this.history(key);
		return messages[messages.length - 1]?.seq ?? 0;
	}

	async lastMessageAt(key: string): Promise<string | undefined> {
		const messages = await this.history(key);
		return messages[messages.length - 1]?.ts;
	}

	/** Assistant or image messages newer than the user's read cursor. */
	async unread(user: string, key: string): Promise<number> {
		const cursor = this.state.users[user]?.lastRead[key] ?? 0;
		const messages = await this.history(key);
		let count = 0;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (!message || message.seq <= cursor) break;
			if (message.role === "assistant" || message.role === "image") count++;
		}
		return count;
	}

	// ── marks ──────────────────────────────────────────────────────────────────

	/**
	 * When and by whom a mark closed for this viewer, if it did: a shared close
	 * (bookmarks, human highlights, older marks), the viewer's own clear, or an
	 * answer to a flag. The earliest one counts.
	 */
	private closure(mark: Mark, viewer: string): { at: number; by: string; answered: boolean } | undefined {
		const found: Array<{ at: number; by: string; answered: boolean }> = [];
		const add = (iso: string | undefined, by: string | undefined, answered: boolean) => {
			const at = Date.parse(iso ?? "");
			if (Number.isFinite(at)) found.push({ at, by: by ?? "", answered });
		};
		if (mark.state === "cleared") add(mark.clearedAt ?? mark.at, mark.clearedBy, false);
		if (mark.clears?.[viewer]) add(mark.clears[viewer], viewer, false);
		if (mark.kind === "flag" && mark.answeredAt) add(mark.answeredAt, mark.answeredBy, true);
		found.sort((a, b) => a.at - b.at);
		return found[0];
	}

	/** Whether a flag or highlight is addressed to the viewer (or to everyone). */
	isFor(mark: Mark, viewer: string): boolean {
		if (mark.kind === "bookmark") return mark.owner === viewer;
		return !mark.to || mark.to.includes("all") || mark.to.includes(viewer);
	}

	/**
	 * The viewer's marks, each with state, clearedBy/clearedAt, answered and
	 * forYou worked out for that viewer. Other users' bookmarks, and marks whose
	 * closure is past its retention for this viewer, are left out.
	 */
	marksFor(key: string, viewer: string, now = Date.now()): Mark[] {
		const result: Mark[] = [];
		for (const mark of this.state.marks) {
			if (mark.agentKey !== key || (mark.kind === "bookmark" && mark.owner !== viewer)) continue;
			const closed = this.closure(mark, viewer);
			if (closed && now - closed.at >= CLEARED_TTL_MS) continue;
			const { clears: _clears, ...rest } = mark;
			const { clearedBy: _by, clearedAt: _at, ...base } = rest;
			result.push({
				...base,
				state: closed ? "cleared" : "set",
				...(closed ? { clearedBy: closed.by, clearedAt: new Date(closed.at).toISOString() } : {}),
				...(closed?.answered ? { answered: true } : {}),
				forYou: this.isFor(mark, viewer),
			});
		}
		return result;
	}

	/**
	 * Deletes marks that every addressee has closed and whose retention has
	 * passed, and returns the agent keys whose boards changed. `users` is every
	 * configured user id, used to resolve "everyone".
	 */
	pruneCleared(users: string[], now = Date.now()): string[] {
		const affected = new Set<string>();
		const kept: Mark[] = [];
		for (const mark of this.state.marks) {
			// Users who no longer exist cannot see the mark, so they do not hold it back.
			const audience = mark.kind === "bookmark" ? [mark.owner ?? ""] : (!mark.to || mark.to.includes("all") ? users : mark.to.filter((id) => users.includes(id)));
			const gone =
				audience.every((viewer) => {
					const closed = this.closure(mark, viewer);
					return closed !== undefined && now - closed.at >= CLEARED_TTL_MS;
				});
			if (gone) affected.add(mark.agentKey);
			else kept.push(mark);
		}
		if (affected.size > 0) {
			this.state.marks = kept;
			this.touch();
		}
		return [...affected];
	}

	/** The viewer's open flag count and newest flag title, and open highlights, counting only what is addressed to them. */
	flagSummary(key: string, viewer: string): { flags: number; flagTitle?: string; highlights: number; bookmarks: number } {
		let flags = 0;
		let flagTitle: string | undefined;
		let highlights = 0;
		let bookmarks = 0;
		for (const mark of this.state.marks) {
			// isFor() also keeps other people's bookmarks out: a bookmark is for its owner only.
			if (mark.agentKey !== key || !this.isFor(mark, viewer) || this.closure(mark, viewer)) continue;
			if (mark.kind === "flag") {
				flags++;
				flagTitle = mark.title;
			} else if (mark.kind === "bookmark") bookmarks++;
			else highlights++;
		}
		return { flags, ...(flagTitle !== undefined ? { flagTitle } : {}), highlights, bookmarks };
	}

	getMark(id: string): Mark | undefined {
		return this.state.marks.find((mark) => mark.id === id);
	}

	/** Creates a set mark unless an equivalent one is already set on that message. */
	addMark(input: {
		agentKey: string;
		messageId: string;
		kind: MarkKind;
		title: string;
		preview: string;
		by: string;
		owner?: string;
		to?: string[];
	}): Mark {
		const same = this.state.marks.filter(
			(mark) =>
				mark.agentKey === input.agentKey &&
				mark.messageId === input.messageId &&
				mark.kind === input.kind &&
				mark.state === "set" &&
				(input.kind !== "bookmark" || mark.owner === input.owner),
		);
		if (input.by === "agent") {
			if (same[0]) return same[0];
		} else {
			// A person marking a message. An agent's highlight that this person removed is only closed for
			// them, so it still counts as "set" in the store: reopen it for them instead of reporting it
			// as already there, or they could never highlight that message again.
			for (const mark of same) {
				if (mark.clears?.[input.by]) {
					delete mark.clears[input.by];
					if (Object.keys(mark.clears).length === 0) delete mark.clears;
					this.touch();
					return mark;
				}
				if (!this.closure(mark, input.by)) return mark;
			}
		}
		const mark: Mark = {
			id: randomUUID(),
			agentKey: input.agentKey,
			messageId: input.messageId,
			kind: input.kind,
			title: input.title,
			preview: input.preview,
			by: input.by,
			...(input.owner !== undefined ? { owner: input.owner } : {}),
			...(input.to?.length ? { to: input.to } : {}),
			at: new Date().toISOString(),
			state: "set",
		};
		this.state.marks.push(mark);
		if (this.state.marks.length > MAX_MARKS) {
			const cleared = this.state.marks.filter((m) => m.state === "cleared");
			const drop = new Set(cleared.slice(0, this.state.marks.length - MAX_MARKS).map((m) => m.id));
			this.state.marks = this.state.marks.filter((m) => !drop.has(m.id));
		}
		this.touch();
		return mark;
	}

	/**
	 * Closes a mark for one user. A flag or highlight written by an agent is cleared
	 * only for that user; bookmarks (owner only) and human highlights close for everyone.
	 * Returns undefined when there is nothing to do.
	 */
	private closeFor(mark: Mark, by: string): boolean {
		if (this.closure(mark, by)) return false;
		const now = new Date().toISOString();
		if (mark.kind === "bookmark") {
			if (mark.owner !== by) return false;
		} else if (mark.by === "agent") {
			(mark.clears ??= {})[by] = now;
			return true;
		}
		mark.state = "cleared";
		mark.clearedBy = by;
		mark.clearedAt = now;
		return true;
	}

	clearMark(id: string, by: string): Mark | undefined {
		const mark = this.getMark(id);
		if (!mark || !this.closeFor(mark, by)) return undefined;
		this.touch();
		return mark;
	}

	/** Clears the viewer's marks of one kind on a message (used to toggle off). */
	clearMarksOnMessage(agentKey: string, messageId: string, kind: MarkKind, by: string): Mark[] {
		const cleared = this.state.marks.filter((mark) => mark.agentKey === agentKey && mark.messageId === messageId && mark.kind === kind && this.closeFor(mark, by));
		if (cleared.length > 0) this.touch();
		return cleared;
	}

	/** Records that someone replied to the flags on a message, closing them for every addressee. */
	answerFlags(agentKey: string, messageId: string, by: string): Mark[] {
		const answered: Mark[] = [];
		for (const mark of this.state.marks) {
			if (mark.agentKey !== agentKey || mark.messageId !== messageId || mark.kind !== "flag" || mark.answeredAt || mark.state === "cleared") continue;
			mark.answeredBy = by;
			mark.answeredAt = new Date().toISOString();
			answered.push(mark);
		}
		if (answered.length > 0) this.touch();
		return answered;
	}

	// ── per-user prefs, aliases, remembered agents ────────────────────────────

	private prefs(user: string): UserPrefs {
		if (!Object.hasOwn(this.state.users, user)) {
			Object.defineProperty(this.state.users, user, { value: { pins: [], lastRead: {} }, enumerable: true, configurable: true, writable: true });
		}
		return this.state.users[user]!;
	}

	modelFavorites(user: string): ModelPreset[] {
		if (!Object.hasOwn(this.state.users, user)) return [];
		const favorites = this.state.users[user]?.modelFavorites;
		return Array.isArray(favorites) ? favorites.slice(0, MAX_MODEL_FAVORITES).flatMap((entry) => parseModelPreset(entry) ?? []) : [];
	}

	setModelFavorite(user: string, preset: ModelPreset, on: boolean): boolean {
		const favorites = this.modelFavorites(user);
		const matches = (entry: ModelPreset): boolean => entry.ref === preset.ref && entry.thinking === preset.thinking;
		if (favorites.some(matches) === on) return true;
		if (on && favorites.length >= MAX_MODEL_FAVORITES) return false;
		this.prefs(user).modelFavorites = on ? [...favorites, preset] : favorites.filter((entry) => !matches(entry));
		this.touch();
		return true;
	}

	isPinned(user: string, key: string): boolean {
		return this.state.users[user]?.pins.includes(key) ?? false;
	}

	hasPin(key: string): boolean {
		return Object.values(this.state.users).some((prefs) => prefs.pins.includes(key));
	}

	isMuted(user: string, key: string): boolean {
		return this.state.users[user]?.muted?.includes(key) ?? false;
	}

	setMuted(user: string, key: string, on: boolean): void {
		const prefs = this.prefs(user);
		const muted = prefs.muted ?? [];
		const has = muted.includes(key);
		if (on === has) return;
		prefs.muted = on ? [...muted, key] : muted.filter((entry) => entry !== key);
		this.touch();
	}

	setPinned(user: string, key: string, on: boolean): void {
		const prefs = this.prefs(user);
		const has = prefs.pins.includes(key);
		if (on && !has) prefs.pins.push(key);
		else if (!on && has) prefs.pins = prefs.pins.filter((pin) => pin !== key);
		else return;
		this.touch();
	}

	setLastRead(user: string, key: string, seq: number): void {
		const prefs = this.prefs(user);
		if ((prefs.lastRead[key] ?? 0) >= seq) return;
		prefs.lastRead[key] = seq;
		this.touch();
	}

	alias(key: string): string | undefined {
		return this.state.aliases[key];
	}

	setAlias(key: string, alias: string | undefined): void {
		const clean = alias?.trim().slice(0, 64);
		if (clean) this.state.aliases[key] = clean;
		else delete this.state.aliases[key];
		this.touch();
	}

	knownAgents(): Record<string, KnownAgent> {
		return this.state.agents;
	}

	setDisconnected(key: string, at: number): void {
		const known = this.state.agents[key];
		if (!known?.ephemeral || known.disconnectedAt !== undefined) return;
		known.disconnectedAt = at;
		this.touch();
	}

	rememberAgent(key: string, info: Omit<KnownAgent, "lastSeen">): void {
		const previous = this.state.agents[key];
		const next: KnownAgent = { ...previous, ...info, lastSeen: new Date().toISOString() };
		if (JSON.stringify({ ...previous, lastSeen: 0 }) === JSON.stringify({ ...next, lastSeen: 0 }) && previous) {
			// Unchanged details: refresh lastSeen in memory, and persist it only occasionally.
			const advanced = Date.parse(next.lastSeen) - Date.parse(previous.lastSeen);
			previous.lastSeen = next.lastSeen;
			if (!(advanced > LAST_SEEN_PERSIST_MS)) return;
			this.touch();
			return;
		}
		this.state.agents[key] = next;
		this.touch();
	}

	// ── retention ──────────────────────────────────────────────────────────────

	/** Every agent the hub holds data for: remembered details or a history file. */
	allAgentKeys(): string[] {
		return [...new Set([...Object.keys(this.state.agents), ...this.histories.keys()])];
	}

	/** Last time the agent was seen or spoke, in ms since the epoch; undefined when nothing is on record. */
	async lastActivity(key: string): Promise<number | undefined> {
		const candidates: number[] = [];
		const seen = Date.parse(this.state.agents[key]?.lastSeen ?? "");
		if (Number.isFinite(seen)) candidates.push(seen);
		const messages = await this.history(key);
		const last = Date.parse(messages[messages.length - 1]?.ts ?? "");
		if (Number.isFinite(last)) candidates.push(last);
		try {
			candidates.push((await stat(this.historyFile(key))).mtimeMs);
		} catch {
			// No history file.
		}
		return candidates.length ? Math.max(...candidates) : undefined;
	}

	/** Deletes everything stored for an agent: history, images, marks, alias, pins, mutes and read positions. */
	async pruneAgent(key: string): Promise<void> {
		const messages = await this.history(key);
		const images = messages.flatMap((m) => (m.image ? [m.image.id] : []));
		await this.serialize(`history:${key}`, async () => {
			// Keep the history as a retryable record of owned image ids until those are gone.
			for (const id of images) await this.deleteImage(id);
			await rm(this.historyFile(key), { force: true });
		});
		this.histories.delete(key);
		delete this.state.agents[key];
		delete this.state.aliases[key];
		this.state.marks = this.state.marks.filter((mark) => mark.agentKey !== key);
		for (const prefs of Object.values(this.state.users)) {
			prefs.pins = prefs.pins.filter((pin) => pin !== key);
			if (prefs.muted) prefs.muted = prefs.muted.filter((entry) => entry !== key);
			delete prefs.lastRead[key];
		}
		this.touch();
	}

	// ── images ─────────────────────────────────────────────────────────────────

	/** `agentKey` is kept beside the image so who may fetch it follows who may see that agent. */
	async saveImage(bytes: Buffer, mediaType: string, filename?: string, agentKey?: string): Promise<ImageRef> {
		const id = randomUUID();
		await mkdir(this.paths.images, { recursive: true, mode: 0o700 });
		await writeFile(join(this.paths.images, id), bytes, { mode: 0o600 });
		await writeFile(join(this.paths.images, `${id}.json`), JSON.stringify({ mediaType, filename, ...(agentKey ? { agentKey } : {}) }), { mode: 0o600 });
		return { id, mediaType, ...(filename ? { filename } : {}), bytes: bytes.length };
	}

	async readImage(id: string): Promise<{ bytes: Buffer; mediaType: string; agentKey?: string } | undefined> {
		if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
		try {
			const meta = JSON.parse(await readFile(join(this.paths.images, `${id}.json`), "utf8")) as { mediaType: string; agentKey?: string };
			return { bytes: await readFile(join(this.paths.images, id)), mediaType: meta.mediaType, ...(typeof meta.agentKey === "string" ? { agentKey: meta.agentKey } : {}) };
		} catch {
			return undefined;
		}
	}

	async deleteImage(id: string): Promise<void> {
		if (!/^[0-9a-f-]{36}$/.test(id)) return;
		await rm(join(this.paths.images, id), { force: true });
		await rm(join(this.paths.images, `${id}.json`), { force: true });
	}

	// ── persistence ────────────────────────────────────────────────────────────

	private touch(): void {
		this.dirty = true;
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = undefined;
			void this.flush();
		}, 200);
		this.saveTimer.unref();
	}

	async flush(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = undefined;
		}
		if (!this.dirty) return;
		this.dirty = false;
		const snapshot = JSON.stringify(this.state);
		await this.serialize("state", async () => {
			await mkdir(this.paths.state, { recursive: true, mode: 0o700 });
			const temp = `${this.paths.stateFile}.${process.pid}.tmp`;
			await writeFile(temp, snapshot, { mode: 0o600 });
			await rename(temp, this.paths.stateFile);
		});
	}
}
