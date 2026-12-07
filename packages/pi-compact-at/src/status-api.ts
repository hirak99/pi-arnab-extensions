import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { MIN_LIMIT, checkLimit } from "./limit.ts";

export const REQUEST_CHANNEL = "pi-compact-at:request:v1";
export const RESPONSE_CHANNEL = "pi-compact-at:response:v1";
/** Emitted just before this extension starts a compaction because the limit was reached. */
export const TRIGGERED_CHANNEL = "pi-compact-at:triggered:v1";
export const REQUEST_SCHEMA = "pi-compact-at.extension-request.v1";
export const RESPONSE_SCHEMA = "pi-compact-at.extension-response.v1";

export interface Triggered {
	limit: number;
	tokens: number;
}

export interface LimitControl {
	get(): number | null;
	set(limit: number | null): void;
}

/**
 * Optional API for other extensions (the team console uses it). Consumers use the EventBus only; pi-compact-at stays
 * an optional dependency. Operations: `status` -> `{limit, min}`; `set` with `limit` (tokens, or null to turn off).
 */
export function registerLimitApi(pi: Pick<ExtensionAPI, "events">, control: LimitControl): () => void {
	return pi.events.on(REQUEST_CHANNEL, (event: any) => {
		if (event?.schema_version !== REQUEST_SCHEMA || typeof event?.request_id !== "string") return;
		const operation = event.operation;
		const reply = (body: Record<string, unknown>) =>
			pi.events.emit(RESPONSE_CHANNEL, { schema_version: RESPONSE_SCHEMA, request_id: event.request_id, operation, ...body });
		try {
			if (operation === "set") {
				const wanted = event.limit;
				if (wanted !== null) {
					const checked = typeof wanted === "number" ? checkLimit(wanted) : ({ ok: false, error: "limit must be a number of tokens, or null" } as const);
					if (!checked.ok) return reply({ ok: false, error: checked.error });
				}
				control.set(wanted);
			} else if (operation !== "status") {
				return;
			}
			reply({ ok: true, result: { limit: control.get(), min: MIN_LIMIT } });
		} catch (error) {
			reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}
