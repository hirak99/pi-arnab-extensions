import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";

import { WebSocket } from "ws";

import { LoginThrottle, hashPassword } from "../src/auth.ts";
import { DEFAULT_CONFIG, consolePaths } from "../src/config.ts";
import type { ConsoleConfig } from "../src/config.ts";
import { Hub } from "../src/hub/hub.ts";
import type { BridgeToHub, ChatMessage, HubToBridge, HubToBrowser, Mark } from "../src/protocol.ts";
import { KEY, KEY2, PNG, agentOf, agentsMsg, fakeSubscription, fixture, login, openBridge, openBrowser } from "./helpers.ts";
import type { Fixture } from "./helpers.ts";

test("login sets a hardened cookie, throttles brute force, and logout revokes the session", async () => {
	let now = 1_000_000;
	const fx = await fixture(undefined, undefined, { throttle: new LoginThrottle(() => now) });
	try {
		const bad = await login(fx, "arnab", "wrong-password");
		assert.equal(bad.status, 401);
		assert.equal((await login(fx, "nobody", "x")).status, 401);

		// The same user must wait three seconds after a failure, even with the right password.
		const tooSoon = await login(fx);
		assert.equal(tooSoon.status, 429);
		assert.equal(tooSoon.body.retryAfter, 3);
		assert.equal(tooSoon.cookie, undefined);
		now += 2999;
		assert.equal((await login(fx)).status, 429, "refused attempts do not extend the wait");
		now += 1;
		const good = await login(fx);
		assert.equal(good.status, 200);
		assert.equal(good.body.user.displayName, "Arnab");
		const raw = await fetch(`${fx.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ user: "johnny", password: "johnny-password" }),
		});
		const cookie = raw.headers.get("set-cookie") ?? "";
		assert.match(cookie, /HttpOnly/);
		assert.match(cookie, /SameSite=Strict/);
		assert.doesNotMatch(cookie, /Secure/);

		const me = await fetch(`${fx.base}/api/me`, { headers: { Cookie: good.cookie ?? "" } });
		assert.equal(me.status, 200);
		assert.equal((await fetch(`${fx.base}/api/me`)).status, 401);

		await fetch(`${fx.base}/api/logout`, { method: "POST", headers: { Cookie: good.cookie ?? "" } });
		assert.equal((await fetch(`${fx.base}/api/me`, { headers: { Cookie: good.cookie ?? "" } })).status, 401);

		// Another user is unaffected, and repeated failures never grow the wait beyond three seconds.
		for (let i = 0; i < 12; i++) {
			assert.equal((await login(fx, "johnny", "nope-nope-nope")).status, 401);
			now += 3000;
		}
		assert.equal((await login(fx, "johnny", "johnny-password")).status, 200);

		const wrongType = await fetch(`${fx.base}/api/login`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" });
		assert.equal(wrongType.status, 415);
		const crossOrigin = await fetch(`${fx.base}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
			body: JSON.stringify({ user: "arnab", password: "arnab-password" }),
		});
		assert.equal(crossOrigin.status, 403);
	} finally {
		await fx.cleanup();
	}
});

test("secure mode marks the session cookie Secure", async () => {
	const fx = await fixture();
	await fx.cleanup();
	// Build a second fixture with secure: true by editing config through a fresh hub instance.
	const dir = await mkdtemp(join(tmpdir(), "pwu-secure-"));
	const paths = consolePaths(dir);
	const hub = new Hub({
		config: {
			...DEFAULT_CONFIG,
			server: { ...DEFAULT_CONFIG.server, host: "127.0.0.1", port: 0, secure: true },
			users: { arnab: { displayName: "Arnab", passwordHash: await hashPassword("arnab-password") } },
		},
		paths,
		webRoot: dir,
		vendor: {},
	});
	await hub.start();
	try {
		const response = await fetch(`http://127.0.0.1:${hub.port}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ user: "arnab", password: "arnab-password" }),
		});
		assert.match(response.headers.get("set-cookie") ?? "", /; Secure/);
	} finally {
		await hub.stop();
		await rm(dir, { recursive: true, force: true });
	}
});

test("static files carry security headers and cannot escape the web root", async () => {
	const fx = await fixture();
	try {
		const index = await fetch(`${fx.base}/`);
		assert.equal(index.status, 200);
		assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
		assert.equal(index.headers.get("x-content-type-options"), "nosniff");
		const app = await fetch(`${fx.base}/app.js`);
		assert.equal(app.headers.get("content-type"), "text/javascript; charset=utf-8");
		assert.equal(app.headers.get("cache-control"), "no-store", "app files must not be cached, so updates apply at once");
		assert.equal(index.headers.get("cache-control"), "no-store");
		assert.equal((await fetch(`${fx.base}/vendor/marked.js`)).status, 200);
		assert.equal((await fetch(`${fx.base}/vendor/fonts/x.woff2`)).status, 404);
		assert.equal((await fetch(`${fx.base}/nope.js`)).status, 404);

		// Raw requests avoid client-side path normalization.
		for (const target of ["/../secret.txt", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/vendor/fonts/..%2f..%2fsecret.txt"]) {
			const status = await new Promise<number>((resolveStatus, rejectStatus) => {
				const req = request({ host: "127.0.0.1", port: fx.port, path: target, method: "GET" }, (res) => {
					res.resume();
					resolveStatus(res.statusCode ?? 0);
				});
				req.on("error", rejectStatus);
				req.end();
			});
			assert.notEqual(status, 200, target);
		}
		assert.equal((await fetch(`${fx.base}/`, { method: "DELETE" })).status, 405);
	} finally {
		await fx.cleanup();
	}
});

test("the browser socket requires a session and a same-origin Origin header", async () => {
	const fx = await fixture();
	try {
		const { cookie } = await login(fx);
		await assert.rejects(openBrowser(fx, ""), /status 403/);
		const ws = new WebSocket(`ws://127.0.0.1:${fx.port}/ws`, { headers: { Cookie: cookie ?? "", Origin: "https://evil.example" } });
		await new Promise<void>((resolveCheck) => {
			ws.once("unexpected-response", (_req, res) => {
				assert.equal(res.statusCode, 403);
				resolveCheck();
			});
			ws.once("error", () => resolveCheck());
		});
		const browser = await openBrowser(fx, cookie ?? "");
		const hello = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "hello" }> => m.type === "hello");
		assert.equal(hello.user.id, "arnab");
		assert.deepEqual(hello.users, { arnab: "Arnab", johnny: "Johnny" }, "names of all users, to label marks set by others");
		browser.close();
	} finally {
		await fx.cleanup();
	}
});

test("the bridge socket is private and a second hub refuses to take it over", async () => {
	const fx = await fixture();
	try {
		assert.equal((await stat(fx.hub.socketPath)).mode & 0o777, 0o600);
		const second = new Hub({ config: DEFAULT_CONFIG, paths: consolePaths(fx.dir), webRoot: fx.dir, vendor: {} });
		await assert.rejects(second.start(), /already listening/);
	} finally {
		await fx.cleanup();
	}
});

test("agents combine the registry with live bridge status, and chat reaches the agent with attribution", async () => {
	const fx = await fixture();
	try {
		const { cookie } = await login(fx);
		const browser = await openBrowser(fx, cookie ?? "");
		const initial = await browser.waitFor(agentsMsg);
		assert.equal(agentOf(initial)?.state, "offline");
		assert.equal(agentOf(initial)?.name, "ML Engineer 1");
		assert.deepEqual(initial.teams, ["ml", "ops"]);

		const bridge = await openBridge(fx, KEY, { busy: true, activity: "bash", model: "sonnet", jobs: 1 });
		const live = await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		const summary = agentOf(live as Extract<HubToBrowser, { type: "agents" }>);
		assert.equal(summary?.state, "busy");
		assert.equal(summary?.activity, "bash");
		assert.equal(summary?.jobs, 1);

		bridge.send({ type: "status", status: { busy: false } } satisfies BridgeToHub);
		const idle = await browser.next((m) => agentsMsg(m) && agentOf(m)?.state === "idle");
		assert.ok(agentOf(idle as Extract<HubToBrowser, { type: "agents" }>)?.idleSince);

		browser.send({ type: "open", agentKey: KEY });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		browser.send({ type: "send", agentKey: KEY, text: "hello agent" });
		const prompt = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt");
		assert.equal(prompt.text, "hello agent");
		assert.deepEqual(prompt.author, { id: "arnab", name: "Arnab", origin: "web" });
		const echoed = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "user");
		assert.equal(echoed.message.author?.name, "Arnab");

		// Not connected: refused, nothing stored.
		browser.send({ type: "send", agentKey: KEY2, text: "anyone?" });
		const refused = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error");
		assert.match(refused.message, /not connected/);
		browser.send({ type: "send", agentKey: "../../etc/passwd", text: "x" });
		bridge.close();
		browser.close();
	} finally {
		await fx.cleanup();
	}
});

