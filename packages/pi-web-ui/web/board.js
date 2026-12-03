// Board panel (flags, highlights, bookmarks) and the Chat/Board tab bar.
import { store, send, nameOf, agentLabel, selectedAgent, emit } from "./store.js";
import { esc, dur, fmtTime, renderInline, renderMarkdown } from "./render.js";
import { jumpTo, onFeedShown } from "./feed.js";

// Cards re-render on every mark or state change; markdown and math are rendered once per text.
const renderCache = new Map();
function cached(kind, text) {
	const key = `${kind}|${text}`;
	let html = renderCache.get(key);
	if (html === undefined) {
		if (renderCache.size > 500) renderCache.clear();
		html = kind === "i" ? renderInline(text) : renderMarkdown(text);
		renderCache.set(key, html);
	}
	return html;
}

const $ = (id) => document.getElementById(id);

function marksFor(tab) {
	const mine = (m) => m.kind !== "bookmark" || !m.owner || !store.user || m.owner === store.user.id;
	// Flags and Highlights show what is for you (or everyone); All also shows items addressed to others.
	const forMe = (m) => m.forYou !== false;
	const set = (kind) => store.marks.filter((m) => m.kind === kind && m.state === "set" && mine(m) && forMe(m));
	if (tab === "flags") return set("flag");
	if (tab === "highlights") return set("highlight");
	if (tab === "mine") return set("bookmark");
	if (tab === "cleared") return store.marks.filter((m) => m.state === "cleared" && mine(m));
	return store.marks.filter((m) => m.state === "set" && mine(m));
}

export const boardCount = () => ["flags", "highlights", "mine"].reduce((n, t) => n + marksFor(t).length, 0);

function card(m) {
	const off = m.state === "cleared";
	const cls = m.kind === "flag" ? "flag" : m.kind === "highlight" ? "star" : "mark";
	const icon = m.kind === "flag" ? "⚑" : m.kind === "highlight" ? "★" : "🔖";
	const msg = store.messages.find((x) => x.id === m.messageId);
	const thumb = msg?.role === "image" && msg.image ? `<img class="thumb" src="/api/image/${encodeURIComponent(msg.image.id)}" alt="">` : "";
	let when;
	if (off) when = `${m.answered ? "answered" : m.kind === "flag" ? "reviewed" : "removed"} by ${esc(nameOf(m.clearedBy))}${m.clearedAt ? ` · ${esc(fmtTime(m.clearedAt))}` : ""}`;
	else if (m.kind === "flag") when = `open ${esc(dur(m.at))}`;
	else when = `${m.by === "agent" ? esc(agentLabel(selectedAgent())) : esc(nameOf(m.by))} · ${esc(fmtTime(m.at))}`;
	const button = off ? "" : m.kind === "flag"
		? `<button class="btn" data-clear="${esc(m.id)}">✓ Reviewed</button>`
		: `<button class="btn" data-clear="${esc(m.id)}">Remove</button>`;
	const names = m.forYou === false && m.to?.length ? m.to.filter((id) => id !== "all").map((id) => nameOf(id)) : [];
	const forWho = names.length ? `<div class="for">for ${esc(names.join(", "))}</div>` : "";
	return `<div class="card ${cls}${off ? " off" : ""}"><div class="ct">${icon}<span class="ctt">${cached("i", m.title)}</span></div>${forWho}` +
		(m.preview ? `<div class="md cardbody">${cached("b", m.preview)}</div>` : "") + thumb +
		`<div class="meta"><span>${when}</span><a data-jump="${esc(m.messageId)}">Jump to message</a>${button}</div></div>`;
}

export function renderBoard() {
	const agent = selectedAgent();
	const tabs = [["all", "All"], ["flags", "Flags"], ["highlights", "★ Highlights"], ["mine", "🔖 Mine"], ["cleared", "✓ Cleared"]];
	const tabHtml = tabs.map(([id, text]) => {
		const n = id === "all" ? "" : ` · ${marksFor(id).length}`;
		return `<span class="btab${store.boardTab === id ? " on" : ""}" data-tab="${id}">${text}${n}</span>`;
	}).join("");
	const when = (m) => Date.parse(store.boardTab === "cleared" ? (m.clearedAt ?? m.at) : m.at);
	const list = marksFor(store.boardTab).sort((a, b) => when(b) - when(a));
	const note = store.boardTab === "cleared" ? `<div class="empty">Cleared items disappear after 24 hours.</div>` : "";
	const empty = store.boardTab === "cleared" ? "Nothing cleared in the last 24 hours." : agent ? "Nothing here yet." : "Select an agent.";
	$("board").innerHTML = `<div class="tabs">${tabsHtml()}</div><div class="bhead">Board${agent ? ` · ${esc(agentLabel(agent))}` : ""}</div><div class="btabs">${tabHtml}</div>` + note +
		(list.length ? list.map(card).join("") : `<div class="empty">${empty}</div>`);
	renderTabs();
}

/** Card bodies taller than their box scroll; mark them so a shadow shows there is more. */
function markClipped() {
	for (const body of document.querySelectorAll("#board .cardbody")) body.classList.toggle("clipped", body.scrollHeight > body.clientHeight + 1);
}

function tabsHtml() {
	const board = document.body.classList.contains("show-board");
	return `<button class="tab${board ? "" : " on"}" data-view="chat">Chat</button><button class="tab${board ? " on" : ""}" data-view="board">Board · ${boardCount()}</button>`;
}

// On narrow screens the board replaces the chat, and the chat's own tab bar goes with it, so the
// board carries a second copy (`.board .tabs`) to get back. It is hidden on wide screens.
export function renderTabs() {
	markClipped();
	const html = tabsHtml();
	$("tabs").innerHTML = html;
	const inBoard = document.querySelector("#board .tabs");
	if (inBoard) inBoard.innerHTML = html;
}

function switchView(view) {
	document.body.classList.toggle("show-board", view === "board");
	// The phone's folded-bars reading mode belongs to the chat; leave it behind.
	document.body.classList.remove("reading");
	renderTabs();
	if (view === "chat") onFeedShown();
	emit("view");
}

export function initBoard() {
	$("board").addEventListener("click", (e) => {
		const tab = e.target.closest("[data-tab]");
		if (tab) {
			store.boardTab = tab.dataset.tab;
			return renderBoard();
		}
		const view = e.target.closest(".tabs [data-view]");
		if (view) return switchView(view.dataset.view);
		const clear = e.target.closest("[data-clear]");
		if (clear) return void send({ type: "clearMark", markId: clear.dataset.clear });
		const jump = e.target.closest("[data-jump]");
		if (jump) jumpTo(jump.dataset.jump);
	});
	$("tabs").addEventListener("click", (e) => {
		const tab = e.target.closest("[data-view]");
		if (tab) switchView(tab.dataset.view);
	});
}
