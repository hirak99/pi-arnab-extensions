import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";

import { TERMINAL_KEYS, TERMINAL_TEXT_MAX_BYTES } from "../protocol.ts";
import type { TerminalKey, TerminalRequest, TerminalUpdate } from "../protocol.ts";
import { checkTmuxPane, tmuxPaneChecks, type VerifiedTmuxPane } from "./tmux-pane.ts";

const run = promisify(execFile);
const KEYS = new Set<string>(TERMINAL_KEYS);
const SCREEN_LIMIT = 64 * 1024;
const NO_PANE = "__pi_team_console_pane_unavailable__";
const TMUX_OPTIONS = { timeout: 1500, maxBuffer: SCREEN_LIMIT };
const POLL_MS = 400;
const VIEW_LIMIT = 24;
const VIEW_LIMIT_PER_USER = 4;
const PANE_LIMIT = 8;
const INPUT_LIMIT = 16;
const INPUTS_PER_SECOND = 30;
const INPUT_BURST = 12;
const CONTROL_REQUESTS_PER_SECOND = 4;
const CONTROL_BURST = 8;
const KEYBOARD_IDLE_MS = 90_000;

export interface TerminalPane {
	agentKey: string;
	pid: number;
	tmuxPath: string;
	socket: string;
	/** Absent only for legacy Scratch bridges on the hub-owned dedicated server. */
	verified?: VerifiedTmuxPane;
}

type Input = { key: TerminalKey } | { text: string };

export interface TerminalTransport {
	capture: (pane: TerminalPane, allowed: () => boolean) => Promise<string>;
	input: (pane: TerminalPane, input: Input, allowed: () => boolean, signal: AbortSignal) => Promise<void>;
}

export function isScratchId(key: unknown): key is string {
	return typeof key === "string" && key.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key);
}

function validText(text: unknown): text is string {
	return typeof text === "string" && text.length > 0 && text.length <= TERMINAL_TEXT_MAX_BYTES &&
		Buffer.byteLength(text) <= TERMINAL_TEXT_MAX_BYTES && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text);
}

function parseInput(request: TerminalRequest): Input | undefined {
	if (request.type === "terminalKey" && KEYS.has(request.key)) return { key: request.key };
	if (request.type === "terminalText" && validText(request.text)) return { text: request.text };
	return undefined;
}

