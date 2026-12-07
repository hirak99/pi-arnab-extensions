import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { MIN_LIMIT } from "./limit.ts";

export const REQUEST_CHANNEL = "pi-compact-at:request:v1";
export const RESPONSE_CHANNEL = "pi-compact-at:response:v1";
/** Emitted with `{ limit, source }` whenever the limit in force changes, however it came about. */
export const CHANGED_CHANNEL = "pi-compact-at:changed:v1";
/** Emitted just before this extension starts a compaction because the limit was reached. */
export const TRIGGERED_CHANNEL = "pi-compact-at:triggered:v1";
export const REQUEST_SCHEMA = "pi-compact-at.extension-request.v1";
export const RESPONSE_SCHEMA = "pi-compact-at.extension-response.v1";

export interface Triggered {
	limit: number;
	tokens: number;
}

/** Where the limit in force comes from: this session, the default file, or nowhere (no limit). */
export type LimitSource = "session" | "default" | "none";

export interface LimitState {
	limit: number | null;
	source: LimitSource;
	/** A sentence for a person, as `/compact-at` would show it. */
	message: string;
}

export interface LimitControl {
	status(): LimitState;
	/** Runs what a person can type after `/compact-at`. */
	apply(text: string): { ok: boolean; message: string };
}

/**
 * Optional API for other extensions (the team console uses it). Consumers use the EventBus only; pi-compact-at stays
 * an optional dependency. Operations: `status`, and `set` with `text` (anything `/compact-at` accepts: `250k`, `off`,
 * `default`, `global 250k`) or `limit` (tokens, or null to turn off this session's limit). Both answer
 * `result: { limit, source, min }` and a `message` to show a person; a refused request answers `ok: false` and `error`.
 */
export function registerLimitApi(pi: Pick<ExtensionAPI, "events">, control: LimitControl): () => void {
	return pi.events.on(REQUEST_CHANNEL, (event: any) => {
		if (event?.schema_version !== REQUEST_SCHEMA || typeof event?.request_id !== "string") return;
		const operation = event.operation;
		const reply = (body: Record<string, unknown>) =>
			pi.events.emit(RESPONSE_CHANNEL, { schema_version: RESPONSE_SCHEMA, request_id: event.request_id, operation, ...body });
		try {
			let message: string | undefined;
			if (operation === "set") {
				const text = typeof event.text === "string" ? event.text : event.limit === null ? "off" : typeof event.limit === "number" ? String(event.limit) : undefined;
				if (text === undefined) return reply({ ok: false, error: "limit must be a number of tokens, or null" });
				const applied = control.apply(text);
				if (!applied.ok) return reply({ ok: false, error: applied.message });
				message = applied.message;
			} else if (operation !== "status") {
				return;
			}
			const state = control.status();
			reply({ ok: true, message: message ?? state.message, result: { limit: state.limit, source: state.source, min: MIN_LIMIT } });
		} catch (error) {
			reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}
