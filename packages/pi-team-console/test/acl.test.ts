import assert from "node:assert/strict";
import test from "node:test";

import { parseAccess } from "../src/access.ts";
import type { ConsoleConfig } from "../src/config.ts";
import type { BridgeToHub, HubToBridge, HubToBrowser } from "../src/protocol.ts";
import { KEY, KEY2, PNG, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";
import type { Fixture } from "./helpers.ts";

// KEY is ML Engineer 1 (team ml), KEY2 is DevOps (team ops). Arnab has the defaults. Johnny may only view
// everything, and may not see team ml at all.
const JOHNNY_LIMITED = parseAccess({ users: { johnny: { agents: "view", teams: { ml: "none" } } } }, ["arnab", "johnny"]);

type History = Extract<HubToBrowser, { type: "history" }>;
const isHistory = (m: HubToBrowser): m is History => m.type === "history";
const isError = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error";
const isMarks = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "marks" }> => m.type === "marks";

/** Resolves once the hub has handled everything this browser sent so far. */
async function flush(fx: Fixture, ws: { once(e: "pong", l: () => void): unknown; ping(): void }): Promise<void> {
	const pong = new Promise<void>((done) => ws.once("pong", done));
	ws.ping();
	await pong;
	await fx.hub.idle();
}

async function postCard(bridge: Awaited<ReturnType<typeof openBridge>>, kind: "flag" | "highlight", title: string, to: string[]): Promise<Extract<HubToBridge, { type: "flagResult" }>> {
	const requestId = `r${Math.random().toString(36).slice(2)}`;
	bridge.send({ type: "flag", requestId, kind, title, to } satisfies Extract<BridgeToHub, { type: "flag" }>);
	return bridge.waitFor((m): m is Extract<HubToBridge, { type: "flagResult" }> => m.type === "flagResult" && m.requestId === requestId, "flagResult");
}

async function setup(access = JOHNNY_LIMITED) {
	const fx = await fixture(undefined, undefined, { access });
	const arnab = await openBrowser(fx, (await login(fx, "arnab")).cookie ?? "");
	const johnny = await openBrowser(fx, (await login(fx, "johnny")).cookie ?? "");
	const ml = await openBridge(fx, KEY);
	const ops = await openBridge(fx, KEY2);
	return { fx, arnab, johnny, ml, ops };
}

test("an agent a user has no access to is not listed, and one they may only view says so", async () => {
	const { fx, arnab, johnny } = await setup();
	try {
		const forArnab = await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && m.agents.length === 2);
		assert.equal(agentOf(forArnab, KEY)?.access, "chat");
		assert.equal(agentOf(forArnab, KEY2)?.access, "chat");
		const forJohnny = await johnny.waitFor(agentsMsg);
		assert.deepEqual(forJohnny.agents.map((a) => a.key), [KEY2], "team ml is hidden from him");
		assert.equal(agentOf(forJohnny, KEY2)?.access, "view");
		assert.deepEqual(forJohnny.teams, ["ops"], "so is its team name");
	} finally {
		await fx.cleanup();
	}
});

