import assert from "node:assert/strict";
import test from "node:test";

import type { BridgeToHub, HubToBrowser } from "../src/protocol.ts";
import { toolDetail } from "../src/bridge/format.ts";
import { scrubSecrets } from "../src/hub/scrub.ts";
import { KEY, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";


test("the bridge describes bash by its exact command and other tools by their short arguments", () => {
	assert.equal(toolDetail("bash", { command: "ls -la /tmp", timeout: 30 }), "ls -la /tmp\ntimeout: 30");
	assert.equal(toolDetail("read", { path: "/a.ts", offset: 10 }), 'path: "/a.ts"\noffset: 10');
	assert.equal(toolDetail("read", {}), undefined);
	assert.equal(toolDetail("read", "nope"), undefined);
});

test("file contents and message bodies never leave the machine: only their size does", () => {
	const detail = toolDetail("write", { path: "/etc/x", content: "super secret body" }) ?? "";
	assert.match(detail, /content: \(17 chars\)/);
	assert.ok(!detail.includes("super secret"));
	assert.match(toolDetail("slack_post", { channel: "c", text: "private words" }) ?? "", /text: \(13 chars\)/, "message text of other tools stays hidden");
	assert.match(toolDetail("x", { blob: "y".repeat(500) }) ?? "", /blob: \(500 chars\)/, "any long string is reduced");
	assert.match(toolDetail("edit", { path: "/p", edits: [{}, {}] }) ?? "", /edits: \(2 items\)/);
	assert.ok((toolDetail("bash", { command: "echo " + "z".repeat(5000) }) ?? "").length <= 1024);
});

test("secrets of common shapes are scrubbed from commands", () => {
	const cases: Array<[string, RegExp]> = [
		["curl -H 'Authorization: Bearer abc123def456ghi789' https://x", /abc123/],
		["curl https://user:hunter2@host/path", /hunter2/],
		["API_KEY=sk-abcdefghijklmnop1234 run", /sk-abcdef/],
		["mytool --password hunter2 --other 1", /hunter2/],
		["export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123", /ghp_/],
		["echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4", /eyJhbGciOiJI/],
	];
	for (const [input, leaked] of cases) assert.doesNotMatch(scrubSecrets(input), leaked, input);
	assert.equal(scrubSecrets("ls -la /tmp && echo hello"), "ls -la /tmp && echo hello", "ordinary commands are untouched");
});

const toolMsg = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "tool";
const update = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate";

async function viewing(fx: Awaited<ReturnType<typeof fixture>>) {
	const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
	await browser.waitFor(agentsMsg);
	browser.send({ type: "open", agentKey: KEY });
	return browser;
}

test("a tool call is recorded with its command, then updated when it finishes, and the result survives a restart", async () => {
	let fx = await fixture();
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "tool", label: "💻 ls", toolCallId: "c1", toolName: "bash", detail: "ls -la\nAPI_TOKEN=abcdef123456" } satisfies BridgeToHub);
		const chip = await browser.waitFor(toolMsg);
		assert.deepEqual(chip.message.tool, { callId: "c1", name: "bash", state: "running", detail: "ls -la\nAPI_TOKEN=***" });

		bridge.send({ type: "toolEnd", toolCallId: "c1", isError: false, durationMs: 1234.4 } satisfies BridgeToHub);
		const done = await browser.waitFor(update);
		assert.equal(done.messageId, chip.message.id);
		assert.deepEqual([done.tool.state, done.tool.durationMs, done.tool.detail], ["ok", 1234, "ls -la\nAPI_TOKEN=***"]);

		bridge.send({ type: "tool", label: "💻 false", toolCallId: "c2", toolName: "bash" } satisfies BridgeToHub);
		bridge.send({ type: "toolEnd", toolCallId: "c2", isError: true, durationMs: -5 } satisfies BridgeToHub);
		const failed = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => update(m) && m.tool.callId === "c2");
		assert.deepEqual([failed.tool.state, failed.tool.durationMs], ["error", undefined], "a nonsense duration is dropped");

		await fx.hub.idle();
		const saved = (await fx.hub.store.tail(KEY)).messages.filter((m) => m.role === "tool");
		assert.deepEqual(saved.map((m) => m.tool?.state), ["ok", "error"]);
		browser.close();
		bridge.close();

		fx = await fx.restart();
		const again = (await fx.hub.store.tail(KEY)).messages.filter((m) => m.role === "tool");
		assert.deepEqual(again.map((m) => [m.tool?.state, m.tool?.durationMs, m.tool?.detail]), [["ok", 1234, "ls -la\nAPI_TOKEN=***"], ["error", undefined, undefined]]);
	} finally {
		await fx.cleanup();
	}
});