async function paneCommand(pane: TerminalPane, command: (target: string) => string, allowed: () => boolean, signal?: AbortSignal): Promise<string> {
	const { agentKey, pid, tmuxPath, socket, verified } = pane;
	if (!Number.isSafeInteger(pid) || pid <= 1 || !isAbsolute(socket) || !isAbsolute(tmuxPath) || !allowed()) throw new Error();
	let target: string;
	let checks: ReadonlyArray<readonly [string, string]>;
	if (verified) {
		if (socket !== verified.socket) throw new Error();
		await checkTmuxPane(verified, pid);
		target = verified.paneId;
		checks = tmuxPaneChecks(verified);
	} else {
		if (!isScratchId(agentKey)) throw new Error();
		const info = await lstat(socket);
		if (!info.isSocket() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error();
		const name = `pi-${agentKey}`;
		target = `=${name}:`;
		checks = [["session_name", name], ["session_windows", "1"], ["window_panes", "1"], ["pane_pid", String(pid)], ["pane_dead", "0"]];
	}
	// Recheck pane identity inside tmux as part of the conditional operation.
	const matches = checks.map(([key, value]) => `#{==:#{${key}},${value}}`).reduce((a, b) => `#{&&:${a},${b}}`);
	if (!allowed() || signal?.aborted) throw new Error();
	const { stdout } = await run(tmuxPath, ["-S", socket, "if-shell", "-F", "-t", target, matches,
		command(target), `display-message -p ${NO_PANE}`], { ...TMUX_OPTIONS, signal });
	if (stdout.includes(NO_PANE)) throw new Error();
	return stdout;
}

export const tmuxTerminal: TerminalTransport = {
	capture: async (pane, allowed) => {
		const text = await paneCommand(pane, (target) => `capture-pane -p -t ${target}`, allowed);
		// Never return a shell screen if Pi left the foreground during capture.
		if (pane.verified) await checkTmuxPane(pane.verified, pane.pid);
		return text;
	},
	input: async (pane, input, allowed, signal) => {
		// Only fixed names or hexadecimal bytes enter the tmux command parser.
		// No shell, browser-supplied flags, or control/escape bytes from text.
		const args = "key" in input && KEYS.has(input.key) ? input.key : "text" in input && validText(input.text)
			? `-H ${Array.from(Buffer.from(input.text), (byte) => byte.toString(16).padStart(2, "0")).join(" ")}` : undefined;
		if (!args) throw new Error();
		await paneCommand(pane, (target) => `send-keys -t ${target} ${args}`, allowed, signal);
	},
};

interface View<Peer> {
	peer: Peer;
	user: string;
	pane: TerminalPane;
	requestId: string;
	allowed: () => boolean;
	ready: boolean;
	digest?: string;
	queue: Input[];
	writer?: AbortController;
	leaseUntil?: number;
	writing: boolean;
}

type Budget<Peer> = Map<Peer, { credits: number; at: number }>;

/** On-demand, top-level scratch screen snapshots. Nothing here is logged or persisted. */
export class TerminalViews<Peer> {
	private readonly views = new Map<Peer, View<Peer>>();
	private readonly inputBudget: Budget<Peer> = new Map();
	private readonly controlBudget: Budget<Peer> = new Map();
	private readonly writers = new Map<string, View<Peer>>();
	private readonly writesInFlight = new Set<string>();
	private timer: NodeJS.Timeout | undefined;
	private capturing = false;
	private readonly transport: TerminalTransport;
	private readonly send: (peer: Peer, message: TerminalUpdate) => void;
	private readonly now: () => number;

	constructor(transport: TerminalTransport, send: (peer: Peer, message: TerminalUpdate) => void, now = () => performance.now()) {
		this.transport = transport;
		this.send = send;
		this.now = now;
	}

	admitOpen(peer: Peer): boolean {
		return this.spend(this.controlBudget, peer, CONTROL_REQUESTS_PER_SECOND, CONTROL_BURST);
	}

	open(peer: Peer, user: string, pane: TerminalPane, requestId: string, allowed: () => boolean): boolean {
		const current = this.views.get(peer);
		if (current?.requestId === requestId && current.pane.agentKey === pane.agentKey) return true;
		this.close(peer);
		const views = [...this.views.values()];
		const keys = new Set(views.map((v) => v.pane.agentKey));
		if (views.length >= VIEW_LIMIT || views.filter((v) => v.user === user).length >= VIEW_LIMIT_PER_USER ||
			(!keys.has(pane.agentKey) && keys.size >= PANE_LIMIT)) return false;
		this.views.set(peer, { peer, user, pane, requestId, allowed, ready: false, queue: [], writing: false });
		this.schedule(0);
		return true;
	}

	private channel(view: View<Peer>): { agentKey: string; requestId: string } {
		return { agentKey: view.pane.agentKey, requestId: view.requestId };
	}

	private valid(view: View<Peer>): boolean {
		return this.views.get(view.peer) === view && view.allowed();
	}

	private state(view: View<Peer>): void {
		if (!view.ready || !this.valid(view)) return;
		const owner = this.writers.get(view.pane.agentKey);
		this.send(view.peer, { type: "terminalState", ...this.channel(view), status: "open", control: owner === view ? "yours" : owner ? "busy" : "available" });
	}

	private updateOwners(key: string): void {
		for (const view of this.views.values()) if (view.pane.agentKey === key) this.state(view);
	}

	private release(view: View<Peer>): void {
		if (this.writers.get(view.pane.agentKey) !== view) return;
		this.writers.delete(view.pane.agentKey);
		view.writer?.abort();
		delete view.writer;
		delete view.leaseUntil;
		view.queue.length = 0;
		this.updateOwners(view.pane.agentKey);
	}

	close(peer: Peer, error?: string): void {
		const view = this.views.get(peer);
		if (!view) return;
		this.views.delete(peer);
		this.release(view);
		this.send(peer, { type: "terminalState", ...this.channel(view), status: "closed", ...(error ? { error } : {}) });
		if (!this.views.size) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	forget(peer: Peer): void {
		this.close(peer);
		this.controlBudget.delete(peer);
		this.inputBudget.delete(peer);
	}

	stop(): void {
		for (const peer of this.views.keys()) this.forget(peer);
		this.controlBudget.clear();
		this.inputBudget.clear();
	}

	private check(view: View<Peer>): void {
		if (!this.valid(view)) this.close(view.peer, "This terminal is no longer available.");
		else if (view.leaseUntil !== undefined && view.leaseUntil <= this.now()) this.release(view);
	}

	validate(): void {
		for (const view of this.views.values()) this.check(view);
	}

	handle(peer: Peer, request: TerminalRequest): void {
		const view = this.views.get(peer);
		if (!view || request.agentKey !== view.pane.agentKey || request.requestId !== view.requestId) return;
		if (request.type === "terminalClose") return this.close(peer);
		this.check(view);
		if (this.views.get(peer) !== view || !view.ready) return;
		if (request.type === "terminalControl") {
			if (request.on === false) this.release(view);
			if (request.on === true && this.admitOpen(peer)) {
				const key = view.pane.agentKey;
				const owner = this.writers.get(key);
				if (owner) this.check(owner);
				if (!this.writers.has(key)) {
					this.writers.set(key, view);
					view.writer = new AbortController();
					view.leaseUntil = this.now() + KEYBOARD_IDLE_MS;
					this.updateOwners(key);
				} else this.state(view);
			}
			return;
		}
		const input = parseInput(request);
		if (!input || !view.writer || view.queue.length >= INPUT_LIMIT || !this.spend(this.inputBudget, peer, INPUTS_PER_SECOND, INPUT_BURST)) return;
		view.leaseUntil = this.now() + KEYBOARD_IDLE_MS;
		view.queue.push(input);
		void this.drain(view);
	}

	private spend(budget: Budget<Peer>, peer: Peer, perSecond: number, burst: number): boolean {
		const now = this.now();
		const rate = budget.get(peer) ?? { at: now, credits: burst };
		rate.credits = Math.min(burst, rate.credits + (now - rate.at) * perSecond / 1000);
		rate.at = now;
		budget.set(peer, rate);
		if (rate.credits < 1) return false;
		rate.credits--;
		return true;
	}

	private async drain(view: View<Peer>): Promise<void> {
		const key = view.pane.agentKey;
		const writer = view.writer;
		if (!writer || view.writing || this.writesInFlight.has(key)) return;
		view.writing = true;
		this.writesInFlight.add(key);
		const allowed = () => this.valid(view) && view.writer === writer && !writer.signal.aborted && (view.leaseUntil ?? 0) > this.now();
		try {
			let input: Input | undefined;
			while (allowed() && (input = view.queue.shift())) await this.transport.input(view.pane, input, allowed, writer.signal);
		} catch {
			if (allowed()) this.close(view.peer, "Terminal input could not be delivered.");
		} finally {
			view.writing = false;
			this.writesInFlight.delete(key);
			const owner = this.writers.get(key);
			if (owner) this.check(owner);
			const next = this.writers.get(key);
			if (next?.queue.length) void this.drain(next);
		}
	}

	private schedule(delay: number): void {
		if (!this.views.size || this.timer || this.capturing) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.capture();
		}, delay);
		this.timer.unref();
	}

	private async capture(): Promise<void> {
		this.capturing = true;
		try {
			this.validate();
			const byPane = new Map<string, View<Peer>[]>();
			for (const view of this.views.values()) {
				const id = JSON.stringify(view.pane);
				const existing = byPane.get(id);
				if (existing) existing.push(view);
				else byPane.set(id, [view]);
			}
			await Promise.all([...byPane.values()].map(async (group) => {
				let text: string;
				try {
					text = await this.transport.capture(group[0]!.pane, () => group.some((view) => this.valid(view)));
					if (Buffer.byteLength(text) > SCREEN_LIMIT) throw new Error();
				} catch {
					for (const view of group) if (this.views.get(view.peer) === view) this.close(view.peer, "The Pi pane could not be reached safely.");
					return;
				}
				const digest = createHash("sha256").update(text).digest("base64");
				for (const view of group) {
					if (!this.valid(view)) continue;
					if (!view.ready) {
						view.ready = true;
						this.state(view);
					}
					if (view.digest === digest) continue;
					view.digest = digest;
					this.send(view.peer, { type: "terminalScreen", ...this.channel(view), text });
				}
			}));
		} finally {
			this.capturing = false;
			this.schedule(POLL_MS);
		}
	}
}
