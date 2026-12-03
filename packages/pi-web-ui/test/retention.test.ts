import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { BridgeToHub, HubToBrowser } from "../src/protocol.ts";
import { messageWeight } from "../src/hub/store.ts";
import { KEY, KEY2, PNG, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

const UNREG = "01a3aaaa-0000-7000-8000-000000000001";
const UNREG2 = "01a3aaaa-0000-7000-8000-000000000002";
const DAY = 24 * 60 * 60 * 1000;

/** Resolves once the hub has received and handled everything this bridge sent so far. */
async function flushBridge(fx: Awaited<ReturnType<typeof fixture>>, ws: { once(e: "pong", l: () => void): unknown; ping(): void }): Promise<void> {
	const pong = new Promise<void>((done) => ws.once("pong", done));
	ws.ping();
	await pong;
	await fx.hub.idle();
}

const historyFiles = async (dir: string): Promise<string[]> => (await readdir(join(dir, "state", "history"))).filter((f) => f.endsWith(".jsonl"));

test("a session that is not in the team registry is neither shown nor recorded, until it registers", async () => {
	const fx = await fixture();
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		await browser.waitFor(agentsMsg);
		const bridge = await openBridge(fx, UNREG);

		bridge.send({ type: "message", role: "assistant", text: "ghost reply" } satisfies BridgeToHub);
		bridge.send({ type: "tool", label: "📄 reading /ghost" } satisfies BridgeToHub);
		bridge.send({ type: "image", mediaType: "image/png", dataBase64: PNG.toString("base64") } satisfies BridgeToHub);
		await flushBridge(fx, bridge.ws);

		browser.send({ type: "pin", agentKey: KEY, on: true });
		const listed = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.deepEqual(listed.agents.map((a) => a.key).sort(), [KEY, KEY2].sort(), "the hidden session is not listed");
		assert.deepEqual(await historyFiles(fx.dir), [], "nothing was written for it");
		assert.equal(fx.hub.store.knownAgents()[UNREG], undefined);
		assert.deepEqual(await readdir(join(fx.dir, "state", "images")), []);

		browser.send({ type: "send", agentKey: UNREG, text: "hello?" });
		const refused = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error");
		assert.equal(refused.message, "Unknown agent");

		// Once it registers it appears (connected) and is recorded from then on; earlier output stays unrecorded.
		fx.registry.agents.push({ sessionId: UNREG, registryId: "r3", name: "Late Agent", teams: [], cwd: "/work/late", status: "active" });
		await fx.hub.syncRegistry();
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m, UNREG)?.connected === true, "registered agent listed");
		bridge.send({ type: "message", role: "assistant", text: "real reply" } satisfies BridgeToHub);
		await flushBridge(fx, bridge.ws);
		const tail = await fx.hub.store.tail(UNREG);
		assert.deepEqual(tail.messages.map((m) => m.text), ["real reply"]);
		assert.deepEqual(await historyFiles(fx.dir), [`${UNREG}.jsonl`]);
		bridge.close();
		browser.close();
	} finally {
		await fx.cleanup();
	}
});