const USERS = ["arnab", "johnny"];
let cardRequests = 0;
/** Posts a flag or highlight card the way the bridge tools do and waits for the hub's answer. */
async function postCard(
	bridge: Awaited<ReturnType<typeof openBridge>>,
	kind: "flag" | "highlight",
	title: string,
	details?: string,
	to: string[] = ["all"],
): Promise<void> {
	const requestId = `card-${++cardRequests}`;
	bridge.send({ type: "flag", requestId, kind, title, to, ...(details ? { details } : {}) } satisfies BridgeToHub);
	const result = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "flagResult" }> => m.type === "flagResult" && m.requestId === requestId);
	assert.equal(result.ok, true, result.error);
}

test("cards create flags and highlights; replying clears a flag; bookmarks stay private", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie ?? "");
		const bridge = await openBridge(fx);
		for (const browser of [arnab, johnny]) {
			browser.send({ type: "open", agentKey: KEY });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		}

		// A tag written in ordinary text is just text: only the tools create marks.
		bridge.send({ type: "message", role: "assistant", text: "[Review Needed] not real\nExample" } satisfies BridgeToHub);
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text.startsWith("[Review Needed] not real"));
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").length, 0);

		await postCard(bridge, "flag", "Decision on Vast AI spend", "Spend is $412.");
		const flagged = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.kind === "flag"),
		);
		const flag = flagged.marks.find((mark) => mark.kind === "flag") as Mark;
		assert.equal(flag.title, "Decision on Vast AI spend");
		assert.equal(flag.state, "set");
		assert.equal(flagged.marks.length, 1);

		const summary = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 1);
		assert.equal(agentOf(summary)?.flagTitle, "Decision on Vast AI spend");

		await postCard(bridge, "highlight", "Accuracy table", "| a | b |");
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.kind === "highlight"));

		// Arnab bookmarks the flagged message; Johnny must not see it.
		arnab.send({ type: "mark", agentKey: KEY, messageId: flag.messageId, kind: "bookmark", on: true });
		const withBookmark = await arnab.next((m) => m.type === "marks" && m.marks.some((mark) => mark.kind === "bookmark"));
		assert.equal((withBookmark as Extract<HubToBrowser, { type: "marks" }>).marks.filter((mark) => mark.kind === "bookmark").length, 1);
		const johnnyView = await johnny.next((m) => m.type === "marks");
		assert.equal((johnnyView as Extract<HubToBrowser, { type: "marks" }>).marks.some((mark) => mark.kind === "bookmark"), false);

		// Replying to the flagged message clears the flag and tells the agent which item it answers.
		arnab.send({ type: "send", agentKey: KEY, text: "Approved up to $300", replyToMessageId: flag.messageId });
		const prompt = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt");
		assert.deepEqual(prompt.replyTo, { title: "Decision on Vast AI spend" });
		const cleared = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.kind === "flag" && mark.state === "cleared"),
		);
		assert.equal(cleared.marks.find((mark) => mark.kind === "flag")?.clearedBy, "arnab");
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 0);

		// keepMark leaves a flag set.
		await postCard(bridge, "flag", "Second question");
		const second = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.title === "Second question"),
		);
		const secondMark = second.marks.find((mark) => mark.title === "Second question") as Mark;
		arnab.send({ type: "send", agentKey: KEY, text: "Still thinking", replyToMessageId: secondMark.messageId, keepMark: true });
		await bridge.next((m) => m.type === "prompt" && m.text === "Still thinking");
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").find((mark) => mark.id === secondMark.id)?.state, "set");

		// Reviewed button.
		arnab.send({ type: "clearMark", markId: secondMark.id });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 0 && agentOf(m)?.highlights === 1);
		bridge.close();
		arnab.close();
		johnny.close();
	} finally {
		await fx.cleanup();
	}
});

test("unread counts follow each user's read cursor; pins and aliases persist across a restart", async () => {
	let fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx);
		for (let i = 1; i <= 3; i++) bridge.send({ type: "message", role: "assistant", text: `reply ${i}` } satisfies BridgeToHub);
		const unread = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.unread === 3);
		assert.equal(agentOf(unread)?.unread, 3);

		arnab.send({ type: "open", agentKey: KEY });
		const history = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		assert.equal(history.messages.length, 3);
		arnab.send({ type: "read", agentKey: KEY, upToSeq: history.messages[1]?.seq ?? 0 });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.unread === 1);

		arnab.send({ type: "pin", agentKey: KEY, on: true });
		arnab.send({ type: "alias", agentKey: KEY, alias: "Beacon" });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.pinned === true && agentOf(m)?.alias === "Beacon");
		const state = fx.hub.store;
		await state.flush();
		bridge.close();
		arnab.close();

		fx = await fx.restart();
		const again = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const restored = await again.waitFor(agentsMsg);
		const summary = agentOf(restored);
		assert.equal(summary?.pinned, true);
		assert.equal(summary?.alias, "Beacon");
		assert.equal(summary?.unread, 1);
		assert.equal(summary?.name, "ML Engineer 1", "the original name always remains");
		again.close();
	} finally {
		await fx.cleanup();
	}
});

test("opening loads 50 history entries including tool chips, then pages backwards by 100 without gaps", async () => {
	const fx = await fixture();
	try {
		fx.hub.store.setMaxMessages(1000);
		for (let seq = 1; seq <= 175; seq++) {
			await fx.hub.store.appendMessage(KEY, { role: seq >= 126 && seq < 175 ? "tool" : "assistant", text: `entry ${seq}` });
		}
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		const history = (m: HubToBrowser) => m.type === "history" && m.agentKey === KEY;
		const firstReply = browser.next(history);
		browser.send({ type: "open", agentKey: KEY });
		const first = await firstReply;
		assert.ok(first.type === "history");
		assert.equal(first.messages.length, 50);
		assert.equal(first.messages.filter((msg) => msg.role === "tool").length, 49);
		assert.equal(first.hasMore, true);

		const olderReply = browser.next(history);
		browser.send({ type: "older", agentKey: KEY, beforeSeq: first.messages[0]?.seq });
		const older = await olderReply;
		assert.ok(older.type === "history" && older.older && older.hasMore);
		assert.equal(older.messages.length, 100);

		const remainingReply = browser.next(history);
		browser.send({ type: "older", agentKey: KEY, beforeSeq: older.messages[0]?.seq });
		const remaining = await remainingReply;
		assert.ok(remaining.type === "history" && remaining.older && !remaining.hasMore);
		assert.deepEqual([...remaining.messages, ...older.messages, ...first.messages].map((msg) => msg.seq),
			Array.from({ length: 175 }, (_, index) => index + 1));
	} finally {
		await fx.cleanup();
	}
});

test("history paginates, is trimmed to the configured maximum, and survives torn lines", async () => {
	let fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		const bridge = await openBridge(fx);
		for (let i = 1; i <= 80; i++) bridge.send({ type: "message", role: "assistant", text: `m${i}` } satisfies BridgeToHub);
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text === "m80");

		// maxMessagesPerAgent is 50; the file is rewritten once it passes 1.25x.
		const tail = await fx.hub.store.tail(KEY, 200);
		assert.ok(tail.messages.length <= 63 && tail.messages.length >= 50, `kept ${tail.messages.length}`);
		const first = tail.messages[0] as ChatMessage;
		const older = await fx.hub.store.older(KEY, first.seq + 20, 5);
		assert.equal(older.messages.length, 5);
		assert.ok(older.hasMore);
		bridge.close();
		arnab.close();

		const file = join(fx.dir, "state", "history", `${KEY}.jsonl`);
		fx = await fx.restart();
		await writeFile(file, `${await readFile(file, "utf8")}{"id":"torn`);
		await fx.hub.stop();
		fx = await fixture(fx.dir, fx.registry);
		const reloaded = await fx.hub.store.tail(KEY, 200);
		assert.equal(reloaded.messages.length, tail.messages.length);
		assert.equal(reloaded.messages.at(-1)?.text, "m80");
	} finally {
		await fx.cleanup();
	}
});

