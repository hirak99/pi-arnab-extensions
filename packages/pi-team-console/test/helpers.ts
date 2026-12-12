import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WebSocket } from "ws";

import type { AccessConfig } from "../src/access.ts";
import { hashPassword } from "../src/auth.ts";
import { DEFAULT_CONFIG, consolePaths } from "../src/config.ts";
import type { ConsoleConfig } from "../src/config.ts";
import { Hub } from "../src/hub/hub.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import type { RegistryAgent } from "../src/hub/registry.ts";
import type { AgentSummary, BridgeToHub, ChatMessage, HubToBridge, HubToBrowser, Mark } from "../src/protocol.ts";
import type { TmuxHint } from "../src/tmux.ts";

export const KEY = "01a1f90a-e00b-7786-a298-913dc193fece";
export const KEY2 = "01a22b9a-1c37-7686-b211-f2fbc46295e0";
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=", "base64");

export interface Fixture {
	hub: Hub;
	base: string;
	port: number;
	dir: string;
	registry: { agents: RegistryAgent[] };
	cleanup: () => Promise<void>;
	restart: () => Promise<Fixture>;
}

export async function fixture(
	existingDir?: string,
	existingRegistry?: { agents: RegistryAgent[] },
	extra: Partial<HubOptions> & { access?: AccessConfig; sessionControls?: ConsoleConfig["sessionControls"]; serverStats?: ConsoleConfig["serverStats"]; push?: ConsoleConfig["push"]; serverName?: string; toolDetails?: boolean; messageDetails?: boolean } = {},
): Promise<Fixture> {
	const dir = existingDir ?? (await mkdtemp(join(tmpdir(), "pwu-")));
	const paths = consolePaths(dir);
	await mkdir(join(dir, "web"), { recursive: true });
	await writeFile(join(dir, "web", "index.html"), "<!doctype html><title>t</title>");
	await writeFile(join(dir, "web", "app.js"), "export {};");
	await writeFile(join(dir, "secret.txt"), "top secret");
	await writeFile(join(dir, "marked.js"), "// marked");
	const config: ConsoleConfig = {
		...DEFAULT_CONFIG,
		server: { ...DEFAULT_CONFIG.server, ...(extra.serverName ? { name: extra.serverName } : {}), host: "127.0.0.1", port: 0, secure: false },
		users: {
			arnab: { displayName: "Arnab", passwordHash: await hashPassword("arnab-password") },
			johnny: { displayName: "Johnny", passwordHash: await hashPassword("johnny-password") },
		},
		...(extra.access ? { access: extra.access } : {}),
		...(extra.sessionControls ? { sessionControls: extra.sessionControls } : {}),
		history: { maxMessagesPerAgent: 50 },
		serverStats: extra.serverStats ?? DEFAULT_CONFIG.serverStats,
		push: extra.push ?? DEFAULT_CONFIG.push,
		toolDetails: extra.toolDetails ?? DEFAULT_CONFIG.toolDetails,
		messageDetails: extra.messageDetails ?? DEFAULT_CONFIG.messageDetails,
	};
	delete extra.access;
	delete extra.sessionControls;
	delete extra.serverStats;
	delete extra.push;
	delete extra.serverName;
	delete extra.toolDetails;
	delete extra.messageDetails;
	const registry = existingRegistry ?? {
		agents: [
			{ sessionId: KEY, registryId: "r1", name: "ML Engineer 1", teams: ["ml"], cwd: "/work/ml", status: "active" as const },
			{ sessionId: KEY2, registryId: "r2", name: "DevOps", teams: ["ops"], cwd: "/work/ops", status: "inactive" as const },
		],
	};
	const hub = new Hub({
		config,
		paths,
		registry: async () => registry.agents,
		webRoot: join(dir, "web"),
		vendor: { "/vendor/marked.js": join(dir, "marked.js") },
		fontsDir: "",
		registryPollMs: 60_000,
		...extra,
	});
	await hub.start();
	const fx: Fixture = {
		hub,
		base: `http://127.0.0.1:${hub.port}`,
		port: hub.port,
		dir,
		registry,
		cleanup: async () => {
			await hub.stop();
			await rm(dir, { recursive: true, force: true });
		},
		restart: async () => {
			await hub.stop();
			return fixture(dir, registry);
		},
	};
	return fx;
}

