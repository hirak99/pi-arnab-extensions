// Entry point: login, WebSocket lifecycle, protocol message handling, header and status bar.
import { store, on, send, setSocket, selectAgent, selectedAgent, agentLabel, toast, setMarks, mergeMarks, noteAuthors } from "./store.js";
import { esc, dur } from "./render.js";
import { initSidebar, renderSidebar } from "./sidebar.js";
import { catchUp, initFeed, onAroundWindow, onJumpFailed, onLiveMessage, onNewerPage, renderFeed, resetRead } from "./feed.js";
import { initBoard, renderBoard, renderTabs, switchView } from "./board.js";
import { initComposer, renderComposer } from "./composer.js";
import { initViewport } from "./viewport.js";
import { initReading } from "./reading.js";
import { initPush, syncPush, pushOffForSignOut, renderPushPrefs } from "./push.js";
import { fmtCount, hasContext, limitTick } from "./context-format.js";
import { createModelPicker } from "./model-picker.js";
import { initStats, renderStatsBar } from "./stats.js";
import { initRunning, renderRunlist, KINDS, countText, titleFor, waitingText, inputWaitText, itemsOf } from "./running.js";
import { subagentCountText } from "./subagent-models.js";
import { createSessionControls } from "./session-controls.js";
import { createTerminal } from "./terminal.js";
import { appUrl, websocketUrl } from "./paths.js";

const $ = (id) => document.getElementById(id);
const sessionControls = createSessionControls((key) => requestAgent(key, "start"));
const terminal = createTerminal(send);
let modelSocketReady = false;
const modelPicker = createModelPicker(send, (key, current) => {
	const a = selectedAgent();
	if (a?.key !== key) return;
	a.model = current.ref;
	a.thinking = current.thinking;
	renderStatus();
}, toast);

// The hub puts this console's configured name in the served page title.
const BASE_TITLE = document.title;

// ─── Header, chat header, status bar ─────────────────────────────────────────

function renderUser() {
	const name = store.user?.displayName ?? "";
	$("myname").textContent = name;
	$("myavatar").textContent = name.trim().charAt(0).toUpperCase() || "?";
}

function renderChatHeader() {
	const a = selectedAgent();
	const displayName = agentLabel(a);
	const state = a?.waitingForInput ? "waiting" : a?.state;
	const title = $("chead-title");
	title.title = displayName;
	title.classList.toggle("orig", !a);
	title.innerHTML = a
		? `${esc(displayName)} ${a.access === "view" ? "" : '<span class="pencil" id="rename" title="Rename (alias only)">✎</span>'}` +
			`<span class="pencil mutebtn${a.muted ? " on" : ""}" id="mutebtn" title="${a.muted ? "Unmute (unread dots are silenced)" : "Mute unread dots for this agent"}">🔕</span>`
		: "No agent selected";
	const original = $("chead-original");
	original.hidden = !a || (a.scratch === true && displayName === a.name);
	original.title = original.textContent = a?.name ?? "";
	// The slim line shows state and open reviews when the other bars are folded away on phones.
	$("chead-details").innerHTML = a
		? `<span class="sline"><span class="dot ${esc(state)}"></span>${esc(a.waitingForInput ? inputWaitText(a) : a.state === "busy" ? `working${a.activity ? ` · ${a.activity}` : ""}` : a.state === "waiting" ? `waiting on ${a.subagents} subagent${a.subagents === 1 ? "" : "s"}` : a.state)}${a.flags > 0 ? ` · ⚑ ${a.flags}` : ""}</span>` +
			a.teams.map((t) => `<span class="tag">${esc(t)}</span>`).join("") +
			(a.access === "view" ? '<span class="tag" title="You can view this agent but not message it">read-only</span>' : "")
		: "";
	sessionControls.render();
}

/** A status pill; tappable (opens the list of what is running) when the hub sent names. */
function runPill(a, kind, extra, text) {
	const tappable = itemsOf(a, kind).length > 0;
	const attrs = tappable ? ` data-run="${kind}" role="button" tabindex="0" aria-expanded="${store.runOpen === kind}"` : "";
	return `<span class="pill${extra ? ` ${extra}` : ""}${tappable ? " run" : ""}${store.runOpen === kind ? " open" : ""}"${attrs} title="${esc(titleFor(a, kind))}">${esc(text)}</span>`;
}

