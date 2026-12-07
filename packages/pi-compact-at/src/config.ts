import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { checkLimit, parseLimit } from "./limit.ts";

/** `~/.pi/agent/pi-compact-at.json`, or `$PI_COMPACT_AT_CONFIG`. Kept out of Pi's own settings on purpose. */
export function configPath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const explicit = env.PI_COMPACT_AT_CONFIG?.trim();
	if (explicit) return explicit;
	return join(env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent"), "pi-compact-at.json");
}

export type DefaultRead = { ok: true; limit: number | null } | { ok: false; problem: string };

/** The default limit for sessions that have none of their own. A missing file means no default. */
export function readDefault(path: string): DefaultRead {
	if (!existsSync(path)) return { ok: true, limit: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { ok: false, problem: `${path} is not valid JSON (${error instanceof Error ? error.message.slice(0, 80) : "unreadable"})` };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, problem: `${path} must contain a JSON object like {"defaultLimit": 250000}` };
	const wanted = (parsed as { defaultLimit?: unknown }).defaultLimit;
	if (wanted === undefined || wanted === null) return { ok: true, limit: null };
	const checked = typeof wanted === "string" ? parseLimit(wanted) : typeof wanted === "number" ? checkLimit(wanted) : ({ ok: false, error: "it must be a number of tokens" } as const);
	if (!checked.ok) return { ok: false, problem: `defaultLimit in ${path}: ${checked.error}` };
	return { ok: true, limit: checked.limit };
}

export type DefaultWrite = { ok: true } | { ok: false; error: string };

/** Sets or (null) removes the default, keeping any other keys. Never overwrites a file it cannot parse. */
export function writeDefault(path: string, limit: number | null): DefaultWrite {
	try {
		let content: Record<string, unknown> = {};
		if (existsSync(path)) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
				content = parsed as Record<string, unknown>;
			} catch {
				return { ok: false, error: `${path} is not valid JSON; fix or delete it first.` };
			}
		}
		if (limit === null) delete content.defaultLimit;
		else content.defaultLimit = limit;
		mkdirSync(dirname(path), { recursive: true });
		// Written beside the file and renamed, so a reader never sees half a file.
		const temp = `${path}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
		renameSync(temp, path);
		return { ok: true };
	} catch (error) {
		return { ok: false, error: `Could not write ${path}: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}` };
	}
}
