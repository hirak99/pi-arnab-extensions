import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ConsoleUser {
	displayName: string;
	/** `scrypt$N$r$p$salt$hash` (see auth.ts). Never a plaintext password. */
	passwordHash: string;
}

export interface ConsoleConfig {
	server: {
		host: string;
		port: number;
		/**
		 * True when browsers reach the server over HTTPS (Tailscale serve, a
		 * Cloudflare tunnel, a TLS proxy): the session cookie is marked Secure.
		 * No forwarded headers are ever trusted.
		 */
		secure: boolean;
	};
	users: Record<string, ConsoleUser>;
	history: { maxMessagesPerAgent: number };
}

export const DEFAULT_CONFIG: ConsoleConfig = {
	server: { host: "127.0.0.1", port: 8787, secure: false },
	users: {},
	history: { maxMessagesPerAgent: 2000 },
};

/**
 * Directory holding config.json and state/. Override with PI_TEAM_CONSOLE_DIR (the old name
 * PI_WEB_UI_DIR still works). A machine set up before the package was renamed from pi-web-ui keeps
 * using its old folder until that folder is moved to the new name.
 */
export function consoleDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const explicit = env.PI_TEAM_CONSOLE_DIR?.trim() || env.PI_WEB_UI_DIR?.trim();
	if (explicit) return explicit;
	const current = join(home, ".pi", "agent", "pi-team-console");
	const legacy = join(home, ".pi", "agent", "pi-web-ui");
	return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export interface ConsolePaths {
	dir: string;
	config: string;
	state: string;
	/** Unix socket the bridges connect to; never exposed on the network. */
	socket: string;
	history: string;
	images: string;
	stateFile: string;
	sessionsFile: string;
}

export function consolePaths(dir: string): ConsolePaths {
	const state = join(dir, "state");
	return {
		dir,
		config: join(dir, "config.json"),
		state,
		socket: join(state, "agent.sock"),
		history: join(state, "history"),
		images: join(state, "images"),
		stateFile: join(state, "state.json"),
		sessionsFile: join(state, "sessions.json"),
	};
}

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const USER_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** Validates untrusted JSON and fills defaults. Throws ConfigError with a precise message. */
export function parseConfig(raw: unknown): ConsoleConfig {
	if (!isRecord(raw)) throw new ConfigError("config must be a JSON object");
	const server = raw.server === undefined ? {} : raw.server;
	if (!isRecord(server)) throw new ConfigError("server must be an object");
	const host = server.host ?? DEFAULT_CONFIG.server.host;
	const port = server.port ?? DEFAULT_CONFIG.server.port;
	const secure = server.secure ?? DEFAULT_CONFIG.server.secure;
	if (typeof host !== "string" || !host.trim()) throw new ConfigError("server.host must be a non-empty string");
	if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new ConfigError("server.port must be an integer from 0 to 65535");
	}
	if (typeof secure !== "boolean") throw new ConfigError("server.secure must be true or false");

	const usersRaw = raw.users === undefined ? {} : raw.users;
	if (!isRecord(usersRaw)) throw new ConfigError("users must be an object");
	const users: Record<string, ConsoleUser> = {};
	for (const [id, value] of Object.entries(usersRaw)) {
		if (!USER_ID.test(id)) throw new ConfigError(`user id "${id}" must use letters, digits, ".", "_" or "-" (max 64)`);
		if (!isRecord(value)) throw new ConfigError(`users.${id} must be an object`);
		const displayName = value.displayName ?? id;
		if (typeof displayName !== "string" || !displayName.trim() || displayName.length > 64) {
			throw new ConfigError(`users.${id}.displayName must be a non-empty string (max 64)`);
		}
		if (typeof value.passwordHash !== "string" || !value.passwordHash.startsWith("scrypt$")) {
			throw new ConfigError(`users.${id}.passwordHash must be a scrypt hash (create one with: pi-team-console add-user ${id})`);
		}
		users[id] = { displayName: displayName.trim(), passwordHash: value.passwordHash };
	}

	const historyRaw = raw.history === undefined ? {} : raw.history;
	if (!isRecord(historyRaw)) throw new ConfigError("history must be an object");
	const max = historyRaw.maxMessagesPerAgent ?? DEFAULT_CONFIG.history.maxMessagesPerAgent;
	if (typeof max !== "number" || !Number.isInteger(max) || max < 50 || max > 100_000) {
		throw new ConfigError("history.maxMessagesPerAgent must be an integer from 50 to 100000");
	}
	return { server: { host: host.trim(), port, secure }, users, history: { maxMessagesPerAgent: max } };
}

export async function loadConfig(path: string): Promise<ConsoleConfig> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new ConfigError(`no config at ${path}; create one with: pi-team-console init`);
		}
		throw error;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new ConfigError(`${path} is not valid JSON: ${(error as Error).message}`);
	}
	return parseConfig(raw);
}

/** Atomic, owner-only write: the file holds password hashes. */
export async function saveConfig(path: string, config: ConsoleConfig): Promise<void> {
	await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	await chmod(temp, 0o600);
	await rename(temp, path);
}

export function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
