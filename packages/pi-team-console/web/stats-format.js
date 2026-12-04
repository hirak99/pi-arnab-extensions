// Pure helpers for the server-stats chips and panel (no DOM, so they are unit tested).

const RANK = { ok: 0, warn: 1, crit: 2 };

/** The worst level of any meter of a source ("ok" when it has none yet). */
export function sourceLevel(source) {
	return source.meters.reduce((worst, m) => (RANK[m.level] > RANK[worst] ? m.level : worst), "ok");
}

/** The meter a chip shows: the one marked primary, else the first. */
export function primaryMeter(source) {
	return source.meters.find((m) => m.primary) ?? source.meters[0];
}

/** Share of the scale, 0..100, or undefined when the meter has no scale. */
export function fillPercent(meter) {
	const max = meter.max ?? (meter.unit === "%" ? 100 : undefined);
	if (!max) return undefined;
	return Math.min(100, Math.max(0, (100 * meter.value) / max));
}

/** Where the projection sits on the bar, 0..100, when there is one worth drawing. */
export function projectedPercent(meter) {
	if (meter.projected === undefined) return undefined;
	const max = meter.max ?? (meter.unit === "%" ? 100 : undefined);
	if (!max) return undefined;
	return Math.min(100, Math.max(0, (100 * meter.projected) / max));
}

export function formatValue(meter) {
	const v = Number.isInteger(meter.value) ? String(meter.value) : String(Math.round(meter.value * 10) / 10);
	const unit = meter.unit ?? "";
	return unit === "%" || unit === "°C" ? `${v}${unit}` : unit ? `${v} ${unit}` : v;
}

/** Index of the pinned source whose chip stays on a phone: the worst level, then the fullest bar, then the first. */
export function worstPinned(sources) {
	let best = -1;
	let bestKey = [-1, -1];
	sources.forEach((source, index) => {
		if (!source.pinned) return;
		const meter = primaryMeter(source);
		const key = [RANK[sourceLevel(source)], meter ? (fillPercent(meter) ?? 0) : -1];
		if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1])) {
			best = index;
			bestKey = key;
		}
	});
	return best;
}

/** "in 14h", "in 3d", "soon", or "" when the time is missing or past. */
export function until(iso, now = Date.now()) {
	const s = (Date.parse(iso) - now) / 1000;
	if (!Number.isFinite(s) || s <= 0) return "";
	if (s < 90) return "soon";
	if (s < 3600) return `in ${Math.round(s / 60)}m`;
	if (s < 86400) return `in ${Math.round(s / 3600)}h`;
	return `in ${Math.floor(s / 86400)}d ${Math.round((s % 86400) / 3600)}h`;
}

/** "just now", "5m ago", "2h ago", or "" without a time. */
export function ago(iso, now = Date.now()) {
	const s = (now - Date.parse(iso)) / 1000;
	if (!Number.isFinite(s)) return "";
	if (s < 90) return "just now";
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.floor(s / 86400)}d ago`;
}