test("registration that happens just before the first message is noticed without waiting for the poll", async () => {
	const fx = await fixture();
	try {
		const bridge = await openBridge(fx, UNREG2);
		// agentic-team registers at session start, so the registry already has it when output begins.
		fx.registry.agents.push({ sessionId: UNREG2, registryId: "r4", name: "Fresh", teams: [], cwd: "/work/fresh", status: "active" });
		bridge.send({ type: "message", role: "user", text: "first prompt", author: { id: "terminal", name: "Terminal", origin: "terminal" } } satisfies BridgeToHub);
		await flushBridge(fx, bridge.ws);
		assert.deepEqual((await fx.hub.store.tail(UNREG2)).messages.map((m) => m.text), ["first prompt"]);
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("agents that left the registry are deleted with their images after 30 days; registered and connected ones never are", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		// KEY stays registered (and old); KEY2 will leave the registry.
		for (const key of [KEY, KEY2]) {
			store.rememberAgent(key, { name: key });
			await store.appendMessage(key, { role: "image", text: "chart", image: await store.saveImage(PNG, "image/png", "c.png") });
		}
		const imageOf = async (key: string) => (await store.tail(key)).messages[0]?.image?.id as string;
		const image2 = await imageOf(KEY2);
		store.setPinned("arnab", KEY2, true);
		store.setAlias(KEY2, "Gone Soon");
		const flagged = await store.appendMessage(KEY2, { role: "assistant", text: "[Review Needed] Q" });
		store.addMark({ agentKey: KEY2, messageId: flagged.id, kind: "flag", title: "Q", preview: "Q", by: "agent" });
		store.setLastRead("arnab", KEY2, 2);

		fx.registry.agents = fx.registry.agents.filter((a) => a.sessionId !== KEY2);
		await fx.hub.syncRegistry();
		const now = Date.now();

		assert.deepEqual(await fx.hub.pruneStaleAgents(now + 29 * DAY), [], "still within 30 days");
		assert.notEqual(await store.readImage(image2), undefined);

		assert.deepEqual(await fx.hub.pruneStaleAgents(now + 31 * DAY), [KEY2], "only the unregistered agent is pruned");
		assert.deepEqual(await historyFiles(fx.dir), [`${KEY}.jsonl`]);
		assert.equal(await store.readImage(image2), undefined, "its image is deleted");
		assert.equal(store.knownAgents()[KEY2], undefined);
		assert.equal(store.alias(KEY2), undefined);
		assert.equal(store.isPinned("arnab", KEY2), false);
		assert.deepEqual(store.marksFor(KEY2, "arnab"), []);
		assert.equal(await store.unread("arnab", KEY2), 0);

		// Far in the future the registered agent is still untouched, and so is a connected one.
		assert.deepEqual(await fx.hub.pruneStaleAgents(now + 500 * DAY), []);
		assert.equal((await store.tail(KEY)).messages.length, 1);
		fx.registry.agents = fx.registry.agents.filter((a) => a.sessionId !== KEY);
		await fx.hub.syncRegistry();
		const bridge = await openBridge(fx, KEY);
		assert.deepEqual(await fx.hub.pruneStaleAgents(now + 500 * DAY), [], "a connected session is kept even when unregistered");
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("images of messages trimmed out of the history are deleted from disk", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		const image = await store.saveImage(PNG, "image/png");
		await store.appendMessage(KEY, { role: "image", text: "old chart", image });
		for (let i = 0; i < 70; i++) await store.appendMessage(KEY, { role: "assistant", text: `m${i}` });
		assert.equal((await store.tail(KEY, 200)).messages.some((m) => m.image), false, "the image message was trimmed away");
		assert.equal(await store.readImage(image.id), undefined);
		assert.deepEqual(await readdir(join(fx.dir, "state", "images")), []);
	} finally {
		await fx.cleanup();
	}
});

test("tool-call chips use a tenth of the history budget, so chatty tool runs do not push out the discussion", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		// The budget is 50 messages (trimmed once it passes 62.5). Chat messages count 1, chips 0.1.
		for (let i = 1; i <= 30; i++) await store.appendMessage(KEY, { role: "assistant", text: `chat ${i}` });
		for (let i = 1; i <= 300; i++) await store.appendMessage(KEY, { role: "tool", text: `🔧 chip ${i}` });
		let kept = (await store.tail(KEY, 1000)).messages;
		assert.equal(kept.filter((m) => m.role === "assistant").length, 30, "weight 60 is under the 62.5 trim line, so the 300 chips evict nothing");
		assert.equal(kept.filter((m) => m.role === "tool").length, 300);

		// Real chat still trims: more chat passes the 1.25x line and the oldest go first.
		for (let i = 31; i <= 70; i++) await store.appendMessage(KEY, { role: "assistant", text: `chat ${i}` });
		kept = (await store.tail(KEY, 1000)).messages;
		const weight = kept.reduce((sum, m) => sum + messageWeight(m), 0);
		// Trimming has hysteresis: it runs past 62.5 and cuts back to the budget of 50.
		assert.ok(weight <= 62.5 + 1e-9, `kept weight ${weight}`);
		assert.equal(kept.at(-1)?.text, "chat 70");
		assert.ok(!kept.some((m) => m.text === "chat 1"), "oldest chat evicted");
	} finally {
		await fx.cleanup();
	}
});