test("a call still running when the agent goes idle or disconnects is closed as ended", async () => {
	const fx = await fixture();
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY, { busy: true });
		bridge.send({ type: "tool", label: "💻 sleep", toolCallId: "c1", toolName: "bash", detail: "sleep 999" } satisfies BridgeToHub);
		await browser.waitFor(toolMsg);
		bridge.send({ type: "status", status: { busy: false } } satisfies BridgeToHub);
		const ended = await browser.waitFor(update);
		assert.equal(ended.tool.state, "ended");

		bridge.send({ type: "tool", label: "💻 sleep2", toolCallId: "c3", toolName: "bash" } satisfies BridgeToHub);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => toolMsg(m) && m.message.tool?.callId === "c3");
		bridge.close();
		const last = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => update(m) && m.tool.callId === "c3");
		assert.equal(last.tool.state, "ended", "disconnecting also closes it");
	} finally {
		await fx.cleanup();
	}
});

test("with toolDetails off the command is dropped but the chip still tracks state", async () => {
	const fx = await fixture(undefined, undefined, { toolDetails: false });
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "tool", label: "💻 ls", toolCallId: "c1", toolName: "bash", detail: "ls -la" } satisfies BridgeToHub);
		const chip = await browser.waitFor(toolMsg);
		assert.deepEqual(chip.message.tool, { callId: "c1", name: "bash", state: "running" });
		browser.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("a bridge that does not send call ids still gets a plain chip", async () => {
	const fx = await fixture();
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "tool", label: "📄 read", detail: "ignored without an id" } satisfies BridgeToHub);
		assert.equal((await browser.waitFor(toolMsg)).message.tool, undefined);
		browser.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

const DEV1 = "6259e1f1-4d47-4b46-b166-e8eeba132156";

test("the bridge shows a team message's recipient and text, and a short list of teams, while other tools keep hiding bodies", () => {
	const sent = toolDetail("team_send_message", { to: DEV1, text: "Please rerun the sweep.\nThanks.", delivery: "inline" }) ?? "";
	assert.equal(sent, `to: "${DEV1}"\ndelivery: "inline"\n\nPlease rerun the sweep.\nThanks.`);
	assert.equal(toolDetail("team_broadcast", { text: "Heads up", teams: ["dev", "ml"] }), 'teams: ["dev","ml"]\n\nHeads up');
	assert.match(toolDetail("team_reply", { reply_to: "m1", text: "ok " + "z".repeat(2000) }) ?? "", /^reply_to: "m1"\n\nok z+…$/);
	assert.ok((toolDetail("team_send_message", { to: DEV1, text: "x".repeat(5000) }) ?? "").length <= 1024);
	assert.match(toolDetail("write", { path: "/p", content: "body" }) ?? "", /content: \(4 chars\)/, "other tools still show only sizes");
	assert.match(toolDetail("x", { teams: Array.from({ length: 30 }, (_, i) => `team-${i}`) }) ?? "", /teams: \(30 items\)/, "long lists only by size");
});

test("a broadcast chip names the agents it went to, next to its teams", async () => {
	const fx = await fixture();
	try {
		const ids = ["6259e1f1-4d47-4b46-b166-e8eeba132156", "a0e6fad8-8783-4b33-a7cf-33e2f6be612b"];
		fx.registry.agents.push(
			{ sessionId: "01a1f8f8-0000-7000-8000-00000000d001", registryId: ids[0] as string, name: "Dev Agent 1", teams: ["dev"], cwd: "/work/dev", status: "active" },
			{ sessionId: "01a1f8f8-0000-7000-8000-00000000d002", registryId: ids[1] as string, name: "ML Engineer 2", teams: ["ml"], cwd: "/work/ml", status: "active" },
		);
		await fx.hub.syncRegistry();
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "tool", label: "📨 → ops, 2 agents", toolCallId: "b1", toolName: "team_broadcast", detail: `teams: ["ops"]\nagents: ${JSON.stringify(ids)}\n\nHi` } satisfies BridgeToHub);
		const chip = await browser.waitFor(toolMsg);
		assert.equal(chip.message.text, "📨 → ops, Dev Agent 1, ML Engineer 2");
		assert.equal(chip.message.tool?.detail, "teams: [\"ops\"]\nagents: [Dev Agent 1 (6259e1f1),ML Engineer 2 (a0e6fad8)]\n\nHi");
	} finally {
		await fx.cleanup();
	}
});

