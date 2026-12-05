// Chat feed: message rendering, marks, folding, scrolling, older-history paging, read cursor.
import { store, send, emit, nameOf, agentLabel, selectedAgent, toast } from "./store.js";
import { chipClasses, stateText, toggleOpenTool } from "./tool-format.js";
import { esc, renderInline, renderMarkdown, stripTagLine, parseTags, fmtTime, dur } from "./render.js";

const $ = (id) => document.getElementById(id);
const FOLD_OVER = 320; // fold bubbles taller than this ...
const FOLD_TO = 190; // ... down to this (see .body.collapsed in styles.css)

let stick = true; // user is at (or wants to be at) the bottom
let lastTop = 0;
let readTimer;
const readSent = new Map(); // agentKey -> highest seq reported
const mdCache = new Map();

export const setStick = (v) => (stick = v);
export const resetRead = () => readSent.clear();

function md(id, text, strip) {
	const key = `${id}|${strip ? 1 : 0}`;
	let html = mdCache.get(key);
	if (html === undefined) {
		if (mdCache.size > 1500) mdCache.clear();
		html = renderMarkdown(strip ? stripTagLine(text) : text);
		mdCache.set(key, html);
	}
	return html;
}

function tint(author) {
	if (!author) return 1;
	if (store.user && author.id === store.user.id) return 0;
	let h = 0;
	for (const c of String(author.id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return 1 + (h % 3);
}

function actionsHtml(marks, star, copy = true) {
	return `<div class="actions"><span data-act="bookmark" class="${marks.bookmark ? "on" : ""}" title="${marks.bookmark ? "Remove bookmark" : "Bookmark"}">🔖</span>` +
		(star ? `<span data-act="highlight" class="${marks.highlight ? "on" : ""}" title="${marks.highlight ? "Remove highlight" : "Highlight"}">★</span>` : "") +
		(copy ? `<span data-act="copy" title="Copy as markdown">📋</span>` : "") +
		`<span data-act="quote" title="Quote reply">↩</span></div>`;
}

/** The message's markdown as written; a card's leading [Review Needed]/[Highlight] label is left out (the UI shows it as a tagline). */
function markdownOf(m) {
	return m.text.replace(/^\s{0,3}\[(Review Needed|Highlight)\][ \t]*/i, "");
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// Without the Clipboard API (an insecure origin) fall back to a hidden textarea.
		const area = document.createElement("textarea");
		area.value = text;
		area.setAttribute("readonly", "");
		area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
		document.body.appendChild(area);
		area.select();
		let ok = false;
		try {
			ok = document.execCommand("copy");
		} catch {}
		area.remove();
		return ok;
	}
}

function whoHtml(name, m, marks, extra = "") {
	return `<div class="who"><b>${esc(name)}</b> · ${esc(fmtTime(m.ts))}${extra}${marks.bookmark ? '<span class="bm" title="Bookmarked">🔖</span>' : ""}</div>`;
}

function userHtml(m, marks) {
	const name = m.author?.name ?? "user";
	const t = tint(m.author);
	const origin = m.author && (m.author.origin === "terminal" || m.author.origin === "discord") ? `<span class="origin">${esc(m.author.origin)}</span>` : "";
	const quote = m.replyTo ? `<div class="quote" data-jump="${esc(m.replyTo.messageId)}"><b>Re:</b> ${esc(m.replyTo.title)}</div>` : "";
	return `<div class="msg t${t}${store.shownMsg === m.id ? " show" : ""}" data-mid="${esc(m.id)}"><span class="avatar t${t}">${esc(name.trim().charAt(0).toUpperCase() || "?")}</span><div>` +
		whoHtml(name, m, marks, origin) + `<div class="bubble">${quote}<div class="body md">${md(m.id, m.text, false)}</div></div>${actionsHtml(marks, false)}</div></div>`;
}

function taglineHtml(marks) {
	const { flag, highlight } = marks;
	if (flag?.state === "set") return `<div class="tagline"><span>⚑ Review Needed · ${renderInline(flag.title)}</span></div>`;
	if (highlight) return `<div class="tagline"><span>★ Highlight · ${renderInline(highlight.title)}</span></div>`;
	if (flag) return `<div class="tagline"><span>⚑ Review Needed · ${renderInline(flag.title)}</span></div>`;
	return "";
}

/**
 * "To:" line above the bubble: the exact tag with its addressees, e.g. `[Review Needed @arnab @johnny]`,
 * your own id emphasised. Omitted when the item has no addressees or there is only one user.
 */
function addrHtml(marks) {
	const mark = marks.flag ?? marks.highlight;
	if (!mark?.to?.length || store.userCount < 2) return "";
	const me = store.user?.id;
	const who = mark.to.map((id) => `<span${id === me || id === "all" ? ' class="you"' : ""}>@${esc(id)}</span>`).join(" ");
	return `<div class="addr">[${mark.kind === "flag" ? "Review Needed" : "Highlight"} ${who}]</div>`;
}

function botHtml(m, marks, newestId) {
	const flagSet = marks.flag?.state === "set";
	const cls = flagSet ? "flag" : marks.highlight ? "star" : marks.flag ? "cleared" : "";
	const name = agentLabel(selectedAgent()) || "agent";
	const head = `<div class="msg bot ${cls}${store.shownMsg === m.id ? " show" : ""}" data-mid="${esc(m.id)}"><span class="avatar bot">🤖</span><div>` + whoHtml(name, m, marks) + addrHtml(marks);
	if (m.role === "image") {
		const src = `/api/image/${encodeURIComponent(m.image?.id ?? "")}`;
		const figure = `<figure><img src="${src}" alt="${esc(m.text)}" data-full="${src}">${m.text ? `<figcaption>${esc(m.text)}</figcaption>` : ""}</figure>`;
		return head + (cls ? `<div class="bubble">${taglineHtml(marks)}${figure}</div>` : figure) + actionsHtml(marks, true, false) + "</div></div>";
	}
	const foldable = !flagSet && !marks.highlight && m.id !== newestId;
	const flagbar = flagSet && marks.flag.forYou !== false
		? `<div class="flagbar"><button class="btn pri" data-act="reply">Reply</button><button class="btn" data-act="reviewed" data-mark="${esc(marks.flag.id)}">✓ Reviewed</button><span>open for ${esc(dur(marks.flag.at))}</span></div>`
		: "";
	const cleared = marks.flag?.state === "cleared" && !marks.highlight
		? `<div class="cleared-note">✓ ${marks.flag.answered ? "Answered" : "Reviewed"} by ${esc(nameOf(marks.flag.clearedBy))}${marks.flag.clearedAt ? ` · ${esc(fmtTime(marks.flag.clearedAt))}` : ""}</div>`
		: "";
	return head + `<div class="bubble">${taglineHtml(marks)}<div class="body md"${foldable ? ` data-fold="1" data-id="${esc(m.id)}"` : ""}>${md(m.id, m.text, !!(marks.flag || marks.highlight))}</div>` +
		(foldable ? '<div class="more" hidden></div>' : "") + flagbar + cleared + `</div>${actionsHtml(marks, true)}</div></div>`;
}

function feedHtml() {
	if (!store.selected) return '<div class="feedempty">Select an agent from the list to start chatting.</div>';
	if (!store.loaded) return '<div class="feedempty">Loading…</div>';
	if (!store.messages.length) return '<div class="feedempty">No messages yet.</div>';
	let newestId;
	for (const m of store.messages) if (m.role === "assistant") newestId = m.id;
	let html = `<div class="older">${store.hasMore ? "Loading earlier messages…" : "Start of conversation"}</div>`;
	const list = store.messages;
	for (let i = 0; i < list.length; i++) {
		const m = list[i];
		const marks = store.markIndex.get(m.id) ?? {};
		if (m.role === "tool") {
			let chips = "";
			let details = "";
			for (; i < list.length && list[i].role === "tool"; i++) {
				const c = list[i];
				const open = Boolean(c.tool) && store.openTool === c.id;
				const attrs = c.tool ? ` data-tid="${esc(c.id)}" role="button" tabindex="0" aria-expanded="${open}"` : "";
				chips += `<span class="${chipClasses(c.tool, open)}"${attrs} title="${esc(c.text)}">${esc(c.text)}${c.tool?.state === "error" ? " ✗" : ""}</span>`;
				if (open) details += toolDetailHtml(c);
			}
			i--;
			html += `<div class="tools">${chips}</div>${details}`;
		} else if (m.role === "user") html += userHtml(m, marks);
		else if (m.role === "note") html += `<div class="note"><div class="md">${md(m.id, m.text, false)}</div></div>`;
		else html += botHtml(m, marks, newestId);
	}
	return html;
}

function toggleTool(id) {
	store.openTool = toggleOpenTool(store.openTool, id);
	renderFeed("keep");
}

/** The panel under a clicked chip: the tool, when it started, how it went, and the exact command or arguments. */
function toolDetailHtml(m) {
	const t = m.tool;
	return (
		`<div class="tdetail"><div class="thead"><b>${esc(m.text)}</b><br>${esc(t.name)} · started ${esc(fmtTime(m.ts))} · ${esc(stateText(t))}</div>` +
		(t.detail ? `<pre>${esc(t.detail)}</pre>` : `<div class="tnone">No arguments were recorded for this call.</div>`) +
		"</div>"
	);
}

/** Collapse tall bubbles; safe to call repeatedly (e.g. after images or fonts load). */
export function applyFolding() {
	for (const body of $("feed").querySelectorAll(".body[data-fold]")) {
		const more = body.nextElementSibling;
		if (!more || !more.classList.contains("more")) continue;
		body.classList.remove("collapsed");
		if (body.scrollHeight <= FOLD_OVER) {
			more.hidden = true;
			continue;
		}
		const open = store.expanded.has(body.dataset.id);
		body.classList.toggle("collapsed", !open);
		more.hidden = false;
		more.textContent = open ? "Show less ▴" : "Show more ▾";
	}
}

/**
 * mode: "replace" (new history: jump to bottom), "append" (stay glued to the
 * bottom if the user was there), "prepend" (older page: keep position),
 * "keep" (marks/labels changed: keep position).
 */
export function renderFeed(mode = "keep") {
	const feed = $("feed");
	const prevTop = feed.scrollTop;
	const prevHeight = feed.scrollHeight;
	if (mode === "replace") stick = true;
	feed.innerHTML = feedHtml();
	applyFolding();
	if (mode === "replace" || (mode === "append" && stick)) feed.scrollTop = feed.scrollHeight;
	else if (mode === "prepend") feed.scrollTop = prevTop + (feed.scrollHeight - prevHeight);
	else feed.scrollTop = prevTop;
	lastTop = feed.scrollTop;
	checkOlder();
	scheduleRead();
}

/** Re-apply scroll after the feed was hidden (phone Board tab). */
export function onFeedShown() {
	const feed = $("feed");
	feed.scrollTop = stick ? feed.scrollHeight : lastTop;
	scheduleRead();
}

function checkOlder() {
	const feed = $("feed");
	if (!store.selected || !store.loaded || !store.hasMore || store.loadingOlder || !store.messages.length) return;
	if (feed.offsetParent === null || feed.scrollTop > 80) return;
	store.loadingOlder = true;
	send({ type: "older", agentKey: store.selected, beforeSeq: store.messages[0].seq });
}

// ─── Read cursor ─────────────────────────────────────────────────────────────

export function scheduleRead() {
	clearTimeout(readTimer);
	readTimer = setTimeout(doRead, 400);
}
function doRead() {
	const key = store.selected;
	const feed = $("feed");
	if (!key || !store.loaded || document.visibilityState !== "visible" || feed.offsetParent === null) return;
	if (feed.scrollHeight - feed.scrollTop - feed.clientHeight > 80) return;
	const last = store.messages[store.messages.length - 1];
	if (!last || (readSent.get(key) ?? -1) >= last.seq) return;
	if (send({ type: "read", agentKey: key, upToSeq: last.seq })) readSent.set(key, last.seq);
}

// ─── Quote / jump / lightbox ─────────────────────────────────────────────────

function firstWords(m) {
	if (m.role === "image") return m.text || "image";
	const t = stripTagLine(m.text).replace(/[`*_>#\[\]]/g, "").replace(/\s+/g, " ").trim();
	return t.length > 60 ? `${t.slice(0, 60)}…` : t || "message";
}

export function startQuote(messageId) {
	const m = store.messages.find((x) => x.id === messageId);
	if (!m) return;
	const marks = store.markIndex.get(messageId) ?? {};
	store.quote = { messageId, title: marks.flag?.title ?? marks.highlight?.title ?? firstWords(m), flagged: marks.flag?.state === "set" };
	emit("quote");
}

export function jumpTo(messageId) {
	// Coming from the board (narrow screens), the feed was hidden and is only now laid out. Showing
	// it must not scroll to the bottom first: the scroll handler would then see "at the bottom",
	// and the resize of the feed would keep it there, overriding the jump.
	const fromBoard = document.body.classList.contains("show-board");
	if (fromBoard) {
		document.body.classList.remove("show-board");
		emit("view");
	}
	const el = $("feed").querySelector(`.msg[data-mid="${CSS.escape(messageId)}"]`);
	if (!el) {
		if (fromBoard) onFeedShown();
		return toast("That message is not loaded in the feed.");
	}
	stick = false;
	// Instant when the feed has just appeared (a smooth scroll is cancelled by the layout change).
	el.scrollIntoView({ block: "center", behavior: fromBoard ? "auto" : "smooth" });
	lastTop = $("feed").scrollTop;
	scheduleRead();
	el.classList.remove("flash");
	void el.offsetWidth;
	el.classList.add("flash");
	setTimeout(() => el.classList.remove("flash"), 1700);
}

function openLightbox(src) {
	const box = document.createElement("div");
	box.className = "lightbox";
	const img = document.createElement("img");
	img.src = src;
	box.append(img);
	const close = () => {
		box.remove();
		document.removeEventListener("keydown", onKey);
	};
	const onKey = (e) => e.key === "Escape" && close();
	box.addEventListener("click", close);
	document.addEventListener("keydown", onKey);
	document.body.append(box);
}

// ─── Wiring ──────────────────────────────────────────────────────────────────

export function initFeed() {
	const feed = $("feed");
	feed.addEventListener("scroll", () => {
		if (feed.offsetParent === null) return;
		stick = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
		lastTop = feed.scrollTop;
		checkOlder();
		scheduleRead();
	});
	// A shrinking feed (the on-screen keyboard opening) must keep the newest message in view.
	if (typeof ResizeObserver === "function") {
		new ResizeObserver(() => {
			if (stick && feed.offsetParent !== null) feed.scrollTop = feed.scrollHeight;
		}).observe(feed);
	}
	// Images change heights after render: re-fold and keep glued to the bottom.
	feed.addEventListener("load", () => {
		applyFolding();
		if (stick) feed.scrollTop = feed.scrollHeight;
	}, true);
	document.fonts?.addEventListener?.("loadingdone", applyFolding);
	document.addEventListener("visibilitychange", scheduleRead);

	feed.addEventListener("click", (e) => {
		const t = e.target;
		if (t.closest("a")) return;
		const chip = t.closest("[data-tid]");
		if (chip) return toggleTool(chip.dataset.tid);
		const more = t.closest(".more");
		if (more) {
			const id = more.previousElementSibling.dataset.id;
			if (store.expanded.has(id)) store.expanded.delete(id);
			else store.expanded.add(id);
			return applyFolding();
		}
		const img = t.closest("figure img");
		if (img) return openLightbox(img.dataset.full || img.src);
		const quote = t.closest("[data-jump]");
		if (quote) return jumpTo(quote.dataset.jump);
		const msgEl = t.closest(".msg");
		const act = t.closest("[data-act]");
		if (act && msgEl) {
			const mid = msgEl.dataset.mid;
			const marks = store.markIndex.get(mid) ?? {};
			switch (act.dataset.act) {
				case "bookmark":
					send({ type: "mark", agentKey: store.selected, messageId: mid, kind: "bookmark", on: !marks.bookmark });
					break;
				case "highlight":
					send({ type: "mark", agentKey: store.selected, messageId: mid, kind: "highlight", on: !marks.highlight });
					break;
				case "copy": {
					const message = store.messages.find((x) => x.id === mid);
					if (message) void copyText(markdownOf(message)).then((ok) => toast(ok ? "Copied" : "Could not copy"));
					break;
				}
				case "quote":
				case "reply":
					startQuote(mid);
					$("input").focus();
					break;
				case "reviewed":
					send({ type: "clearMark", markId: act.dataset.mark });
					break;
			}
			return;
		}
		// Touch devices have no hover: tapping a message toggles its action bar.
		if (msgEl && matchMedia("(hover: none)").matches && !t.closest("button")) {
			const mid = msgEl.dataset.mid;
			document.querySelectorAll(".msg.show").forEach((el) => el !== msgEl && el.classList.remove("show"));
			msgEl.classList.toggle("show");
			store.shownMsg = msgEl.classList.contains("show") ? mid : null;
		}
	});
}
