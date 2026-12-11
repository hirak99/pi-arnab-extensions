// Pure helpers: escaping, tag parsing (mirror of src/protocol.ts), time
// formatting, and the sanitized markdown + math pipeline.
import { marked } from "./vendor/marked.js";
import DOMPurify from "./vendor/purify.js";
import katex from "./vendor/katex.mjs";

export function esc(value) {
	return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// ─── Tag line of a marked card ──────────────────────────────────────────────
// Cards posted by web_request_review / web_highlight (and older tagged messages)
// start with a `[Review Needed] title` or `[Highlight] title` line; the UI shows
// it as a tagline instead.

const TAG_LINE = /^\s{0,3}\[(Review Needed|Highlight)\][ \t]*(.*)$/i;
const FENCE = /^\s{0,3}(```|~~~)/;
const MAX_TITLE = 120;

export function parseTags(text) {
	let fence;
	let found;
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const fenceMatch = FENCE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (fence === undefined) fence = marker;
			else if (fence === marker) fence = undefined;
			continue;
		}
		if (fence !== undefined) continue;
		const match = TAG_LINE.exec(line);
		if (!match) continue;
		const kind = match[1]?.toLowerCase() === "highlight" ? "highlight" : "flag";
		const title = (match[2] ?? "").trim().replace(/\s+/g, " ").slice(0, MAX_TITLE) || "Untitled";
		if (!found || (found.kind === "highlight" && kind === "flag")) found = { kind, title, line: index };
		if (found.kind === "flag") break;
	}
	return found;
}

/** Text with the tag line removed (used when a mark replaces it with a tagline). */
export function stripTagLine(text) {
	const tag = parseTags(text);
	if (!tag) return text;
	const lines = text.split(/\r?\n/);
	lines.splice(tag.line, 1);
	return lines.join("\n").replace(/^\s*\n/, "");
}

// ─── Time ────────────────────────────────────────────────────────────────────

export function fmtTime(ts) {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
	if (d.toDateString() === new Date().toDateString()) return hm;
	return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hm}`;
}

/** Compact duration since `ts`: "<1m", "14m", "2h", "3d". */
export function dur(ts, now = Date.now()) {
	const s = Math.max(0, (now - Date.parse(ts)) / 1000);
	if (Number.isNaN(s)) return "";
	if (s < 60) return "<1m";
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

// ─── Markdown + math (always sanitized) ──────────────────────────────────────

DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
	// Inline styles/classes only for KaTeX output, so message text cannot restyle or overlay the UI.
	if (data.attrName === "style" || data.attrName === "class") {
		if (!(node.closest && node.closest(".katex, .katex-display"))) data.keepAttr = false;
	}
});
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
	if (node.tagName !== "A") return;
	let ok = false;
	const href = node.getAttribute("href");
	if (href) {
		try {
			ok = ["http:", "https:", "mailto:"].includes(new URL(href, location.href).protocol);
		} catch {
			ok = false;
		}
	}
	if (ok) {
		node.setAttribute("target", "_blank");
		node.setAttribute("rel", "noopener noreferrer");
	} else {
		node.removeAttribute("href");
		node.removeAttribute("target");
	}
});
const PURIFY_CONFIG = {
	ADD_TAGS: ["semantics", "annotation"],
	ADD_ATTR: ["encoding"],
	FORBID_TAGS: ["style", "form", "input", "textarea", "select", "button", "iframe", "object", "embed", "link", "meta", "base"],
};

// Code fences and code spans (matched first so math inside them is left alone).
const CODE_RE = /(^|\n)[ ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ ]{0,3}\2[`~]*[ \t]*(?=\n|$)|$)|(`+)(?!`)(?:(?!\n\n)[\s\S])*?[^`]\3(?!`)/g;
// $$..$$, \[..\], \(..\), $..$ (inline $ must not touch whitespace or digits, so prices stay text).
const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$])\$(?![\s$])((?:\\.|[^$\n\\])+?)(?<![\s\\])\$(?![\d$])/g;

function texHtml(tex, display) {
	try {
		return katex.renderToString(tex, { throwOnError: false, displayMode: display, trust: false, strict: "ignore", maxExpand: 500, output: "htmlAndMathml" });
	} catch {
		return `<code>${esc(tex)}</code>`;
	}
}

function stashMath(text, stash, nonce) {
	const plain = (segment) =>
		segment.replace(MATH_RE, (_all, a, b, c, d) => {
			const tex = a ?? b ?? c ?? d;
			stash.push({ tex, display: a !== undefined || b !== undefined });
			return `zqmath${nonce}n${stash.length - 1}zq`;
		});
	let out = "";
	let last = 0;
	for (const m of text.matchAll(CODE_RE)) {
		out += plain(text.slice(last, m.index)) + m[0];
		last = m.index + m[0].length;
	}
	return out + plain(text.slice(last));
}

/** A title as one line of plain text: emphasis and code markers removed, math left as written. */
export function plainInline(text) {
	return String(text ?? "")
		.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
		.replace(/(`+)([^`]+?)\1/g, "$2");
}

/** Markdown (+ KaTeX math) -> sanitized HTML string. */
export function renderMarkdown(text) {
	return renderWith(text, false);
}

/** Inline markdown and math only (no paragraphs or blocks), for one-line titles. */
export function renderInline(text) {
	return renderWith(text, true);
}

function renderWith(text, inline) {
	const nonce = Math.random().toString(36).slice(2, 10).replace(/[^a-z0-9]/g, "x");
	const stash = [];
	let html;
	try {
		html = (inline ? marked.parseInline : marked.parse)(stashMath(String(text ?? ""), stash, nonce), { gfm: true, breaks: true, async: false });
	} catch {
		html = inline ? esc(text) : `<pre>${esc(text)}</pre>`;
	}
	html = html.replace(new RegExp(`zqmath${nonce}n(\\d+)zq`, "g"), (_m, i) => (stash[i] ? texHtml(stash[i].tex, stash[i].display) : ""));
	return DOMPurify.sanitize(html, PURIFY_CONFIG);
}
