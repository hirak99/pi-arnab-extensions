import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { AccessError, DEFAULT_ACCESS, isEmptyAccess, parseAccess, type AccessConfig } from "./access.ts";
import { STAT_LIMITS } from "./protocol.ts";

export interface ConsoleUser {
	displayName: string;
	/** `scrypt$N$r$p$salt$hash` (see auth.ts). Never a plaintext password. */
	passwordHash: string;
}

/** One source of server stats: a command that prints meters as JSON, or a built-in reader. */
export interface StatSourceConfig {
	id: string;
	label: string;
	pin: boolean;
	everySeconds: number;
	timeoutSeconds: number;
	/** Absolute path of the program, then its arguments; never run through a shell. */
	command?: string[];
	builtin?: "cpu" | "memory" | "gpu";
}

export const STAT_BUILTINS = ["cpu", "memory", "gpu"] as const;

export interface SessionProfile {
	id: string;
	label: string;
	cwd: string;
}

export interface SessionControlsConfig {
	enabled: boolean;
	/** Optional further restriction on users with ephemeral chat access. */
	users?: string[];
	/** Absolute paths supplied by the host operator, never by a browser. */
	piPath?: string;
	tmuxPath: string;
	scratchRoot?: string;
	maxSessions: number;
	/** Omit for Scratch, or replace the list with operator-defined profiles. */
	profiles?: SessionProfile[];
}

export const DEFAULT_SESSION_CONTROLS: SessionControlsConfig = {
	enabled: true,
	tmuxPath: "/usr/bin/tmux",
	maxSessions: 4,
};

export const SCRATCH_PROFILE = { id: "scratch", label: "Scratch" } as const;
export type SessionLaunchProfile = SessionProfile | typeof SCRATCH_PROFILE;

export function sessionProfiles(settings: SessionControlsConfig): readonly SessionLaunchProfile[] {
	return settings.profiles ?? [SCRATCH_PROFILE];
}

export interface ConsoleConfig {
	server: {
		/** What this console calls itself: page title, logo, installed-app name and notification titles. */
		name: string;
		host: string;
		port: number;
		/** Single browser mount, normalized to "/" or an absolute path without a trailing slash. */
		basePath: string;
		/**
		 * True when browsers reach the server over HTTPS (Tailscale serve, a
		 * Cloudflare tunnel, a TLS proxy): the session cookie is marked Secure.
		 * No forwarded headers are ever trusted.
		 */
		secure: boolean;
	};
	users: Record<string, ConsoleUser>;
	/** Who may see and talk to which agent; see access.ts. Empty means everyone may chat with every team agent. */
	access: AccessConfig;
	/** Optional settings for controls otherwise granted by ephemeral chat access. */
	sessionControls?: SessionControlsConfig;
	history: { maxMessagesPerAgent: number };
	/** Server stats shown to every user; see the README. Empty by default. */
	serverStats: { sources: StatSourceConfig[] };
	/**
	 * Web Push (phone and desktop notifications for review requests). `subject` identifies this server to
	 * the push services: a `mailto:` or `https:` URL. It is sent to them with every push, so use a role address.
	 */
	push: { subject: string; /** Pushes arrive without sound or vibration. */ silent: boolean };
	/** Show the exact command or arguments of a tool call when its chip is clicked. Outputs are never sent. */
	toolDetails: boolean;
	/** Show the text of team messages and job/watch notifications when their note is clicked. */
	messageDetails: boolean;
}

export const DEFAULT_CONFIG: ConsoleConfig = {
	server: { name: "Pi Team", host: "127.0.0.1", port: 8787, basePath: "/", secure: false },
	users: {},
	access: DEFAULT_ACCESS,
	history: { maxMessagesPerAgent: 2000 },
	serverStats: { sources: [] },
	push: { subject: "mailto:pi-team-console@example.invalid", silent: true },
	toolDetails: true,
	messageDetails: true,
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
	/** Web Push keys and subscriptions (the private key is in here: owner-only). */
	pushFile: string;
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
		pushFile: join(state, "push.json"),
	};
}

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

const USER_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** Names that mean something else where users are named: `to: ["all"]` on a card is everyone. */
const RESERVED_USER_IDS = ["all"];

/** The problem with a user id, or undefined when it is fine. */
export function userIdProblem(id: string): string | undefined {
	if (!USER_ID.test(id)) return `user id "${id}" must use letters, digits, ".", "_" or "-" (max 64)`;
	if (RESERVED_USER_IDS.includes(id.toLowerCase())) return `user id "${id}" is reserved (cards use it to mean everyone)`;
	return undefined;
}

function parseBasePath(raw: unknown): string {
	if (raw === undefined || raw === "/") return DEFAULT_CONFIG.server.basePath;
	if (typeof raw === "string" && raw.length <= 256 && /^(?:\/[A-Za-z0-9._~-]+)+\/?$/.test(raw) &&
		!raw.split("/").some((segment) => segment === "." || segment === "..")) {
		return raw.endsWith("/") ? raw.slice(0, -1) : raw;
	}
	throw new ConfigError("server.basePath must be / or an absolute path such as /agents, with plain URL path segments");
}

