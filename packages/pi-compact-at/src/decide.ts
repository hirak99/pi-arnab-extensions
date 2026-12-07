import { formatTokens } from "./limit.ts";

/** After this many limit-triggered compactions in a row that still left the session over the limit, stop and say so. */
export const MAX_FUTILE = 2;

export interface Situation {
	limit: number | null;
	/** Pi's current context size; null while unknown (right after a compaction, until the next response). */
	tokens: number | null;
	/** The run ended because it was aborted (Escape): do not act on the user's stop. */
	aborted: boolean;
	idle: boolean;
	/** Messages are queued, so another run follows and will check again. */
	queued: boolean;
	/** Limit-triggered compactions in a row that were followed by a still-over-limit size. */
	futile: number;
}

export type Decision =
	| { action: "none" }
	| { action: "compact" }
	| { action: "giveUp"; message: string };

export function decide(s: Situation): Decision {
	if (s.limit === null || s.tokens === null || s.aborted || !s.idle || s.queued) return { action: "none" };
	if (s.tokens < s.limit) return { action: "none" };
	if (s.futile >= MAX_FUTILE) {
		return {
			action: "giveUp",
			message: `Compaction cannot get this session under ${formatTokens(s.limit)} (it is still at ${formatTokens(s.tokens)} after compacting). Raise the limit with /compact-at.`,
		};
	}
	return { action: "compact" };
}
