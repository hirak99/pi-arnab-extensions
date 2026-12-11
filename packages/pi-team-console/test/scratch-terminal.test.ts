import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseAccess } from "../src/access.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { ScratchTerminal, tmuxTerminal, type TerminalTransport } from "../src/hub/scratch-terminal.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { agentOf, agentsMsg, fixture, KEY, KEY2, login, openBridge, openBrowser, type Client } from "./helpers.ts";

const access = parseAccess({ default: { agents: "view" }, users: { arnab: { ephemeral: "chat" }, johnny: { ephemeral: "view" } } }, ["arnab", "johnny"]);
const screen = "Fixture terminal only <b>not HTML</b>";
const scratch = { ephemeral: true, scratch: true, cwd: `/fixture/${KEY}` } as const;
const state = (requestId: string, status: "open" | "closed", control?: string) => (m: HubToBrowser) => m.type === "terminalState" &&
	m.requestId === requestId && m.status === status && (control === undefined || (m.status === "open" && m.control === control));
const screenFor = (id: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "terminalScreen" }> => m.type === "terminalScreen" && m.requestId === id;

async function viewChat(client: Client<HubToBrowser>, key = KEY): Promise<void> {
	const history = client.next((m) => m.type === "history" && m.agentKey === key);
	client.send({ type: "open", agentKey: key });
	await history;
}

function channel(client: Client<HubToBrowser>, requestId: string, agentKey = KEY) {
	return (type: string, extra: Record<string, unknown> = {}) => client.send({ type, requestId, agentKey, ...extra });
}

function latch() {
	let release!: () => void;
	const promise = new Promise<void>((done) => { release = done; });
	return { promise, release };
}

async function barrier(client: Client<HubToBrowser>): Promise<void> {
	await viewChat(client);
}

test("terminal uses chat access independently of launcher grants, never exposes a non-Scratch session, and serializes keyboard ownership", async () => {
	let captures = 0;
	const inputs: unknown[] = [];
	const inputSeen = latch();
	const terminalTransport: TerminalTransport = {
		capture: async (pane, allowed) => {
			assert.equal(pane.agentKey, KEY);
			assert.equal(pane.pid, 123);
			assert.equal(allowed(), true);
			captures++;
			return screen;
		},
		input: async (_pane, input, allowed) => {
			assert.ok(allowed());
			inputs.push(input);
			if (inputs.length === 2) inputSeen.release();
		},
	};
	const fx = await fixture(undefined, { agents: [] }, { access, terminalTransport, sessionControls: { enabled: false, users: [], tmuxPath: "/usr/bin/tmux", maxSessions: 2 } });
	try {
		await openBridge(fx, KEY, {}, scratch);
		await openBridge(fx, KEY2, {}, { ephemeral: true, cwd: `/fixture/${KEY2}` });
		const cookie = (await login(fx)).cookie!;
		const first = await openBrowser(fx, cookie);
		const second = await openBrowser(fx, cookie);
		const viewer = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		assert.equal(agentOf(await first.waitFor(agentsMsg))?.terminal, true);
		assert.equal(agentOf(await first.waitFor(agentsMsg), KEY2)?.terminal, undefined);
		assert.equal(agentOf(await viewer.waitFor(agentsMsg))?.terminal, undefined);
		await viewChat(viewer);
		channel(viewer, "view")("terminalOpen");
		await viewer.waitFor(state("view", "closed"));
		channel(first, "not-selected")("terminalOpen");
		await first.waitFor(state("not-selected", "closed"));
		await viewChat(first, KEY2);
		channel(first, "non-scratch", KEY2)("terminalOpen");
		await first.waitFor(state("non-scratch", "closed"));
		assert.equal(captures, 0);

		await Promise.all([viewChat(first), viewChat(second)]);
		const a = channel(first, "a");
		const b = channel(second, "b");
		a("terminalOpen");
		b("terminalOpen");
		assert.equal((await first.waitFor(screenFor("a"))).text, screen);
		assert.equal((await second.waitFor(screenFor("b"))).text, screen);
		a("terminalControl", { on: true });
		await first.waitFor(state("a", "open", "yours"));
		await second.waitFor(state("b", "open", "busy"));
		b("terminalControl", { on: true });
		b("terminalKey", { key: "Enter" });
		channel(viewer, "view")("terminalKey", { key: "Enter" });
		await Promise.all([barrier(second), barrier(viewer)]);
		channel(first, "stale")("terminalKey", { key: "Enter" });
		a("terminalKey", { key: "C-c" });
		a("terminalKey", { key: "-X" });
		for (const text of ["a\nb", "\x1b[A", "\u0085", "\ud800", "🧪".repeat(65)]) a("terminalText", { text });
		a("terminalKey", { key: "Down" });
		a("terminalText", { text: "-l ; #{nope} é" });
		await inputSeen.promise;
		assert.deepEqual(inputs, [{ key: "Down" }, { text: "-l ; #{nope} é" }]);
		const nowAvailable = second.next(state("b", "open", "available"));
		await viewChat(first, KEY2);
		await first.waitFor(state("a", "closed"));
		await nowAvailable;
		b("terminalControl", { on: true });
		await second.waitFor(state("b", "open", "yours"));
		assert.deepEqual((await fx.hub.store.tail(KEY)).messages, []);
		assert.equal(viewer.messages.some((m) => m.type === "terminalScreen"), false);
	} finally {
		await fx.cleanup();
	}
});

