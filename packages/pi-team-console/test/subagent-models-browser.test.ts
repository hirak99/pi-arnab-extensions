import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { modelListText, subagentCountText, toolChipText } from "../web/subagent-models.js";

test("tool chips add only reported model labels and keep the base label", () => {
	assert.equal(toolChipText({ text: "⚙️ Agent" }), "⚙️ Agent");
	assert.equal(toolChipText({ text: "⚙️ Agent", tool: { label: "Explore", subagentModels: ["provider/claude-sonnet"] } }), "Explore · sonnet");
	assert.equal(toolChipText({ text: "⚙️ Agent", tool: { subagentModels: ["Sonnet 5"] } }), "⚙️ Agent · Sonnet 5");
	assert.equal(modelListText(["a/shared", "b/shared", "c/third", "a/shared"]), "a/shared, b/shared +1");
});

test("status pills report distinct known models without guessing for other subagents", () => {
	assert.equal(subagentCountText({ subagents: 1, subagentItems: [{}] }), "1 subagent");
	assert.equal(subagentCountText({ subagents: 2, subagentItems: [{ model: "a/shared" }, { model: "a/shared" }] }), "2 subagents · shared");
	assert.equal(subagentCountText({ subagents: 3, subagentItems: [{ model: "a/alpha" }, { model: "b/beta" }, {}] }), "3 subagents · alpha, beta, …");
	assert.equal(subagentCountText({ subagents: 16, subagentItems: [{ model: "a/alpha" }] }), "16 subagents · alpha, …");
});
