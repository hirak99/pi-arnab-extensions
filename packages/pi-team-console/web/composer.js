// Composer: textarea, send/stop, quote-reply chip, slash-command menu.
import { store, send, on, selectedAgent, toast } from "./store.js";
import { esc } from "./render.js";
import { goLatest, setStick } from "./feed.js";
import { matchCommands } from "./command-menu.js";

const $ = (id) => document.getElementById(id);

let menuItems = [];
let menuIndex = 0;
const drafts = new Map(); // agentKey -> unsent text

/** Matches only while the first word is being typed, so paths like /home/x never open the menu. */
function menuQuery() {
	const m = /^\/([^\s/]*)$/.exec($("input").value);
	return m ? m[1].toLowerCase() : null;
}

function renderMenu() {
	const q = menuQuery();
	menuItems = q === null ? [] : matchCommands(q, selectedAgent());
	const menu = $("cmdmenu");
	menu.hidden = menuItems.length === 0;
	if (menu.hidden) return;
	menuIndex = Math.min(menuIndex, menuItems.length - 1);
	menu.innerHTML = menuItems
		.map((c, i) => `<div class="cmd${i === menuIndex ? " sel" : ""}" data-i="${i}"><b>${esc(c.name)}${c.args ? ` ${esc(c.args)}` : ""}</b><span>${esc(c.help)}</span></div>`)
		.join("");
	// On a short (keyboard-open) viewport, scroll the menu, not the page.
	if (menu.scrollHeight > menu.clientHeight) {
		const row = menu.children[menuIndex];
		const bottom = row.offsetTop + row.offsetHeight;
		if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
		else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
	}
}

function pick(i) {
	const c = menuItems[i];
	if (!c) return;
	$("input").value = c.name + (c.args ? " " : "");
	renderMenu();
	$("input").focus();
}

export function renderQuote() {
	const el = $("qchip");
	const q = store.quote;
	el.hidden = !q;
	if (!q) return;
	el.innerHTML = `<span>↩</span><span class="ttl"><b>Re:</b> ${esc(q.title)}</span>` +
		(q.flagged ? `<label><input type="checkbox" id="clearflag"${store.clearFlagOnReply ? " checked" : ""}> clear flag on reply</label>` : "") +
		'<span class="x" id="qx" title="Cancel reply">✕</span>';
}

export function renderComposer() {
	const agent = selectedAgent();
	const input = $("input");
	// An agent the user may only view: nothing can be sent, interrupted or commanded.
	const readOnly = agent?.access === "view";
	const off = !agent || !agent.connected || readOnly;
	$("composer").classList.toggle("readonly", readOnly);
	input.disabled = off;
	$("sendbtn").disabled = off;
	$("stop").disabled = off;
	// Stop only does something while the agent is working: phones hide it otherwise (see
	// styles.css) and desktop greys it out. Typing /stop works either way.
	const busy = agent?.state === "busy";
	$("stop").dataset.busy = String(busy);
	$("stop").setAttribute("aria-disabled", String(!busy));
	$("stop").title = off ? "Agent is offline" : busy ? "Interrupt the agent (or type /stop)" : agent?.state === "waiting" ? "Nothing to stop: only subagents are running (or type /stop)" : "Nothing to stop (or type /stop)";
	input.placeholder = readOnly ? "Read-only: you can view this agent but not message it." : !agent ? "Select an agent to start chatting…" : off ? "Agent is offline — messages can't be delivered until it reconnects." : "Message the agent…";
	renderQuote();
}

function submit() {
	const input = $("input");
	const text = input.value.trim();
	const agent = selectedAgent();
	if (!text || !agent || !agent.connected || agent.access === "view") return;
	const msg = { type: "send", agentKey: agent.key, text };
	if (store.quote) {
		msg.replyToMessageId = store.quote.messageId;
		if (store.quote.flagged && !store.clearFlagOnReply) msg.keepMark = true;
	}
	if (!send(msg)) return toast("Not connected — try again in a moment.");
	input.value = "";
	drafts.delete(agent.key);
	store.quote = null;
	if (store.hasNewer) goLatest();
	else setStick(true);
	renderMenu();
	renderQuote();
}

/** Phones and tablets have no Shift+Enter, so there Enter adds a line and the Send button sends. */
const touchKeyboard = () => window.matchMedia("(hover: none) and (pointer: coarse)").matches;

export function initComposer() {
	const input = $("input");
	if (touchKeyboard()) {
		const hint = document.querySelector(".hint");
		if (hint) hint.innerHTML = "<kbd>Enter</kbd> adds a new line; tap <b>Send</b> to send. Type <kbd>/</kbd> for commands.";
	}
	input.addEventListener("input", () => {
		menuIndex = 0;
		renderMenu();
	});
	input.addEventListener("keydown", (e) => {
		const open = !$("cmdmenu").hidden;
		if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
			e.preventDefault();
			menuIndex = (menuIndex + (e.key === "ArrowDown" ? 1 : -1) + menuItems.length) % menuItems.length;
			return renderMenu();
		}
		if (open && e.key === "Escape") {
			e.preventDefault();
			$("cmdmenu").hidden = true;
			return;
		}
		if (open && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && input.value.trim() !== menuItems[menuIndex].name))) {
			e.preventDefault();
			return pick(menuIndex);
		}
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !touchKeyboard()) {
			e.preventDefault();
			submit();
		}
	});
	$("cmdmenu").addEventListener("mousedown", (e) => {
		const item = e.target.closest(".cmd");
		if (item) {
			e.preventDefault();
			pick(Number(item.dataset.i));
		}
	});
	$("sendbtn").addEventListener("click", submit);
	$("stop").addEventListener("click", () => {
		const agent = selectedAgent();
		if (!agent || !agent.connected) return;
		if (agent.state !== "busy") return toast("Nothing to stop. (Typing /stop still works.)");
		if (!send({ type: "send", agentKey: agent.key, text: "/stop" })) toast("Not connected.");
	});
	$("qchip").addEventListener("click", (e) => {
		if (e.target.closest("#qx")) {
			store.quote = null;
			renderQuote();
		}
	});
	$("qchip").addEventListener("change", (e) => {
		if (e.target.id === "clearflag") store.clearFlagOnReply = e.target.checked;
	});
	on("quote", renderQuote);
	// Keep a per-agent draft when switching.
	on("beforeSelect", (key) => key && drafts.set(key, input.value));
	on("select", (key) => {
		input.value = drafts.get(key) ?? "";
		renderMenu();
		renderComposer();
	});
}
