// Pure text for a tool chip's detail panel (no DOM, so it is unit tested).

export function fmtDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
	const s = Math.round(ms / 1000);
	return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** How the call went, in words: running, ✓ with the time taken, ✗, or ended without a result. */
export function stateText(tool) {
	switch (tool.state) {
		case "running":
			return "running…";
		case "ok":
			return `✓ finished${tool.durationMs !== undefined ? ` in ${fmtDuration(tool.durationMs)}` : ""}`;
		case "error":
			return `✗ failed${tool.durationMs !== undefined ? ` after ${fmtDuration(tool.durationMs)}` : ""}`;
		default:
			return "ended without reporting a result (the agent stopped or reconnected)";
	}
}

/**
 * Which chip is open after a click: the clicked one, or none if it was already open. Only one is open at a
 * time, so the panel under a row of chips is always the one for the chip that is outlined.
 */
export function toggleOpenTool(current, clickedId) {
	return current === clickedId ? null : clickedId;
}

/** CSS classes a chip gets for its state. */
export function chipClasses(tool, open) {
	if (!tool) return "tool";
	return ["tool", "clickable", tool.state === "running" ? "running" : "", tool.state === "error" ? "err" : "", open ? "open" : ""].filter(Boolean).join(" ");
}