test("every request about an agent the user cannot see is refused or ignored, and changes nothing", async () => {
	const { fx, arnab, johnny, ml } = await setup();
	try {
		// Something to attack: history, a card, and a bookmark by Arnab.
		ml.send({ type: "message", role: "assistant", text: "private ml work" } satisfies BridgeToHub);
		await postCard(ml, "flag", "ML question", ["arnab"]);
		arnab.send({ type: "open", agentKey: KEY });
		const history = await arnab.waitFor(isHistory);
		const messageId = history.messages[0]?.id as string;
		const markId = history.marks[0]?.id ?? (await arnab.waitFor(isMarks)).marks[0]?.id;
		assert.ok(messageId && markId);

		const before = JSON.stringify([fx.hub.store.marksFor(KEY, "johnny"), fx.hub.store.alias(KEY), fx.hub.store.isPinned("johnny", KEY), fx.hub.store.isMuted("johnny", KEY)]);
		let prompted = false;
		ml.ws.on("message", (data) => {
			if (JSON.parse(data.toString()).type === "prompt") prompted = true;
		});

		for (const request of [
			{ type: "open", agentKey: KEY },
			{ type: "older", agentKey: KEY, beforeSeq: 99 },
			{ type: "newer", agentKey: KEY, afterSeq: 0 },
			{ type: "around", agentKey: KEY, messageId },
			{ type: "send", agentKey: KEY, text: "hello" },
			{ type: "send", agentKey: KEY, text: "/stop" },
			{ type: "mark", agentKey: KEY, messageId, kind: "bookmark", on: true },
			{ type: "mark", agentKey: KEY, messageId, kind: "highlight", on: true },
			{ type: "clearMark", markId },
			{ type: "pin", agentKey: KEY, on: true },
			{ type: "mute", agentKey: KEY, on: true },
			{ type: "alias", agentKey: KEY, alias: "mine now" },
			{ type: "read", agentKey: KEY, upToSeq: 5 },
		]) {
			johnny.send(request);
		}
		await flush(fx, johnny.ws);

		assert.equal(johnny.messages.some(isHistory), false, "no history of the hidden agent was sent");
		assert.equal(prompted, false, "nothing reached the agent");
		assert.equal(
			JSON.stringify([fx.hub.store.marksFor(KEY, "johnny"), fx.hub.store.alias(KEY), fx.hub.store.isPinned("johnny", KEY), fx.hub.store.isMuted("johnny", KEY)]),
			before,
			"nothing was stored",
		);
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").find((m) => m.id === markId)?.state, "set", "Arnab's card is still open");
		assert.ok(johnny.messages.filter(isError).every((m) => m.message === "Unknown agent"), "the refusal does not reveal the agent exists");
	} finally {
		await fx.cleanup();
	}
});

test("a user who may only view an agent can read, bookmark, pin, mute and dismiss, but not send, command, highlight or rename", async () => {
	const { fx, arnab, johnny, ops } = await setup();
	try {
		ops.send({ type: "message", role: "assistant", text: "ops report" } satisfies BridgeToHub);
		ops.send({ type: "message", role: "assistant", text: "ops detail" } satisfies BridgeToHub);
		const card = await postCard(ops, "flag", "Approve the change", ["johnny"]);
		assert.equal(card.ok, true);
		arnab.send({ type: "open", agentKey: KEY2 });
		const arnabHistory = await arnab.waitFor(isHistory);
		const reportId = arnabHistory.messages.find((m) => m.text === "ops report")?.id as string;
		arnab.send({ type: "mark", agentKey: KEY2, messageId: reportId, kind: "highlight", on: true });
		await arnab.waitFor((m): m is Extract<HubToBrowser, { type: "marks" }> => isMarks(m) && m.marks.some((mark) => mark.kind === "highlight" && mark.by === "arnab"));

		let prompted = false;
		ops.ws.on("message", (data) => {
			if (JSON.parse(data.toString()).type === "prompt") prompted = true;
		});

		johnny.send({ type: "open", agentKey: KEY2 });
		const history = await johnny.waitFor(isHistory);
		assert.ok(history.messages.some((m) => m.text === "ops report"), "he can read it");
		const detailId = history.messages.find((m) => m.text === "ops detail")?.id as string;
		const cardMark = history.marks.find((m) => m.kind === "flag");
		const humanHighlight = history.marks.find((m) => m.kind === "highlight" && m.by === "arnab");
		assert.ok(cardMark && humanHighlight);

		// Not allowed.
		const start = johnny.messages.length;
		johnny.send({ type: "send", agentKey: KEY2, text: "do it" });
		johnny.send({ type: "send", agentKey: KEY2, text: "/stop" });
		johnny.send({ type: "send", agentKey: KEY2, text: "yes", replyToMessageId: cardMark.messageId });
		johnny.send({ type: "mark", agentKey: KEY2, messageId: detailId, kind: "highlight", on: true });
		johnny.send({ type: "clearMark", markId: humanHighlight.id });
		johnny.send({ type: "alias", agentKey: KEY2, alias: "renamed" });
		await flush(fx, johnny.ws);
		assert.equal(prompted, false, "no prompt, no /stop and no reply reached the agent");
		assert.equal(fx.hub.store.alias(KEY2), undefined);
		assert.equal(fx.hub.store.marksFor(KEY2, "arnab").find((m) => m.id === humanHighlight.id)?.state, "set", "Arnab's highlight is intact");
		assert.equal(fx.hub.store.marksFor(KEY2, "johnny").some((m) => m.kind === "highlight" && m.messageId === detailId), false, "no highlight was added");
		assert.equal(fx.hub.store.marksFor(KEY2, "johnny").find((m) => m.id === cardMark.id)?.state, "set", "the card is not answered by a refused reply");
		assert.match(johnny.messages.slice(start).filter(isError)[0]?.message ?? "", /view this agent but not message it/);

		// Allowed: his own, personal state.
		johnny.send({ type: "mark", agentKey: KEY2, messageId: reportId, kind: "bookmark", on: true });
		johnny.send({ type: "pin", agentKey: KEY2, on: true });
		johnny.send({ type: "mute", agentKey: KEY2, on: true });
		johnny.send({ type: "read", agentKey: KEY2, upToSeq: 3 });
		johnny.send({ type: "clearMark", markId: cardMark.id });
		await flush(fx, johnny.ws);
		assert.equal(fx.hub.store.marksFor(KEY2, "johnny").filter((m) => m.kind === "bookmark" && m.state === "set").length, 1);
		assert.equal(fx.hub.store.isPinned("johnny", KEY2), true);
		assert.equal(fx.hub.store.isMuted("johnny", KEY2), true);
		assert.equal(fx.hub.store.marksFor(KEY2, "johnny").find((m) => m.id === cardMark.id)?.state, "cleared", "he can dismiss the card for himself");
		assert.equal(fx.hub.store.marksFor(KEY2, "arnab").find((m) => m.id === cardMark.id)?.state, "set", "and only for himself");

		// A chat user can still send.
		arnab.send({ type: "send", agentKey: KEY2, text: "go ahead" });
		await ops.waitFor((m): m is Extract<HubToBridge, { type: "prompt" }> => m.type === "prompt", "Arnab's prompt");
	} finally {
		await fx.cleanup();
	}
});

