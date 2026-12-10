import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_EPHEMERAL, parseAccess } from "../src/access.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { PNG, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

const KEY = "sample-ephemeral-1";
const OTHER = "sample-ephemeral-2";
const DAY = 86_400_000;
const USERS = ["arnab", "johnny"];
const seen = (key: string, want: (a: NonNullable<ReturnType<typeof agentOf>>) => boolean = () => true) => (m: HubToBrowser): boolean => {
	const a = agentsMsg(m) ? agentOf(m, key) : undefined;
	return a !== undefined && want(a);
};
const unseen = (key: string) => (m: HubToBrowser): boolean => agentsMsg(m) && !agentOf(m, key);
const history = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history";
const error = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error";

function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

test("ephemeral lifecycle settings default to 30s and 24h and reject typos", () => {
	assert.deepEqual(parseAccess({ ephemeral: {} }, USERS).ephemeral, { enabled: true, graceSeconds: 30, retentionHours: 24 });
	for (const value of [{ graceMinutes: 5 }, { enabled: "true" }, { graceSeconds: -1 }, { retentionHours: 0 }]) {
		assert.throws(() => parseAccess({ ephemeral: value }, USERS), /access\.ephemeral/);
	}
});

test("new ephemeral sessions remain hidden by the default multi-user ACL", async () => {
	const fx = await fixture(undefined, { agents: [] });
	try {
		const b = await openBrowser(fx, (await login(fx)).cookie!);
		await openBridge(fx, KEY, undefined, { ephemeral: true });
		// A fresh list and a direct request are independently gated.
		const later = await openBrowser(fx, (await login(fx)).cookie!);
		assert.equal(agentOf(await later.waitFor(agentsMsg), KEY), undefined);
		b.send({ type: "open", agentKey: KEY });
		assert.equal((await b.waitFor(error)).message, "Unknown agent");
	} finally {
		await fx.cleanup();
	}
});