/** Validates untrusted JSON and fills defaults. Throws ConfigError with a precise message. */
export function parseConfig(raw: unknown): ConsoleConfig {
	if (!isRecord(raw)) throw new ConfigError("config must be a JSON object");
	const server = raw.server === undefined ? {} : raw.server;
	if (!isRecord(server)) throw new ConfigError("server must be an object");
	const host = server.host ?? DEFAULT_CONFIG.server.host;
	const port = server.port ?? DEFAULT_CONFIG.server.port;
	const secure = server.secure ?? DEFAULT_CONFIG.server.secure;
	const name = server.name ?? DEFAULT_CONFIG.server.name;
	const basePath = parseBasePath(server.basePath);
	// eslint-disable-next-line no-control-regex
	if (typeof name !== "string" || !name.trim() || name.trim().length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
		throw new ConfigError("server.name must be 1 to 40 characters without control characters");
	}
	if (typeof host !== "string" || !host.trim()) throw new ConfigError("server.host must be a non-empty string");
	if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
		throw new ConfigError("server.port must be an integer from 0 to 65535");
	}
	if (typeof secure !== "boolean") throw new ConfigError("server.secure must be true or false");

	const usersRaw = raw.users === undefined ? {} : raw.users;
	if (!isRecord(usersRaw)) throw new ConfigError("users must be an object");
	const users: Record<string, ConsoleUser> = {};
	for (const [id, value] of Object.entries(usersRaw)) {
		const idProblem = userIdProblem(id);
		if (idProblem) throw new ConfigError(idProblem);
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
	let access: AccessConfig;
	try {
		access = parseAccess(raw.access, Object.keys(users));
	} catch (error) {
		if (error instanceof AccessError) throw new ConfigError(error.message);
		throw error;
	}
	const sessionControls = parseSessionControls(raw.sessionControls, users);
	return { server: { name: name.trim(), host: host.trim(), port, basePath, secure }, users, access, ...(sessionControls ? { sessionControls } : {}), history: { maxMessagesPerAgent: max }, serverStats: parseServerStats(raw.serverStats), push: parsePush(raw.push), toolDetails: parseToolDetails(raw.toolDetails), messageDetails: parseSwitch("messageDetails", raw.messageDetails, DEFAULT_CONFIG.messageDetails) };
}

function parseSessionControls(raw: unknown, users: Record<string, ConsoleUser>): SessionControlsConfig | undefined {
	if (raw === undefined) return undefined;
	if (!isRecord(raw) || Object.keys(raw).some((key) => !["enabled", "users", "piPath", "tmuxPath", "scratchRoot", "maxSessions", "profiles"].includes(key))) {
		throw new ConfigError("Invalid sessionControls block");
	}
	const managers = raw.users === undefined ? [] : raw.users;
	if (!Array.isArray(managers) || managers.some((user) => typeof user !== "string" || !Object.hasOwn(users, user))) {
		throw new ConfigError("sessionControls.users must list configured console user ids");
	}
	const path = (value: unknown, field: string): string => {
		// tmux parses command separators and formats, even when called with argv.
		if (typeof value !== "string" || !isAbsolute(value) || /[\x00-\x1f\x7f;#]/.test(value)) {
			throw new ConfigError(`sessionControls.${field} must be an absolute path without control characters, ; or #`);
		}
		return value;
	};
	const maxSessions = raw.maxSessions ?? DEFAULT_SESSION_CONTROLS.maxSessions;
	if (typeof maxSessions !== "number" || !Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 16) {
		throw new ConfigError("sessionControls.maxSessions must be an integer from 1 to 16");
	}
	const entries = raw.profiles === undefined ? [] : raw.profiles;
	if (!Array.isArray(entries) || entries.length > 12) throw new ConfigError("sessionControls.profiles must be an array of at most 12 profiles");
	const ids = new Set();
	const profiles = entries.map((entry): SessionProfile => {
		if (!isRecord(entry) || Object.keys(entry).some((key) => !["id", "label", "cwd"].includes(key)) ||
			typeof entry.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(entry.id) || ids.has(entry.id) ||
			typeof entry.label !== "string" || !entry.label.trim() || entry.label.trim().length > 60 || /[\x00-\x1f\x7f]/.test(entry.label)) {
			throw new ConfigError("Each sessionControls profile needs a unique id, label and cwd");
		}
		ids.add(entry.id);
		return { id: entry.id, label: entry.label.trim(), cwd: path(entry.cwd, "profiles.cwd") };
	});
	return {
		enabled: parseSwitch("sessionControls.enabled", raw.enabled, DEFAULT_SESSION_CONTROLS.enabled),
		...(raw.users !== undefined ? { users: [...new Set<string>(managers)] } : {}),
		...(raw.piPath !== undefined ? { piPath: path(raw.piPath, "piPath") } : {}),
		tmuxPath: path(raw.tmuxPath ?? DEFAULT_SESSION_CONTROLS.tmuxPath, "tmuxPath"),
		...(raw.scratchRoot !== undefined ? { scratchRoot: path(raw.scratchRoot, "scratchRoot") } : {}),
		maxSessions,
		...(raw.profiles !== undefined ? { profiles } : {}),
	};
}

function parseSwitch(name: string, raw: unknown, fallback: boolean): boolean {
	if (raw === undefined) return fallback;
	if (typeof raw !== "boolean") throw new ConfigError(`${name} must be true or false`);
	return raw;
}

function parseToolDetails(raw: unknown): boolean {
	if (raw === undefined) return DEFAULT_CONFIG.toolDetails;
	if (typeof raw !== "boolean") throw new ConfigError("toolDetails must be true or false");
	return raw;
}

function parsePush(raw: unknown): ConsoleConfig["push"] {
	if (raw === undefined) return { ...DEFAULT_CONFIG.push };
	if (!isRecord(raw)) throw new ConfigError("push must be an object");
	const subject = raw.subject ?? DEFAULT_CONFIG.push.subject;
	if (typeof subject !== "string" || subject.length > 200 || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s/]+\S*)$/.test(subject)) {
		throw new ConfigError("push.subject must be a mailto: or https: URL");
	}
	const silent = raw.silent ?? DEFAULT_CONFIG.push.silent;
	if (typeof silent !== "boolean") throw new ConfigError("push.silent must be true or false");
	return { subject, silent };
}

