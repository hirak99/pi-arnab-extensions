// Short model name for the sidebar (no DOM, so it is unit tested).

/**
 * "claude-bridge/claude-sonnet-5-5" -> "sonnet-5-5", "kimi-coding/kimi-for-coding" -> "kimi-for-coding".
 * The provider (everything up to the last "/") and a leading "claude-" are dropped; the full id stays in the tooltip.
 */
export function modelLabel(model) {
	if (typeof model !== "string") return "";
	const id = model.slice(model.lastIndexOf("/") + 1).trim();
	return id.replace(/^claude-/, "");
}
