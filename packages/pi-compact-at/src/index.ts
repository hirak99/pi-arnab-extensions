import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { decide } from "./decide.ts";
import { MIN_LIMIT, checkLimit, formatTokens, parseLimit } from "./limit.ts";
import { CHANGED_CHANNEL, TRIGGERED_CHANNEL, registerLimitApi, type Triggered } from "./status-api.ts";

/** Session entry holding the limit; the latest one on the branch wins. */
export const LIMIT_ENTRY = "pi-compact-at:limit";

function notify(ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" | "error" = "info"): void {
	try {
		ctx?.ui?.notify(message, level);
	} catch {
		// No UI (print mode) or a context from before a reload: the notice is best effort.
	}
}

/** The latest limit saved in this session, if any. */
export function savedLimit(ctx: ExtensionContext): number | null {
	let found: number | null = null;
	try {
		for (const entry of ctx.sessionManager.getEntries() as Array<{ type?: string; customType?: string; data?: { limit?: unknown } }>) {
			if (entry.type !== "custom" || entry.customType !== LIMIT_ENTRY) continue;
			const wanted = entry.data?.limit;
			if (wanted === null) found = null;
			else if (typeof wanted === "number" && checkLimit(wanted).ok) found = wanted;
		}
	} catch {
		// Unreadable session: no limit.
	}
	return found;
}

export default function piCompactAt(pi: ExtensionAPI): void {
	let limit: number | null = null;
	let ctxRef: ExtensionContext | undefined;
	/** Limit-triggered compactions in a row that were followed by a still-over-limit size. */
	let futile = 0;
	/** The last compaction was ours and its outcome has not been seen yet. */
	let awaitingResult = false;
	let gaveUp = false;
	let unsubscribeApi: (() => void) | undefined;

	function reset(): void {
		futile = 0;
		awaitingResult = false;
		gaveUp = false;
	}

	/** Runs at the end of a run (and when the limit changes while idle). Never mid-run: compacting aborts the run. */
	function evaluate(ctx: ExtensionContext, aborted: boolean): void {
		let tokens: number | null = null;
		try {
			const usage = ctx.getContextUsage();
			tokens = typeof usage?.tokens === "number" ? usage.tokens : null;
		} catch {
			return;
		}
		if (limit !== null && tokens !== null && awaitingResult) {
			awaitingResult = false;
			if (tokens >= limit) futile += 1;
		}
		if (limit !== null && tokens !== null && tokens < limit) reset();

		const decision = decide({ limit, tokens, aborted, idle: ctx.isIdle(), queued: ctx.hasPendingMessages(), futile });
		if (decision.action === "giveUp") {
			if (!gaveUp) notify(ctx, decision.message, "warning");
			gaveUp = true;
			return;
		}
		if (decision.action !== "compact" || limit === null || tokens === null) return;

		awaitingResult = true;
		const trigger: Triggered = { limit, tokens: Math.round(tokens) };
		pi.events.emit(TRIGGERED_CHANNEL, trigger);
		notify(ctx, `Compacting: context reached your ${formatTokens(limit)} limit (${formatTokens(trigger.tokens)})…`);
		ctx.compact({
			onError: (error) => {
				awaitingResult = false;
				notify(ctx, `Compaction failed: ${error.message}`, "warning");
			},
		});
	}

	function setLimit(next: number | null): void {
		limit = next;
		reset();
		pi.appendEntry(LIMIT_ENTRY, { limit: next });
		pi.events.emit(CHANGED_CHANNEL, { limit: next });
		if (ctxRef && next !== null) evaluate(ctxRef, false);
	}

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		reset();
		limit = savedLimit(ctx);
		// Answering only once the saved limit is known: a reader that asks earlier gets no answer and asks again.
		unsubscribeApi?.();
		unsubscribeApi = registerLimitApi(pi, { get: () => limit, set: setLimit });
	});

	pi.on("agent_settled", async (event, ctx) => {
		ctxRef = ctx;
		evaluate(ctx, event.aborted === true);
	});

	pi.registerCommand("compact-at", {
		description: `Compact at a token limit, e.g. /compact-at 250k (min ${formatTokens(MIN_LIMIT)}); /compact-at off; /compact-at shows it`,
		getArgumentCompletions: (prefix) => ["250k", "500k", "off"].filter((value) => value.startsWith(prefix.trim().toLowerCase())).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const text = args.trim();
			if (text === "" || text === "status") {
				const used = ctx.getContextUsage()?.tokens;
				const now = typeof used === "number" ? ` The context is now ${formatTokens(used)}.` : "";
				notify(ctx, limit === null ? `No compaction limit. Use /compact-at 250k (minimum ${formatTokens(MIN_LIMIT)}).` : `Compacts when a run ends with the context at ${formatTokens(limit)} or more.${now}`);
				return;
			}
			const parsed = parseLimit(text);
			if (!parsed.ok) return notify(ctx, parsed.error, "warning");
			setLimit(parsed.limit);
			notify(ctx, parsed.limit === null ? "Compaction limit removed." : `Will compact when a run ends with the context at ${formatTokens(parsed.limit)} or more.`);
		},
	});
}
