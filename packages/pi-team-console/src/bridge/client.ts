import { WebSocket } from "ws";

import { PROTOCOL_VERSION } from "../protocol.ts";
import type { AgentStatus, BridgeToHub, HubToBridge, ModelRequest, PromptFromWeb } from "../protocol.ts";
import type { TmuxHint } from "../tmux.ts";

type Reply = Extract<HubToBridge, { type: "flagResult" | "usersResult" }>;
type RequestFrame = Extract<BridgeToHub, { type: "flag" | "listUsers" }>;

const MAX_OUTBOX = 200;
const MAX_BACKOFF_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5000;

export interface BridgeClientOptions {
	socketPath: string;
	sessionId: string;
	cwd: string;
	/** Current full status; sent on every (re)connect so the hub never holds stale state. */
	status: () => AgentStatus;
	ephemeral?: true;
	scratch?: true;
	tmux?: TmuxHint;
	onPrompt: (prompt: PromptFromWeb) => void;
	onModelRequest?: (request: ModelRequest) => void;
	onSessionClose?: (requestId: string, expiresAt: number, current: () => boolean) => void;
	onConnectionChange?: (connected: boolean) => void;
	onHubError?: (message: string) => void;
	reconnectBaseMs?: number;
}

/**
 * Connection from one Pi session to the hub. It reconnects quietly with backoff,
 * sends a full status snapshot after each connect, and keeps a small bounded
 * outbox so messages produced while the hub is down are delivered afterwards.
 */
export class BridgeClient {
	private readonly options: BridgeClientOptions;
	private ws: WebSocket | undefined;
	private ready = false;
	private stopped = true;
	private attempt = 0;
	private timer: NodeJS.Timeout | undefined;
	private outbox: BridgeToHub[] = [];
	private pending = new Map<string, { resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

	constructor(options: BridgeClientOptions) {
		this.options = options;
	}

	get connected(): boolean {
		return this.ready;
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.connect();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		const ws = this.ws;
		this.ws = undefined;
		this.setReady(false);
		this.outbox = [];
		this.rejectPending("the web UI hub connection was closed");
		ws?.removeAllListeners();
		ws?.on("error", () => undefined);
		ws?.terminate();
	}

	/** Sends now when connected; otherwise queues (oldest dropped past the cap). Status is never queued. */
	send(message: BridgeToHub): void {
		if (this.stopped) return;
		if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify(message));
			return;
		}
		if (message.type === "status" || message.type === "hello" || message.type === "modelCatalogResult" || message.type === "modelApplyResult" || message.type === "sessionCloseResult") return;
		this.outbox.push(message);
		if (this.outbox.length > MAX_OUTBOX) this.outbox.shift();
	}

	/**
	 * Sends a request and waits for the hub's answer (matched by `requestId`). Never
	 * queued: it fails at once when not connected, and after a timeout or a dropped
	 * connection, so a tool call cannot hang.
	 */
	request(frame: RequestFrame, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Reply> {
		if (this.stopped || !this.ready || this.ws?.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error("The web UI hub is not connected right now."));
		}
		const ws = this.ws;
		return new Promise<Reply>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(frame.requestId);
				reject(new Error("The web UI hub did not answer in time."));
			}, timeoutMs);
			timer.unref();
			this.pending.set(frame.requestId, { resolve, reject, timer });
			ws.send(JSON.stringify(frame));
		});
	}

	private rejectPending(reason: string): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(new Error(reason));
		}
		this.pending.clear();
	}

	sendStatus(): void {
		this.send({ type: "status", status: this.options.status() });
	}

	private setReady(value: boolean): void {
		if (this.ready === value) return;
		this.ready = value;
		this.options.onConnectionChange?.(value);
	}

	private connect(): void {
		if (this.stopped) return;
		const ws = new WebSocket(`ws+unix://${this.options.socketPath}:/agent`, { maxPayload: 1024 * 1024 });
		this.ws = ws;
		ws.on("open", () => {
			ws.send(
				JSON.stringify({
					type: "hello",
					protocol: PROTOCOL_VERSION,
					sessionId: this.options.sessionId,
					cwd: this.options.cwd,
					pid: process.pid,
					status: this.options.status(),
					...(this.options.ephemeral ? { ephemeral: true, ...(this.options.scratch ? { scratch: true } : {}) } : {}),
					...(this.options.tmux ? { tmux: this.options.tmux } : {}),
				} satisfies BridgeToHub),
			);
		});
		ws.on("message", (data) => {
			let message: HubToBridge;
			try {
				message = JSON.parse(data.toString()) as HubToBridge;
			} catch {
				return;
			}
			if (message.type === "welcome") {
				this.attempt = 0;
				this.setReady(true);
				const queued = this.outbox.splice(0);
				for (const item of queued) ws.send(JSON.stringify(item));
			} else if (message.type === "prompt") {
				this.options.onPrompt(message);
			} else if (message.type === "modelCatalog" || message.type === "modelApply") {
				this.options.onModelRequest?.(message);
			} else if (message.type === "sessionClose") {
				this.options.onSessionClose?.(message.requestId, message.expiresAt, () => this.ws === ws && this.ready && ws.readyState === WebSocket.OPEN);
			} else if (message.type === "flagResult" || message.type === "usersResult") {
				const entry = this.pending.get(message.requestId);
				if (entry) {
					clearTimeout(entry.timer);
					this.pending.delete(message.requestId);
					entry.resolve(message);
				}
			} else if (message.type === "error") {
				this.options.onHubError?.(message.message);
			}
		});
		ws.on("error", () => undefined);
		ws.on("close", (code) => {
			if (this.ws !== ws) return;
			this.ws = undefined;
			this.setReady(false);
			this.rejectPending("the web UI hub connection was lost");
			// 4001 means another connection for this session replaced us; do not fight it.
			if (code === 4001) {
				this.stopped = true;
				return;
			}
			this.scheduleReconnect();
		});
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.timer) return;
		const base = this.options.reconnectBaseMs ?? 1000;
		const delay = Math.min(MAX_BACKOFF_MS, base * 2 ** Math.min(this.attempt, 5));
		this.attempt++;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.connect();
		}, delay);
		this.timer.unref();
	}
}
