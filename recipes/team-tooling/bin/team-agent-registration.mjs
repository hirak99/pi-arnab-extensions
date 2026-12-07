#!/usr/bin/env -S node --experimental-strip-types --no-warnings

// Print the name, duties and teams of the newest registration for a Pi session.
// Used by `team-agent clone` to carry the source agent's duties to its clone.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRegistrations } from "./team-agent-status.mjs";

/**
 * @param {{session_id: string, cwd: string, last_seen_at: string, name?: string, duties?: string, teams?: string[]}[]} registrations
 * @param {string} sessionId
 * @param {string} cwd
 */
export function newestRegistration(registrations, sessionId, cwd) {
	const matches = registrations
		.filter((registration) => registration.session_id === sessionId && resolve(registration.cwd) === resolve(cwd))
		.sort((left, right) => Date.parse(right.last_seen_at) - Date.parse(left.last_seen_at));
	return matches[0];
}

async function main() {
	const [sessionId, cwd] = process.argv.slice(2);
	if (!sessionId || !cwd || process.argv.length !== 4) {
		console.error("Usage: team-agent-registration.mjs <session-id> <cwd>");
		process.exit(2);
	}
	const registration = newestRegistration(await loadRegistrations(), sessionId, cwd);
	if (!registration) {
		console.error("no matching team registration exists");
		process.exit(1);
	}
	console.log(
		JSON.stringify({
			name: registration.name,
			duties: registration.duties,
			teams: registration.teams ?? [],
		}),
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
