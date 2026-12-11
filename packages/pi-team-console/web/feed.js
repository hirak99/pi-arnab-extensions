// Chat feed: message rendering, marks, folding, scrolling, older-history paging, read cursor.
import { store, send, emit, nameOf, agentLabel, selectedAgent, toast } from "./store.js";
import { chipClasses, stateText, toggleOpenTool } from "./tool-format.js";
import { toolChipText } from "./subagent-models.js";
import { latestLabel, liveAction, needsMoreNewer, showLatest, wantsNewer } from "./history-window.js";
import { esc, renderInline, renderMarkdown, stripTagLine, parseTags, fmtTime, dur } from "./render.js";
import { imagePath } from "./paths.js";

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

/** Whether the user may change what is shared on, or talk to, the open agent (false on agents they may only view). */
const canChat = () => selectedAgent()?.access !== "view";

function actionsHtml(marks, star, copy = true) {
	return `<div class="actions"><span data-act="bookmark" class="${marks.bookmark ? "on" : ""}" title="${marks.bookmark ? "Remove bookmark" : "Bookmark"}">🔖</span>` +
		(star && canChat() ? `<span data-act="highlight" class="${marks.highlight ? "on" : ""}" title="${marks.highlight ? "Remove highlight" : "Highlight"}">★</span>` : "") +
		(copy ? `<span data-act="copy" title="Copy as markdown">📋</span>` : "") +
		(canChat() ? `<span data-act="quote" title="Quote reply">↩</span>` : "") + "</div>";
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
	// An open flag or a highlight addressed to someone else is shown muted: it is in the chat for everyone to read,
	// but it is not asking anything of you.
	const forOthers = (flagSet ? marks.flag : marks.highlight)?.forYou === false;
	const cls = (flagSet ? "flag" : marks.highlight ? "star" : marks.flag ? "cleared" : "") + (forOthers ? " other" : "");
	const name = agentLabel(selectedAgent()) || "agent";
	const head = `<div class="msg bot ${cls}${store.shownMsg === m.id ? " show" : ""}" data-mid="${esc(m.id)}"><span class="avatar bot">🤖</span><div>` + whoHtml(name, m, marks) + addrHtml(marks);
	if (m.role === "image") {
		const src = esc(imagePath(m.image?.id ?? ""));
		const figure = `<figure><img src="${src}" loading="lazy" decoding="async" alt="${esc(m.text)}" data-full="${src}">${m.text ? `<figcaption>${esc(m.text)}</figcaption>` : ""}</figure>`;
		return head + (cls ? `<div class="bubble">${taglineHtml(marks)}${figure}</div>` : figure) + actionsHtml(marks, true, false) + "</div></div>";
	}
	const foldable = !flagSet && !marks.highlight && m.id !== newestId;
	const flagbar = flagSet && marks.flag.forYou !== false
		? `<div class="flagbar">${canChat() ? '<button class="btn pri" data-act="reply">Reply</button>' : ""}<button class="btn" data-act="reviewed" data-mark="${esc(marks.flag.id)}">✓ Reviewed</button><span>open for ${esc(dur(marks.flag.at))}</span></div>`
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
	const tail = store.hasNewer ? '<div class="older">Scroll down for newer messages</div>' : "";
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
				const text = toolChipText(c);
				const title = c.tool?.subagentModels?.length ? `${c.tool.label ?? c.text}\n${c.tool.subagentModels.join(", ")}` : text;
				chips += `<span class="${chipClasses(c.tool, open)}"${attrs} title="${esc(title)}">${esc(text)}${c.tool?.state === "error" ? " ✗" : ""}</span>`;
				if (open) details += toolDetailHtml(c);
			}
			i--;
			html += `<div class="tools">${chips}</div>${details}`;
		} else if (m.role === "user") html += userHtml(m, marks);
		else if (m.role === "note") html += noteHtml(m);
		else html += botHtml(m, marks, newestId);
	}
	return html + tail;
}

