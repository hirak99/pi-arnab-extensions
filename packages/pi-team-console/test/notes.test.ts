import assert from "node:assert/strict";
import test from "node:test";

import { noteBody } from "../src/bridge/format.ts";
import { NOTE_BODY_MAX } from "../src/protocol.ts";
import type { BridgeToHub, HubToBrowser } from "../src/protocol.ts";
import { KEY, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

test("a notification's text is taken from a string or from text parts, and cut to a size the hub keeps", () => {
	assert.equal(noteBody("  hello  "), "hello");
	assert.equal(noteBody([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }]), "ab");
	assert.equal(noteBody(""), undefined);
	assert.equal(noteBody(undefined), undefined);
	assert.equal(noteBody([{ type: "image" }]), undefined);
	const long = noteBody("x".repeat(10_000)) ?? "";
	assert.ok(long.length < NOTE_BODY_MAX, "leaves room for the hub's own limit");
	assert.match(long, /… \(6000 more characters\)$/);
});

const noteMsg = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note";

async function viewing(fx: Awaited<ReturnType<typeof fixture>>) {
	const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
	await browser.waitFor(agentsMsg);
	browser.send({ type: "open", agentKey: KEY });
	return browser;
}

test("a note keeps its text, scrubbed and capped, and it survives a restart", async () => {
	let fx = await fixture();
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "message", role: "note", text: "🔔 team-message · Dev Agent 1", body: "Please check the run.\nAPI_TOKEN=abcdef123456\n" + "y".repeat(NOTE_BODY_MAX * 2) } satisfies BridgeToHub);
		const note = await browser.waitFor(noteMsg);
		assert.equal(note.message.text, "🔔 team-message · Dev Agent 1");
		assert.match(note.message.body ?? "", /^Please check the run\.\nAPI_TOKEN=\*\*\*\n/);
		assert.ok((note.message.body ?? "").length <= NOTE_BODY_MAX, "capped");

		bridge.send({ type: "message", role: "note", text: "✅ Reloaded." } satisfies BridgeToHub);
		const plain = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => noteMsg(m) && m.message.text === "✅ Reloaded.");
		assert.equal(plain.message.body, undefined, "a note without text stays plain");

		// Only notes carry a body: a body on an assistant message is ignored.
		bridge.send({ type: "message", role: "assistant", text: "hi", body: "smuggled" } as unknown as BridgeToHub);
		const reply = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.text === "hi");
		assert.equal(reply.message.body, undefined);
		browser.close();
		bridge.close();

		fx = await fx.restart();
		const saved = (await fx.hub.store.tail(KEY)).messages.find((m) => m.text.startsWith("🔔"));
		assert.match(saved?.body ?? "", /^Please check the run\./);
	} finally {
		await fx.cleanup();
	}
});

test("with messageDetails off the note arrives without its text", async () => {
	const fx = await fixture(undefined, undefined, { messageDetails: false });
	try {
		const browser = await viewing(fx);
		const bridge = await openBridge(fx, KEY);
		bridge.send({ type: "message", role: "note", text: "🔔 team-message · Dev Agent 1", body: "private words" } satisfies BridgeToHub);
		assert.equal((await browser.waitFor(noteMsg)).message.body, undefined);
		browser.close();
		bridge.close();
	} finally {
		await fx.cleanup();
	}
});
