// Agent list: search, team/status filters, groups, rows.
import { titleFor, waitingText, inputWaitText } from "./running.js";
import { store, send, selectAgent } from "./store.js";
import { esc, dur, plainInline } from "./render.js";
import { modelLabel } from "./model-label.js";

const label = (a) => a.alias || a.name;
const $ = (id) => document.getElementById(id);
const OTHER_TOGGLE = "[data-other-toggle]";
let otherOpen = false;

function visible(a) {
	const { team, needs, unread, q } = store.filters;
	if (team === "Unassigned" ? a.teams.length > 0 : team !== "All" && !a.teams.includes(team)) return false;
	if (needs && !(a.flags > 0)) return false;
	if (unread && !(a.unread > 0)) return false;
	const needle = q.trim().toLowerCase();
	return !needle || `${a.alias ?? ""} ${a.name} ${a.model ?? ""}`.toLowerCase().includes(needle);
}

function secondLine(a) {
	if (a.waitingForInput) return { cls: "input-wait", text: inputWaitText(a) };
	if (a.flags > 0) return { cls: "flag", text: `⚑ ${plainInline(a.flagTitle) || "Needs review"}` };
	if (a.state === "offline") return { text: "offline" };
	if (a.state === "busy") return { text: a.activity || "working…" };
	if (a.state === "waiting") return { text: waitingText(a) };
	if (a.unread > 0) return { text: `${a.unread} new${a.lastMessageAt ? ` · ${dur(a.lastMessageAt)} ago` : ""}` };
	return { text: a.idleSince ? `idle ${dur(a.idleSince)}` : "idle" };
}

function row(a) {
	const line = secondLine(a);
	const dot = a.waitingForInput ? "waiting" : a.state;
	const displayName = esc(label(a));
	const name = esc(a.name);
	const unread = a.unread > 0 && !(a.flags > 0);
	// An offline agent has no current model to show.
	const model = a.state === "offline" ? "" : modelLabel(a.model);
	const chips = [
		a.access === "view" ? '<span class="chip" title="Read-only: you can view this agent but not message it">👁</span>' : "",
		a.flags > 0 ? `<span class="chip flag">⚑ ${a.flags}</span>` : "",
		a.highlights > 0 ? `<span class="chip star">★ ${a.highlights}</span>` : "",
		a.bookmarks > 0 ? `<span class="chip" title="Your bookmarks on this agent (Board, Mine tab)">🔖 ${a.bookmarks}</span>` : "",
		a.jobs > 0 ? `<span class="chip" title="${esc(titleFor(a, "jobs"))}">🧵 ${a.jobs}</span>` : "",
		a.watches > 0 ? `<span class="chip" title="${esc(titleFor(a, "watches"))}">👀 ${a.watches}</span>` : "",
		a.subagents > 0 ? `<span class="chip" title="${esc(titleFor(a, "subagents"))}">🤖 ${a.subagents}</span>` : "",
		a.tasks > 0 ? `<span class="chip" title="${esc(titleFor(a, "tasks"))}">☑️ ${a.tasks}</span>` : "",
	].join("");
	const cls = ["agent", a.key === store.selected ? "sel" : "", a.flags > 0 ? "flagged" : a.highlights > 0 ? "starred" : "", a.pinned ? "pinned" : "", a.muted ? "muted" : ""].join(" ");
	return `<div class="${cls}" data-key="${esc(a.key)}">
		<span class="ctl"><span class="pin" title="${a.pinned ? "Unpin" : "Pin to top"}">📌</span><span class="mute" title="${a.muted ? "Unmute" : "Mute unread dots"}">🔕</span></span><div class="dot ${esc(dot)}" title="${a.waitingForInput ? "Waiting for input" : esc(a.state)}"></div>
		<div><div class="alias${unread ? " unread" : ""}" title="${displayName}">${displayName}${unread ? '<span class="udot"></span>' : ""}</div>
		<div class="orig" title="${name}">${name}${model ? ` <span class="model" title="${esc(a.model)}">· ${esc(model)}</span>` : ""}</div><div class="line2 ${line.cls ?? ""}">${esc(line.text)}</div></div>
		<div class="chips">${chips}</div></div>`;
}

