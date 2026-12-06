import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { modelLabel } from "../web/model-label.js";

test("the sidebar shows the model id without its provider and without a leading claude-", () => {
	assert.equal(modelLabel("claude-bridge/claude-sonnet-5-5"), "sonnet-5-5");
	assert.equal(modelLabel("claude-bridge/claude-opus-5-5"), "opus-5-5");
	assert.equal(modelLabel("kimi-coding/kimi-for-coding"), "kimi-for-coding");
	assert.equal(modelLabel("anthropic/sonnet"), "sonnet");
	assert.equal(modelLabel("openrouter/meta/muse-spark-1.3-contributor"), "muse-spark-1.3-contributor", "nested provider paths");
	assert.equal(modelLabel("claude-haiku-5-5"), "haiku-5-5", "no provider");
});

test("a missing or odd model gives an empty label, so the sidebar shows nothing", () => {
	assert.equal(modelLabel(undefined), "");
	assert.equal(modelLabel(null), "");
	assert.equal(modelLabel(""), "");
	assert.equal(modelLabel("provider/"), "");
	assert.equal(modelLabel(42), "");
});
