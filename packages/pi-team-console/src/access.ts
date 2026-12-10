// Who may see and talk to which agent. Pure: no I/O, so the rules are unit tested on their own.

/** none: the agent does not exist for the user. view: read it. chat: read it and talk to it. */
export type Level = "none" | "view" | "chat";

export const LEVELS: readonly Level[] = ["none", "view", "chat"];
const RANK: Record<Level, number> = { none: 0, view: 1, chat: 2 };

export const atLeast = (level: Level, wanted: Level): boolean => RANK[level] >= RANK[wanted];

/** Grants for a whole class of agents: those in the team registry ("agents") or sessions outside it ("ephemeral"). */
export interface ClassGrants {
	agents?: Level;
	ephemeral?: Level;
}

export interface UserGrants extends ClassGrants {
	/** By team name. */
	teams?: Record<string, Level>;
	/** By team agent id (lower case), as listed by team_list_agents. */
	agent?: Record<string, Level>;
}

export interface EphemeralPolicy {
	enabled: boolean;
	graceSeconds: number;
	retentionHours: number;
}

export const DEFAULT_EPHEMERAL: EphemeralPolicy = { enabled: true, graceSeconds: 30, retentionHours: 24 };

export interface AccessConfig {
	default: ClassGrants;
	users: Record<string, UserGrants>;
	ephemeral?: EphemeralPolicy;
}

export const DEFAULT_ACCESS: AccessConfig = { default: {}, users: {} };

export const isEmptyAccess = (access: AccessConfig): boolean => Object.keys(access.default).length === 0 && Object.keys(access.users).length === 0;

/** What the rules need to know about an agent. `undefined` (not in the team registry) means an ephemeral session. */
export interface AgentRef {
	registryId?: string | undefined;
	teams: readonly string[];
}

/**
 * The user's level on an agent. Most specific wins: the agent's own id, then its teams (the highest of
 * them, so being in one more team never takes access away), then the user's grant for the class, then
 * `access.default`, then the built-in default: team agents are open to everyone (chat), ephemeral
 * sessions to nobody, except that a console with a single user shows them to that user.
 */
export function levelFor(access: AccessConfig, userId: string, agent: AgentRef | undefined, userCount: number): Level {
	const grants = access.users[userId];
	const klass = agent ? "agents" : "ephemeral";
	if (agent) {
		const id = agent.registryId?.toLowerCase();
		const own = id ? grants?.agent?.[id] : undefined;
		if (own) return own;
		let best: Level | undefined;
		for (const team of agent.teams) {
			const level = grants?.teams?.[team];
			if (level && (best === undefined || RANK[level] > RANK[best])) best = level;
		}
		if (best) return best;
	}
	const builtin: Level = klass === "agents" ? "chat" : userCount === 1 ? "chat" : "none";
	return grants?.[klass] ?? access.default[klass] ?? builtin;
}

export class AccessError extends Error {}

const TEAM = /^[a-z0-9_-]{1,64}$/;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function level(where: string, value: unknown): Level {
	if (value === "manage") throw new AccessError(`${where}: "manage" is not supported yet; use none, view or chat`);
	if (typeof value !== "string" || !LEVELS.includes(value as Level)) throw new AccessError(`${where} must be one of ${LEVELS.join(", ")}`);
	return value as Level;
}

function onlyKeys(where: string, value: Record<string, unknown>, allowed: string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) throw new AccessError(`${where}: unknown key "${key}" (allowed: ${allowed.join(", ")})`);
	}
}

function classGrants(where: string, raw: Record<string, unknown>): ClassGrants {
	const result: ClassGrants = {};
	if (raw.agents !== undefined) result.agents = level(`${where}.agents`, raw.agents);
	if (raw.ephemeral !== undefined) result.ephemeral = level(`${where}.ephemeral`, raw.ephemeral);
	return result;
}

function table(where: string, raw: unknown, keyOk: (key: string) => string | undefined): Record<string, Level> {
	if (!isRecord(raw)) throw new AccessError(`${where} must be an object`);
	const result: Record<string, Level> = {};
	for (const [key, value] of Object.entries(raw)) {
		const problem = keyOk(key);
		if (problem) throw new AccessError(`${where}.${key}: ${problem}`);
		result[key.toLowerCase()] = level(`${where}.${key}`, value);
	}
	return result;
}

/**
 * Validates the `access` section. A mistake is an error, never a silent grant: unknown keys, unknown users,
 * unknown level names and malformed ids all reject the whole config. `userIds` are the configured users.
 */
export function parseAccess(raw: unknown, userIds: readonly string[]): AccessConfig {
	if (raw === undefined) return { default: {}, users: {} };
	if (!isRecord(raw)) throw new AccessError("access must be an object");
	onlyKeys("access", raw, ["default", "users", "ephemeral"]);
	let defaults: ClassGrants = {};
	if (raw.default !== undefined) {
		if (!isRecord(raw.default)) throw new AccessError("access.default must be an object");
		onlyKeys("access.default", raw.default, ["agents", "ephemeral"]);
		defaults = classGrants("access.default", raw.default);
	}
	const users: Record<string, UserGrants> = {};
	if (raw.users !== undefined) {
		if (!isRecord(raw.users)) throw new AccessError("access.users must be an object");
		for (const [id, value] of Object.entries(raw.users)) {
			const where = `access.users.${id}`;
			if (!userIds.includes(id)) throw new AccessError(`${where}: no such user (users: ${userIds.join(", ") || "none"})`);
			if (!isRecord(value)) throw new AccessError(`${where} must be an object`);
			onlyKeys(where, value, ["agents", "ephemeral", "teams", "agent"]);
			const grants: UserGrants = classGrants(where, value);
			if (value.teams !== undefined) {
				grants.teams = table(`${where}.teams`, value.teams, (key) => (TEAM.test(key) ? undefined : "team names are lower case letters, digits, _ and -"));
			}
			if (value.agent !== undefined) {
				grants.agent = table(`${where}.agent`, value.agent, (key) => (AGENT_ID.test(key.toLowerCase()) ? undefined : "agents are named by team agent id (a UUID, see team_list_agents)"));
			}
			users[id] = grants;
		}
	}
	return { default: defaults, users, ...(raw.ephemeral !== undefined ? { ephemeral: parseEphemeral(raw.ephemeral) } : {}) };
}

function parseEphemeral(raw: unknown): EphemeralPolicy {
	if (!isRecord(raw)) throw new AccessError("access.ephemeral must be an object");
	onlyKeys("access.ephemeral", raw, ["enabled", "graceSeconds", "retentionHours"]);
	const { enabled = DEFAULT_EPHEMERAL.enabled, graceSeconds = DEFAULT_EPHEMERAL.graceSeconds, retentionHours = DEFAULT_EPHEMERAL.retentionHours } = raw;
	if (typeof enabled !== "boolean") throw new AccessError("access.ephemeral.enabled must be boolean");
	if (typeof graceSeconds !== "number" || !Number.isInteger(graceSeconds) || graceSeconds < 0 || graceSeconds > 3600) {
		throw new AccessError("access.ephemeral.graceSeconds must be an integer from 0 to 3600");
	}
	if (typeof retentionHours !== "number" || !Number.isInteger(retentionHours) || retentionHours < 1 || retentionHours > 720) {
		throw new AccessError("access.ephemeral.retentionHours must be an integer from 1 to 720");
	}
	return { enabled, graceSeconds, retentionHours };
}