test("downgrade from chat to view drops a pending screen and aborts active and queued terminal input", async () => {
	const capturing = latch();
	const releaseCapture = latch();
	const writing = latch();
	const releaseInput = latch();
	let captures = 0;
	let inputs = 0;
	let signal: AbortSignal | undefined;
	let allowedDuringInput: (() => boolean) | undefined;
	const fx = await fixture(undefined, { agents: [] }, { access, terminalTransport: {
		capture: async () => {
			if (++captures === 1) return screen;
			capturing.release();
			await releaseCapture.promise;
			return "late screen must not reach this tab";
		},
		input: async (_pane, _input, allowed, abort) => {
			inputs++;
			signal = abort;
			allowedDuringInput = allowed;
			writing.release();
			await releaseInput.promise;
		},
	} });
	try {
		await openBridge(fx, KEY, {}, scratch);
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		await viewChat(browser);
		const send = channel(browser, "terminal");
		send("terminalOpen");
		await browser.waitFor(screenFor("terminal"));
		send("terminalControl", { on: true });
		await browser.waitFor(state("terminal", "open", "yours"));
		send("terminalKey", { key: "Down" });
		await writing.promise;
		for (let i = 0; i < 50; i++) send("terminalKey", { key: "Up" });
		await barrier(browser);
		await capturing.promise;
		fx.registry.agents.push({ sessionId: KEY, registryId: "fixture", name: "Fixture", cwd: scratch.cwd, teams: [], status: "active" });
		await fx.hub.syncRegistry();
		await browser.waitFor(state("terminal", "closed"));
		assert.equal(signal?.aborted, true);
		assert.equal(allowedDuringInput?.(), false);
		releaseCapture.release();
		releaseInput.release();
		await barrier(browser);
		assert.equal(browser.messages.filter(screenFor("terminal")).length, 1);
		assert.equal(inputs, 1);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.access === "view" && agentOf(m)?.terminal === undefined);
	} finally {
		releaseCapture.release();
		releaseInput.release();
		await fx.cleanup();
	}
});

test("an account cannot monopolize view slots, and keyboard leases expire without input", async () => {
	let time = 0;
	const messages: Array<{ peer: number; message: HubToBrowser }> = [];
	const ready = latch();
	const terminal = new ScratchTerminal<number>({ capture: async () => screen, input: async () => {} }, (peer, message) => {
		messages.push({ peer, message });
		if (peer === 6 && message.type === "terminalScreen") ready.release();
	}, () => time);
	const pane = { agentKey: KEY, pid: 123, tmuxPath: "/usr/bin/tmux", socket: "/fixture/sessions.tmux" };
	const open = (peer: number, user: string) => terminal.open(peer, user, pane, `req-${peer}`, () => true);
	const take = (peer: number) => terminal.handle(peer, { type: "terminalControl", on: true, agentKey: KEY, requestId: `req-${peer}` });
	const timeout = setTimeout(ready.release, 2000);
	try {
		for (let i = 1; i <= 4; i++) assert.ok(open(i, "fixture-one"));
		assert.equal(open(5, "fixture-one"), false);
		assert.ok(open(6, "fixture-two"));
		assert.equal(Array.from({ length: 20 }, () => terminal.admitOpen(3)).filter(Boolean).length, 8);
		await ready.promise;
		assert.ok(messages.some(({ peer, message }) => peer === 6 && screenFor("req-6")(message)));
		take(1);
		take(6);
		assert.ok(!messages.some(({ peer, message }) => peer === 6 && state("req-6", "open", "yours")(message)));
		time = 90_000;
		terminal.validate();
		take(6);
		assert.ok(messages.some(({ peer, message }) => peer === 6 && state("req-6", "open", "yours")(message)));
	} finally {
		clearTimeout(timeout);
		terminal.stop();
	}
});