test("images are accepted only when their bytes are a real image, and are served only to signed-in users", async () => {
	const fx = await fixture();
	try {
		const { cookie } = await login(fx);
		const browser = await openBrowser(fx, cookie ?? "");
		const bridge = await openBridge(fx);
		browser.send({ type: "open", agentKey: KEY });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");

		bridge.send({ type: "image", mediaType: "image/png", filename: "../evil.png", dataBase64: Buffer.from("<svg onload=alert(1)>").toString("base64") } satisfies BridgeToHub);
		const rejected = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "error" }> => m.type === "error");
		assert.match(rejected.message, /image rejected/);

		bridge.send({ type: "image", mediaType: "text/html", filename: "../chart.png", caption: "accuracy", dataBase64: PNG.toString("base64") } satisfies BridgeToHub);
		const message = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "image");
		assert.equal(message.message.image?.mediaType, "image/png", "type comes from the bytes, not the caller");
		assert.equal(message.message.image?.filename, "chart.png");
		assert.equal(message.message.text, "accuracy");

		const url = `${fx.base}/api/image/${message.message.image?.id}`;
		assert.equal((await fetch(url)).status, 401);
		const served = await fetch(url, { headers: { Cookie: cookie ?? "" } });
		assert.equal(served.status, 200);
		assert.equal(served.headers.get("content-type"), "image/png");
		assert.match(served.headers.get("content-security-policy") ?? "", /sandbox/);
		assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
		assert.equal((await fetch(`${fx.base}/api/image/not-an-id`, { headers: { Cookie: cookie ?? "" } })).status, 404);
		bridge.close();
		browser.close();
	} finally {
		await fx.cleanup();
	}
});

test("a reconnecting bridge replaces its stale connection, and disconnect marks the agent offline", async () => {
	const fx = await fixture();
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		const first = await openBridge(fx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.connected === true);
		const closed = new Promise<number>((resolveClose) => first.ws.once("close", (code) => resolveClose(code)));
		const second = await openBridge(fx);
		assert.equal(await closed, 4001);
		second.close();
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.state === "offline");
		browser.close();
	} finally {
		await fx.cleanup();
	}
});

test("cleared marks expire after 24 hours while open marks never do", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx)).cookie ?? "");
		const bridge = await openBridge(fx);
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		await postCard(bridge, "flag", "Old question", undefined, ["arnab"]);
		await postCard(bridge, "flag", "Still open", undefined, ["arnab"]);
		const both = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.filter((mark) => mark.kind === "flag").length === 2,
		);
		const old = both.marks.find((mark) => mark.title === "Old question") as Mark;
		arnab.send({ type: "clearMark", markId: old.id });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.id === old.id && mark.state === "cleared"));

		const hour = 60 * 60 * 1000;
		const now = Date.now();
		assert.equal(fx.hub.store.marksFor(KEY, "arnab", now + 23 * hour).length, 2, "still visible just before 24h");
		assert.deepEqual(fx.hub.store.pruneCleared(USERS, now + 23 * hour), []);

		// Expiry hides the cleared mark everywhere, even before the physical prune runs.
		assert.deepEqual(fx.hub.store.marksFor(KEY, "arnab", now + 25 * hour).map((mark) => mark.title), ["Still open"]);

		// The hub prunes, tells viewers of that board, and the open flag survives arbitrarily long.
		const refreshed = arnab.next((m) => m.type === "marks" && !m.marks.some((mark) => mark.id === old.id));
		fx.hub.pruneCleared(now + 25 * hour);
		const after = (await refreshed) as Extract<HubToBrowser, { type: "marks" }>;
		assert.deepEqual(after.marks.map((mark) => mark.title), ["Still open"]);
		assert.equal(fx.hub.store.getMark(old.id), undefined);
		assert.deepEqual(fx.hub.store.pruneCleared(USERS, now + 400 * 24 * hour), []);
		assert.equal(fx.hub.store.marksFor(KEY, "arnab", now + 400 * 24 * hour).length, 1);
		bridge.close();
		arnab.close();
	} finally {
		await fx.cleanup();
	}
});

test("replying to a normal message quotes it cut at a word boundary, and clears nothing", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx)).cookie ?? "");
		const bridge = await openBridge(fx);
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		const long = `The caching bug was ${Array.from({ length: 40 }, (_, i) => `detail${i}`).join(" ")} and that is all.`;
		bridge.send({ type: "message", role: "assistant", text: long } satisfies BridgeToHub);
		const message = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text === long);
		arnab.send({ type: "send", agentKey: KEY, text: "go on", replyToMessageId: message.message.id });
		const prompt = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt");
		const title = prompt.replyTo?.title ?? "";
		assert.ok(title.length <= 120 && title.endsWith("…"), title);
		assert.ok(long.startsWith(title.slice(0, -1)));
		assert.equal(long[title.length - 1], " ", "cut at a word boundary");
		assert.equal(fx.hub.store.flagSummary(KEY, "arnab").flags, 0);

		// A short message is quoted whole.
		bridge.send({ type: "message", role: "assistant", text: "Short answer." } satisfies BridgeToHub);
		const short = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text === "Short answer.");
		arnab.send({ type: "send", agentKey: KEY, text: "ok", replyToMessageId: short.message.id });
		const second = await bridge.next((m) => m.type === "prompt" && m.text === "ok");
		assert.equal((second as Extract<HubToBridge, { type: "prompt" }>).replyTo?.title, "Short answer.");
		bridge.close();
		arnab.close();
	} finally {
		await fx.cleanup();
	}
});

test("reloading the config applies user changes live and signs out removed or re-passworded users", async () => {
	let now = 5_000_000;
	const fx = await fixture(undefined, undefined, { throttle: new LoginThrottle(() => now) });
	try {
		const johnny = await login(fx, "johnny");
		const arnab = await login(fx, "arnab");
		const johnnySocket = await openBrowser(fx, johnny.cookie ?? "");
		const arnabSocket = await openBrowser(fx, arnab.cookie ?? "");
		const johnnyClosed = new Promise<number>((done) => johnnySocket.ws.once("close", (code) => done(code)));
		const arnabClosed = new Promise<number>((done) => arnabSocket.ws.once("close", (code) => done(code)));

		const current = (fx.hub as any).options.config as ConsoleConfig;
		const result = await fx.hub.reloadConfig({
			...current,
			server: { ...current.server, port: current.server.port + 1 },
			users: {
				arnab: { displayName: "Arnab", passwordHash: await hashPassword("a-brand-new-password") },
				carol: { displayName: "Carol", passwordHash: await hashPassword("carol-password") },
			},
			history: { maxMessagesPerAgent: 75 },
		});
		assert.deepEqual(result, { added: ["carol"], removed: ["johnny"], passwordChanged: ["arnab"], restartRequired: true });
		assert.equal(await johnnyClosed, 4003);
		assert.equal(await arnabClosed, 4003);

		// Old sessions are gone; removed user cannot log in; the new password and new user work.
		assert.equal((await fetch(`${fx.base}/api/me`, { headers: { Cookie: johnny.cookie ?? "" } })).status, 401);
		assert.equal((await fetch(`${fx.base}/api/me`, { headers: { Cookie: arnab.cookie ?? "" } })).status, 401);
		assert.equal((await login(fx, "johnny", "johnny-password")).status, 401);
		assert.equal((await login(fx, "arnab", "arnab-password")).status, 401);
		now += 3000;
		assert.equal((await login(fx, "carol", "carol-password")).status, 200);
		assert.equal((await login(fx, "arnab", "a-brand-new-password")).status, 200);

		// The listener keeps working: the running port is retained, not the unapplied one.
		assert.equal(((fx.hub as any).options.config as ConsoleConfig).server.port, current.server.port);
		assert.equal(((fx.hub as any).options.config as ConsoleConfig).history.maxMessagesPerAgent, 75);

		// A reload that changes nothing reports nothing.
		const same = await fx.hub.reloadConfig((fx.hub as any).options.config);
		assert.deepEqual(same, { added: [], removed: [], passwordChanged: [], restartRequired: false });
	} finally {
		await fx.cleanup();
	}
});

