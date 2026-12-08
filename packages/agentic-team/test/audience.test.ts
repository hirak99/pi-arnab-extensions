import assert from "node:assert/strict";
import test from "node:test";

import { agentsInTeams, resolveAudience } from "../src/audience.ts";
import { audienceLabel, formatInlineMessage, parseInlineMessageId } from "../src/message-format.ts";
import type { AgentRegistration } from "../src/types.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const agent = (n: number, name: string, teams: string[]): AgentRegistration =>
	({ agent_id: id(n), name, teams, status: "active" }) as unknown as AgentRegistration;
const SELF = id(1);
const registered = [agent(1, "Me", ["dev"]), agent(2, "Ann", ["dev"]), agent(3, "Bo  Lee", ["ml"]), agent(4, "Cy", [])];
const ids = (a: { candidates: AgentRegistration[] }) => a.candidates.map((c) => c.agent_id).sort();

test("the audience must be said: nothing, a contradiction or an empty list is an error, never everyone", () => {
	assert.throws(() => resolveAudience({}, registered, SELF), /Say who this is for/);
	assert.throws(() => resolveAudience({ all: false }, registered, SELF), /Say who this is for/);
	assert.throws(() => resolveAudience({ all: true, teams: ["dev"] }, registered, SELF), /cannot be combined/);
	assert.throws(() => resolveAudience({ all: true, agents: [id(2)] }, registered, SELF), /cannot be combined/);
	assert.throws(() => resolveAudience({ teams: [] }, registered, SELF), /teams must contain/);
	assert.throws(() => resolveAudience({ agents: [] }, registered, SELF), /agents must contain/);
	assert.throws(() => resolveAudience({ agents: ["Ann"] }, registered, SELF), /must be team agent ids/);
});

test("all selects everyone but the sender, including unassigned agents", () => {
	const audience = resolveAudience({ all: true }, registered, SELF);
	assert.deepEqual(ids(audience), [id(2), id(3), id(4)]);
	assert.deepEqual([audience.teams, audience.agentNames], [[], []]);
});

test("teams and agents are a union without repeats; the sender, unknown ids and the case of ids are handled", () => {
	const audience = resolveAudience({ teams: ["ml"], agents: [id(2), id(2).toUpperCase(), SELF, id(9), id(3)] }, registered, SELF);
	assert.deepEqual(ids(audience), [id(2), id(3)]);
	assert.deepEqual(audience.agentIds, [id(2), id(9), id(3)]);
	assert.deepEqual(audience.unknownAgentIds, [id(9)]);
	assert.deepEqual(audience.agentNames, ["Ann", "Bo Lee"], "names have their whitespace tidied, in the order given");
	assert.deepEqual(audience.teams, ["ml"]);
});

test("naming only yourself reaches nobody rather than falling back to anyone else", () => {
	assert.deepEqual(resolveAudience({ agents: [SELF] }, registered, SELF).candidates, []);
});

test("the header names the teams, then the agents, or all agents", () => {
	assert.equal(audienceLabel({ teams: ["ml"], agents: ["Ann"] }), "ml, Ann");
	assert.equal(audienceLabel({ teams: [], agents: ["Ann", "Bo Lee"] }), "Ann, Bo Lee");
	assert.equal(audienceLabel({ teams: [], agents: [] }), "all agents");
	const text = formatInlineMessage("Me", id(1), id(7), "hi", null, { teams: [], agents: ["Ann", "Bo Lee"] });
	assert.match(text, /^Team broadcast from Me \(.+\) to Ann, Bo Lee, message /);
	assert.equal(parseInlineMessageId(text), id(7), "the delivery header still parses with named agents");
});

test("agentsInTeams lists the members of any given team once, and rejects an empty list", () => {
	const names = (teams: string[]) => agentsInTeams(registered, teams).map((a) => a.name);
	assert.deepEqual(names(["dev"]), ["Me", "Ann"]);
	assert.deepEqual(names(["ml", "dev"]), ["Me", "Ann", "Bo  Lee"], "registry order, each once");
	assert.deepEqual(names(["nothing"]), []);
	assert.throws(() => names([]), /teams must contain at least one team/);
	assert.throws(() => names(["Bad Team"]), /team names must match/);
});
