import assert from "node:assert/strict";
import test from "node:test";

import { REPLY_TITLE_MAX, excerpt } from "../src/protocol.ts";
import { replyExcerpt } from "../src/hub/store.ts";

test("short text is kept whole, with whitespace flattened", () => {
	assert.equal(excerpt("  one\n two\t three  "), "one two three");
	const exact = "x".repeat(REPLY_TITLE_MAX);
	assert.equal(excerpt(exact), exact);
});

test("long text is cut at a word boundary, ends with an ellipsis, and never exceeds the limit", () => {
	const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
	const out = excerpt(words);
	assert.ok(out.length <= REPLY_TITLE_MAX, `${out.length}`);
	assert.ok(out.endsWith("…"));
	const body = out.slice(0, -1);
	assert.ok(words.startsWith(body), "a prefix of the original");
	assert.equal(words[body.length], " ", "cut falls on a word boundary, not mid-word");
	assert.ok(body.length > REPLY_TITLE_MAX / 2);
});

test("a long unbroken token is hard-cut rather than discarded", () => {
	const path = `/${"segment/".repeat(40)}file.txt`;
	const out = excerpt(`see ${path}`);
	assert.ok(out.length <= REPLY_TITLE_MAX);
	assert.ok(out.endsWith("…"));
	const noSpaces = "a".repeat(500);
	assert.equal(excerpt(noSpaces), `${"a".repeat(REPLY_TITLE_MAX - 1)}…`);
});

test("reply excerpts drop tag lines and fall back to a placeholder for empty text", () => {
	assert.equal(replyExcerpt("[Review Needed] Spend?\nDetails here"), "Details here");
	assert.equal(replyExcerpt("[Highlight] Only a tag"), "message");
	assert.equal(replyExcerpt(""), "message");
});