test("agents post validated review requests and highlights as marked cards, and can list users", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx)).cookie ?? "");
		const bridge = await openBridge(fx);
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		let n = 0;
		const call = async (frame: Record<string, unknown>) => {
			const requestId = `req-${++n}`;
			bridge.send({ type: "flag", requestId, ...frame } as BridgeToHub);
			return bridge.waitFor((m): m is Extract<HubToBridge, { type: "flagResult" }> => m.type === "flagResult" && m.requestId === requestId);
		};

		// A review request becomes a flagged card; ids are normalised (@, case) and stored.
		const ok = await call({ kind: "flag", title: "  Approve   Vast AI\nspend ", details: "Spend is $412.", to: ["@Johnny"] });
		assert.deepEqual(ok, { type: "flagResult", requestId: "req-1", ok: true });
		const card = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text.startsWith("[Review Needed]"));
		assert.equal(card.message.role, "assistant");
		assert.equal(card.message.text, "[Review Needed] Approve Vast AI spend\nSpend is $412.");
		const flagged = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.kind === "flag"),
		);
		const flag = flagged.marks.find((mark) => mark.kind === "flag") as Mark;
		assert.equal(flag.title, "Approve Vast AI spend");
		assert.equal(flag.by, "agent");
		assert.deepEqual(flag.to, ["johnny"]);
		assert.equal(flag.messageId, card.message.id);
		// It is addressed to Johnny: it counts for him and not for Arnab, who still sees it on the board.
		assert.equal(flag.forYou, false);
		assert.equal(fx.hub.store.flagSummary(KEY, "arnab").flags, 0);
		assert.equal(fx.hub.store.flagSummary(KEY, "johnny").flags, 1);
		assert.equal(fx.hub.store.marksFor(KEY, "johnny").find((mark) => mark.kind === "flag")?.forYou, true);

		// A highlight addressed to "all" is for everyone (and "all" wins over named ids).
		assert.equal((await call({ kind: "highlight", title: "Best run", to: ["all"] })).ok, true);
		assert.equal((await call({ kind: "highlight", title: "Second best", to: ["arnab", "ALL"] })).ok, true);
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.highlights === 2 && agentOf(m)?.flags === 0);
		const everyone = fx.hub.store.marksFor(KEY, "arnab").filter((mark) => mark.kind === "highlight");
		assert.ok(everyone.every((mark) => mark.to?.join() === "all"));

		// Mistakes come back as readable errors and post nothing.
		const before = fx.hub.store.marksFor(KEY, "arnab").length;
		const unknown = await call({ kind: "flag", title: "x", to: ["jhonny"] });
		assert.equal(unknown.ok, false);
		assert.match(unknown.error ?? "", /unknown user id "jhonny"; valid ids: arnab, johnny/);
		assert.equal((await call({ kind: "flag", title: "   ", to: ["all"] })).ok, false);
		assert.match((await call({ kind: "flag", title: "t".repeat(101), to: ["all"] })).error ?? "", /1 to 100 characters/);
		// With more than one user, an addressee is required.
		for (const kind of ["flag", "highlight"]) {
			const missing = await call({ kind, title: "who is this for?" });
			assert.equal(missing.ok, false);
			assert.match(missing.error ?? "", /to is required: .*valid ids: arnab, johnny \(or \["all"\]\)/);
		}
		assert.match((await call({ kind: "flag", title: "x", to: [] })).error ?? "", /must not be empty/);
		assert.equal((await call({ kind: "flag", title: "x", to: [1] })).ok, false);
		assert.equal((await call({ kind: "bookmark", title: "x", to: ["all"] })).ok, false);
		assert.equal((await call({ kind: "flag", title: "x", to: ["all"], details: "d".repeat(20_001) })).ok, false);
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").length, before);

		// The roster.
		bridge.send({ type: "listUsers", requestId: "users-1" } satisfies BridgeToHub);
		const users = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "usersResult" }> => m.type === "usersResult");
		assert.deepEqual(users.users, [{ id: "arnab", displayName: "Arnab" }, { id: "johnny", displayName: "Johnny" }]);
		bridge.close();
		arnab.close();
	} finally {
		await fx.cleanup();
	}
});

test("a session that is not in the registry cannot post cards, and is told why", async () => {
	const fx = await fixture();
	try {
		const bridge = await openBridge(fx, "01a3aaaa-0000-7000-8000-000000000009");
		bridge.send({ type: "flag", requestId: "r", kind: "flag", title: "hello", to: ["all"] } satisfies BridgeToHub);
		const result = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "flagResult" }> => m.type === "flagResult");
		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /team_register/);
		assert.deepEqual(fx.hub.store.knownAgents()["01a3aaaa-0000-7000-8000-000000000009"], undefined);
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("clearing is per person; a reply answers a review for everyone; keepMark answers nothing", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie ?? "");
		const bridge = await openBridge(fx);
		for (const browser of [arnab, johnny]) {
			browser.send({ type: "open", agentKey: KEY });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		}
		const store = fx.hub.store;
		const view = (user: string, title: string) => store.marksFor(KEY, user).find((mark) => mark.title === title);
		const counts = (user: string) => store.flagSummary(KEY, user);

		await postCard(bridge, "flag", "Shared question", undefined, ["all"]);
		await postCard(bridge, "highlight", "Shared result", undefined, ["all"]);
		await postCard(bridge, "flag", "Only Johnny", undefined, ["johnny"]);
		assert.deepEqual([counts("arnab").flags, counts("arnab").highlights], [1, 1]);
		assert.deepEqual([counts("johnny").flags, counts("johnny").highlights], [2, 1]);

		// Arnab dismisses both shared items: they close for him only.
		arnab.send({ type: "clearMark", markId: view("arnab", "Shared question")?.id ?? "" });
		arnab.send({ type: "clearMark", markId: view("arnab", "Shared result")?.id ?? "" });
		await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.title === "Shared result" && mark.state === "cleared"),
		);
		assert.equal(counts("arnab").flags + counts("arnab").highlights, 0);
		assert.equal(view("arnab", "Shared question")?.state, "cleared");
		assert.equal(view("arnab", "Shared question")?.clearedBy, "arnab");
		assert.equal(view("arnab", "Shared question")?.answered, undefined);
		assert.equal(view("johnny", "Shared question")?.state, "set", "Johnny's copy is untouched");
		assert.deepEqual([counts("johnny").flags, counts("johnny").highlights], [2, 1]);
		// Clearing twice is a no-op, and nobody can clear a bookmark that is not theirs.
		assert.equal(store.clearMark(view("arnab", "Shared question")?.id ?? "", "arnab"), undefined);

		// Johnny replies to the shared review: it is answered for everyone, including Arnab (already cleared)
		// and Johnny's own Only-Johnny review is a different item and stays open.
		const shared = view("johnny", "Shared question") as Mark;
		johnny.send({ type: "send", agentKey: KEY, text: "Yes, go ahead", replyToMessageId: shared.messageId });
		await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt" && m.text === "Yes, go ahead");
		await johnny.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.title === "Shared question" && mark.answered === true),
		);
		const answered = view("johnny", "Shared question");
		assert.equal(answered?.state, "cleared");
		assert.equal(answered?.answered, true);
		assert.equal(answered?.clearedBy, "johnny");
		assert.equal(view("johnny", "Only Johnny")?.state, "set");

		// A second review, answered by Johnny while Arnab never looked: it closes for Arnab too.
		await postCard(bridge, "flag", "Pending for both", undefined, ["all"]);
		assert.equal(counts("arnab").flags, 1);
		const pending = view("johnny", "Pending for both") as Mark;
		johnny.send({ type: "send", agentKey: KEY, text: "Looks fine", replyToMessageId: pending.messageId });
		await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((mark) => mark.title === "Pending for both" && mark.answered === true),
		);
		assert.equal(counts("arnab").flags, 0);
		const forArnab = view("arnab", "Pending for both");
		assert.deepEqual([forArnab?.state, forArnab?.answered, forArnab?.clearedBy], ["cleared", true, "johnny"]);

		// keepMark replies leave the review open.
		await postCard(bridge, "flag", "Still thinking", undefined, ["all"]);
		const thinking = view("arnab", "Still thinking") as Mark;
		arnab.send({ type: "send", agentKey: KEY, text: "Let me check", replyToMessageId: thinking.messageId, keepMark: true });
		await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt" && m.text === "Let me check");
		assert.equal(view("arnab", "Still thinking")?.state, "set");
		assert.equal(view("johnny", "Still thinking")?.state, "set");
		bridge.close();
		arnab.close();
		johnny.close();
	} finally {
		await fx.cleanup();
	}
});

