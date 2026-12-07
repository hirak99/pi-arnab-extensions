// Pure text for the context popover (no DOM, so it is unit tested).

const nf = new Intl.NumberFormat("en-US");
export const fmtCount = (n) => nf.format(Math.round(n));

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
		const note = typeof tokens === "number" ? (tokens >= agent.compactAt ? "reached; compacts when the run ends" : `${fmtCount(agent.compactAt - tokens)} tokens to go`) : "";
		lines.push({ main: `Compacts at ${fmtCount(agent.compactAt)} tokens${note ? ` (${note})` : ""}` });
		lines.push({ sub: "Your limit, checked when a run ends. Change it with /compact-at." });
	} else if (agent.compactAt === null) {
		lines.push({ sub: "No compaction limit. Set one with /compact-at 250k." });
	}
	if (agent.model) lines.push({ sub: `Model: ${agent.model}` });
	lines.push({ sub: "An estimate by Pi, so it can differ a little from the provider's own count." });
	return lines;
}