test("ephemeral sessions can be viewed or prompted according to ACL and promote without losing history", async () => {
	const access = parseAccess({ users: { arnab: { ephemeral: "chat" }, johnny: { ephemeral: "view" } } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	try {
		const writer = await openBrowser(fx, (await login(fx)).cookie!);
		const viewer = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		const bridge = await openBridge(fx, KEY, { busy: true }, { ephemeral: true, cwd: "/scratch/example" });
		const listed = await writer.waitFor(seen(KEY, (a) => a.ephemeral === true));
		assert.ok(agentsMsg(listed));
		assert.deepEqual([agentOf(listed, KEY)?.name, agentOf(listed, KEY)?.state, agentOf(listed, KEY)?.cwd], ["example", "busy", undefined]);

		writer.send({ type: "send", agentKey: KEY, text: "fixture prompt" });
		const delivered = await bridge.waitFor((m) => m.type === "prompt");
		assert.ok(delivered.type === "prompt");
		assert.equal(delivered.text, "fixture prompt");
		viewer.send({ type: "open", agentKey: KEY });
		assert.equal((await viewer.waitFor(history)).messages[0]?.text, "fixture prompt");
		viewer.send({ type: "send", agentKey: KEY, text: "read-only" });
		assert.match((await viewer.waitFor(error)).message, /view this agent but not message it/);

		await openBridge(fx, OTHER, undefined, { ephemeral: true, cwd: "/other/example" });
		const collision = await writer.waitFor(seen(KEY, (a) => a.name.startsWith("example · ")));
		assert.ok(agentsMsg(collision));
		assert.equal(new Set(collision.agents.map((a) => a.name)).size, 2);

		fx.registry.agents.push({ sessionId: KEY, registryId: "promoted", name: "Registered fixture", teams: [], cwd: "/scratch/example", status: "active" });
		await fx.hub.syncRegistry();
		await writer.waitFor(seen(KEY, (a) => !a.ephemeral && a.name === "Registered fixture" && a.connected));
		assert.equal((await fx.hub.store.tail(KEY)).messages[0]?.text, "fixture prompt");
	} finally {
		await fx.cleanup();
	}
});

test("on registration the team ACL applies to retained ephemeral messages, images and cards", async () => {
	const access = parseAccess({ users: { arnab: { ephemeral: "chat" } } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	try {
		const cookie = (await login(fx, "johnny")).cookie!;
		const teamViewer = await openBrowser(fx, cookie);
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		const store = fx.hub.store;
		const image = await store.saveImage(PNG, "image/png", "fixture.png", KEY);
		await store.appendMessage(KEY, { role: "image", text: "retained fixture image", image });
		bridge.send({ type: "flag", requestId: "promoted-card", kind: "highlight", title: "Retained fixture card", to: ["arnab"] });
		await bridge.waitFor((m) => m.type === "flagResult" && m.ok);
		const fetchImage = () => fetch(`${fx.base}/api/image/${image.id}`, { headers: { cookie } });
		teamViewer.send({ type: "open", agentKey: KEY });
		assert.equal((await teamViewer.waitFor(error)).message, "Unknown agent");
		assert.equal((await fetchImage()).status, 404);

		fx.registry.agents.push({ sessionId: KEY, registryId: "promoted", name: "Promoted fixture", teams: [], cwd: "/work/fixture", status: "active" });
		await fx.hub.syncRegistry();
		await teamViewer.waitFor(seen(KEY, (a) => !a.ephemeral && a.connected));
		teamViewer.send({ type: "open", agentKey: KEY });
		const retained = await teamViewer.waitFor(history);
		assert.ok(retained.messages.some((m) => m.image?.id === image.id));
		assert.ok(retained.marks.some((m) => m.title === "Retained fixture card"));
		const response = await fetchImage();
		assert.equal(response.status, 200);
		assert.match(response.headers.get("cache-control") ?? "", /no-store/);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
	} finally {
		await fx.cleanup();
	}
});

test("an offline ephemeral session expires from lists and direct reads, except for the viewer's review or pin", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" }, ephemeral: { graceSeconds: 1 } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	try {
		const writer = await openBrowser(fx, (await login(fx)).cookie!);
		const reader = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await writer.waitFor(seen(KEY));
		await reader.waitFor(seen(KEY));
		bridge.send({ type: "flag", requestId: "review", kind: "flag", title: "Fixture review", to: ["arnab"] });
		await bridge.waitFor((m) => m.type === "flagResult" && m.ok);
		const gone = reader.next(unseen(KEY), "grace deadline broadcast");
		bridge.close();
		await writer.waitFor(seen(KEY, (a) => !a.connected));
		await gone;
		reader.send({ type: "open", agentKey: KEY });
		assert.equal((await reader.waitFor(error)).message, "Unknown agent");
		writer.send({ type: "open", agentKey: KEY });
		const open = await writer.waitFor(history);
		assert.equal(open.marks[0]?.title, "Fixture review");
		const pinned = writer.next(seen(KEY, (a) => a.pinned));
		writer.send({ type: "pin", agentKey: KEY, on: true });
		await pinned;
		writer.send({ type: "clearMark", markId: open.marks[0]!.id });
		const present = writer.next(seen(KEY, (a) => a.pinned && a.flags === 0));
		await present;
		const removed = writer.next(unseen(KEY));
		writer.send({ type: "pin", agentKey: KEY, on: false });
		await removed;
	} finally {
		await fx.cleanup();
	}
});

test("retention deletes offline unpinned ephemeral data but never prunes a session with a pin", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" }, ephemeral: { ...DEFAULT_EPHEMERAL, graceSeconds: 0 } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	try {
		const b = await openBrowser(fx, (await login(fx)).cookie!);
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await b.waitFor(seen(KEY));
		b.send({ type: "open", agentKey: KEY });
		await b.waitFor(history);
		bridge.send({ type: "image", mediaType: "image/png", dataBase64: PNG.toString("base64") });
		const imageMessage = await b.waitFor((m) => m.type === "message" && m.message.role === "image");
		assert.ok(imageMessage.type === "message" && imageMessage.message.image);
		const image = imageMessage.message.image.id;
		fx.hub.store.setPinned("johnny", KEY, true);
		const gone = b.next(unseen(KEY));
		bridge.close();
		await gone;
		const disconnect = fx.hub.store.knownAgents()[KEY]!.disconnectedAt!;
		assert.ok(Number.isFinite(disconnect));
		assert.deepEqual(await fx.hub.pruneEphemeralAgents(disconnect + DAY + 1), []);
		assert.equal((await fx.hub.store.tail(KEY)).messages[0]?.image?.id, image);
		assert.ok(await fx.hub.store.readImage(image));
		fx.hub.store.setPinned("johnny", KEY, false);
		assert.deepEqual(await fx.hub.pruneEphemeralAgents(disconnect + DAY - 1), []);
		assert.deepEqual(await fx.hub.pruneEphemeralAgents(disconnect + DAY), [KEY]);
		assert.equal(fx.hub.store.knownAgents()[KEY], undefined);
		assert.equal(await fx.hub.store.readImage(image), undefined);
		assert.equal((await fx.hub.store.tail(KEY)).messages.length, 0);
	} finally {
		await fx.cleanup();
	}
});