test("live messages reach only the users who may see the agent", async () => {
	const { fx, arnab, johnny, ml, ops } = await setup();
	try {
		for (const key of [KEY, KEY2]) {
			arnab.send({ type: "open", agentKey: key });
			await arnab.next(isHistory);
		}
		johnny.send({ type: "open", agentKey: KEY2 });
		await johnny.waitFor(isHistory);
		ml.send({ type: "message", role: "assistant", text: "ml secret" } satisfies BridgeToHub);
		ops.send({ type: "message", role: "assistant", text: "ops news" } satisfies BridgeToHub);
		await johnny.waitFor((m) => m.type === "message" && m.message.text === "ops news", "ops news");
		await flush(fx, johnny.ws);
		assert.equal(johnny.messages.some((m) => JSON.stringify(m).includes("ml secret")), false);
	} finally {
		await fx.cleanup();
	}
});

test("a card must be addressed to people who can see the agent, and the agent is told when it cannot", async () => {
	const { fx, ml, ops } = await setup();
	try {
		const hidden = await postCard(ml, "flag", "For Johnny", ["johnny"]);
		assert.equal(hidden.ok, false);
		assert.match(hidden.error ?? "", /johnny cannot see this agent, so the card was not posted\. Users who can: arnab/);
		const mixed = await postCard(ml, "flag", "For both", ["arnab", "johnny"]);
		assert.equal(mixed.ok, false, "an explicit list with someone who cannot see it is refused, not silently trimmed");
		assert.equal((await postCard(ml, "flag", "For everyone", ["all"])).ok, true, "all means everyone who can see it");
		assert.equal((await postCard(ml, "highlight", "For Arnab", ["arnab"])).ok, true);
		assert.equal((await postCard(ops, "flag", "For Johnny to read", ["johnny"])).ok, true, "view is enough to be addressed");

		// Nobody can see it at all.
		const current = (fx.hub as any).options.config as ConsoleConfig;
		await fx.hub.reloadConfig({ ...current, access: parseAccess({ default: { agents: "none" } }, ["arnab", "johnny"]) });
		const nobody = await postCard(ml, "flag", "To nobody", ["all"]);
		assert.equal(nobody.ok, false);
		assert.match(nobody.error ?? "", /nobody can see this agent/);
	} finally {
		await fx.cleanup();
	}
});