/** A notification note; one that carries its text is clickable and opens it underneath (one open at a time, like tool chips). */
function noteHtml(m) {
	if (!m.body) return `<div class="note"><div class="md">${md(m.id, m.text, false)}</div></div>`;
	const open = store.openTool === m.id;
	return (
		`<div class="note clickable${open ? " open" : ""}" data-tid="${esc(m.id)}" role="button" tabindex="0" aria-expanded="${open}" title="Click to read">` +
		`<div class="md">${md(m.id, m.text, false)}</div></div>` +
		(open ? `<div class="tdetail"><div class="thead">${esc(fmtTime(m.ts))}</div><pre>${esc(m.body)}</pre></div>` : "")
	);
}

function toggleTool(id) {
	store.openTool = toggleOpenTool(store.openTool, id);
	renderFeed("keep");
}

/** The panel under a clicked chip: the tool, when it started, how it went, and the exact command or arguments. */
function toolDetailHtml(m) {
	const t = m.tool;
	const models = t.subagentModels ?? [];
	return (
		`<div class="tdetail"><div class="thead"><b>${esc(t.label ?? m.text)}</b><br>${esc(t.name)} · started ${esc(fmtTime(m.ts))} · ${esc(stateText(t))}</div>` +
		(models.length ? `<div class="tdetail-models">${models.length === 1 ? "Model" : "Models"}: ${esc(models.join(", "))}</div>` : "") +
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
	// "reveal": a window around a jumped-to message; the caller scrolls to it.
	if (mode === "replace") stick = !store.hasNewer;
	if (mode === "reveal") stick = false;
	feed.innerHTML = feedHtml();
	applyFolding();
	if (mode === "replace" || (mode === "append" && stick)) feed.scrollTop = feed.scrollHeight;
	else if (mode === "prepend") feed.scrollTop = prevTop + (feed.scrollHeight - prevHeight);
	else if (mode !== "reveal") feed.scrollTop = prevTop;
	lastTop = feed.scrollTop;
	if (stick && !store.hasNewer) store.newCount = 0;
	// After "reveal" the caller scrolls first; the scroll event then pages in whatever is needed.
	if (mode !== "reveal") {
		checkOlder();
		checkNewer();
	}
	updateLatest();
	scheduleRead();
}

const distanceFromBottom = () => {
	const feed = $("feed");
	return feed.scrollHeight - feed.scrollTop - feed.clientHeight;
};

/** The "Latest" button: shown in a window or well above the bottom, counting what arrived meanwhile. */
export function updateLatest() {
	const button = $("latest");
	const feed = $("feed");
	const visible =
		Boolean(store.selected) && store.loaded && feed.offsetParent !== null && showLatest({ hasNewer: store.hasNewer, distanceFromBottom: distanceFromBottom(), clientHeight: feed.clientHeight });
	button.hidden = !visible;
	if (visible) button.textContent = latestLabel(store.newCount);
}

/** Back to the newest message: scroll down when it is loaded, otherwise load the newest page again. */
export function goLatest() {
	if (!store.selected) return;
	store.newCount = 0;
	if (store.hasNewer) {
		send({ type: "open", agentKey: store.selected });
		return;
	}
	// Instant: a smooth scroll would fall behind messages arriving meanwhile.
	stick = true;
	const feed = $("feed");
	feed.scrollTop = feed.scrollHeight;
	updateLatest();
}

function checkNewer() {
	const feed = $("feed");
	if (!store.selected || !store.loaded || !store.messages.length || feed.offsetParent === null) return;
	if (!wantsNewer({ hasNewer: store.hasNewer, loading: store.loadingNewer, distanceFromBottom: distanceFromBottom(), clientHeight: feed.clientHeight })) return;
	store.loadingNewer = true;
	send({ type: "newer", agentKey: store.selected, afterSeq: store.messages[store.messages.length - 1].seq });
}

/** Asks for the messages after the last loaded one when live messages have been seen that are not shown. */
export function catchUp() {
	const lastSeq = store.messages[store.messages.length - 1]?.seq;
	if (store.loadingNewer || !needsMoreNewer({ hasNewer: false, lastSeq, latestSeqSeen: store.latestSeqSeen })) return;
	store.hasNewer = true;
	store.loadingNewer = true;
	renderFeed("keep");
	send({ type: "newer", agentKey: store.selected, afterSeq: lastSeq ?? 0 });
}

/** A page of messages after the last loaded one has arrived. */
export function onNewerPage(m) {
	store.loadingNewer = false;
	const have = new Set(store.messages.map((x) => x.id));
	store.messages = [...store.messages, ...m.messages.filter((x) => !have.has(x.id))];
	store.hasNewer = Boolean(m.hasNewer);
	const lastSeq = store.messages[store.messages.length - 1]?.seq;
	// An empty page from a hub that has nothing newer settles it, so it is not asked for again in a loop.
	if (!m.messages.length && !m.hasNewer && lastSeq !== undefined) store.latestSeqSeen = lastSeq;
	// Live messages that arrived while the window was in the middle were not shown: ask again for them.
	if (needsMoreNewer({ hasNewer: store.hasNewer, lastSeq, latestSeqSeen: store.latestSeqSeen })) store.hasNewer = true;
	renderFeed("keep");
}

/** A live message from the agent: shown when it follows the last loaded message, otherwise counted or fetched. */
export function onLiveMessage(message) {
	store.latestSeqSeen = Math.max(store.latestSeqSeen, message.seq);
	const lastSeq = store.messages[store.messages.length - 1]?.seq;
	const action = liveAction({ hasNewer: store.hasNewer, lastSeq }, message);
	if (action === "append") {
		store.messages.push(message);
		renderFeed("append");
		// Scrolled up in the normal feed: the message is there, but the user should know.
		if (!stick && message.role !== "tool") {
			store.newCount++;
			updateLatest();
		}
		return;
	}
	if (message.role !== "tool") store.newCount++;
	if (action === "fetch") {
		store.hasNewer = true;
		if (!store.loadingNewer) {
			store.loadingNewer = true;
			send({ type: "newer", agentKey: store.selected, afterSeq: lastSeq ?? 0 });
		}
		renderFeed("keep");
	} else updateLatest(); // counted only: the shown messages stay as they are (and keep a flash running)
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
	// A window in the middle of the history: what lies below it has not been seen.
	if (store.hasNewer) return;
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

/** Bring a message into view. One that is not loaded is fetched with a window of history around it first. */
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
		if (!store.selected || store.pendingJump) {
			if (fromBoard) onFeedShown();
			return;
		}
		store.pendingJump = { id: messageId, fromBoard };
		if (!send({ type: "around", agentKey: store.selected, messageId })) {
			store.pendingJump = null;
			toast("Not connected — try again in a moment.");
		}
		return;
	}
	reveal(el, fromBoard);
}