test("a pin and disconnect time survive restart, and reconnect clears the old retention deadline", async () => {
	const access = parseAccess({ default: { ephemeral: "view" } }, USERS);
	let fx = await fixture(undefined, { agents: [] }, { access });
	try {
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		fx.hub.store.setPinned("arnab", KEY, true);
		fx.hub.store.setDisconnected(KEY, Date.now() - DAY * 2);
		const disconnectedAt = fx.hub.store.knownAgents()[KEY]?.disconnectedAt;
		assert.ok(disconnectedAt);
		await fx.hub.stop();
		bridge.close();
		fx = await fixture(fx.dir, fx.registry, { access });
		const b = await openBrowser(fx, (await login(fx)).cookie!);
		await b.waitFor(seen(KEY, (a) => a.pinned && a.state === "offline"));
		assert.equal(fx.hub.store.knownAgents()[KEY]?.disconnectedAt, disconnectedAt);
		assert.deepEqual(await fx.hub.pruneEphemeralAgents(), []);
		await openBridge(fx, KEY, undefined, { ephemeral: true });
		await b.waitFor(seen(KEY, (a) => a.connected));
		assert.equal(fx.hub.store.knownAgents()[KEY]?.disconnectedAt, undefined);
	} finally {
		await fx.cleanup();
	}
});

test("pruning waits for an old bridge's image write even after replacement and disconnect", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" }, ephemeral: { graceSeconds: 0 } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	const store = fx.hub.store;
	const save = store.saveImage.bind(store);
	const blocked = latch();
	const reached = latch();
	let imageId: string | undefined;
	store.saveImage = async (...args) => {
		reached.resolve();
		await blocked.promise;
		const image = await save(...args);
		imageId = image.id;
		return image;
	};
	const prune = store.pruneAgent.bind(store);
	store.pruneAgent = async (key) => {
		assert.ok(imageId, "the old bridge's image write must settle before pruning");
		await prune(key);
	};
	try {
		const viewer = await openBrowser(fx, (await login(fx)).cookie!);
		const first = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await viewer.waitFor(seen(KEY));
		first.send({ type: "image", mediaType: "image/png", dataBase64: PNG.toString("base64") });
		await reached.promise;
		const replacement = await openBridge(fx, KEY, undefined, { ephemeral: true });
		const gone = viewer.next(unseen(KEY));
		replacement.close();
		await gone;
		const sweep = fx.hub.pruneEphemeralAgents(Date.now() + DAY + 1);
		await new Promise<void>((resolve) => setImmediate(resolve));
		blocked.resolve();
		assert.deepEqual(await sweep, [KEY]);
		assert.equal(await store.readImage(imageId!), undefined);
		assert.equal((await store.tail(KEY)).messages.length, 0);
	} finally {
		blocked.resolve();
		await fx.cleanup();
	}
});

test("a registration arriving after expiry deletion starts is restored without reviving expired data", async () => {
	const access = parseAccess({ default: { ephemeral: "view" }, ephemeral: { graceSeconds: 0 } }, USERS);
	const fx = await fixture(undefined, { agents: [] }, { access });
	const store = fx.hub.store;
	const commit = latch();
	const reached = latch();
	const prune = store.pruneAgent.bind(store);
	store.pruneAgent = async (key) => {
		reached.resolve();
		await commit.promise;
		await prune(key);
	};
	try {
		const viewer = await openBrowser(fx, (await login(fx)).cookie!);
		const first = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await viewer.waitFor(seen(KEY));
		await store.appendMessage(KEY, { role: "assistant", text: "expired fixture message" });
		const gone = viewer.next(unseen(KEY));
		first.close();
		await gone;
		const sweep = fx.hub.pruneEphemeralAgents(Date.now() + DAY + 1);
		await reached.promise;
		fx.registry.agents.push({ sessionId: KEY, registryId: "late-team", name: "Late fixture", teams: [], cwd: "/work/fixture", status: "active" });
		await fx.hub.syncRegistry();
		commit.resolve();
		assert.deepEqual(await sweep, [KEY]);
		await viewer.waitFor(seen(KEY, (a) => !a.ephemeral && a.name === "Late fixture"));
		assert.equal(store.knownAgents()[KEY]?.registryId, "late-team");
		assert.equal((await store.tail(KEY)).messages.length, 0);
	} finally {
		commit.resolve();
		await fx.cleanup();
	}
});

test("an archive the hub never saw as a registered session does not admit an ephemeral row", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" } }, USERS);
	const registry = { agents: [{ sessionId: KEY, registryId: "archived", name: "Archive fixture", teams: [], cwd: "/work/fixture", status: "deleted" as const }] };
	const fx = await fixture(undefined, registry, { access });
	try {
		const b = await openBrowser(fx, (await login(fx)).cookie!);
		assert.equal(agentOf(await b.waitFor(agentsMsg), KEY), undefined);
		assert.equal(fx.hub.store.knownAgents()[KEY], undefined);
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		bridge.send({ type: "listUsers", requestId: "archive" });
		const users = await bridge.waitFor((m) => m.type === "usersResult");
		assert.ok(users.type === "usersResult");
		assert.deepEqual(users.users, []);
		assert.equal(fx.hub.store.knownAgents()[KEY], undefined);
	} finally {
		await fx.cleanup();
	}
});
