import assert from "node:assert/strict";
import test from "node:test";

import { parseAccess } from "../src/access.ts";
import { parseConfig, type SessionControlsConfig } from "../src/config.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { KEY, KEY2, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

const USERS = ["arnab", "johnny"];
const access = parseAccess({ default: { ephemeral: "chat" } }, USERS);
const controls = {
	enabled: true, users: ["arnab"], piPath: "/usr/local/bin/pi", tmuxPath: "/usr/bin/tmux", profiles: [{ id: "scratch", label: "Scratch", cwd: "/work/scratch" }], maxSessions: 2,
} satisfies SessionControlsConfig;
const match = (id: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "sessionControlResult" }> => m.type === "sessionControlResult" && m.requestId === id;
const ephemeral = { ephemeral: true } as const;
const idle = { busy: false, sessionClose: true };

function latch() {
	let release!: () => void;
	return { promise: new Promise<void>((done) => { release = done; }), release };
}

test("session control overrides are optional, bounded, and do not accept command fields", () => {
	const users = { arnab: { passwordHash: "scrypt$fixture" } };
	assert.equal(parseConfig({ users }).sessionControls, undefined);
	assert.deepEqual(parseConfig({ users, sessionControls: controls }).sessionControls, controls);
	assert.deepEqual(parseConfig({ users, sessionControls: { scratchRoot: "/tmp/scratch" } }).sessionControls,
		{ enabled: true, tmuxPath: "/usr/bin/tmux", maxSessions: 4, scratchRoot: "/tmp/scratch" });
	assert.deepEqual(parseConfig({ users, sessionControls: { users: [], profiles: [] } }).sessionControls?.users, []);
	for (const invalid of [
		{ ...controls, users: ["unknown"] },
		{ ...controls, piPath: "pi" },
		{ ...controls, maxSessions: 0 },
		{ ...controls, enabled: "false" },
		{ ...controls, scratchRoot: "~/pi-scratch" },
		{ ...controls, scratchRoot: "/tmp/#workspace" },
		{ ...controls, profiles: [{ id: "a", label: "A", cwd: "/tmp/;", cmd: "shell" }] },
		{ ...controls, profiles: [{ id: "a", label: "A", cwd: "/tmp/;" }] },
		{ ...controls, profiles: [...controls.profiles, ...controls.profiles] },
	]) assert.throws(() => parseConfig({ users, sessionControls: invalid }), /sessionControls/);
});

