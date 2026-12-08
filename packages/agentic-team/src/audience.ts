import { normalizeTeamNames } from "./store.ts";
import type { AgentRegistration } from "./types.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AudienceRequest {
	teams?: readonly string[] | undefined;
	agents?: readonly string[] | undefined;
	all?: boolean | undefined;
}

export interface Audience {
	/** Normalized team names asked for (empty for `all` or when only agents were named). */
	teams: string[];
	/** Agent ids asked for, lower case, without duplicates and without the sender. */
	agentIds: string[];
	/** Names of the explicitly selected agents that exist, as they are when sending. */
	agentNames: string[];
	/** Ids that name no registered agent. */
	unknownAgentIds: string[];
	/** Everyone the request selects, sender excluded, each once; whether they are live is decided by the caller. */
	candidates: AgentRegistration[];
}

/**
 * The agents belonging to any of the given teams (a union, each agent once, in the order given). An empty list is an
 * error rather than "nobody" or "everyone", like in a broadcast; a team nobody belongs to simply matches no one.
 */
export function agentsInTeams<T extends { teams?: string[] | undefined }>(agents: readonly T[], teams: readonly string[]): T[] {
	if (teams.length === 0) throw new Error("teams must contain at least one team; omit it to list every agent");
	const wanted = normalizeTeamNames(teams);
	return agents.filter((agent) => (agent.teams ?? []).some((team) => wanted.includes(team)));
}

/**
 * Works out who a broadcast is for. The audience must be said: `all: true`, `teams`, `agents`, or teams and agents
 * together (their union). Saying nothing is an error, never everyone, so a forgotten or mangled parameter cannot
 * reach the whole team. `all` excludes the others, and an empty list is an error rather than "nobody" or "everyone".
 */
export function resolveAudience(request: AudienceRequest, registered: readonly AgentRegistration[], self: string): Audience {
	const everyone = request.all === true;
	if (everyone && (request.teams !== undefined || request.agents !== undefined)) {
		throw new Error("all: true cannot be combined with teams or agents; name who it is for, or say all: true");
	}
	if (!everyone && request.teams === undefined && request.agents === undefined) {
		throw new Error("Say who this is for: agents (a list of agent ids), teams (a list of team names), or all: true for every active agent");
	}
	if (request.teams !== undefined && request.teams.length === 0) throw new Error("teams must contain at least one team; use all: true for every active agent");
	if (request.agents !== undefined && request.agents.length === 0) throw new Error("agents must contain at least one agent id; use all: true for every active agent");

	const teams = request.teams === undefined ? [] : normalizeTeamNames(request.teams);
	const agentIds: string[] = [];
	for (const id of request.agents ?? []) {
		if (!UUID.test(id)) throw new Error(`agents must be team agent ids (UUIDs); "${String(id).slice(0, 40)}" is not one`);
		const lower = id.toLowerCase();
		if (lower !== self.toLowerCase() && !agentIds.includes(lower)) agentIds.push(lower);
	}

	const byId = new Map(registered.map((agent) => [agent.agent_id.toLowerCase(), agent]));
	const unknownAgentIds = agentIds.filter((id) => !byId.has(id));
	const named = agentIds.map((id) => byId.get(id)).filter((agent): agent is AgentRegistration => agent !== undefined);
	const chosen = new Map<string, AgentRegistration>();
	for (const agent of registered) {
		if (agent.agent_id.toLowerCase() === self.toLowerCase()) continue;
		if (everyone || (agent.teams ?? []).some((team) => teams.includes(team))) chosen.set(agent.agent_id, agent);
	}
	for (const agent of named) chosen.set(agent.agent_id, agent);
	return {
		teams,
		agentIds,
		agentNames: named.map((agent) => agent.name.replace(/\s+/g, " ").trim()),
		unknownAgentIds,
		candidates: [...chosen.values()],
	};
}
