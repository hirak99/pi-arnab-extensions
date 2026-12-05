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
	assert.match(toolDetail("team_send_message", { to: "a", text: "private words" }) ?? "", /text: \(13 chars\)/);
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