test("web_list_users lists only the users who can see the asking agent", async () => {
	const { fx, ml, ops } = await setup();
	try {
		const ask = async (bridge: typeof ml) => {
			const requestId = `u${Math.random().toString(36).slice(2)}`;
			bridge.send({ type: "listUsers", requestId } satisfies BridgeToHub);
			const reply = await bridge.waitFor((m): m is Extract<HubToBridge, { type: "usersResult" }> => m.type === "usersResult" && m.requestId === requestId);
			return reply.users.map((u) => u.id).sort();
		};
		assert.deepEqual(await ask(ml), ["arnab"]);
		assert.deepEqual(await ask(ops), ["arnab", "johnny"]);
	} finally {
		await fx.cleanup();
	}
});

test("push notifications for a card go only to users who can see the agent", async () => {
	const delivered: string[] = [];
	const fx = await fixture(undefined, undefined, {
		access: JOHNNY_LIMITED,
		pushSend: async (sub) => void delivered.push(sub.endpoint),
	});
	try {
		const { fakeSubscription } = await import("./helpers.ts");
		const post = async (user: string, id: string) => {
			const cookie = (await login(fx, user)).cookie as string;
			const response = await fetch(`${fx.base}/api/push/subscribe`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Cookie: cookie, Origin: fx.base },
				body: JSON.stringify({ subscription: fakeSubscription(id) }),
			});
			assert.equal(response.status, 200);
		};
		await post("arnab", "arnab-phone");
		await post("johnny", "johnny-phone");
		const ml = await openBridge(fx, KEY);
		const ops = await openBridge(fx, KEY2);
		// The push is sent after the card is answered; keep hold of it so the test can wait for exactly that.
		const pending: Promise<void>[] = [];
		const notifyCard = (fx.hub as any).notifyCard.bind(fx.hub) as (...args: unknown[]) => Promise<void>;
		(fx.hub as any).notifyCard = (...args: unknown[]) => {
			const sent = notifyCard(...args);
			pending.push(sent);
			return sent;
		};

		assert.equal((await postCard(ml, "flag", "ML only", ["all"])).ok, true);
		await Promise.all(pending);
		assert.deepEqual(delivered.map((e) => e.split("/").pop()), ["arnab-phone"], "Johnny cannot see team ml, so he is not notified of it");

		delivered.length = 0;
		assert.equal((await postCard(ops, "flag", "Ops", ["all"])).ok, true);
		await Promise.all(pending);
		assert.deepEqual(delivered.map((e) => e.split("/").pop()).sort(), ["arnab-phone", "johnny-phone"]);
	} finally {
		await fx.cleanup();
	}
});

test("an image can be fetched only by users who may see the agent it came from", async () => {
	const { fx, ml, ops } = await setup();
	try {
		const imageId = async (bridge: typeof ml) => {
			bridge.send({ type: "image", mediaType: "image/png", dataBase64: PNG.toString("base64") } satisfies BridgeToHub);
			await flush(fx, bridge.ws);
			const key = bridge === ml ? KEY : KEY2;
			const tail = await fx.hub.store.tail(key);
			return tail.messages.find((m) => m.role === "image")?.image?.id as string;
		};
		const mlImage = await imageId(ml);
		const opsImage = await imageId(ops);
		const legacy = (await fx.hub.store.saveImage(PNG, "image/png", "old.png")).id;
		const arnab = (await login(fx, "arnab")).cookie as string;
		const johnny = (await login(fx, "johnny")).cookie as string;
		const status = async (cookie: string, id: string) => (await fetch(`${fx.base}/api/image/${id}`, { headers: { Cookie: cookie } })).status;
		assert.equal(await status(arnab, mlImage), 200);
		assert.equal(await status(johnny, mlImage), 404, "hidden agent's image");
		assert.equal(await status(johnny, opsImage), 200, "view is enough to look at it");
		assert.equal(await status(johnny, legacy), 200, "an image saved before access control has no owner and stays fetchable by its unguessable id");
	} finally {
		await fx.cleanup();
	}
});