function renderStatus() {
	const a = selectedAgent();
	const pills = [];
	const context = [];
	if (a) {
		if (a.waitingForInput) pills.push(`<span class="pill waiting" title="Respond in the Pi session">◌ ${esc(inputWaitText(a))}</span>`);
		else if (a.state === "busy") pills.push(`<span class="pill busy">● Working${a.activity ? ` · ${esc(a.activity)}` : ""}</span>`);
		else if (a.state === "waiting") pills.push(runPill(a, "subagents", "waiting", `◌ ${waitingText(a).replace(/^waiting/, "Waiting")}`));
		else if (a.state === "idle") pills.push(`<span class="pill idle">● Idle${a.idleSince ? ` · ${esc(dur(a.idleSince))}` : ""}</span>`);
		else pills.push('<span class="pill">● Offline</span>');
		for (const kind of ["jobs", "watches", "subagents", "tasks"]) {
			if (a[KINDS[kind].count] > 0) {
				const label = kind === "subagents" ? subagentCountText(a) : countText(a, kind);
				pills.push(runPill(a, kind, kind === "subagents" ? " subagent-pill" : "", `${KINDS[kind].icon} ${esc(label)}`));
			}
		}
		if (hasContext(a)) {
			const open = store.runOpen === "context";
			const attrs = `data-run="context" role="button" tabindex="0" aria-expanded="${open}" title="Click for the exact numbers"`;
			if (typeof a.contextPercent === "number") {
				const p = Math.max(0, Math.min(100, Math.round(a.contextPercent)));
				const at = limitTick(a);
				const tick = at === null ? "" : `<u class="zone" style="left:${at}%"></u><b class="tick${p >= at ? " past" : ""}" style="left:${at}%" title="Compacts at ${esc(fmtCount(a.compactAt))} tokens${a.compactAtDefault ? " (default)" : ""}"></b>`;
				context.push(`<span class="pill run${open ? " open" : ""}" ${attrs}>context <span class="bar"><i class="${p >= 90 ? "crit" : p >= 75 ? "hot" : ""}" style="width:${p}%"></i>${tick}</span> ${p}%</span>`);
			} else context.push(`<span class="pill run${open ? " open" : ""}" ${attrs}>context —</span>`);
		}
	}
	// Keep the model trigger and dialog mounted across the periodic status and agent updates.
	$("status").hidden = !a;
	$("status-pills").innerHTML = pills.join("");
	$("status-context").innerHTML = context.join("");
	modelPicker.sync(a, modelSocketReady);
	renderRunlist();
}

function renderTitle() {
	const flags = store.agents.reduce((n, a) => n + (a.flags > 0 ? 1 : 0), 0);
	document.title = flags ? `(${flags}) ${BASE_TITLE}` : BASE_TITLE;
}

function renderAll() {
	renderSidebar();
	renderChatHeader();
	renderStatus();
	syncTerminal();
	renderBoard();
	renderComposer();
	renderFeed("replace");
}

// ─── Protocol ────────────────────────────────────────────────────────────────

function ensureOpen() {
	if (!store.selected || store.openedKey === store.selected) return;
	if (!store.agents.some((a) => a.key === store.selected)) return;
	if (send({ type: "open", agentKey: store.selected })) store.openedKey = store.selected;
}

function syncTerminal() {
	// The hub checks browser.openKey. The same socket must have sent chat open first.
	terminal.sync(selectedAgent(), modelSocketReady ? store.openedKey : null);
}

// A notification or successful start can name an agent before it appears in the list.
let pendingAgent = null;
function requestAgent(key, source = "notification") {
	if (!key || (source === "notification" && !/^[0-9a-f-]{36}$/.test(key))) return;
	pendingAgent = { key, source };
	applyPendingAgent();
}
function applyPendingAgent() {
	if (!pendingAgent || !store.agents.some((a) => a.key === pendingAgent.key)) return;
	const { key } = pendingAgent;
	pendingAgent = null;
	selectAgent(key);
}
function resetSessionControls() {
	if (pendingAgent?.source === "start") pendingAgent = null;
	sessionControls.reset();
}
{
	const fromUrl = new URLSearchParams(location.search).get("agent");
	const basePath = appUrl("./").pathname;
	// Some proxies serve the mounted page without redirecting its slashless browser URL.
	const slashless = `${location.pathname}/` === basePath;
	if (fromUrl) {
		history.replaceState(null, "", slashless ? basePath : location.pathname);
		requestAgent(fromUrl);
	} else if (slashless) {
		history.replaceState(history.state, "", `${basePath}${location.search}${location.hash}`);
	}
}