test("each person's cleared items expire after 24h for them alone, and a mark is deleted once every addressee has let it go", async () => {
	const fx = await fixture();
	try {
		const bridge = await openBridge(fx);
		await postCard(bridge, "highlight", "Shared result", undefined, ["all"]);
		const store = fx.hub.store;
		const id = store.marksFor(KEY, "arnab")[0]?.id ?? "";
		const hour = 60 * 60 * 1000;
		const t0 = Date.now();

		store.clearMark(id, "arnab");
		assert.equal(store.marksFor(KEY, "arnab", t0 + 23 * hour).length, 1, "still on Arnab's Cleared tab");
		assert.equal(store.marksFor(KEY, "arnab", t0 + 25 * hour).length, 0, "gone for Arnab after 24h");
		assert.equal(store.marksFor(KEY, "johnny", t0 + 25 * hour).length, 1, "still open for Johnny, however long");
		assert.deepEqual(store.pruneCleared(USERS, t0 + 400 * 24 * hour), [], "not deleted while Johnny has not dismissed it");

		store.clearMark(id, "johnny");
		assert.deepEqual(store.pruneCleared(USERS, t0 + 23 * hour), [], "not deleted while someone is within retention");
		assert.deepEqual(store.pruneCleared(USERS, t0 + 25 * hour), [KEY]);
		assert.equal(store.getMark(id), undefined);

		// A mark addressed to a user who was later removed does not live forever.
		await postCard(bridge, "highlight", "Gone user", undefined, ["johnny"]);
		const orphan = store.marksFor(KEY, "johnny").find((mark) => mark.title === "Gone user")?.id ?? "";
		assert.deepEqual(store.pruneCleared(["arnab"], Date.now()), [KEY]);
		assert.equal(store.getMark(orphan), undefined);
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("with a single user, the addressee may be omitted and defaults to them", async () => {
	const fx = await fixture();
	try {
		const current = (fx.hub as any).options.config as ConsoleConfig;
		await fx.hub.reloadConfig({ ...current, users: { arnab: current.users.arnab as ConsoleConfig["users"][string] } });
		const bridge = await openBridge(fx);
		bridge.send({ type: "flag", requestId: "solo-1", kind: "flag", title: "No addressee needed" } satisfies BridgeToHub);
		const result = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "flagResult" }> => m.type === "flagResult");
		assert.equal(result.ok, true, result.error);
		assert.deepEqual(fx.hub.store.marksFor(KEY, "arnab")[0]?.to, ["arnab"]);
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("muting is per person, silences unread only, and survives talking to the agent and a restart", async () => {
	let fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie ?? "");
		const bridge = await openBridge(fx);
		for (let i = 1; i <= 2; i++) bridge.send({ type: "message", role: "assistant", text: `reply ${i}` } satisfies BridgeToHub);
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.unread === 2);

		// Muting zeroes this user's unread and nobody else's.
		arnab.send({ type: "mute", agentKey: KEY, on: true });
		const muted = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.muted === true);
		assert.equal(agentOf(muted)?.unread, 0);
		const others = await johnny.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.unread === 2);
		assert.equal(agentOf(others)?.muted, undefined);

		// Reviews and highlights still count while muted; new replies stay silent.
		await postCard(bridge, "flag", "Still needs you", undefined, ["all"]);
		await postCard(bridge, "highlight", "Still shown", undefined, ["all"]);
		bridge.send({ type: "message", role: "assistant", text: "another reply" } satisfies BridgeToHub);
		const counted = await arnab.waitFor(
			(m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 1 && agentOf(m)?.highlights === 1,
		);
		assert.deepEqual([agentOf(counted)?.muted, agentOf(counted)?.unread], [true, 0]);

		// Talking to a muted agent does not unmute it.
		arnab.send({ type: "send", agentKey: KEY, text: "hello there" });
		await bridge.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt" && m.text === "hello there");
		arnab.send({ type: "pin", agentKey: KEY, on: true });
		const afterTalk = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.pinned === true);
		assert.equal(agentOf(afterTalk)?.muted, true);

		await fx.hub.store.flush();
		bridge.close();
		arnab.close();
		johnny.close();
		fx = await fx.restart();
		const again = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		assert.equal(agentOf(await again.waitFor(agentsMsg))?.muted, true, "persisted");

		// Unmuting brings the real unread count back.
		again.send({ type: "mute", agentKey: KEY, on: false });
		const back = await again.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.muted === undefined && (agentOf(m)?.unread ?? 0) > 0);
		assert.ok((agentOf(back)?.unread ?? 0) >= 3);
		again.close();
	} finally {
		await fx.cleanup();
	}
});

test("an agent whose own turn is idle but has running subagents is waiting, not idle", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx);
		const stateIs = (state: string, subagents: number) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> =>
			agentsMsg(m) && agentOf(m)?.state === state && agentOf(m)?.subagents === subagents;
		const status = (busy: boolean, subagents: number) => bridge.send({ type: "status", status: { busy, subagents } } satisfies BridgeToHub);

		status(false, 0);
		await arnab.waitFor(stateIs("idle", 0));
		// Subagents running while the main turn is idle: tokens are still being spent.
		status(false, 2);
		await arnab.waitFor(stateIs("waiting", 2));
		// Working itself wins, with or without subagents.
		status(true, 2);
		await arnab.waitFor(stateIs("busy", 2));
		status(true, 0);
		await arnab.waitFor(stateIs("busy", 0));
		// The last subagent finishing after the turn ends returns it to idle.
		status(false, 1);
		await arnab.waitFor(stateIs("waiting", 1));
		status(false, 0);
		await arnab.waitFor(stateIs("idle", 0));
		// Going offline is still offline, whatever the last status said.
		status(false, 3);
		await arnab.waitFor(stateIs("waiting", 3));
		bridge.close();
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "offline");
		arnab.close();
	} finally {
		await fx.cleanup();
	}
});

test("task lists from a bridge are validated and bounded, and the counts pass through", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx);
		const many = Array.from({ length: 40 }, (_, i) => ({ id: String(i), subject: `t${i}`, state: "pending" }));
		bridge.send({
			type: "status",
			status: {
				tasks: 40,
				tasksDone: 3,
				taskItems: [{ id: "x".repeat(50), subject: "s".repeat(500), state: "in_progress", blockedBy: ["1", 2, "y".repeat(50)], owner: "o".repeat(200) }, { id: "n", subject: "bad state", state: "weird" }, { id: 5, subject: "bad id", state: "pending" }, null, ...many] as never,
			},
		} satisfies BridgeToHub);
		const m = await arnab.waitFor((x): x is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(x) && (agentOf(x)?.taskItems?.length ?? 0) > 0);
		const agent = agentOf(m);
		assert.equal(agent?.tasks, 40);
		assert.equal(agent?.tasksDone, 3);
		assert.equal(agent?.taskItems?.length, 20);
		assert.deepEqual(agent?.taskItems?.[0], { id: "x".repeat(20), subject: "s".repeat(120), state: "in_progress", blockedBy: ["1", "y".repeat(20)], owner: "o".repeat(60) });
		assert.equal(agent?.taskItems?.[1]?.id, "0", "invalid entries are dropped");
		bridge.send({ type: "status", status: { tasks: 0, tasksDone: 0, taskItems: [] } } satisfies BridgeToHub);
		await arnab.waitFor((x): x is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(x) && agentOf(x)?.tasks === 0 && agentOf(x)?.taskItems === undefined);
		arnab.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("status item lists from a bridge are bounded and cleaned before they reach browsers", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx);
		const many = Array.from({ length: 30 }, (_, i) => ({ name: `job ${i}`, tokens: -5, startedAt: "soon", depth: "deep" }));
		bridge.send({
			type: "status",
			status: { jobs: 30, jobItems: [...many, { name: 7 }, null] as never, subagentItems: [{ name: "x".repeat(500), detail: "d".repeat(500), tokens: 12, depth: 99 }] },
		} satisfies BridgeToHub);
		const m = await arnab.waitFor((x): x is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(x) && (agentOf(x)?.jobItems?.length ?? 0) > 0);
		const agent = agentOf(m);
		assert.equal(agent?.jobs, 30);
		assert.equal(agent?.jobItems?.length, 10);
		// Invalid numbers are dropped rather than passed on.
		assert.deepEqual(agent?.jobItems?.[0], { name: "job 0" });
		assert.equal(agent?.subagentItems?.[0]?.name.length, 120);
		assert.equal(agent?.subagentItems?.[0]?.detail?.length, 80);
		assert.equal(agent?.subagentItems?.[0]?.depth, 20);
		assert.equal(agent?.subagentItems?.[0]?.tokens, 12);
		// An empty list clears the previous one.
		bridge.send({ type: "status", status: { jobs: 0, jobItems: [] } } satisfies BridgeToHub);
		await arnab.waitFor((x): x is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(x) && agentOf(x)?.jobs === 0 && agentOf(x)?.jobItems === undefined);
		arnab.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("board card previews keep line breaks so the browser can render the markdown", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx);
		bridge.send({ type: "flag", requestId: "r1", kind: "flag", title: "Check $\\alpha$", details: "- one\n- two\n\n$$x$$", to: ["arnab"] } satisfies BridgeToHub);
		arnab.send({ type: "open", agentKey: KEY });
		const marks = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks" && m.marks.some((x) => x.title === "Check $\\alpha$"));
		const card = marks.marks.find((x) => x.title === "Check $\\alpha$");
		assert.equal(card?.preview, "- one\n- two\n\n$$x$$");
		arnab.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

