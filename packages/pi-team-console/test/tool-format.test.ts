import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { chipClasses, fmtDuration, stateText, toggleOpenTool } from "../web/tool-format.js";

test("durations read naturally", () => {
	assert.equal(fmtDuration(0), "0 ms");
	assert.equal(fmtDuration(340), "340 ms");
	assert.equal(fmtDuration(1234), "1.2 s");
	assert.equal(fmtDuration(59_949), "59.9 s");
	assert.equal(fmtDuration(125_000), "2 min 05 s");
	assert.equal(fmtDuration(-1), "");
	assert.equal(fmtDuration(Number.NaN), "");
});

test("each state says how the call went, with the time when it is known", () => {
	assert.equal(stateText({ state: "running" }), "running…");
	assert.equal(stateText({ state: "ok", durationMs: 1234 }), "✓ finished in 1.2 s");
	assert.equal(stateText({ state: "ok" }), "✓ finished");
	assert.equal(stateText({ state: "error", durationMs: 90 }), "✗ failed after 90 ms");
	assert.match(stateText({ state: "ended" }), /without reporting a result/);
});

test("only chips that carry details are clickable, and the state picks the classes", () => {
	assert.equal(chipClasses(undefined, false), "tool", "an older chip with no details is plain");
	assert.equal(chipClasses({ state: "ok" }, false), "tool clickable");
	assert.equal(chipClasses({ state: "running" }, false), "tool clickable running");
	assert.equal(chipClasses({ state: "error" }, true), "tool clickable err open");
});

test("only one chip is open at a time: clicking another switches, clicking the open one closes it", () => {
	assert.equal(toggleOpenTool(null, "a"), "a");
	assert.equal(toggleOpenTool("a", "b"), "b", "the first closes when the second opens");
	assert.equal(toggleOpenTool("b", "b"), null);
	assert.equal(toggleOpenTool("b", "a"), "a", "and back");
});