/** The hub sent a window of history around the jumped-to message. */
export function onAroundWindow(m) {
	const pending = store.pendingJump;
	store.pendingJump = null;
	store.messages = m.messages;
	store.hasMore = m.hasMore;
	store.hasNewer = Boolean(m.hasNewer);
	store.loadingOlder = false;
	store.loadingNewer = false;
	store.newCount = 0;
	renderFeed("reveal");
	const el = $("feed").querySelector(`.msg[data-mid="${CSS.escape(m.around)}"]`);
	if (el) reveal(el, true);
	else if (pending?.fromBoard) onFeedShown();
}

/** The jump could not be completed (the hub reported an error). */
export function onJumpFailed() {
	if (!store.pendingJump) return;
	const { fromBoard } = store.pendingJump;
	store.pendingJump = null;
	if (fromBoard) onFeedShown();
}

function reveal(el, instant) {
	stick = false;
	// Instant when the feed has just appeared or was just replaced (a smooth scroll would be cancelled by the layout change).
	el.scrollIntoView({ block: "center", behavior: instant ? "auto" : "smooth" });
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
		stick = !store.hasNewer && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
		if (stick) store.newCount = 0;
		lastTop = feed.scrollTop;
		checkOlder();
		checkNewer();
		updateLatest();
		scheduleRead();
	});
	$("latest").addEventListener("click", goLatest);
	document.addEventListener("keydown", (e) => {
		if (e.key !== "End" || !(e.ctrlKey || e.metaKey) || e.target.closest?.("textarea, input")) return;
		e.preventDefault();
		goLatest();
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