// ── server stats ───────────────────────────────────────────────────────────────

import type { StatSource } from "../src/protocol.ts";

const statsOf = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "stats" }> => m.type === "stats";

test("every user receives the configured stats; they start with the first browser and a failing source never blanks the rest", async () => {
	const calls: string[] = [];
	let nowFails = false;
	const fx = await fixture(undefined, undefined, {
		serverStats: {
			sources: [
				{ id: "gpu", label: "GPU", pin: true, everySeconds: 3600, timeoutSeconds: 5, builtin: "gpu" },
				{ id: "claude", label: "Claude", pin: false, everySeconds: 3600, timeoutSeconds: 5, command: ["/bin/true"] },
			],
		},
		statsRun: async (source) => {
			calls.push(source.id);
			if (source.id === "claude" && nowFails) throw new Error("exited with code 1");
			return { meters: [{ id: "u", label: source.label, value: 42, unit: "%", max: 100, critAt: 40 }] };
		},
	});
	try {
		assert.deepEqual(calls, [], "no browser yet, nothing runs");
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie as string);
		const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie as string);
		for (const client of [arnab, johnny]) {
			const message = await client.waitFor(
				(m): m is Extract<HubToBrowser, { type: "stats" }> => m.type === "stats" && m.sources.every((s) => s.meters.length > 0),
				"stats with readings",
			);
			const sources: StatSource[] = message.sources;
			assert.deepEqual(sources.map((s) => [s.id, s.pinned, s.stale, s.meters[0]?.value, s.meters[0]?.level]), [["gpu", true, false, 42, "crit"], ["claude", false, false, 42, "crit"]]);
		}
		assert.deepEqual([...calls].sort(), ["claude", "gpu"], "each source ran once for two viewers");

		nowFails = true;
		const next = arnab.next((m) => statsOf(m) && m.sources.some((s) => s.stale), "stale claude");
		arnab.send({ type: "refreshStats" });
		const stale = (await next) as Extract<HubToBrowser, { type: "stats" }>;
		const claude = stale.sources.find((s) => s.id === "claude");
		assert.deepEqual({ stale: claude?.stale, error: claude?.error, value: claude?.meters[0]?.value }, { stale: true, error: "exited with code 1", value: 42 });
		assert.equal(stale.sources.find((s) => s.id === "gpu")?.stale, false, "the other source is untouched");
	} finally {
		await fx.cleanup();
	}
});

test("a hub with no stats configured sends none and ignores refresh requests", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie as string);
		await arnab.waitFor((m) => m.type === "agents", "agents");
		arnab.send({ type: "refreshStats" });
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m) => m.type === "history", "history after the refresh request");
		assert.equal(arnab.messages.some(statsOf), false);
	} finally {
		await fx.cleanup();
	}
});

test("reloading the config swaps the stats sources: viewers get the new list at once and the old runner stays quiet", async () => {
	const fx = await fixture(undefined, undefined, {
		serverStats: { sources: [{ id: "old", label: "Old", pin: true, everySeconds: 3600, timeoutSeconds: 5, builtin: "cpu" }] },
		statsRun: async (source) => ({ meters: [{ id: "m", label: source.label, value: 1 }] }),
	});
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie as string);
		await arnab.waitFor((m) => statsOf(m) && m.sources[0]?.meters.length === 1, "old source reading");
		const current = (fx.hub as any).options.config as ConsoleConfig;
		const swapped = arnab.next((m) => statsOf(m) && m.sources[0]?.id === "new", "new source list");
		await fx.hub.reloadConfig({ ...current, serverStats: { sources: [{ id: "new", label: "New", pin: false, everySeconds: 3600, timeoutSeconds: 5, builtin: "gpu" }] } });
		const message = (await swapped) as Extract<HubToBrowser, { type: "stats" }>;
		assert.deepEqual(message.sources.map((s) => s.id), ["new"]);
		await arnab.waitFor((m) => statsOf(m) && m.sources[0]?.id === "new" && m.sources[0].meters.length === 1, "new source reading, started for the connected viewer");
		const none = arnab.next((m) => statsOf(m) && m.sources.length === 0, "emptied list");
		await fx.hub.reloadConfig({ ...current, serverStats: { sources: [] } });
		await none;
	} finally {
		await fx.cleanup();
	}
});

// ── Web Push ───────────────────────────────────────────────────────────────────

