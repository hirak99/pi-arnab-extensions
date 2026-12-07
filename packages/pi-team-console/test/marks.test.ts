import assert from "node:assert/strict";
import test from "node:test";

import { KEY, fixture } from "./helpers.ts";

const stateFor = (fx: Awaited<ReturnType<typeof fixture>>, viewer: string, messageId: string) =>
	fx.hub.store.marksFor(KEY, viewer).filter((mark) => mark.messageId === messageId && mark.kind === "highlight");

test("a person can highlight again a message whose agent highlight they removed", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		store.rememberAgent(KEY, { name: "Agent" });
		const message = await store.appendMessage(KEY, { role: "assistant", text: "Best run" });
		store.addMark({ agentKey: KEY, messageId: message.id, kind: "highlight", title: "Best run", preview: "Best run", by: "agent" });

		// Arnab removes the agent's highlight: it closes for him only.
		store.clearMarksOnMessage(KEY, message.id, "highlight", "arnab");
		assert.deepEqual(stateFor(fx, "arnab", message.id).map((m) => m.state), ["cleared"]);
		assert.deepEqual(stateFor(fx, "johnny", message.id).map((m) => m.state), ["set"]);

		// Highlighting it again brings it back for him, without a second mark and without touching Johnny's.
		store.addMark({ agentKey: KEY, messageId: message.id, kind: "highlight", title: "Best run", preview: "Best run", by: "arnab" });
		assert.deepEqual(stateFor(fx, "arnab", message.id).map((m) => m.state), ["set"]);
		assert.deepEqual(stateFor(fx, "johnny", message.id).map((m) => m.state), ["set"]);

		// And it keeps toggling, as it does on any other message.
		for (const round of [1, 2]) {
			store.clearMarksOnMessage(KEY, message.id, "highlight", "arnab");
			assert.deepEqual(stateFor(fx, "arnab", message.id).map((m) => m.state), ["cleared"], `off, round ${round}`);
			store.addMark({ agentKey: KEY, messageId: message.id, kind: "highlight", title: "Best run", preview: "Best run", by: "arnab" });
			assert.deepEqual(stateFor(fx, "arnab", message.id).map((m) => m.state), ["set"], `on, round ${round}`);
		}
	} finally {
		await fx.cleanup();
	}
});

test("highlighting an already highlighted message adds nothing", async () => {
	const fx = await fixture();
	try {
		const store = fx.hub.store;
		store.rememberAgent(KEY, { name: "Agent" });
		const message = await store.appendMessage(KEY, { role: "assistant", text: "Best run" });
		const input = { agentKey: KEY, messageId: message.id, kind: "highlight" as const, title: "Best run", preview: "Best run" };
		const first = store.addMark({ ...input, by: "agent" });
		assert.equal(store.addMark({ ...input, by: "arnab" }).id, first.id);
		assert.equal(store.addMark({ ...input, by: "agent" }).id, first.id);
		assert.equal(stateFor(fx, "arnab", message.id).length, 1);
	} finally {
		await fx.cleanup();
	}
});
