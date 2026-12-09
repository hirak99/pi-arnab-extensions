import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import teamExtension from "../src/index.ts";
import { TeamStore } from "../src/store.ts";

test("team mutation and identity tools return focused payloads", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-team-tool-results-"));
	const previousRoot = process.env.PI_TEAM_DIR;
	process.env.PI_TEAM_DIR = root;
	const tools = new Map<string, any>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
	const pi = {
		registerMessageRenderer() {},
		registerCommand() {},
		registerTool(spec: any) { tools.set(spec.name, spec); },
		appendEntry() {},
		sendMessage() {},
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: root,
		hasUI: false,
		model: { provider: "test-provider", id: "initial" },
		sessionManager: {
			getSessionId: () => "tool-results-test",
			getBranch: () => [],
		},
	} as unknown as ExtensionContext;
	teamExtension(pi);
	t.after(async () => {
		await handlers.get("session_shutdown")?.({}, ctx);
		if (previousRoot === undefined) delete process.env.PI_TEAM_DIR;
		else process.env.PI_TEAM_DIR = previousRoot;
		await rm(root, { recursive: true, force: true });
	});

	const registered = await tools.get("team_register").execute("register", {
		duties: "Test focused tool results",
		name: "Self",
		teams: ["test"],
	}, undefined, undefined, ctx);
	assert.deepEqual(registered.details, { agent_id: registered.details.agent_id });
	assert.equal(typeof registered.details.agent_id, "string");

	const store = new TeamStore(root);
	const beforeUpdate = await store.getAgent(registered.details.agent_id);
	const updated = await tools.get("team_update").execute("update", {
		teams: ["extensions", "test", "extensions"],
	});
	assert.deepEqual(updated.content, [{ type: "text", text: "Team registration updated." }]);
	assert.deepEqual(updated.details, { updated: true });
	const afterUpdate = await store.getAgent(registered.details.agent_id);
	assert.deepEqual(afterUpdate.teams, ["extensions", "test"]);
	assert.equal(afterUpdate.name, beforeUpdate.name);
	assert.equal(afterUpdate.duties, beforeUpdate.duties);
	assert.equal(afterUpdate.instance_id, beforeUpdate.instance_id);
	assert.equal(afterUpdate.responsibilities_revision, beforeUpdate.responsibilities_revision);
	await assert.rejects(() => tools.get("team_update").execute("empty-update", {}), /at least one/);
	const updatedDuties = await tools.get("team_update").execute("update-duties", {
		duties: "Updated focused tool results",
	});
	assert.deepEqual(updatedDuties.content, [{ type: "text", text: "Team registration updated." }]);
	assert.equal((await store.getAgent(registered.details.agent_id)).responsibilities_revision,
		beforeUpdate.responsibilities_revision + 1);

	const other = await store.register({
		duties: "Other test agent",
		name: "Other",
		sessionId: "other-session",
		cwd: root,
		pid: process.pid,
		transport: { type: "none" },
	});
	const self = await tools.get("team_get_self").execute("self", {});
	assert.deepEqual(Object.keys(self.details).sort(), [
		"agent_id",
		"duties",
		"effective_status",
		"instance_id",
		"is_self",
		"live",
		"name",
		"responsibilities_revision",
		"status",
		"teams",
	].sort());
	assert.equal(self.details.agent_id, registered.details.agent_id);
	assert.deepEqual(self.details.teams, ["extensions", "test"]);
	assert.equal(self.details.duties, "Updated focused tool results");
	assert.equal(self.details.session_id, undefined);
	assert.equal(self.details.cwd, undefined);
	assert.equal(self.details.pid, undefined);
	assert.equal(self.details.transport, undefined);

	const listed = await tools.get("team_list_agents").execute("list", {});
	assert.equal(listed.details.team_root, undefined);
	assert.equal(listed.details.self_agent_id, undefined);
	assert.equal(listed.details.agents.length, 2);
	for (const agent of listed.details.agents) {
		assert.deepEqual(Object.keys(agent).sort(), [
			"agent_id",
			"duties",
			"effective_status",
			"is_self",
			"live",
			...(agent.is_self ? ["model"] : []),
			"name",
			"status",
			"teams",
		].sort());
		assert.equal(agent.session_id, undefined);
		assert.equal(agent.cwd, undefined);
		assert.equal(agent.pid, undefined);
		assert.equal(agent.transport, undefined);
	}

	const ownEntry = listed.details.agents.find((agent: { is_self: boolean }) => agent.is_self);
	assert.equal(ownEntry.model, "test-provider/initial");
	const modelSelect = handlers.get("model_select");
	assert.ok(modelSelect);
	await modelSelect({ model: { provider: "other-provider", id: "selected" } }, ctx);
	const byTeam = await tools.get("team_list_agents").execute("list-by-team", { teams: ["test"] });
	assert.equal(byTeam.details.agents.length, 1);
	assert.equal(byTeam.details.agents[0].model, "other-provider/selected");

	await store.updateModel(other.agent_id, other.instance_id, "test-provider/previous");
	await store.deactivate(other.agent_id, other.instance_id);
	const inactive = await tools.get("team_list_agents").execute("list-inactive", { include_inactive: true });
	const inactiveEntry = inactive.details.agents.find((agent: { agent_id: string }) => agent.agent_id === other.agent_id);
	assert.equal(inactiveEntry.live, false);
	assert.equal(Object.hasOwn(inactiveEntry, "model"), false);

	const deleted = await tools.get("team_delete_member").execute("delete", {
		agent_id: other.agent_id,
		confirm: true,
	});
	assert.deepEqual(deleted.content, [{ type: "text", text: "Team member deleted. Inbox preserved." }]);
	assert.deepEqual(deleted.details, { deleted: true, inbox_preserved: true });
});