test("changing the access in the config takes effect at once, for a viewer who has the agent open", async () => {
	const { fx, johnny, ops } = await setup(parseAccess({}, ["arnab", "johnny"]));
	try {
		johnny.send({ type: "open", agentKey: KEY2 });
		await johnny.waitFor(isHistory);
		ops.send({ type: "message", role: "assistant", text: "before" } satisfies BridgeToHub);
		await johnny.waitFor((m) => m.type === "message" && m.message.text === "before", "before");
		assert.equal((await johnny.waitFor(agentsMsg)).agents.length, 2, "no access section: everything open");

		const current = (fx.hub as any).options.config as ConsoleConfig;
		await fx.hub.reloadConfig({ ...current, access: JOHNNY_LIMITED });
		const shrunk = (await johnny.next((m) => agentsMsg(m) && m.agents.length === 1)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(shrunk, KEY2)?.access, "view", "chat became view");

		await fx.hub.reloadConfig({ ...current, access: parseAccess({ users: { johnny: { agents: "none" } } }, ["arnab", "johnny"]) });
		await johnny.next((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && m.agents.length === 0);
		ops.send({ type: "message", role: "assistant", text: "after" } satisfies BridgeToHub);
		await fx.hub.idle();
		assert.equal(johnny.messages.some((m) => m.type === "message" && m.message.text === "after"), false, "the open view was closed");
		johnny.send({ type: "open", agentKey: KEY2 });
		assert.equal((await johnny.waitFor(isError)).message, "Unknown agent");

		// Access given back does not resurrect the closed view: he has to open the agent again.
		await fx.hub.reloadConfig({ ...current, access: parseAccess({}, ["arnab", "johnny"]) });
		ops.send({ type: "message", role: "assistant", text: "restored" } satisfies BridgeToHub);
		await flush(fx, ops.ws);
		await flush(fx, johnny.ws);
		assert.equal(johnny.messages.some((m) => m.type === "message" && m.message.text === "restored"), false);
		johnny.send({ type: "open", agentKey: KEY2 });
		const reopened = await johnny.next(isHistory);
		assert.ok((reopened as History).messages.some((m) => m.text === "restored"));
	} finally {
		await fx.cleanup();
	}
});

test("moving an agent out of a user's team in the registry closes the view they had open and stops live messages", async () => {
	const { fx, johnny, ops } = await setup(parseAccess({ users: { johnny: { teams: { ops: "view", sec: "none" } } } }, ["arnab", "johnny"]));
	try {
		johnny.send({ type: "open", agentKey: KEY2 });
		await johnny.waitFor(isHistory);
		ops.send({ type: "message", role: "assistant", text: "while visible" } satisfies BridgeToHub);
		await johnny.waitFor((m) => m.type === "message" && m.message.text === "while visible", "while visible");

		const agent = fx.registry.agents.find((a) => a.sessionId === KEY2);
		assert.ok(agent);
		agent.teams = ["sec"];
		await fx.hub.syncRegistry();
		await johnny.next((m) => agentsMsg(m) && m.agents.every((a) => a.key !== KEY2));
		ops.send({ type: "message", role: "assistant", text: "after the move" } satisfies BridgeToHub);
		await flush(fx, ops.ws);
		await flush(fx, johnny.ws);
		assert.equal(johnny.messages.some((m) => m.type === "message" && m.message.text === "after the move"), false);
		assert.equal([...(fx.hub as any).browsers].find((b: any) => b.user.id === "johnny").openKey, undefined, "the open view was closed");
	} finally {
		await fx.cleanup();
	}
});

test("an agent remembered without its teams is treated as outside the registry once access rules exist", async () => {
	const { fx } = await setup();
	try {
		const hub = fx.hub as any;
		hub.registry.delete(KEY);
		hub.store.rememberAgent(KEY, { name: "ML Engineer 1", cwd: "/work/ml", registryId: "r1" });
		delete hub.store.knownAgents()[KEY].teams; // a record written before teams were recorded
		assert.equal(hub.canSee("johnny", KEY), false, "a team-level none is not undone by the missing teams");
		hub.options.config = { ...hub.options.config, access: parseAccess({}, ["arnab", "johnny"]) };
		assert.equal(hub.canSee("johnny", KEY), true, "without access rules nothing changes");
	} finally {
		await fx.cleanup();
	}
});

test("even if a view were left open on an agent the user cannot see, live messages are not sent to it", async () => {
	const { fx, johnny, ml } = await setup();
	try {
		const conn = [...(fx.hub as any).browsers].find((b: any) => b.user.id === "johnny");
		conn.openKey = KEY; // the state the sweeps exist to prevent; the send guard must hold on its own
		ml.send({ type: "message", role: "assistant", text: "must not arrive" } satisfies BridgeToHub);
		await flush(fx, ml.ws);
		await flush(fx, johnny.ws);
		assert.equal(johnny.messages.some((m) => JSON.stringify(m).includes("must not arrive")), false);
	} finally {
		await fx.cleanup();
	}
});
