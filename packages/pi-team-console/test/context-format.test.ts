import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { contextLines, fmtCount, hasContext } from "../web/context-format.js";

const text = (lines: Array<{ main?: string; sub?: string }>) => lines.map((l) => l.main ?? l.sub);

test("known usage shows tokens of the window, the percentage and what is left", () => {
	const lines = contextLines({ contextTokens: 118432, contextWindow: 200000, contextPercent: 59, model: "anthropic/sonnet" });
	assert.deepEqual(text(lines).slice(0, 3), ["118,432 of 200,000 tokens (59%)", "81,568 tokens left", "Model: anthropic/sonnet"]);
	assert.match(String(text(lines).at(-1)), /estimate/i, "always says it is an estimate");
});

test("the percentage comes from the numbers shown, so the text never contradicts itself", () => {
	assert.equal(text(contextLines({ contextTokens: 1, contextWindow: 3, contextPercent: 99 }))[0], "1 of 3 tokens (33%)");
	assert.equal(text(contextLines({ contextTokens: 250, contextWindow: 200 }))[1], "0 tokens left", "never negative");
});

test("right after a compaction Pi has a window but no token count, and the text says it is unknown", () => {
	const lines = contextLines({ contextWindow: 200000 });
	assert.equal(lines[0]?.main, "Unknown of 200,000 tokens");
	assert.match(String(lines[1]?.sub), /next response/);
});

test("an older bridge that only reports a percentage still gets a sensible line", () => {
	assert.equal(contextLines({ contextPercent: 41.6 })[0]?.main, "42% of the context window");
});

test("the pill is offered only when the agent reported something about its context", () => {
	assert.equal(hasContext({ contextPercent: 0 }), true, "zero is a value");
	assert.equal(hasContext({ contextWindow: 200000 }), true);
	assert.equal(hasContext({}), false);
	assert.equal(hasContext(undefined), false);
	assert.equal(fmtCount(1234567.4), "1,234,567");
});
