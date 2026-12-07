import assert from "node:assert/strict";
import test from "node:test";

import { decide, MAX_FUTILE, type Situation } from "../src/decide.ts";
import { MIN_LIMIT, formatTokens, parseLimit, parseTokens } from "../src/limit.ts";

test("token counts are parsed from k, m and plain numbers, and formatted back", () => {
	assert.deepEqual(["250k", "250K", " 1.5m ", "250000", "0.5k"].map(parseTokens), [250_000, 250_000, 1_500_000, 250_000, 500]);
	assert.deepEqual(["", "k", "-5k", "1e6", "12 k x", "abc", "1,000"].map(parseTokens), [null, null, null, null, null, null, null]);
	assert.deepEqual([250_000, 1_500_000, 262_144, 999, 1_000_000].map(formatTokens), ["250k", "1.5m", "262k", "999", "1m"]);
});

test("a limit is a count within bounds, or off", () => {
	assert.deepEqual(parseLimit("250k"), { ok: true, limit: 250_000 });
	assert.deepEqual(parseLimit("OFF"), { ok: true, limit: null });
	assert.deepEqual(parseLimit(String(MIN_LIMIT)), { ok: true, limit: MIN_LIMIT });
	for (const bad of ["49k", "20000", "11m", "soon", ""]) assert.equal(parseLimit(bad).ok, false, bad);
});

const ready: Situation = { limit: 250_000, tokens: 260_000, aborted: false, idle: true, queued: false, futile: 0 };

test("compacting is decided only for a known size at or over the limit at a quiet moment", () => {
	assert.equal(decide(ready).action, "compact");
	assert.equal(decide({ ...ready, tokens: 250_000 }).action, "compact", "at the limit counts");
	assert.equal(decide({ ...ready, tokens: 249_999 }).action, "none");
	assert.equal(decide({ ...ready, limit: null }).action, "none");
	assert.equal(decide({ ...ready, tokens: null }).action, "none", "unknown size right after a compaction");
	assert.equal(decide({ ...ready, aborted: true }).action, "none", "the user stopped the run");
	assert.equal(decide({ ...ready, idle: false }).action, "none");
	assert.equal(decide({ ...ready, queued: true }).action, "none", "another run follows and checks again");
});

test("it gives up after repeated compactions that do not get under the limit", () => {
	assert.equal(decide({ ...ready, futile: MAX_FUTILE - 1 }).action, "compact");
	const verdict = decide({ ...ready, futile: MAX_FUTILE });
	assert.equal(verdict.action, "giveUp");
	assert.match(verdict.action === "giveUp" ? verdict.message : "", /cannot get this session under 250k.*260k.*Raise the limit/);
});
