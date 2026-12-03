import { WebSocket } from "ws";

import { PROTOCOL_VERSION } from "../protocol.ts";
import type { AgentStatus, BridgeToHub, HubToBridge, PromptFromWeb } from "../protocol.ts";

const MAX_OUTBOX = 200;
const MAX_BACKOFF_MS = 15_000;

export interface BridgeClientOptions {
	socketPath: string;
	sessionId: string;
	cwd: string;
	/** Current full status; sent on every (re)connect so the hub never holds stale state. */
	status: () => AgentStatus;
	onPrompt: (prompt: PromptFromWeb) => void;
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
		if (message.type === "status" || message.type === "hello") return;
		this.outbox.push(message);
		if (this.outbox.length > MAX_OUTBOX) this.outbox.shift();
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
			} else if (message.type === "error") {
				this.options.onHubError?.(message.message);
			}
		});
		ws.on("error", () => undefined);
		ws.on("close", (code) => {
			if (this.ws !== ws) return;
			this.ws = undefined;
			this.setReady(false);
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
