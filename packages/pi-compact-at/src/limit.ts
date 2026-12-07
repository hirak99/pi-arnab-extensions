/** Smallest limit accepted: below this a compaction (summary plus kept tail) can leave the session still over it. */
export const MIN_LIMIT = 50_000;
export const MAX_LIMIT = 10_000_000;

/** Parses `250k`, `1.5m`, `250000`; null when it is not a usable token count. */
export function parseTokens(text: string): number | null {
	const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(text.trim());
	if (!match) return null;
	const unit = (match[2] ?? "").toLowerCase();
	const value = Math.round(Number(match[1]) * (unit === "k" ? 1_000 : unit === "m" ? 1_000_000 : 1));
	return Number.isSafeInteger(value) ? value : null;
}

/** 250000 -> "250k", 1500000 -> "1.5m", 262144 -> "262k". */
export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}m`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

export type LimitInput = { ok: true; limit: number | null } | { ok: false; error: string };

/** The limit a person typed: a token count, or `off`. */
export function parseLimit(text: string): LimitInput {
	const trimmed = text.trim().toLowerCase();
	if (trimmed === "off" || trimmed === "none" || trimmed === "clear") return { ok: true, limit: null };
	const tokens = parseTokens(trimmed);
	if (tokens === null) return { ok: false, error: `"${text.trim().slice(0, 40)}" is not a token count. Use for example 250k, 1.5m, or off.` };
	return checkLimit(tokens);
}

export function checkLimit(tokens: number): LimitInput {
	if (!Number.isSafeInteger(tokens) || tokens > MAX_LIMIT) return { ok: false, error: `The limit must be at most ${formatTokens(MAX_LIMIT)} tokens.` };
	if (tokens < MIN_LIMIT) return { ok: false, error: `The limit must be at least ${formatTokens(MIN_LIMIT)} tokens, or compaction would repeat every run.` };
	return { ok: true, limit: tokens };
}
