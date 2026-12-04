// Server stats: a few pinned chips in the header and a panel with everything, shown to every user.
import { store, send } from "./store.js";
import { esc } from "./render.js";
import { ago, fillPercent, formatValue, primaryMeter, projectedPercent, sourceLevel, until, worstPinned } from "./stats-format.js";

const $ = (id) => document.getElementById(id);

function bar(meter) {
	const fill = fillPercent(meter);
	if (fill === undefined) return "";
	const projected = projectedPercent(meter);
	return (
		`<span class="sbar"><span class="sfill ${esc(meter.level)}" style="width:${fill.toFixed(1)}%"></span>` +
		(projected !== undefined ? `<span class="sproj" style="left:${projected.toFixed(1)}%"></span>` : "") +
		"</span>"
	);
}

function chip(source, keep) {
	const meter = primaryMeter(source);
	const level = sourceLevel(source);
	const text = meter ? formatValue(meter) : source.error ? "n/a" : "…";
	const title = `${source.label}${meter ? `: ${meter.label} ${text}` : ""}${source.stale ? ` (stale: ${source.error ?? "no reading"})` : ""}`;
	return (
		`<span class="schip ${esc(level)}${source.stale ? " stale" : ""}${keep ? " keep" : ""}" title="${esc(title)}">` +
		`<span class="slabel">${esc(source.label)}</span><span class="sval">${esc(text)}</span>${meter ? bar(meter) : ""}</span>`
	);
}

export function renderStatsBar() {
	const sources = store.stats ?? [];
	const button = $("statsbar");
	button.hidden = sources.length === 0;
	if (sources.length === 0) {
		closePanel();
		return;
	}
	const keep = worstPinned(sources);
	const pinned = sources.map((s, i) => (s.pinned ? chip(s, i === keep) : "")).join("");
	// With nothing pinned the button is just a way into the panel.
	button.innerHTML = pinned || `<span class="schip"><span class="slabel">📊 Stats</span></span>`;
	button.classList.toggle("open", !$("statspanel").hidden);
	if (!$("statspanel").hidden) renderPanel();
}

function meterRow(meter, now) {
	const resets = meter.resetsAt ? until(meter.resetsAt, now) : "";
	const projected = meter.projected !== undefined ? `→ ${formatValue({ ...meter, value: meter.projected })} by reset` : "";
	const extra = [projected, resets ? `resets ${resets}` : ""].filter(Boolean).join(" · ");
	return (
		`<div class="mrow"><div class="mtop"><span>${esc(meter.label)}</span><span class="mval ${esc(meter.level)}">${esc(formatValue(meter))}</span></div>` +
		`${bar(meter)}${extra ? `<div class="mextra">${esc(extra)}</div>` : ""}</div>`
	);
}

function renderPanel() {
	const now = Date.now();
	const sources = store.stats ?? [];
	$("statspanel").innerHTML =
		`<div class="sphead"><b>Server</b><button class="sprefresh" id="sprefresh" title="Read everything again now">Refresh</button></div>` +
		sources
			.map((source) => {
				const status = source.stale
					? `<span class="sstale">stale${source.updatedAt ? ` · last good ${esc(ago(source.updatedAt, now))}` : ""} · ${esc(source.error ?? "")}</span>`
					: source.updatedAt
						? `<span class="sage">${esc(ago(source.updatedAt, now))}</span>`
						: `<span class="sage">waiting…</span>`;
				return (
					`<section class="ssource${source.stale ? " stale" : ""}"><div class="shead"><span>${esc(source.label)}</span>${status}</div>` +
					(source.meters.length ? source.meters.map((m) => meterRow(m, now)).join("") : `<div class="mextra">No reading yet</div>`) +
					(source.note ? `<div class="mextra">${esc(source.note)}</div>` : "") +
					"</section>"
				);
			})
			.join("");
}

function closePanel() {
	$("statspanel").hidden = true;
	$("statsbar").classList.remove("open");
}

function openPanel() {
	renderPanel();
	$("statspanel").hidden = false;
	$("statsbar").classList.add("open");
	// Fresh numbers when the panel opens; the hub rate limits this, so opening it repeatedly costs nothing.
	send({ type: "refreshStats" });
}

export function initStats() {
	$("statsbar").addEventListener("click", () => ($("statspanel").hidden ? openPanel() : closePanel()));
	$("statspanel").addEventListener("click", (e) => {
		if (e.target.closest("#sprefresh")) send({ type: "refreshStats" });
	});
	document.addEventListener("click", (e) => {
		if (!e.target.closest("#statspanel") && !e.target.closest("#statsbar")) closePanel();
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape") closePanel();
	});
	// Ages in the panel move on without new readings.
	setInterval(() => {
		if (!$("statspanel").hidden) renderPanel();
	}, 30_000);
}
