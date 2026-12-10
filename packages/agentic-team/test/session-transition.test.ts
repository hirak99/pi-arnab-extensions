import assert from "node:assert/strict";
import test from "node:test";

import { beginSessionTransition } from "../src/session-transition.ts";

test("identity transitions exclude each other for the same session, including across stale releases", () => {
	const first = beginSessionTransition("session-a");
	const unrelated = beginSessionTransition("session-b");
	assert.ok(first && unrelated);
	assert.equal(beginSessionTransition("session-a"), undefined);
	unrelated();
	first();
	const second = beginSessionTransition("session-a");
	assert.ok(second);
	first();
	assert.equal(beginSessionTransition("session-a"), undefined);
	second();
});
