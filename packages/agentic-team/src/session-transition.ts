const KEY = Symbol.for("pi-agentic-team.session-transition");

/** Serialize registration and shutdown for one Pi session in this process.
 * Share the guard across extension loaders and reload generations. */
export function beginSessionTransition(sessionId: string): (() => void) | undefined {
	const current: unknown = Reflect.get(globalThis, KEY);
	const held: Map<string, symbol> = current instanceof Map ? current : new Map();
	if (current !== held) Reflect.set(globalThis, KEY, held);
	if (held.has(sessionId)) return undefined;
	const token = Symbol();
	held.set(sessionId, token);
	return () => {
		if (held.get(sessionId) === token) held.delete(sessionId);
	};
}
