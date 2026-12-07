// Pure text for the context popover (no DOM, so it is unit tested).

const nf = new Intl.NumberFormat("en-US");
export const fmtCount = (n) => nf.format(Math.round(n));

/**
 * Where the compaction limit sits on the context bar, as a percentage of its length; null when there is nothing
 * sensible to draw: no limit, an unknown window, or a limit at or above the window (Pi's own threshold comes first).
 */
export function limitTick(agent) {
	const limit = agent?.compactAt;
	const window = agent?.contextWindow;
	if (typeof limit !== "number" || typeof window !== "number" || !(limit > 0) || !(window > 0) || limit >= window) return null;
	return Math.round((1000 * limit) / window) / 10;
}

/** Whether the agent reported anything about its context: the pill is shown, and clickable, when so. */
export function hasContext(agent) {
	return typeof agent?.contextPercent === "number" || typeof agent?.contextWindow === "number";
}

/**
 * The lines of the popover. Pi's figure is an estimate, and it is unknown right after a compaction until the
 * next response, so that case says so instead of showing a number that is not there.
 */
export function contextLines(agent) {
	const window = agent.contextWindow;
	const tokens = agent.contextTokens;
	const lines = [];
	if (typeof tokens === "number" && typeof window === "number" && window > 0) {
		const pct = Math.round((100 * tokens) / window);
		lines.push({ main: `${fmtCount(tokens)} of ${fmtCount(window)} tokens (${pct}%)` });
		lines.push({ sub: `${fmtCount(Math.max(0, window - tokens))} tokens left` });
	} else if (typeof window === "number") {
		lines.push({ main: `Unknown of ${fmtCount(window)} tokens` });
		lines.push({ sub: "Pi does not know until the next response (this is normal right after a compaction)." });
	} else if (typeof agent.contextPercent === "number") {
		lines.push({ main: `${Math.round(agent.contextPercent)}% of the context window` });
	}
	if (typeof agent.compactAt === "number") {
		const tokens = agent.contextTokens;
		const dist = typeof tokens === "number" ? (tokens >= agent.compactAt ? "reached; compacts when the run ends" : `${fmtCount(agent.compactAt - tokens)} tokens to go`) : "";
		const note = [agent.compactAtDefault ? "default" : "", dist].filter(Boolean).join(", ");
		lines.push({ main: `Compacts at ${fmtCount(agent.compactAt)} tokens${note ? ` (${note})` : ""}` });
		lines.push({
			sub: agent.compactAtDefault
				? "The default limit, checked when a run ends. Change it for every session with /compact-at global, or for this one with /compact-at 300k."
				: "This session's limit, checked when a run ends. Change it with /compact-at; /compact-at default follows the default.",
		});
	} else if (agent.compactAt === null) {
		lines.push({ sub: "No compaction limit. Set one with /compact-at 250k." });
	}
	if (agent.model) lines.push({ sub: `Model: ${agent.model}` });
	lines.push({ sub: "An estimate by Pi, so it can differ a little from the provider's own count." });
	return lines;
}