export async function login(fx: Fixture, user = "arnab", password = `${user}-password`): Promise<{ status: number; cookie?: string; body: any }> {
	const response = await fetch(`${fx.base}/api/login`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ user, password }),
	});
	const setCookie = response.headers.get("set-cookie") ?? undefined;
	return { status: response.status, ...(setCookie ? { cookie: setCookie.split(";")[0] } : {}), body: await response.json() };
}

export class Client<T> {
	readonly messages: T[] = [];
	private waiters: Array<() => void> = [];
	readonly ws: WebSocket;
	constructor(ws: WebSocket) {
		this.ws = ws;
		ws.on("message", (data) => {
			this.messages.push(JSON.parse(data.toString()) as T);
			for (const waiter of this.waiters.splice(0)) waiter();
		});
	}
	send(message: unknown): void {
		this.ws.send(JSON.stringify(message));
	}
	async waitFor<R extends T>(predicate: (message: T) => message is R, label?: string): Promise<R>;
	async waitFor(predicate: (message: T) => boolean, label?: string): Promise<T>;
	async waitFor(predicate: (message: T) => boolean, label = "message"): Promise<T> {
		for (;;) {
			const found = this.messages.find(predicate);
			if (found) return found;
			await new Promise<void>((resolveWait, rejectWait) => {
				const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${label}`)), 5000);
				this.waiters.push(() => {
					clearTimeout(timer);
					resolveWait();
				});
			});
		}
	}
	/** Waits for a message after the current end of the log. */
	async next(predicate: (message: T) => boolean, label?: string): Promise<T> {
		const start = this.messages.length;
		for (;;) {
			const found = this.messages.slice(start).find(predicate);
			if (found) return found;
			await new Promise<void>((resolveWait, rejectWait) => {
				const timer = setTimeout(() => rejectWait(new Error(`timed out waiting for ${label ?? "message"}`)), 5000);
				this.waiters.push(() => {
					clearTimeout(timer);
					resolveWait();
				});
			});
		}
	}
	close(): void {
		this.ws.close();
	}
}

export async function openBrowser(fx: Fixture, cookie: string): Promise<Client<HubToBrowser>> {
	const ws = new WebSocket(`ws://127.0.0.1:${fx.port}/ws`, { headers: { Cookie: cookie, Origin: `http://127.0.0.1:${fx.port}` } });
	const client = new Client<HubToBrowser>(ws);
	await new Promise<void>((resolveOpen, rejectOpen) => {
		ws.once("open", () => resolveOpen());
		ws.once("error", rejectOpen);
		ws.once("unexpected-response", (_req, res) => rejectOpen(new Error(`status ${res.statusCode}`)));
	});
	return client;
}

export async function openBridge(
	fx: Fixture,
	key = KEY,
	status: Record<string, unknown> = { busy: false },
	options: { ephemeral?: true; scratch?: true; cwd?: string; pid?: number; tmux?: TmuxHint } = {},
): Promise<Client<HubToBridge>> {
	const ws = new WebSocket(`ws+unix://${fx.hub.socketPath}:/agent`);
	const client = new Client<HubToBridge>(ws);
	await new Promise<void>((resolveOpen, rejectOpen) => {
		ws.once("open", () => resolveOpen());
		ws.once("error", rejectOpen);
	});
	client.send({ type: "hello", protocol: 1, sessionId: key, cwd: "/work/ml", pid: 123, status, ...options } satisfies BridgeToHub);
	await client.waitFor((m): m is Extract<HubToBridge, { type: "welcome" }> => m.type === "welcome", "welcome");
	return client;
}

export const agentsMsg = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> => m.type === "agents";
export const agentOf = (m: Extract<HubToBrowser, { type: "agents" }>, key = KEY): AgentSummary | undefined => m.agents.find((a) => a.key === key);


/** A PushSubscription as a browser reports it (real P-256 key material), on a Mozilla endpoint. */
export function fakeSubscription(id = "a1"): { endpoint: string; keys: { p256dh: string; auth: string } } {
	const ecdh = createECDH("prime256v1");
	ecdh.generateKeys();
	return {
		endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${id}`,
		keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
	};
}