test("a team message chip names its recipient, and ids the registry does not know stay as they are", async () => {
	const fx = await fixture();
	try {
		fx.registry.agents.push({ sessionId: "01a1f8f8-0000-7000-8000-00000000d001", registryId: DEV1, name: "Dev Agent 1", teams: ["dev"], cwd: "/work/dev", status: "active" });
		await fx.hub.syncRegistry();
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "tool", label: "⚙️ team_send_message", toolCallId: "m1", toolName: "team_send_message", detail: `to: "${DEV1}"\n\nPlease rerun.` } satisfies BridgeToHub);
		const chip = await browser.waitFor(toolMsg);
		assert.equal(chip.message.text, "📨 → Dev Agent 1");
		assert.equal(chip.message.tool?.detail, "to: Dev Agent 1 (6259e1f1)\n\nPlease rerun.");

		const stranger = "11111111-2222-3333-4444-555555555555";
		bridge.send({ type: "tool", label: "⚙️ team_send_message", toolCallId: "m2", toolName: "team_send_message", detail: `to: "${stranger}"` } satisfies BridgeToHub);
		const unknown = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => toolMsg(m) && m.message.tool?.callId === "m2");
		assert.equal(unknown.message.text, "⚙️ team_send_message");
		assert.equal(unknown.message.tool?.detail, `to: "${stranger}"`);

		// A bash command is shown exactly as run, even when it contains a known id.
		bridge.send({ type: "tool", label: "🔧 running a command", toolCallId: "b1", toolName: "bash", detail: `echo ${DEV1}` } satisfies BridgeToHub);
		const bash = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => toolMsg(m) && m.message.tool?.callId === "b1");
		assert.equal(bash.message.tool?.detail, `echo ${DEV1}`);
		assert.equal(bash.message.text, "🔧 running a command");
		browser.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});

test("a reply's recipient from the result is used only for team_reply, only when known, and survives a restart", async () => {
	let fx = await fixture();
	try {
		fx.registry.agents.push({ sessionId: "01a1f8f8-0000-7000-8000-00000000d001", registryId: DEV1, name: "Dev Agent 1", teams: ["dev"], cwd: "/work/dev", status: "active" });
		await fx.hub.syncRegistry();
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		const start = (id: string, name: string) => bridge.send({ type: "tool", label: `⚙️ ${name}`, toolCallId: id, toolName: name, detail: "x" } satisfies BridgeToHub);
		const ended = (id: string) => browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => update(m) && m.tool.callId === id);

		start("a", "team_reply");
		bridge.send({ type: "toolEnd", toolCallId: "a", target: DEV1.toUpperCase() } satisfies BridgeToHub);
		assert.equal((await ended("a")).tool.label, "📨 → Dev Agent 1", "ids match regardless of case");

		start("b", "team_reply");
		bridge.send({ type: "toolEnd", toolCallId: "b", target: "11111111-2222-3333-4444-555555555555" } satisfies BridgeToHub);
		const stranger = await ended("b");
		assert.deepEqual([stranger.tool.label, stranger.tool.detail], [undefined, "x"], "an unknown recipient changes nothing");

		start("c", "bash");
		bridge.send({ type: "toolEnd", toolCallId: "c", target: DEV1 } satisfies BridgeToHub);
		const bash = await ended("c");
		assert.deepEqual([bash.tool.label, bash.tool.detail], [undefined, "x"], "other tools ignore a target");

		browser.close();
		bridge.close();
		fx = await fx.restart();
		const saved = (await fx.hub.store.tail(KEY)).messages.filter((m) => m.role === "tool");
		assert.deepEqual(saved.map((m) => m.tool?.label), ["📨 → Dev Agent 1", undefined, undefined]);
		assert.match(saved[0]?.tool?.detail ?? "", /^to: Dev Agent 1 \(6259e1f1\)\nx$/);
	} finally {
		await fx.cleanup();
	}
});