async function pushPost(fx: Fixture, path: string, cookie: string | undefined, body: unknown, headers: Record<string, string> = {}) {
	const res = await fetch(`${fx.base}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as any };
}

test("push endpoints need a session and a same-origin request, validate the subscription, and keep users apart", async () => {
	const fx = await fixture();
	try {
		const arnab = (await login(fx, "arnab")).cookie as string;
		const johnny = (await login(fx, "johnny")).cookie as string;
		assert.equal((await fetch(`${fx.base}/api/push/key`)).status, 401);
		assert.equal((await pushPost(fx, "/api/push/subscribe", undefined, { subscription: fakeSubscription() })).status, 401);
		const key = await (await fetch(`${fx.base}/api/push/key`, { headers: { Cookie: arnab } })).json();
		assert.match(key.publicKey, /^[A-Za-z0-9_-]{80,100}$/);

		const sub = fakeSubscription("phone");
		assert.equal((await pushPost(fx, "/api/push/subscribe", arnab, { subscription: sub }, { Origin: "https://evil.example" })).status, 403);
		assert.equal((await pushPost(fx, "/api/push/subscribe", arnab, { subscription: { ...sub, endpoint: "https://169.254.169.254/x" } })).status, 400);
		const wrongType = await fetch(`${fx.base}/api/push/subscribe`, { method: "POST", headers: { "Content-Type": "text/plain", Cookie: arnab }, body: "x" });
		assert.equal(wrongType.status, 415);
		assert.equal((await pushPost(fx, "/api/push/subscribe", arnab, { subscription: sub })).status, 200);
		assert.equal((fx.hub as any).push.count("arnab"), 1);

		// Another user cannot remove it; its owner can.
		assert.deepEqual((await pushPost(fx, "/api/push/unsubscribe", johnny, { endpoint: sub.endpoint })).body, { ok: true, removed: false });
		assert.equal((fx.hub as any).push.count("arnab"), 1);
		assert.deepEqual((await pushPost(fx, "/api/push/unsubscribe", arnab, { endpoint: sub.endpoint })).body, { ok: true, removed: true });
		assert.equal((await fetch(`${fx.base}/api/push/other`, { headers: { Cookie: arnab } })).status, 404);
	} finally {
		await fx.cleanup();
	}
});

test("a card pings the people it is addressed to who subscribed: the payload names the kind and agent, carries no text, and is silent by default", async () => {
	const sent: Array<{ endpoint: string; payload: any; subject: string }> = [];
	let wake: (() => void) | undefined;
	const fx = await fixture(undefined, undefined, {
		pushSend: async (sub, payload, vapid) => {
			sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), subject: vapid.subject });
			wake?.();
		},
	});
	const nextPush = (count: number): Promise<void> =>
		new Promise((resolve) => {
			const check = () => (sent.length >= count ? resolve() : (wake = check));
			check();
		});
	const who = (from: number) => sent.slice(from).map((p) => p.endpoint.split("/").pop());
	try {
		const arnabCookie = (await login(fx, "arnab")).cookie as string;
		const johnnyCookie = (await login(fx, "johnny")).cookie as string;
		await pushPost(fx, "/api/push/subscribe", arnabCookie, { subscription: fakeSubscription("arnab-phone") });
		await pushPost(fx, "/api/push/subscribe", johnnyCookie, { subscription: fakeSubscription("johnny-phone") });
		const bridge = await openBridge(fx);

		await postCard(bridge, "flag", "Approve the spend", "A secret detail", ["arnab"]);
		await nextPush(1);
		assert.deepEqual(who(0), ["arnab-phone"], "only the addressee");
		assert.deepEqual(sent[0]?.payload, { v: 1, title: "Pi Team · Review needed", body: "ML Engineer 1", tag: `review-${KEY}`, agentKey: KEY, silent: true });
		assert.equal(sent[0]?.subject, "mailto:pi-team-console@example.invalid");

		await postCard(bridge, "highlight", "Best run", "details nobody should see", ["johnny"]);
		await nextPush(2);
		assert.deepEqual(who(1), ["johnny-phone"]);
		assert.deepEqual(sent[1]?.payload, { v: 1, title: "Pi Team · Highlight", body: "ML Engineer 1", tag: `highlight-${KEY}`, agentKey: KEY, silent: true });
		assert.equal(/Approve the spend|secret|Best run|nobody/.test(JSON.stringify(sent)), false, "no card text in any push");

		// "all" reaches both, in the order of the configured users.
		await postCard(bridge, "flag", "Everyone look", undefined, ["all"]);
		await nextPush(4);
		assert.deepEqual(who(2), ["arnab-phone", "johnny-phone"]);
	} finally {
		await fx.cleanup();
	}
});

test("each of the four switches decides its own category: kind of card, from an agent the person has or has not muted", async () => {
	const sent: string[] = [];
	let wake: (() => void) | undefined;
	const fx = await fixture(undefined, undefined, {
		pushSend: async (sub, payload) => {
			sent.push(`${sub.endpoint.split("/").pop()}|${JSON.parse(payload).title}`);
			wake?.();
		},
	});
	const until = (count: number): Promise<void> =>
		new Promise((resolve) => {
			const check = () => (sent.length >= count ? resolve() : (wake = check));
			check();
		});
	try {
		const hub = fx.hub as any;
		await pushPost(fx, "/api/push/subscribe", (await login(fx, "arnab")).cookie as string, { subscription: fakeSubscription("arnab-phone") });
		await pushPost(fx, "/api/push/subscribe", (await login(fx, "johnny")).cookie as string, { subscription: fakeSubscription("johnny-phone") });
		const bridge = await openBridge(fx);
		let n = 0;
		// Johnny always has every switch on and is addressed second, so his push arriving proves Arnab's was already decided.
		for (const kind of ["flag", "highlight"] as const) {
			for (const muted of [false, true]) {
				for (const on of [true, false]) {
					const category = `${kind === "flag" ? "review" : "highlight"}${muted ? "Muted" : ""}`;
					const label = `${category} ${on ? "on" : "off"}`;
					hub.store.setMuted("arnab", KEY, muted);
					await hub.push.setPrefs("arnab", { review: true, reviewMuted: true, highlight: true, highlightMuted: true });
					await hub.push.setPrefs("arnab", { [category]: on });
					const before = sent.length;
					await postCard(bridge, kind, `card ${++n}`, undefined, ["arnab", "johnny"]);
					await until(before + (on ? 2 : 1));
					assert.deepEqual(sent.slice(before).map((entry) => entry.split("|")[0]), on ? ["arnab-phone", "johnny-phone"] : ["johnny-phone"], label);
				}
			}
		}
		assert.equal(n, 8);

		// Switching every category off silences Arnab entirely, and a card for someone else never reached him anyway.
		for (const category of ["review", "reviewMuted", "highlight", "highlightMuted"]) await hub.push.setPrefs("arnab", { [category]: false });
		const before = sent.length;
		await postCard(bridge, "flag", "just Johnny", undefined, ["johnny"]);
		await postCard(bridge, "flag", "both", undefined, ["all"]);
		await until(before + 2);
		assert.deepEqual(sent.slice(before).map((entry) => entry.split("|")[0]), ["johnny-phone", "johnny-phone"]);
	} finally {
		await fx.cleanup();
	}
});

test("the notification switches are read and changed over an authenticated, same-origin, validated endpoint, one set per person", async () => {
	const fx = await fixture();
	try {
		const arnab = (await login(fx, "arnab")).cookie as string;
		const johnny = (await login(fx, "johnny")).cookie as string;
		const get = async (cookie?: string) => fetch(`${fx.base}/api/push/prefs`, { headers: cookie ? { Cookie: cookie } : {} });
		assert.equal((await get()).status, 401);
		assert.deepEqual(await (await get(arnab)).json(), { prefs: { review: true, reviewMuted: true, highlight: true, highlightMuted: true } });

		assert.equal((await pushPost(fx, "/api/push/prefs", undefined, { highlight: false })).status, 401);
		assert.equal((await pushPost(fx, "/api/push/prefs", arnab, { highlight: false }, { Origin: "https://evil.example" })).status, 403);
		const changed = await pushPost(fx, "/api/push/prefs", arnab, { highlight: false, reviewMuted: false });
		assert.deepEqual(changed.body, { ok: true, prefs: { review: true, reviewMuted: false, highlight: false, highlightMuted: true } });
		assert.deepEqual((await (await get(arnab)).json()).prefs.highlight, false);
		assert.deepEqual((await (await get(johnny)).json()).prefs.highlight, true, "Johnny's switches are his own");

		for (const bad of [{ shout: true }, { review: "yes" }, { review: 1 }, [], "x"]) {
			assert.equal((await pushPost(fx, "/api/push/prefs", arnab, bad)).status, 400, JSON.stringify(bad));
		}
		assert.deepEqual((await (await get(arnab)).json()).prefs.review, true, "a refused change applies nothing");
		assert.equal((await pushPost(fx, "/api/push/prefs", arnab, { review: true, shout: true })).status, 400);
	} finally {
		await fx.cleanup();
	}
});

test("push.silent false makes the pushes audible", async () => {
	let deliver: ((payload: any) => void) | undefined;
	const delivered = new Promise<any>((resolve) => (deliver = resolve));
	const fx = await fixture(undefined, undefined, {
		push: { subject: "mailto:ops@team.example", silent: false },
		pushSend: async (_sub, body, vapid) => deliver?.({ ...JSON.parse(body), subject: vapid.subject }),
	});
	try {
		await pushPost(fx, "/api/push/subscribe", (await login(fx, "arnab")).cookie as string, { subscription: fakeSubscription("a") });
		const bridge = await openBridge(fx);
		await postCard(bridge, "flag", "x", undefined, ["arnab"]);
		const payload = await delivered;
		assert.equal(payload.silent, false);
		assert.equal(payload.subject, "mailto:ops@team.example");
	} finally {
		await fx.cleanup();
	}
});

test("a push service that fails never fails or delays the card", async () => {
	let attempts = 0;
	let wake: (() => void) | undefined;
	const fx = await fixture(undefined, undefined, {
		pushSend: async () => {
			attempts += 1;
			wake?.();
			throw Object.assign(new Error("HTTP 503"), { statusCode: 503 });
		},
	});
	try {
		const cookie = (await login(fx, "arnab")).cookie as string;
		await pushPost(fx, "/api/push/subscribe", cookie, { subscription: fakeSubscription("flaky") });
		const bridge = await openBridge(fx);
		const attempted = new Promise<void>((resolve) => (wake = resolve));
		await postCard(bridge, "flag", "Still posted", undefined, ["arnab"]); // asserts ok: true
		await attempted;
		assert.equal(attempts, 1);
		assert.equal((fx.hub as any).push.count("arnab"), 1, "a 503 does not delete the subscription");
	} finally {
		await fx.cleanup();
	}
});

test("removing a user from the config forgets their subscriptions", async () => {
	const fx = await fixture();
	try {
		const cookie = (await login(fx, "johnny")).cookie as string;
		await pushPost(fx, "/api/push/subscribe", cookie, { subscription: fakeSubscription("j") });
		assert.equal((fx.hub as any).push.count("johnny"), 1);
		const current = (fx.hub as any).options.config as ConsoleConfig;
		await fx.hub.reloadConfig({ ...current, users: { arnab: current.users.arnab as ConsoleConfig["users"][string] } });
		assert.equal((fx.hub as any).push.count("johnny"), 0);
	} finally {
		await fx.cleanup();
	}
});

test("the agent summary counts the viewer's own open bookmarks only: others' bookmarks, removed and cleared ones do not count", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie ?? "");
		const bridge = await openBridge(fx);
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history", "history");
		bridge.send({ type: "message", role: "assistant", text: "first" } satisfies BridgeToHub);
		bridge.send({ type: "message", role: "assistant", text: "second" } satisfies BridgeToHub);
		const idOf = async (text: string): Promise<string> =>
			(await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text === text, text)).message.id;
		const ids = [await idOf("first"), await idOf("second")];
		const bookmarks = (m: HubToBrowser) => (agentsMsg(m) ? agentOf(m)?.bookmarks : undefined);
		const counts = async (client: typeof arnab, expected: number) => {
			await client.next((m) => bookmarks(m) === expected, `bookmarks ${expected}`);
		};

		// Johnny bookmarks one message; Arnab's count stays 0.
		johnny.send({ type: "open", agentKey: KEY });
		johnny.send({ type: "mark", agentKey: KEY, messageId: ids[0] as string, kind: "bookmark", on: true });
		await counts(johnny, 1);
		assert.equal(fx.hub.store.flagSummary(KEY, "arnab").bookmarks, 0, "another person's bookmark is not mine");

		// Arnab bookmarks two; each shows in his count only.
		arnab.send({ type: "mark", agentKey: KEY, messageId: ids[0] as string, kind: "bookmark", on: true });
		arnab.send({ type: "mark", agentKey: KEY, messageId: ids[1] as string, kind: "bookmark", on: true });
		await counts(arnab, 2);
		assert.deepEqual([fx.hub.store.flagSummary(KEY, "arnab").bookmarks, fx.hub.store.flagSummary(KEY, "johnny").bookmarks], [2, 1]);

		// Removing one, and clearing one from the board, both lower it.
		arnab.send({ type: "mark", agentKey: KEY, messageId: ids[1] as string, kind: "bookmark", on: false });
		await counts(arnab, 1);
		const mine = fx.hub.store.marksFor(KEY, "arnab").find((mark) => mark.kind === "bookmark" && mark.state === "set");
		arnab.send({ type: "clearMark", markId: mine?.id ?? "" });
		await counts(arnab, 0);
		assert.equal(fx.hub.store.flagSummary(KEY, "johnny").bookmarks, 1, "Johnny's is untouched");

		// Reviews and highlights are counted separately from bookmarks.
		await postCard(bridge, "flag", "A question", undefined, ["all"]);
		const summary = fx.hub.store.flagSummary(KEY, "arnab");
		assert.deepEqual([summary.flags, summary.highlights, summary.bookmarks], [1, 0, 0]);
	} finally {
		await fx.cleanup();
	}
});

test("context token counts from a bridge reach browsers only as sane whole numbers", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx, KEY, { busy: false, contextPercent: 59, contextTokens: 118432, contextWindow: 200000 });
		const good = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.contextTokens === 118432);
		assert.deepEqual([agentOf(good)?.contextTokens, agentOf(good)?.contextWindow], [118432, 200000]);

		for (const bad of [{ contextTokens: -5, contextWindow: 0 }, { contextTokens: 1.5, contextWindow: "200000" }, { contextTokens: Number.MAX_VALUE, contextWindow: null }]) {
			const next = arnab.next((m) => agentsMsg(m) && agentOf(m)?.contextTokens === undefined && agentOf(m)?.contextWindow === undefined, JSON.stringify(bad));
			bridge.send({ type: "status", status: { busy: true, ...bad } } as unknown as BridgeToHub); // deliberately malformed
			await next;
			bridge.send({ type: "status", status: { busy: false, contextTokens: 7, contextWindow: 10 } } satisfies BridgeToHub);
			await arnab.next((m) => agentsMsg(m) && agentOf(m)?.contextTokens === 7, "recovers");
		}
	} finally {
		await fx.cleanup();
	}
});

test("the compaction limit from a bridge reaches browsers only as a positive whole number or null", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx, KEY, { busy: false, compactAt: 250_000 });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 250_000);
		bridge.send({ type: "status", status: { busy: false, compactAt: null } } satisfies BridgeToHub);
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === null);

		for (const bad of [0, -5, 1.5, "250k", Number.MAX_VALUE, {}]) {
			bridge.send({ type: "status", status: { busy: true, compactAt: bad } } as unknown as BridgeToHub); // deliberately malformed
			await arnab.next((m) => agentsMsg(m) && agentOf(m)?.compactAt === undefined && agentOf(m)?.state === "busy", JSON.stringify(bad));
			bridge.send({ type: "status", status: { busy: false, compactAt: 300_000 } } satisfies BridgeToHub);
			await arnab.next((m) => agentsMsg(m) && agentOf(m)?.compactAt === 300_000, "recovers");
		}
	} finally {
		await fx.cleanup();
	}
});

test("the 'limit is the default' mark reaches browsers only as true, and only with a limit", async () => {
	const fx = await fixture();
	try {
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		const bridge = await openBridge(fx, KEY, { busy: false, compactAt: 250_000, compactAtDefault: true });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAtDefault === true);
		for (const bad of [{ compactAt: 250_000, compactAtDefault: "yes" }, { compactAt: 250_000, compactAtDefault: 1 }, { compactAt: null, compactAtDefault: true }]) {
			bridge.send({ type: "status", status: { busy: true, ...bad } } as unknown as BridgeToHub); // deliberately malformed
			await arnab.next((m) => agentsMsg(m) && agentOf(m)?.state === "busy" && agentOf(m)?.compactAtDefault === undefined, JSON.stringify(bad));
			bridge.send({ type: "status", status: { busy: false, compactAt: 250_000, compactAtDefault: true } } satisfies BridgeToHub);
			await arnab.next((m) => agentsMsg(m) && agentOf(m)?.compactAtDefault === true, "recovers");
		}
	} finally {
		await fx.cleanup();
	}
});

test("windows of history: around a message, and the messages after a sequence number", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		const ids: string[] = [];
		for (let i = 1; i <= 40; i++) ids.push((await store.appendMessage(KEY, { role: "assistant", text: `m${i}` })).id);

		const mid = (await store.around(KEY, ids[19] as string, 3, 4)) as NonNullable<Awaited<ReturnType<typeof store.around>>>;
		assert.deepEqual(mid.messages.map((m) => m.text), ["m17", "m18", "m19", "m20", "m21", "m22", "m23", "m24"]);
		assert.deepEqual([mid.hasMore, mid.hasNewer], [true, true]);

		const top = (await store.around(KEY, ids[0] as string, 3, 4)) as NonNullable<Awaited<ReturnType<typeof store.around>>>;
		assert.deepEqual([top.messages[0]?.text, top.messages.length, top.hasMore, top.hasNewer], ["m1", 5, false, true]);
		const bottom = (await store.around(KEY, ids[39] as string, 3, 4)) as NonNullable<Awaited<ReturnType<typeof store.around>>>;
		assert.deepEqual([bottom.messages.at(-1)?.text, bottom.hasMore, bottom.hasNewer], ["m40", true, false]);
		assert.equal(await store.around(KEY, "no-such-message"), undefined);

		const after = await store.newer(KEY, (mid.messages.at(-1) as ChatMessage).seq, 5);
		assert.deepEqual(after.messages.map((m) => m.text), ["m25", "m26", "m27", "m28", "m29"]);
		assert.equal(after.hasNewer, true);
		const last = await store.newer(KEY, (await store.tail(KEY, 3)).messages[0]?.seq ?? 0, 5);
		assert.deepEqual([last.messages.map((m) => m.text), last.hasNewer], [["m39", "m40"], false]);
		assert.deepEqual(await store.newer(KEY, 10_000, 5), { messages: [], hasNewer: false }, "nothing is newer than the newest");
	} finally {
		await fx.cleanup();
	}
});

test("a browser can ask for a window around a message and for what follows; a trimmed message is reported", async () => {
	const fx = await fixture();
	try {
		const ids: string[] = [];
		for (let i = 1; i <= 30; i++) ids.push((await fx.hub.store.appendMessage(KEY, { role: "assistant", text: `m${i}` })).id);
		const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
		arnab.send({ type: "open", agentKey: KEY });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");

		arnab.send({ type: "around", agentKey: KEY, messageId: ids[4] as string });
		const win = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history" && m.around === ids[4]);
		assert.deepEqual([win.messages[0]?.text, win.messages.at(-1)?.text, win.hasMore, win.hasNewer], ["m1", "m30", false, false], "a short history fits in one window");
		assert.ok(win.messages.some((m) => m.id === ids[4]));

		arnab.send({ type: "newer", agentKey: KEY, afterSeq: (win.messages[27] as ChatMessage).seq });
		const page = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history" && m.newer === true);
		assert.deepEqual([page.messages.map((m) => m.text), page.hasNewer, page.hasMore], [["m29", "m30"], false, false]);

		arnab.send({ type: "around", agentKey: KEY, messageId: "trimmed-away" });
		const refused = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error");
		assert.match(refused.message, /no longer in the history/);
		arnab.close();
	} finally {
		await fx.cleanup();
	}
});