function handle(m) {
	switch (m.type) {
		case "hello":
			store.user = m.user;
			for (const [id, name] of Object.entries(m.users ?? {})) store.users.set(id, name);
			store.userCount = Object.keys(m.users ?? {}).length;
			modelPicker.favorites(m.modelFavorites);
			renderUser();
			break;
		case "modelFavorites":
			modelPicker.favorites(m.favorites);
			break;
		case "modelCatalogResult":
		case "modelApplyResult":
			modelPicker.receive(m);
			break;
		case "sessionControlResult":
			sessionControls.receive(m);
			break;
		case "terminalState":
		case "terminalScreen":
			terminal.receive(m);
			break;
		case "stats":
			store.stats = m.sources ?? [];
			renderStatsBar();
			break;
		case "agents": {
			const before = agentLabel(selectedAgent());
			store.agents = m.agents;
			store.teams = m.teams ?? [];
			sessionControls.setSnapshot(m.sessionControls);
			modelSocketReady = true;
			modelPicker.pruneCache(m.agents);
			if (store.selected && !selectedAgent()) {
				selectAgent(null);
				applyPendingAgent();
				break;
			}
			ensureOpen();
			syncTerminal();
			renderSidebar();
			renderChatHeader();
			renderStatus();
			renderComposer();
			renderTitle();
			if (before !== agentLabel(selectedAgent())) renderFeed("keep");
			renderTabs();
			applyPendingAgent();
			break;
		}
		case "history": {
			if (m.agentKey !== store.selected) break;
			noteAuthors(m.messages);
			if (m.newer) {
				noteAuthors(m.messages);
				mergeMarks(m.marks ?? []);
				onNewerPage(m);
				renderBoard();
				break;
			}
			if (m.around) {
				setMarks(m.marks ?? []);
				onAroundWindow(m);
				renderBoard();
				break;
			}
			store.hasMore = m.hasMore;
			store.loadingOlder = false;
			if (m.older) {
				const have = new Set(store.messages.map((x) => x.id));
				store.messages = [...m.messages.filter((x) => !have.has(x.id)), ...store.messages];
				mergeMarks(m.marks ?? []);
				renderFeed("prepend");
			} else {
				store.messages = m.messages;
				store.loaded = true;
				store.hasNewer = Boolean(m.hasNewer);
				store.newCount = 0;
				store.latestSeqSeen = Math.max(store.latestSeqSeen, m.messages[m.messages.length - 1]?.seq ?? 0);
				setMarks(m.marks ?? []);
				renderFeed("replace");
				// Messages that arrived while this page was on its way were not in it.
				catchUp();
			}
			renderBoard();
			break;
		}
		case "message":
			if (m.agentKey !== store.selected || !store.loaded) break;
			if (store.messages.some((x) => x.id === m.message.id)) break;
			noteAuthors([m.message]);
			onLiveMessage(m.message);
			break;
		case "toolUpdate": {
			if (m.agentKey !== store.selected || !store.loaded) break;
			const target = store.messages.find((x) => x.id === m.messageId);
			if (!target) break;
			target.tool = m.tool;
			renderFeed("keep");
			break;
		}
		case "marks":
			if (m.agentKey !== store.selected) break;
			setMarks(m.marks);
			renderFeed("keep");
			renderBoard();
			break;
		case "error":
			onJumpFailed();
			toast(m.message);
			break;
	}
}

// ─── WebSocket with backoff ──────────────────────────────────────────────────

let ws = null;
let attempt = 0;
let timer = null;
let active = false;

function connect() {
	clearTimeout(timer);
	const socket = new WebSocket(websocketUrl());
	ws = socket;
	setSocket(socket);
	socket.onopen = () => {
		if (!active || socket !== ws) return;
		attempt = 0;
		$("banner").hidden = true;
		store.openedKey = null;
		terminal.sync(null, null);
		renderTabs();
		resetRead();
		// Wait for the new socket's agent list before opening a previously selected session.
	};
	socket.onmessage = (e) => {
		if (!active || socket !== ws) return;
		try {
			handle(JSON.parse(e.data));
		} catch (err) {
			console.error("bad message", err);
		}
	};
	socket.onclose = async () => {
		if (!active || socket !== ws) return;
		store.openedKey = null;
		store.loadingOlder = false;
		modelSocketReady = false;
		terminal.sync(null, null);
		renderTabs();
		resetSessionControls();
		renderStatus();
		$("banner").hidden = false;
		// A failed upgrade is usually an expired session: check before retrying blindly.
		const res = await fetch(appUrl("api/me")).catch(() => null);
		if (!active || socket !== ws) return;
		if (res && res.status === 401) return showLogin();
		const delay = Math.min(15000, 1000 * 1.7 ** attempt++) + Math.random() * 400;
		timer = setTimeout(connect, delay);
	};
}

