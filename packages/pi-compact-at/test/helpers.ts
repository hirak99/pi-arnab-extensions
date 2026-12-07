import piCompactAt, { LIMIT_ENTRY } from "../src/index.ts";
import { REQUEST_CHANNEL, REQUEST_SCHEMA, RESPONSE_CHANNEL, TRIGGERED_CHANNEL } from "../src/status-api.ts";

export { LIMIT_ENTRY };

type Handler = (event: any, ctx: any) => unknown;

export function harness(opts: { entries?: unknown[] } = {}) {
	const handlers = new Map<string, Handler[]>();
	const busHandlers = new Map<string, Array<(event: any) => void>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
	const saved: unknown[] = [];
	const notices: Array<{ message: string; level: string }> = [];
	const compactions: unknown[] = [];
	const triggers: unknown[] = [];
	const responses: any[] = [];

	const events = {
		on(name: string, handler: (event: any) => void) {
			busHandlers.set(name, [...(busHandlers.get(name) ?? []), handler]);
			return () => void busHandlers.set(name, (busHandlers.get(name) ?? []).filter((existing) => existing !== handler));
		},
		emit(name: string, event: any) {
			for (const handler of busHandlers.get(name) ?? []) handler(event);
		},
	};
	events.on(TRIGGERED_CHANNEL, (event) => triggers.push(event));
	events.on(RESPONSE_CHANNEL, (event) => responses.push(event));

	const pi = {
		events,
		on: (name: string, handler: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		registerCommand: (name: string, options: any) => void commands.set(name, options),
		appendEntry: (customType: string, data: unknown) => void saved.push({ type: "custom", customType, data }),
	};

	const state = { tokens: 100_000 as number | null, idle: true, queued: false, throws: false };
	const ctx = {
		getContextUsage: () => {
			if (state.throws) throw new Error("stale context");
			return { tokens: state.tokens, contextWindow: 1_000_000, percent: state.tokens === null ? null : state.tokens / 10_000 };
		},
		isIdle: () => state.idle,
		hasPendingMessages: () => state.queued,
		compact: (options?: { onError?: (error: Error) => void }) => void compactions.push(options),
		sessionManager: { getEntries: () => [...(opts.entries ?? [])] },
		ui: { notify: (message: string, level = "info") => void notices.push({ message, level }) },
	};

	piCompactAt(pi as any);

	let requestId = 0;
	return {
		ctx,
		state,
		saved,
		notices,
		compactions,
		triggers,
		responses,
		handlerNames: () => [...handlers.keys()],
		onBus: (name: string, handler: (event: any) => void) => void events.on(name, handler),
		fire: async (name: string, event: any = {}) => {
			for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
		},
		/** A run ends with the given context size. */
		settle: async (tokens: number | null, event: { aborted?: boolean } = {}) => {
			state.tokens = tokens;
			for (const handler of handlers.get("agent_settled") ?? []) await handler({ type: "agent_settled", aborted: false, ...event }, ctx);
		},
		command: (args: string) => commands.get("compact-at")!.handler(args, ctx),
		request: (operation: string, extra: Record<string, unknown> = {}) => {
			const id = `r${++requestId}`;
			events.emit(REQUEST_CHANNEL, { schema_version: REQUEST_SCHEMA, request_id: id, operation, ...extra });
			return responses.find((response) => response.request_id === id);
		},
	};
}
