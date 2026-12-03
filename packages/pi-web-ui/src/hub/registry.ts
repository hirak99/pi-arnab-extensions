import { homedir } from "node:os";
import { join } from "node:path";

import { TeamStore } from "pi-agentic-team/src/store.ts";

/** What the web UI needs from a team registration; matched to chats by Pi session id. */
export interface RegistryAgent {
	sessionId: string;
	registryId: string;
	name: string;
	teams: string[];
	cwd: string;
	/** `active` registrations belong to a running Pi; `inactive` ones exited. */
	status: "active" | "inactive";
}

export type RegistrySource = () => Promise<RegistryAgent[]>;

export function defaultTeamDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_TEAM_DIR?.trim() || join(homedir(), ".pi", "agentic-team");
}

/** Reads registrations straight from the team store; never writes to it. */
export function teamRegistrySource(root: string = defaultTeamDir()): RegistrySource {
	const store = new TeamStore(root);
	return async () => {
		const agents = await store.listAgents(true);
		return agents
			.filter((agent) => agent.status === "active" || agent.status === "inactive")
			.map((agent) => ({
				sessionId: agent.session_id,
				registryId: agent.agent_id,
				name: agent.name,
				teams: agent.teams ?? [],
				cwd: agent.cwd,
				status: agent.status as "active" | "inactive",
			}));
	};
}
