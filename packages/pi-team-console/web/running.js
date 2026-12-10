// What is running for an agent: names for tooltips, the waiting text, and the list opened from the status pills.
import { store, on, selectedAgent } from "./store.js";
import { esc } from "./render.js";
import { contextLines, hasContext } from "./context-format.js";
import { modelLabel } from "./model-label.js";

export const KINDS = {
	jobs: { icon: "🧵", one: "job", many: "jobs", count: "jobs", items: "jobItems" },
	watches: { icon: "👀", one: "watcher", many: "watchers", count: "watches", items: "watchItems" },
	subagents: { icon: "🤖", one: "subagent", many: "subagents", count: "subagents", items: "subagentItems" },
	// The count is the open tasks (pending or in progress); the list also holds the latest completed ones.
	tasks: { icon: "☑️", one: "open task", many: "open tasks", count: "tasks", items: "taskItems" },
};

// The same glyphs the pi-tasks terminal widget draws, so a task looks alike in both places.
const TASK_GLYPH = { completed: "✔", in_progress: "◼", pending: "◻" };

/** How many entries the kind has in all, which the list may not fully show. */
function totalOf(agent, kind) {
	return agent[KINDS[kind].count] + (kind === "tasks" ? agent.tasksDone ?? 0 : 0);
}

function taskMeta(item) {
	return [item.blockedBy?.length ? `› blocked by ${item.blockedBy.map((id) => `#${id}`).join(", ")}` : "", item.owner].filter(Boolean);
}

export function itemsOf(agent, kind) {
	return agent?.[KINDS[kind].items] ?? [];
}

export function countText(agent, kind) {
	const n = agent[KINDS[kind].count];
	return `${n} ${n === 1 ? KINDS[kind].one : KINDS[kind].many}`;
}

export function fmtTokens(n) {
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
	if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
	return String(Math.round(n));
}

export function elapsed(startedAt, now = Date.now()) {
	const s = Math.max(0, Math.floor((now - startedAt) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	const h = Math.floor(s / 3600);
	return `${h}h ${Math.floor((s % 3600) / 60)}m`;
}

/** One plain-text line per item: name, then detail, how long it has run, tokens used. */
export function itemText(item, now = Date.now()) {
	if (item.subject) return [`${TASK_GLYPH[item.state] ?? "◻"} #${item.id} ${item.subject}`, ...taskMeta(item)].join(" ");
	const parts = [item.name];
	if (item.detail) parts.push(item.detail);
	if (item.model) parts.push(item.model);
	if (typeof item.startedAt === "number") parts.push(elapsed(item.startedAt, now));
	if (item.tokens > 0) parts.push(`${fmtTokens(item.tokens)} tokens`);
	return parts.join(" · ");
}

/** Tooltip text: the items, plus a note when more are running than the hub keeps. */
export function titleFor(agent, kind, now = Date.now()) {
	const items = itemsOf(agent, kind);
	if (!items.length) return countText(agent, kind);
	const lines = items.map((item) => itemText(item, now));
	const more = totalOf(agent, kind) - items.length;
	if (more > 0) lines.push(`…and ${more} more`);
	return lines.join("\n");
}

/** Keep the existing tool label when known; the prompt contents never leave Pi. */
export function inputWaitText(agent) {
	return agent.activity ? `Waiting for input · ${agent.activity}` : "Waiting for input";
}

/** "waiting on a, b" when the names are known and few; otherwise the count. */
export function waitingText(agent) {
	const items = itemsOf(agent, "subagents");
	if (items.length && items.length === agent.subagents && items.length <= 3) return `waiting on ${items.map((i) => i.name).join(", ")}`;
	return `waiting on ${countText(agent, "subagents")}`;
}

function listHtml(agent, kind, now) {
	const { icon, many } = KINDS[kind];
	const items = itemsOf(agent, kind);
	const rows = items
		.map((item) => {
			if (item.subject) {
				const meta = taskMeta(item);
				return `<li class="task ${esc(item.state)}"><span class="tglyph">${TASK_GLYPH[item.state] ?? "◻"}</span><span class="rname">#${esc(item.id)} ${esc(item.subject)}</span>${meta.length ? `<span class="rmeta">${esc(meta.join(" · "))}</span>` : ""}</li>`;
			}
			const indent = item.depth > 1 ? ` style="margin-left:${(Math.min(item.depth, 6) - 1) * 14}px"` : "";
			const meta = [item.detail, modelLabel(item.model), typeof item.startedAt === "number" ? elapsed(item.startedAt, now) : "", item.tokens > 0 ? `${fmtTokens(item.tokens)} tokens` : ""].filter(Boolean);
			return `<li${indent}><span class="rname">${esc(item.name)}</span>${meta.length ? `<span class="rmeta"${item.model ? ` title="${esc(item.model)}"` : ""}>${esc(meta.join(" · "))}</span>` : ""}</li>`;
		})
		.join("");
	const more = totalOf(agent, kind) - items.length;
	const head = kind === "tasks" ? `Tasks (${agent.tasks} open · ${agent.tasksDone ?? 0} done)` : `Running ${many} (${agent[KINDS[kind].count]})`;
	return `<div class="rhead"><b>${icon} ${head}</b><button class="rclose" title="Close">✕</button></div><ul>${rows}</ul>${more > 0 ? `<div class="rmore">…and ${more} more</div>` : ""}`;
}

function contextHtml(agent) {
	const rows = contextLines(agent)
		.map((line) => (line.main ? `<div class="cmain">${esc(line.main)}</div>` : `<div class="rmeta">${esc(line.sub)}</div>`))
		.join("");
	return `<div class="rhead"><b>🧠 Context</b><button class="rclose" title="Close">✕</button></div>${rows}`;
}

export function renderRunlist() {
	const panel = document.getElementById("runlist");
	const agent = selectedAgent();
	const kind = store.runOpen;
	const available = !kind ? false : kind === "context" ? hasContext(agent) : Boolean(agent && itemsOf(agent, kind).length);
	if (kind && !available) store.runOpen = null;
	panel.hidden = !store.runOpen;
	panel.innerHTML = !store.runOpen ? "" : store.runOpen === "context" ? contextHtml(agent) : listHtml(agent, store.runOpen, Date.now());
}

export function initRunning(onChange) {
	const toggle = (kind) => {
		store.runOpen = store.runOpen === kind ? null : kind;
		onChange();
	};
	document.getElementById("status").addEventListener("click", (e) => {
		const pill = e.target.closest("[data-run]");
		if (pill) toggle(pill.dataset.run);
	});
	document.getElementById("status").addEventListener("keydown", (e) => {
		const pill = e.target.closest("[data-run]");
		if (pill && (e.key === "Enter" || e.key === " ")) {
			e.preventDefault();
			toggle(pill.dataset.run);
		}
	});
	document.getElementById("runlist").addEventListener("click", (e) => {
		if (e.target.closest(".rclose")) toggle(store.runOpen);
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && store.runOpen && !document.querySelector(".lightbox")) toggle(store.runOpen);
	});
	on("beforeSelect", () => {
		store.runOpen = null;
	});
	// Keep the "how long" figures fresh while the list is open.
	setInterval(() => {
		if (store.runOpen && !document.hidden) renderRunlist();
	}, 15000);
}