// ─── Login / session ─────────────────────────────────────────────────────────

let wired = false;
function showApp(user) {
	store.user = user;
	$("login").hidden = true;
	$("app").hidden = false;
	if (!wired) {
		wired = true;
		wire();
	}
	renderUser();
	active = true;
	renderAll();
	connect();
	syncPush();
}

function showLogin() {
	active = false;
	clearTimeout(timer);
	terminal.sync(null, null);
	if (ws) ws.close();
	ws = null;
	setSocket(null);
	modelSocketReady = false;
	resetSessionControls();
	modelPicker.reset();
	Object.assign(store, { agents: [], teams: [], messages: [], marks: [], loaded: false, quote: null, openedKey: null });
	setMarks([]);
	$("banner").hidden = true;
	$("app").hidden = true;
	$("login").hidden = false;
	$("lp").value = "";
	$("lu").focus();
}

async function login(e) {
	e.preventDefault();
	const err = $("loginerr");
	err.textContent = "";
	try {
		const res = await fetch(appUrl("api/login"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ user: $("lu").value.trim(), password: $("lp").value }),
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(body.error || (res.status === 429 ? "Too many attempts, try again later." : "Sign-in failed."));
		showApp(body.user);
	} catch (ex) {
		err.textContent = ex.message;
	}
}

async function logout() {
	active = false;
	modelSocketReady = false;
	terminal.sync(null, null);
	renderTabs();
	resetSessionControls();
	renderStatus();
	await pushOffForSignOut();
	await fetch(appUrl("api/logout"), { method: "POST" }).catch(() => {});
	showLogin();
}

function wire() {
	initSidebar();
	initFeed();
	initBoard();
	initComposer();
	initViewport();
	initReading();
	initRunning(renderStatus);
	initStats();
	initPush((key) => requestAgent(key));
	// Send the detach on the old chat attachment before selectAgent opens the next chat.
	on("beforeSelect", () => terminal.hide());
	on("select", renderAll);
	on("view", (view) => {
		if (view === "terminal") {
			ensureOpen();
			syncTerminal();
			terminal.show();
		} else terminal.hide();
		renderTabs();
	});
	const leaveTerminal = () => {
		if (document.body.classList.contains("show-terminal")) switchView("chat");
	};
	window.addEventListener("pagehide", leaveTerminal);
	window.addEventListener("popstate", leaveTerminal);
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) leaveTerminal();
	});
	$("burger").addEventListener("click", () => {
		if (document.body.classList.toggle("show-agents")) leaveTerminal();
	});
	$("backdrop").addEventListener("click", () => document.body.classList.remove("show-agents"));
	$("me").addEventListener("click", (e) => {
		if (e.target.closest("#usermenu")) return;
		$("usermenu").hidden = !$("usermenu").hidden;
		// Another device may have changed the switches since this page loaded.
		if (!$("usermenu").hidden) renderPushPrefs();
	});
	document.addEventListener("click", (e) => {
		if (!e.target.closest("#me")) $("usermenu").hidden = true;
	});
	$("chead").addEventListener("click", (e) => {
		if (e.target.closest("#mutebtn")) {
			const agent = selectedAgent();
			if (agent) send({ type: "mute", agentKey: agent.key, on: !agent.muted });
			return;
		}
		if (!e.target.closest("#rename")) return;
		const a = selectedAgent();
		if (!a) return;
		const value = prompt(`Display alias for "${a.name}" (leave empty to clear):`, a.alias ?? "");
		if (value !== null) send({ type: "alias", agentKey: a.key, alias: value.trim() });
	});
	// Durations ("idle 14m", "open for 3m") tick without server traffic.
	setInterval(() => {
		if (!active) return;
		renderSidebar();
		renderStatus();
		renderBoard();
	}, 30000);
}

$("loginform").addEventListener("submit", login);
$("logout").addEventListener("click", (e) => {
	e.stopPropagation();
	logout();
});

fetch(appUrl("api/me"))
	.then(async (res) => (res.ok ? showApp((await res.json()).user) : showLogin()))
	.catch(showLogin);
