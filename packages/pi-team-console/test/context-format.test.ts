import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { contextLines, fmtCount, hasContext, limitTick } from "../web/context-format.js";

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

test("the popover shows the compaction limit, how far away it is, and how to change it", () => {
	const near = text(contextLines({ contextTokens: 180_000, contextWindow: 1_000_000, compactAt: 250_000 }));
	assert.equal(near[2], "Compacts at 250,000 tokens (70,000 tokens to go)");
	assert.match(String(near[3]), /Change it with \/compact-at/);
	assert.equal(text(contextLines({ contextTokens: 262_000, contextWindow: 1_000_000, compactAt: 250_000 }))[2], "Compacts at 250,000 tokens (reached; compacts when the run ends)");
	assert.equal(text(contextLines({ contextWindow: 1_000_000, compactAt: 250_000 }))[2], "Compacts at 250,000 tokens", "no distance while the size is unknown");
	assert.match(text(contextLines({ contextTokens: 5, contextWindow: 10, compactAt: null })).join("\n"), /No compaction limit\. Set one with \/compact-at 250k\./);
	assert.equal(text(contextLines({ contextTokens: 5, contextWindow: 10 })).join("\n").includes("compact"), false, "silent when the extension is not loaded");
});

test("the limit is drawn on the bar at its share of the window, and nowhere when that would mean nothing", () => {
	assert.equal(limitTick({ compactAt: 250_000, contextWindow: 1_000_000 }), 25);
	assert.equal(limitTick({ compactAt: 300_000, contextWindow: 1_000_000 }), 30);
	assert.equal(limitTick({ compactAt: 60_000, contextWindow: 200_000 }), 30);
	assert.equal(limitTick({ compactAt: 123_456, contextWindow: 1_000_000 }), 12.3, "one decimal is enough for a few pixels");
	assert.equal(limitTick({ compactAt: null, contextWindow: 1_000_000 }), null, "no limit set");
	assert.equal(limitTick({ contextWindow: 1_000_000 }), null, "extension not loaded");
	assert.equal(limitTick({ compactAt: 250_000 }), null, "window unknown (an older bridge)");
	assert.equal(limitTick({ compactAt: 1_000_000, contextWindow: 1_000_000 }), null, "Pi's own threshold fires first");
	assert.equal(limitTick({ compactAt: 2_000_000, contextWindow: 1_000_000 }), null);
	assert.equal(limitTick({ compactAt: 0, contextWindow: 1_000_000 }), null);
	assert.equal(limitTick(undefined), null);
});

test("a limit that comes from the default says so, and says how to change the default and the session's own", () => {
	const lines = text(contextLines({ contextTokens: 180_000, contextWindow: 1_000_000, compactAt: 250_000, compactAtDefault: true }));
	assert.equal(lines[2], "Compacts at 250,000 tokens (default, 70,000 tokens to go)");
	assert.match(String(lines[3]), /default limit.*\/compact-at global.*\/compact-at 300k/);
	assert.equal(text(contextLines({ contextTokens: 300_000, contextWindow: 1_000_000, compactAt: 250_000, compactAtDefault: true }))[2], "Compacts at 250,000 tokens (default, reached; compacts when the run ends)");
	assert.equal(text(contextLines({ contextWindow: 1_000_000, compactAt: 250_000, compactAtDefault: true }))[2], "Compacts at 250,000 tokens (default)");
	assert.match(String(text(contextLines({ contextTokens: 1, contextWindow: 9, compactAt: 250_000 }))[3]), /This session's limit.*\/compact-at default/);
});
