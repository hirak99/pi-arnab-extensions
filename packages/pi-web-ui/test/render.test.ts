import assert from "node:assert/strict";
import test from "node:test";

import { renderCallText, renderResultText } from "../src/bridge/render.ts";
import type { Style } from "../src/bridge/render.ts";

const plain: Style = { fg: (_color, value) => value, bold: (value) => value };
const tagged: Style = { fg: (color, value) => `<${color}>${value}</>`, bold: (value) => `*${value}*` };
const options = { expanded: false, isPartial: false };

test("a review or highlight call is one readable line with its title and addressees", () => {
	assert.equal(renderCallText("web_request_review", { title: "Approve  Vast AI\nspend", details: "long body", to: ["arnab", "@johnny"] }, plain), "⚑ Review requested Approve Vast AI spend → @arnab @johnny");
	assert.equal(renderCallText("web_highlight", { title: "Best run", to: ["all"] }, plain), "★ Highlight Best run → @all");
	assert.equal(renderCallText("web_highlight", { title: "Best run" }, plain), "★ Highlight Best run", "no addressees, no arrow");
	// Arguments stream in, so early frames may be empty; a long title is cut.
	assert.equal(renderCallText("web_request_review", undefined, plain), "⚑ Review requested");
	assert.equal(renderCallText("web_request_review", { title: "x".repeat(200) }, plain), `⚑ Review requested ${"x".repeat(89)}…`);
	assert.equal(renderCallText("web_list_users", {}, plain), "👥 List web UI users");
	assert.equal(renderCallText("web_send_image", { path: "/tmp/chart.png", caption: "accuracy" }, plain), "🖼 Send image /tmp/chart.png “accuracy”");
	assert.equal(renderCallText("web_send_image", { base64: "AA==" }, plain), "🖼 Send image (image data)");
	assert.equal(renderCallText("web_request_review", { title: "T" }, tagged), "<toolTitle>*⚑ Review requested*</> <accent>T</>");
});

test("a review result shows the card text, collapsed to a few lines with an expand hint", () => {
	const lines = Array.from({ length: 7 }, (_, i) => `line ${i + 1}`).join("\n");
	const args = { title: "Q", details: lines, to: ["arnab"] };
	const ok = { details: { ok: true } };
	assert.equal(
		renderResultText("web_request_review", args, ok, { ...options, expandHint: "ctrl+o to expand" }, plain),
		["✓ posted to the web UI; the answer will arrive as a [Re: …] message @arnab", "  line 1", "  line 2", "  line 3", "  line 4", "  … 3 more lines (ctrl+o to expand)"].join("\n"),
	);
	const expanded = renderResultText("web_request_review", args, ok, { ...options, expanded: true }, plain).split("\n");
	assert.equal(expanded.length, 1 + 7);
	assert.equal(expanded.at(-1), "  line 7");
	// No details: just the outcome. A highlight has its own wording.
	assert.equal(renderResultText("web_highlight", { title: "t" }, ok, options, plain), "✓ highlighted in the web UI");
	// Long lines are cut when collapsed, kept when expanded.
	const wide = { title: "t", details: "w".repeat(300) };
	assert.ok(renderResultText("web_highlight", wide, ok, options, plain).split("\n")[1]?.endsWith("…"));
	assert.ok(!renderResultText("web_highlight", wide, ok, { ...options, expanded: true }, plain).includes("…"));
});

test("failures and progress are visible, in the error colour", () => {
	const rejected = { content: [{ type: "text", text: 'unknown user id "jhonny"; valid ids: arnab (or ["all"])' }], details: { ok: false, error: 'unknown user id "jhonny"; valid ids: arnab (or ["all"])' } };
	assert.equal(renderResultText("web_request_review", { title: "x" }, rejected, options, plain), '✗ unknown user id "jhonny"; valid ids: arnab (or ["all"])');
	assert.equal(renderResultText("web_request_review", {}, rejected, options, tagged).startsWith("<error>✗ "), true);
	assert.equal(renderResultText("web_request_review", {}, { details: { ok: false } }, options, plain), "✗ failed");
	assert.equal(renderResultText("web_request_review", {}, {}, { ...options, isPartial: true }, plain), "sending to the web UI…");
});

test("list-users and image results are one-line summaries", () => {
	const users = { details: { ok: true, users: [{ id: "arnab", displayName: "Arnab" }, { id: "johnny", displayName: "Johnny" }] } };
	assert.equal(renderResultText("web_list_users", {}, users, options, plain), "✓ 2 users arnab (Arnab), johnny (Johnny)");
	assert.equal(renderResultText("web_list_users", {}, { details: { ok: true, users: [{ id: "a", displayName: "A" }] } }, options, plain), "✓ 1 user a (A)");
	assert.equal(renderResultText("web_send_image", {}, { details: { ok: true } }, options, plain), "✓ image sent");
});