test("without sessionControls, chat offers Scratch and close while view stays read-only", async () => {
	const mixed = parseAccess({ users: { arnab: { ephemeral: "chat" }, johnny: { ephemeral: "view" } } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, {
		access: mixed,
		sessionLaunch: async ({ key, profile }) => {
			assert.deepEqual(profile, { id: "scratch", label: "Scratch" });
			await openBridge(fx, key, idle, ephemeral);
		},
	});
	try {
		const chat = await openBrowser(fx, (await login(fx)).cookie!);
		const view = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		assert.deepEqual((await chat.waitFor(agentsMsg)).sessionControls?.profiles, [{ id: "scratch", label: "Scratch" }]);
		assert.equal((await view.waitFor(agentsMsg)).sessionControls, undefined);
		view.send({ type: "startSession", requestId: "view-start", profileId: "scratch" });
		assert.equal((await view.waitFor(match("view-start"))).ok, false);
		chat.send({ type: "startSession", requestId: "start", profileId: "scratch" });
		const started = await chat.waitFor(match("start"));
		assert.ok(started.ok && started.agentKey);
		const key = started.agentKey;
		await chat.waitFor((m) => agentsMsg(m) && agentOf(m, key)?.canCloseSession === true);
		await view.waitFor((m) => agentsMsg(m) && agentOf(m, key)?.access === "view" && agentOf(m, key)?.canCloseSession !== true);
		view.send({ type: "closeSession", requestId: "view-close", agentKey: key });
		assert.equal((await view.waitFor(match("view-close"))).ok, false);
	} finally {
		await fx.cleanup();
	}
});

for (const override of [{ enabled: false }, { users: [] }]) {
	test(`explicit session control restriction ${JSON.stringify(override)} is respected`, async () => {
		const fx = await fixture(undefined, { agents: [] }, {
			access, sessionControls: { enabled: true, maxSessions: 4, tmuxPath: "/usr/bin/tmux", ...override },
		});
		try {
			const chat = await openBrowser(fx, (await login(fx)).cookie!);
			assert.equal((await chat.waitFor(agentsMsg)).sessionControls, undefined);
		} finally {
			await fx.cleanup();
		}
	});
}

test("Scratch labels use a short unique prefix without changing identity or renaming other sessions", async () => {
	const first = "a1b2c3d0-1111-4222-8333-444444444444";
	const second = "a1b2c3d1-1111-4222-8333-444444444444";
	const custom = "a1b2c3d2-1111-4222-8333-444444444444";
	const claimsWrongDirectory = "a1b2c3d3-1111-4222-8333-444444444444";
	let fx = await fixture(undefined, { agents: [] }, { access });
	try {
		for (const key of [first, second]) await openBridge(fx, key, idle, { ...ephemeral, scratch: true, cwd: `/fixture/${key}` });
		await openBridge(fx, custom, idle, { ...ephemeral, cwd: `/fixture/${custom}` });
		await openBridge(fx, claimsWrongDirectory, idle, { ...ephemeral, scratch: true, cwd: "/fixture/custom" });
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		const initial = await browser.waitFor(agentsMsg);
		assert.equal(agentOf(initial, first)?.name, "Scratch · a1b2c3d");
		assert.equal(agentOf(initial, first)?.scratch, true);
		assert.equal(agentOf(initial, second)?.name, "Scratch · a1b2c3d1");
		assert.equal(agentOf(initial, second)?.key, second);
		assert.equal(agentOf(initial, custom)?.name, custom);
		assert.equal(agentOf(initial, custom)?.scratch, undefined);
		assert.equal(agentOf(initial, claimsWrongDirectory)?.name, "custom");
		assert.equal(agentOf(initial, claimsWrongDirectory)?.scratch, undefined);
		await fx.hub.store.appendMessage(second, { role: "user", text: "fixture history" });
		await fx.hub.stop();
		fx = await fixture(fx.dir, fx.registry, { access });
		// Reconnect in reverse order, including a bridge without the new bit.
		await openBridge(fx, second, idle, { ...ephemeral, cwd: `/fixture/${second}` });
		await openBridge(fx, first, idle, { ...ephemeral, scratch: true, cwd: `/fixture/${first}` });
		const reconnected = await openBrowser(fx, (await login(fx)).cookie!);
		const restored = await reconnected.waitFor(agentsMsg);
		assert.equal(agentOf(restored, first)?.name, "Scratch · a1b2c3d");
		assert.equal(agentOf(restored, second)?.name, "Scratch · a1b2c3d1");
		assert.equal(agentOf(restored, second)?.scratch, true);
		assert.equal((await fx.hub.store.tail(second)).messages[0]?.text, "fixture history");
	} finally {
		await fx.cleanup();
	}
});

test("an explicit allowlist restricts starts to its users and fixed profiles ignore browser operands", async () => {
	const began = latch();
	const release = latch();
	const keys: string[] = [];
	const fx = await fixture(undefined, { agents: [] }, {
		access, sessionControls: controls, sessionLaunch: async ({ key, profile, authorized }) => {
			assert.ok(authorized());
			assert.deepEqual(profile, controls.profiles[0]);
			keys.push(key);
			began.release();
			await release.promise;
			await openBridge(fx, key, idle, ephemeral);
		},
	});
	try {
		const manager = await openBrowser(fx, (await login(fx)).cookie!);
		const guest = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		assert.deepEqual((await manager.waitFor(agentsMsg)).sessionControls?.profiles, [{ id: "scratch", label: "Scratch" }]);
		assert.equal((await guest.waitFor(agentsMsg)).sessionControls, undefined);
		guest.send({ type: "startSession", requestId: "guest", profileId: "scratch" });
		assert.equal((await guest.waitFor(match("guest"))).ok, false);
		manager.send({ type: "startSession", requestId: "no-profile", profileId: "/bin/bash" });
		assert.equal((await manager.waitFor(match("no-profile"))).ok, false);
		assert.deepEqual(keys, []);

		const start = { type: "startSession", requestId: "first", profileId: "scratch", cwd: "/untrusted", argv: ["untrusted"] };
		manager.send(start);
		await began.promise;
		manager.send(start);
		manager.send({ ...start, requestId: "second" });
		assert.match((await manager.waitFor(match("second"))).error ?? "", /already starting/);
		release.release();
		const result = await manager.waitFor(match("first"));
		assert.equal(result.ok, true);
		assert.deepEqual(keys, [result.agentKey]);
		manager.send(start);
		manager.send({ type: "startSession", requestId: "barrier", profileId: "unknown" });
		await manager.waitFor(match("barrier"));
		assert.equal(keys.length, 1);
	} finally {
		release.release();
		await fx.cleanup();
	}
});

test("a logout during launch preflight makes the final spawn authorization fail", async () => {
	const began = latch();
	const go = latch();
	let decided!: (allowed: boolean) => void;
	const allowed = new Promise<boolean>((resolve) => { decided = resolve; });
	const fx = await fixture(undefined, { agents: [] }, {
		access, sessionControls: controls, sessionLaunch: async ({ authorized }) => {
			began.release();
			await go.promise;
			decided(authorized());
			throw new Error("fixture refuses to spawn");
		},
	});
	try {
		const cookie = (await login(fx)).cookie!;
		const browser = await openBrowser(fx, cookie);
		browser.send({ type: "startSession", requestId: "signout", profileId: "scratch" });
		await began.promise;
		const response = await fetch(`${fx.base}/api/logout`, { method: "POST", headers: { cookie, origin: fx.base } });
		assert.equal(response.status, 200);
		go.release();
		assert.equal(await allowed, false);
	} finally {
		go.release();
		await fx.cleanup();
	}
});

test("close is explicit, goes to the exact eligible bridge, and denies busy and registered sessions", async () => {
	const fx = await fixture(undefined, { agents: [] }, { access, sessionControls: controls });
	try {
		const manager = await openBrowser(fx, (await login(fx)).cookie!);
		const guest = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		const target = await openBridge(fx, KEY, idle, ephemeral);
		const other = await openBridge(fx, KEY2, { ...idle, waitingForInput: true }, ephemeral);
		await manager.waitFor((m) => agentsMsg(m) && agentOf(m, KEY)?.canCloseSession === true);
		const close = (requestId: string, key = KEY) => ({ type: "closeSession", requestId, agentKey: key });
		guest.send(close("guest"));
		assert.equal((await guest.waitFor(match("guest"))).ok, false);
		manager.send(close("busy", KEY2));
		assert.equal((await manager.waitFor(match("busy"))).ok, false);
		assert.ok(!other.messages.some((m) => m.type === "sessionClose"));

		manager.send(close("target"));
		const routed = await target.waitFor((m) => m.type === "sessionClose");
		assert.ok(routed.type === "sessionClose");
		const reply = { type: "sessionCloseResult", requestId: routed.requestId, ok: true };
		other.send(reply);
		manager.send(close("duplicate"));
		assert.equal((await manager.waitFor(match("duplicate"))).ok, false);
		target.send(reply);
		assert.equal((await manager.waitFor(match("target"))).ok, true);
		assert.equal(target.messages.filter((m) => m.type === "sessionClose").length, 1);
		manager.send({ type: "send", agentKey: KEY, text: "Not a prompt for a closing session" });
		const denied = await manager.waitFor((m) => m.type === "error");
		assert.ok(denied.type === "error" && denied.message === "This session is closing.");
		assert.deepEqual((await fx.hub.store.tail(KEY)).messages, []);

		other.send({ type: "status", status: { ...idle, waitingForInput: false, watches: 1 } });
		await manager.waitFor((m) => agentsMsg(m) && agentOf(m, KEY2)?.watches === 1);
		manager.send(close("watching", KEY2));
		assert.equal((await manager.waitFor(match("watching"))).ok, false);
		other.send({ type: "status", status: { ...idle, watches: 0 } });
		await manager.waitFor((m) => agentsMsg(m) && agentOf(m, KEY2)?.canCloseSession === true);
		fx.registry.agents.push({ sessionId: KEY2, registryId: "fixture-reg", name: "Fixture", teams: [], cwd: "/tmp/fixture", status: "active" });
		// The stale browser snapshot still offers close, but the hub must read
		// the latest registry before doing anything destructive.
		manager.send(close("registered", KEY2));
		assert.equal((await manager.waitFor(match("registered"))).ok, false);
		assert.ok(!other.messages.some((m) => m.type === "sessionClose"));
	} finally {
		await fx.cleanup();
	}
});

test("close cannot overtake a prompt being saved and forwarded", async () => {
	const fx = await fixture(undefined, { agents: [] }, { access, sessionControls: controls });
	const began = latch();
	const go = latch();
	const append = fx.hub.store.appendMessage.bind(fx.hub.store);
	fx.hub.store.appendMessage = async (...args) => {
		began.release();
		await go.promise;
		return await append(...args);
	};
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		const bridge = await openBridge(fx, KEY, idle, ephemeral);
		browser.send({ type: "send", agentKey: KEY, text: "Fixture prompt" });
		await began.promise;
		browser.send({ type: "closeSession", requestId: "racing-close", agentKey: KEY });
		assert.equal((await browser.waitFor(match("racing-close"))).ok, false);
		go.release();
		const prompt = await bridge.waitFor((m) => m.type === "prompt");
		assert.ok(prompt.type === "prompt" && prompt.text === "Fixture prompt");
	} finally {
		go.release();
		await fx.cleanup();
	}
});

test("a listed manager still needs chat permission for ephemerals", async () => {
	const limited = parseAccess({ users: { arnab: { ephemeral: "view" } } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access: limited, sessionControls: controls });
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		await openBridge(fx, KEY, idle, ephemeral);
		const listed = await browser.waitFor((m) => agentsMsg(m) && Boolean(agentOf(m, KEY)));
		assert.ok(agentsMsg(listed));
		assert.equal(listed.sessionControls, undefined);
		assert.equal(agentOf(listed, KEY)?.canCloseSession, undefined);
		browser.send({ type: "closeSession", requestId: "view", agentKey: KEY });
		assert.equal((await browser.waitFor(match("view"))).ok, false);
	} finally {
		await fx.cleanup();
	}
});