test("password reload invalidates every affected token and releases its terminal before persistence", async () => {
	const fx = await fixture(undefined, { agents: [] }, { access, terminalTransport: {
		capture: async () => screen, input: async () => {},
	} });
	try {
		await openBridge(fx, KEY, {}, scratch);
		const cookie = (await login(fx)).cookie!;
		const viewerCookie = (await login(fx, "johnny")).cookie!;
		const browser = await openBrowser(fx, cookie);
		await viewChat(browser);
		const send = channel(browser, "terminal");
		send("terminalOpen");
		await browser.waitFor(screenFor("terminal"));
		send("terminalControl", { on: true });
		await browser.waitFor(state("terminal", "open", "yours"));
		const closed = new Promise<number>((done) => browser.ws.once("close", done));
		const reload = fx.hub.reloadConfig({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, port: 0 }, access, users: {
			arnab: { displayName: "Fixture", passwordHash: "replaced-fixture" },
			johnny: { displayName: "Fixture", passwordHash: "replaced-fixture" },
		} });
		assert.ok([cookie, viewerCookie].every((entry) => !fx.hub.sessions.get(entry.split("=")[1])));
		assert.equal(await closed, 4003);
		assert.deepEqual((await reload).passwordChanged.sort(), ["arnab", "johnny"]);
	} finally {
		await fx.cleanup();
	}
});

test("tmux adapter requires the exact private live pane and delivers literal UTF-8 and named keys", { skip: !existsSync("/usr/bin/tmux") }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-term-test-"));
	const socket = join(dir, "sessions.tmux");
	const tmuxPath = "/usr/bin/tmux";
	const cmd = (args: string[]) => promisify(execFile)(tmuxPath, ["-S", socket, "-f", "/dev/null", ...args]);
	const name = `pi-${KEY}`;
	try {
		await cmd(["new-session", "-d", "-s", name, "/bin/cat", "-u"]);
		await cmd(["new-session", "-d", "-s", `pi-${KEY2}`, "/bin/cat", "-u"]);
		const pid = Number((await cmd(["display-message", "-p", "-t", `=${name}:`, "#{pane_pid}"])).stdout);
		assert.ok(pid > 1);
		const pane = { agentKey: KEY, pid, tmuxPath, socket };
		const allowed = () => true;
		const signal = new AbortController().signal;
		await assert.rejects(tmuxTerminal.capture({ ...pane, agentKey: KEY2 }, allowed));
		await assert.rejects(tmuxTerminal.capture({ ...pane, pid: pid + 1 }, allowed));
		await assert.rejects(tmuxTerminal.input({ ...pane, pid: pid + 1 }, { text: "must not appear" }, allowed, signal));
		await assert.rejects(tmuxTerminal.input(pane, { text: "must not appear\n" }, allowed, signal));
		await assert.rejects(tmuxTerminal.capture(pane, () => false));
		await chmod(socket, 0o660);
		await assert.rejects(tmuxTerminal.capture(pane, allowed));
		await chmod(socket, 0o600);
		const literal = "-X ; #{literal} é 🧪";
		await tmuxTerminal.input(pane, { text: literal }, allowed, signal);
		await tmuxTerminal.input(pane, { key: "Enter" }, allowed, signal);
		const captured = await tmuxTerminal.capture(pane, allowed);
		assert.ok(captured.includes(literal));
		assert.ok(!captured.includes("must not appear"));
		const other = (await cmd(["capture-pane", "-p", "-t", `=pi-${KEY2}:`])).stdout;
		assert.ok(!other.includes(literal));
		await cmd(["split-window", "-d", "-t", `=${name}:`, "/bin/sleep", "10"]);
		await assert.rejects(tmuxTerminal.capture(pane, allowed));
		await assert.rejects(tmuxTerminal.input(pane, { key: "Enter" }, allowed, signal));
	} finally {
		await cmd(["kill-server"]).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
});
