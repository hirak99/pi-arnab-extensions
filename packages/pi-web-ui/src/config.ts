import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface WebUiUser {
	displayName: string;
	/** `scrypt$N$r$p$salt$hash` (see auth.ts). Never a plaintext password. */
	passwordHash: string;
}

export interface WebUiConfig {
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
	users: Record<string, WebUiUser>;
	history: { maxMessagesPerAgent: number };
}

export const DEFAULT_CONFIG: WebUiConfig = {
	server: { host: "127.0.0.1", port: 8787, secure: false },
	users: {},
	history: { maxMessagesPerAgent: 2000 },
};

/** Directory holding config.json and state/. Override with PI_WEB_UI_DIR. */
export function webUiDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_WEB_UI_DIR?.trim() || join(homedir(), ".pi", "agent", "pi-web-ui");
}

export interface WebUiPaths {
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

export function webUiPaths(dir: string): WebUiPaths {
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
export function parseConfig(raw: unknown): WebUiConfig {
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
	const users: Record<string, WebUiUser> = {};
	for (const [id, value] of Object.entries(usersRaw)) {
		if (!USER_ID.test(id)) throw new ConfigError(`user id "${id}" must use letters, digits, ".", "_" or "-" (max 64)`);
		if (!isRecord(value)) throw new ConfigError(`users.${id} must be an object`);
		const displayName = value.displayName ?? id;
		if (typeof displayName !== "string" || !displayName.trim() || displayName.length > 64) {
			throw new ConfigError(`users.${id}.displayName must be a non-empty string (max 64)`);
		}
		if (typeof value.passwordHash !== "string" || !value.passwordHash.startsWith("scrypt$")) {
			throw new ConfigError(`users.${id}.passwordHash must be a scrypt hash (create one with: pi-web-ui add-user ${id})`);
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

export async function loadConfig(path: string): Promise<WebUiConfig> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new ConfigError(`no config at ${path}; create one with: pi-web-ui init`);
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
export async function saveConfig(path: string, config: WebUiConfig): Promise<void> {
	await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	await chmod(temp, 0o600);
	await rename(temp, path);
}

export function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export interface ProjectOptIn {
	autoStart: boolean;
}

/** Reads `<cwd>/.pi/web-ui.json`; a missing or malformed file means "not opted in". */
export async function loadProjectOptIn(cwd: string): Promise<ProjectOptIn> {
	try {
		const raw = JSON.parse(await readFile(join(cwd, ".pi", "web-ui.json"), "utf8")) as { autoStart?: unknown };
		return { autoStart: raw?.autoStart === true };
	} catch {
		return { autoStart: false };
	}
}
