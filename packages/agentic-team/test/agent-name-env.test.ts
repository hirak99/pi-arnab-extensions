import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import teamExtension from "../src/index.ts";

const SESSION = "agent-name-env";
const NAME = "PI_TEAM_AGENT";

/** What a command the agent runs sees: Pi, background jobs and watches all start children from process.env. */
const childSees = (): string => execFileSync("/bin/bash", ["-c", `printf %s "\${${NAME}-<unset>}"`], { env: process.env }).toString();

function createHarness(root: string, entries: unknown[]) {
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => unknown>();
	const tools = new Map<string, { execute: (id: string, params: any, signal: unknown, update: unknown, ctx: ExtensionContext) => Promise<unknown> }>();
	const ctx = {
		cwd: root,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getSessionId: () => SESSION, getBranch: () => entries },
	} as unknown as ExtensionContext;
	const pi = {
		registerMessageRenderer() {},
		registerCommand() {},
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		on(event: string, handler: (event: any, ctx: ExtensionContext) => unknown) {
			handlers.set(event, handler);
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;
	teamExtension(pi);
	return {
		async start(reason: string): Promise<void> {
			await handlers.get("session_start")?.({ reason }, ctx);
		},
		async shutdown(reason: string): Promise<void> {
			await handlers.get("session_shutdown")?.({ reason }, ctx);
		},
		tool: (name: string, params: unknown) => tools.get(name)!.execute("call", params, undefined, undefined, ctx),
	};
}

test("a command the agent runs sees its exact registered name, through register, rename, reload, resume and a new session", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-team-name-env-"));
	const previousRoot = process.env.PI_TEAM_DIR;
	const previousName = process.env[NAME];
	process.env.PI_TEAM_DIR = root;
	const open: Array<ReturnType<typeof createHarness>> = [];
	t.after(async () => {
		for (const harness of open) await harness.shutdown("quit").catch(() => undefined);
		Reflect.deleteProperty(globalThis, Symbol.for("pi-agentic-team.reload-bridge"));
		Reflect.deleteProperty(globalThis, Symbol.for("pi-agentic-team.name-owner"));
		if (previousRoot === undefined) delete process.env.PI_TEAM_DIR;
		else process.env.PI_TEAM_DIR = previousRoot;
		if (previousName === undefined) delete process.env[NAME];
		else process.env[NAME] = previousName;
		await rm(root, { recursive: true, force: true });
	});

	// Not registered yet: unset, even if something left a value in the environment.
	process.env[NAME] = "left over";
	const entries: unknown[] = [];
	const first = createHarness(root, entries);
	open.push(first);
	await first.start("startup");
	assert.equal(childSees(), "<unset>", "unregistered");

	await first.tool("team_register", { duties: "Testing", name: "Dev Agent 2", teams: ["dev"] });
	assert.equal(childSees(), "Dev Agent 2", "exact name, spaces and capitals kept");

	await first.tool("team_update", { duties: "Other duties only" });
	assert.equal(childSees(), "Dev Agent 2", "an update of something else keeps it");
	await first.tool("team_update", { name: "  Dev Agent Two  " });
	assert.equal(childSees(), "Dev Agent Two", "a rename is followed, trimmed as it is registered");

	// /reload: gone while the extension is down, back as soon as it restarts, with no re-registration.
	await first.shutdown("reload");
	assert.equal(childSees(), "<unset>", "between shutdown and restart");
	const reloaded = createHarness(root, entries);
	open.push(reloaded);
	await reloaded.start("reload");
	assert.equal(childSees(), "Dev Agent Two", "after reload");

	// The first /reload after upgrading hands over what the OLD extension wrote, which has no name.
	await reloaded.shutdown("reload");
	const bridgeKey = Symbol.for("pi-agentic-team.reload-bridge");
	const handoff = { ...(Reflect.get(globalThis, bridgeKey) as Record<string, unknown>) };
	delete handoff.name;
	Reflect.set(globalThis, bridgeKey, handoff);
	const upgraded = createHarness(root, entries);
	open.push(upgraded);
	await upgraded.start("reload");
	assert.equal(childSees(), "Dev Agent Two", "after a reload from a version that did not hand over the name");

	// Quit and resume the same session later: the saved registration brings the name back.
	await upgraded.shutdown("quit");
	assert.equal(childSees(), "<unset>", "after quit");
	const resumed = createHarness(root, entries);
	open.push(resumed);
	await resumed.start("resume");
	assert.equal(childSees(), "Dev Agent Two", "after resume");

	// A new session in the same process has no registration and must not inherit the old name.
	await resumed.shutdown("new");
	const fresh = createHarness(root, []);
	open.push(fresh);
	await fresh.start("new");
	assert.equal(childSees(), "<unset>", "new session");
});

/** Cleans up the environment around a test that registers. */
async function withRegisteredAgent(t: import("node:test").TestContext, run: (first: ReturnType<typeof createHarness>, open: Array<ReturnType<typeof createHarness>>, agentId: string, root: string) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), "pi-team-name-env-"));
	const previousRoot = process.env.PI_TEAM_DIR;
	const previousName = process.env[NAME];
	process.env.PI_TEAM_DIR = root;
	delete process.env[NAME];
	const open: Array<ReturnType<typeof createHarness>> = [];
	t.after(async () => {
		for (const harness of open) await harness.shutdown("quit").catch(() => undefined);
		Reflect.deleteProperty(globalThis, Symbol.for("pi-agentic-team.reload-bridge"));
		Reflect.deleteProperty(globalThis, Symbol.for("pi-agentic-team.name-owner"));
		if (previousRoot === undefined) delete process.env.PI_TEAM_DIR;
		else process.env.PI_TEAM_DIR = previousRoot;
		if (previousName === undefined) delete process.env[NAME];
		else process.env[NAME] = previousName;
		await rm(root, { recursive: true, force: true });
	});
	const first = createHarness(root, []);
	open.push(first);
	await first.start("startup");
	const registered = (await first.tool("team_register", { duties: "Testing", name: "Dev Agent 2" })) as { details: { agent_id: string } };
	assert.equal(childSees(), "Dev Agent 2");
	await run(first, open, registered.details.agent_id, root);
}

test("a subagent session in the same process starting and stopping does not clear the agent's name", async (t) => {
	await withRegisteredAgent(t, async (_first, open, _id, root) => {
		// Pi runs a subagent in-process with its own copy of the extension; it has no registration.
		const subagent = createHarness(root, []);
		open.push(subagent);
		await subagent.start("startup");
		assert.equal(childSees(), "Dev Agent 2", "while the subagent runs");
		await subagent.shutdown("quit");
		assert.equal(childSees(), "Dev Agent 2", "after the subagent has finished");
	});
});

test("deleting its own registration removes the name", async (t) => {
	await withRegisteredAgent(t, async (first, _open, agentId) => {
		await first.tool("team_delete_member", { agent_id: agentId, confirm: true });
		assert.equal(childSees(), "<unset>");
	});
});
