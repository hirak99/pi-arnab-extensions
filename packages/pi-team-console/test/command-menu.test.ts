import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error plain browser module
import { COMMANDS, matchCommands } from "../web/command-menu.js";

const names = (items: Array<{ name: string }>) => items.map((c) => c.name);

test("slash commands are matched by prefix", () => {
	assert.deepEqual(names(matchCommands("mo", {})), ["/model"]);
	assert.deepEqual(names(matchCommands("", {})).slice(0, 3), ["/model", "/thinking", "/reload"]);
	assert.deepEqual(names(matchCommands("zzz", {})), []);
});

test("/compact-at is offered only to an agent that has pi-compact-at, whether or not a limit is set", () => {
	assert.deepEqual(names(matchCommands("compact", {})), ["/compact"], "not loaded");
	assert.deepEqual(names(matchCommands("compact", undefined)), ["/compact"], "no agent selected");
	assert.deepEqual(names(matchCommands("compact", { compactAt: null })), ["/compact", "/compact-at"], "loaded, none set");
	assert.deepEqual(names(matchCommands("compact", { compactAt: 250_000 })), ["/compact", "/compact-at"]);
	assert.deepEqual(names(matchCommands("compact-", { compactAt: null })), ["/compact-at"]);
	assert.ok(COMMANDS.some((c: { name: string }) => c.name === "/compact-at"));
});