const STAT_ID = /^[a-z0-9_-]{1,32}$/;

function parseServerStats(raw: unknown): ConsoleConfig["serverStats"] {
	if (raw === undefined) return { sources: [] };
	if (!isRecord(raw)) throw new ConfigError("serverStats must be an object");
	const list = raw.sources === undefined ? [] : raw.sources;
	if (!Array.isArray(list)) throw new ConfigError("serverStats.sources must be an array");
	if (list.length > STAT_LIMITS.sources) throw new ConfigError(`serverStats.sources may have at most ${STAT_LIMITS.sources} entries`);
	const sources: StatSourceConfig[] = [];
	for (const [index, entry] of list.entries()) {
		const where = `serverStats.sources[${index}]`;
		if (!isRecord(entry)) throw new ConfigError(`${where} must be an object`);
		const id = entry.id;
		if (typeof id !== "string" || !STAT_ID.test(id)) throw new ConfigError(`${where}.id must be 1-32 characters of a-z, 0-9, "_" or "-"`);
		if (sources.some((source) => source.id === id)) throw new ConfigError(`${where}.id "${id}" is used twice`);
		const label = entry.label ?? id;
		if (typeof label !== "string" || !label.trim() || label.trim().length > STAT_LIMITS.sourceLabel) {
			throw new ConfigError(`${where}.label must be 1-${STAT_LIMITS.sourceLabel} characters`);
		}
		if ((entry.command === undefined) === (entry.builtin === undefined)) throw new ConfigError(`${where} needs exactly one of "command" or "builtin"`);
		let command: string[] | undefined;
		let builtin: StatSourceConfig["builtin"];
		if (entry.command !== undefined) {
			const parts = entry.command;
			if (!Array.isArray(parts) || parts.length === 0 || parts.length > 16 || parts.some((part) => typeof part !== "string" || !part || part.length > 500)) {
				throw new ConfigError(`${where}.command must be an array of 1-16 non-empty strings`);
			}
			if (!(parts[0] as string).startsWith("/")) throw new ConfigError(`${where}.command[0] must be an absolute path (no PATH lookup, no shell)`);
			command = parts as string[];
		} else {
			if (!(STAT_BUILTINS as readonly unknown[]).includes(entry.builtin)) throw new ConfigError(`${where}.builtin must be one of ${STAT_BUILTINS.join(", ")}`);
			builtin = entry.builtin as StatSourceConfig["builtin"];
		}
		const everySeconds = entry.everySeconds ?? (builtin ? 15 : 300);
		if (typeof everySeconds !== "number" || !Number.isInteger(everySeconds) || everySeconds < 5 || everySeconds > 86_400) {
			throw new ConfigError(`${where}.everySeconds must be an integer from 5 to 86400`);
		}
		const timeoutSeconds = entry.timeoutSeconds ?? 30;
		if (typeof timeoutSeconds !== "number" || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) {
			throw new ConfigError(`${where}.timeoutSeconds must be an integer from 1 to 120`);
		}
		const pin = entry.pin ?? false;
		if (typeof pin !== "boolean") throw new ConfigError(`${where}.pin must be true or false`);
		sources.push({ id, label: label.trim(), pin, everySeconds, timeoutSeconds, ...(command ? { command } : {}), ...(builtin ? { builtin } : {}) });
	}
	const pinned = sources.filter((source) => source.pin).length;
	if (pinned > STAT_LIMITS.pinned) throw new ConfigError(`at most ${STAT_LIMITS.pinned} stats sources may be pinned (found ${pinned}); the others stay in the stats panel`);
	return { sources };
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
	// An empty access section is the default; leave it out of the file.
	const { access, ...rest } = config;
	const written = isEmptyAccess(access) && !access.ephemeral ? rest : config;
	await writeFile(temp, `${JSON.stringify(written, null, 2)}\n`, { mode: 0o600 });
	await chmod(temp, 0o600);
	await rename(temp, path);
}

export function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