export function renderSidebar() {
	const sort = (x, y) => label(x).toLowerCase().localeCompare(label(y).toLowerCase());
	const selectedSession = (a) => a.ephemeral && a.key === store.selected;
	const list = store.agents.filter((a) => visible(a) || selectedSession(a)).sort(sort);
	// Muted team agents keep their separate section. Sessions instead keep their
	// Pinned or Other placement when muted, with the same muted row styling.
	const muted = list.filter((a) => !a.ephemeral && a.muted);
	const pinned = list.filter((a) => a.pinned && (!a.muted || a.ephemeral));
	const rest = list.filter((a) => !a.ephemeral && !a.muted && !a.pinned);
	const other = list.filter((a) => a.ephemeral && !a.pinned);
	let html = "";
	if (pinned.length) html += `<div class="section">Pinned</div>${pinned.map(row).join("")}`;
	if (rest.length) html += (pinned.length ? '<div class="section">Agents</div>' : "") + rest.map(row).join("");
	if (other.length) {
		const { team, needs, unread, q } = store.filters;
		const keepOpen = team !== "All" || needs || unread || q.trim() !== "" || other.some(selectedSession);
		const open = otherOpen || keepOpen;
		html += `<div class="section mutedhead" data-other-toggle role="button" tabindex="0" aria-expanded="${open}" aria-controls="other-sessions" aria-disabled="${keepOpen}"><span aria-hidden="true">${open ? "▾" : "▸"}</span> Other sessions · ${other.length}</div>` +
			`<div id="other-sessions"${open ? "" : " hidden"}>${open ? other.map(row).join("") : ""}</div>`;
	}
	if (muted.length) {
		const flags = muted.reduce((n, a) => n + (a.flags > 0 ? 1 : 0), 0);
		const open = store.mutedOpen || store.filters.needs || store.filters.q.trim() !== "" || muted.some((a) => a.key === store.selected);
		const badge = flags > 0 ? ` <span class="chip flag">⚑ ${flags}</span>` : "";
		html += `<div class="section mutedhead" data-muted-toggle="1">${open ? "▾" : "▸"} Muted · ${muted.length}${badge}</div>${open ? muted.map(row).join("") : ""}`;
	}
	const agentlist = $("agentlist");
	const otherFocused = document.activeElement?.matches(OTHER_TOGGLE);
	agentlist.innerHTML = html || '<div class="empty">No agents match these filters.</div>';
	if (otherFocused) agentlist.querySelector(OTHER_TOGGLE)?.focus({ preventScroll: true });
	$("count").textContent = `${list.length} of ${store.agents.length} agents`;

	const teams = ["All", ...store.teams, "Unassigned"];
	$("teamchips").innerHTML = teams
		.map((t) => `<span class="fchip tchip${store.filters.team === t ? " on" : ""}" data-team="${esc(t)}">${esc(t)}</span>`)
		.join("");
	const needs = store.agents.filter((a) => a.flags > 0).length;
	const unread = store.agents.filter((a) => a.unread > 0).length;
	$("statuschips").innerHTML =
		`<span class="fchip${store.filters.needs ? " on" : ""}" data-f="needs">⚑ Needs you · ${needs}</span>` +
		`<span class="fchip tchip${store.filters.unread ? " on" : ""}" data-f="unread">● Unread · ${unread}</span>`;
}

export function initSidebar() {
	$("q").addEventListener("input", (e) => {
		store.filters.q = e.target.value;
		renderSidebar();
	});
	$("sidebar").addEventListener("keydown", (e) => {
		const toggle = e.target.closest(OTHER_TOGGLE);
		if (toggle && (e.key === "Enter" || e.key === " ")) {
			e.preventDefault();
			toggle.click();
		}
	});
	$("sidebar").addEventListener("click", (e) => {
		const toggle = e.target.closest(OTHER_TOGGLE);
		if (toggle) {
			if (toggle.getAttribute("aria-disabled") === "true") return;
			otherOpen = !otherOpen;
			return renderSidebar();
		}
		const team = e.target.closest("[data-team]");
		if (team) {
			store.filters.team = team.dataset.team;
			return renderSidebar();
		}
		if (e.target.closest("[data-muted-toggle]")) {
			store.mutedOpen = !store.mutedOpen;
			return renderSidebar();
		}
		const flag = e.target.closest("[data-f]");
		if (flag) {
			store.filters[flag.dataset.f] = !store.filters[flag.dataset.f];
			return renderSidebar();
		}
		const row = e.target.closest(".agent");
		if (!row) return;
		const key = row.dataset.key;
		if (e.target.closest(".mute")) {
			const agent = store.agents.find((a) => a.key === key);
			if (agent) send({ type: "mute", agentKey: key, on: !agent.muted });
			return;
		}
		if (e.target.closest(".pin")) {
			const agent = store.agents.find((a) => a.key === key);
			if (agent) send({ type: "pin", agentKey: key, on: !agent.pinned });
			return;
		}
		selectAgent(key);
	});
}
