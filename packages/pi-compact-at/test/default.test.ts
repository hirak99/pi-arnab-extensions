import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";

import { configPath, readDefault } from "../src/config.ts";
import { LIMIT_ENTRY, harness } from "./helpers.ts";

const entry = (limit: number | null | string) => ({ type: "custom", customType: LIMIT_ENTRY, data: { limit } });
const started = async (opts: Parameters<typeof harness>[0] = {}) => {
	const h = harness(opts);
	await h.fire("session_start", { reason: "startup" });
	return h;
};

test("the config file is where Pi's agent directory says, and an environment override wins", () => {
	assert.equal(configPath({}, "/home/u"), "/home/u/.pi/agent/pi-compact-at.json");
	assert.equal(configPath({ PI_CODING_AGENT_DIR: "/agent" }, "/home/u"), "/agent/pi-compact-at.json");
	assert.equal(configPath({ PI_COMPACT_AT_CONFIG: "/x/y.json", PI_CODING_AGENT_DIR: "/agent" }, "/home/u"), "/x/y.json");
});

test("the file is read as a number of tokens or text such as 250k; anything else is a problem, not a default", async () => {
	const h = harness();
	const read = (content: unknown) => {
		h.writeConfig(content);
		return readDefault(h.configFile);
	};
	assert.deepEqual(readDefault(h.configFile), { ok: true, limit: null }, "no file: no default");
	assert.deepEqual(read({ defaultLimit: 250_000 }), { ok: true, limit: 250_000 });
	assert.deepEqual(read({ defaultLimit: "250k" }), { ok: true, limit: 250_000 });
	assert.deepEqual(read({ defaultLimit: null }), { ok: true, limit: null });
	assert.deepEqual(read({}), { ok: true, limit: null });
	assert.deepEqual(read({ other: 1, defaultLimit: 300_000 }), { ok: true, limit: 300_000 });
	for (const bad of [{ defaultLimit: 49_000 }, { defaultLimit: "soon" }, { defaultLimit: [250_000] }, { defaultLimit: 1e12 }, "{ not json", "[1]", "null"]) {
		assert.equal(read(bad).ok, false, JSON.stringify(bad));
	}
});

test("a session without its own limit follows the default, and says so", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	await h.settle(249_000);
	assert.equal(h.compactions.length, 0);
	await h.settle(262_000);
	assert.equal(h.compactions.length, 1);
	assert.equal(h.notices.at(-1)?.message, "Compacting: context reached your 250k limit (262k)…");
	const status = h.request("status");
	assert.deepEqual(status.result, { limit: 250_000, source: "default", min: 50_000 });
	assert.match(status.message, /\(the default from pi-compact-at\.json\)/);
});

test("the session's own limit and its off both beat the default, and 'default' goes back to it", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	h.state.tokens = 100_000;
	await h.command("400k");
	assert.deepEqual(h.request("status").result.limit, 400_000);
	await h.settle(300_000);
	assert.equal(h.compactions.length, 0, "its own, higher limit wins");

	await h.command("off");
	assert.match(h.notices.at(-1)!.message, /^Compaction is off for this session \(the default is 250k; \/compact-at default follows it\)\./);
	await h.settle(900_000);
	assert.equal(h.compactions.length, 0, "off means off, whatever the default");
	assert.deepEqual(h.request("status").result, { limit: null, source: "none", min: 50_000 });

	h.state.tokens = 100_000;
	await h.command("default");
	assert.equal(h.notices.at(-1)!.message, "This session now follows the default (a default of 250k).");
	assert.deepEqual(h.request("status").result.source, "default");
	await h.settle(260_000);
	assert.equal(h.compactions.length, 1);
	assert.deepEqual(h.saved.map((e: any) => e.data.limit), [400_000, null, "default"], "each choice is kept in the session");
});

test("a saved choice is restored, with 'default' undoing an earlier limit; a session with nothing saved follows the default", async () => {
	const status = async (entries: unknown[]) => (await started({ entries, config: { defaultLimit: 250_000 } })).request("status").result;
	assert.deepEqual(await status([]), { limit: 250_000, source: "default", min: 50_000 });
	assert.deepEqual(await status([entry(400_000)]), { limit: 400_000, source: "session", min: 50_000 });
	assert.deepEqual(await status([entry(400_000), entry("default")]), { limit: 250_000, source: "default", min: 50_000 });
	assert.deepEqual(await status([entry("default"), entry(null)]), { limit: null, source: "none", min: 50_000 });
	assert.deepEqual(await status([entry("everything")]), { limit: 250_000, source: "default", min: 50_000 }, "an unknown value is ignored");
});

test("editing the file by hand is picked up at the next run end, and announced for the console", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	const changes: unknown[] = [];
	h.onBus("pi-compact-at:changed:v1", (event) => changes.push(event));
	await h.settle(100_000);
	assert.deepEqual(changes, [], "nothing changed, nothing announced");

	h.writeConfig({ defaultLimit: 300_000 });
	await h.settle(280_000);
	assert.equal(h.compactions.length, 0, "the new, higher default applies");
	assert.deepEqual(changes, [{ limit: 300_000, source: "default" }]);

	h.writeConfig({ defaultLimit: "120k" });
	await h.settle(130_000);
	assert.equal(h.compactions.length, 1);
	assert.deepEqual(changes.at(-1), { limit: 120_000, source: "default" });

	h.writeConfig({});
	await h.settle(900_000);
	assert.equal(h.compactions.length, 1, "a removed default means no limit");
	assert.deepEqual(changes.at(-1), { limit: null, source: "none" });
	assert.equal(h.request("status").result.source, "none");
});

test("a status request also sees an edit, so the console is current at the start of a turn", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	h.writeConfig({ defaultLimit: 400_000 });
	assert.equal(h.request("status").result.limit, 400_000);
});

test("a bad edit keeps the last good default, is reported once, and a fix takes over", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	h.writeConfig("{ nope");
	await h.settle(100_000);
	await h.settle(100_000);
	const warnings = h.notices.filter((n) => n.level === "warning");
	assert.equal(warnings.length, 1, "once, not every run");
	assert.match(warnings[0]!.message, /is not valid JSON.*Keeping the last default \(250k\) until it is fixed\./);
	assert.equal(h.request("status").result.limit, 250_000);
	await h.settle(260_000);
	assert.equal(h.compactions.length, 1, "the last good default still applies");

	h.writeConfig({ defaultLimit: 1000 });
	await h.settle(100_000);
	assert.equal(h.notices.filter((n) => n.level === "warning").length, 2, "a different problem is reported");
	assert.match(h.notices.filter((n) => n.level === "warning")[1]!.message, /at least 50k/);

	h.writeConfig({ defaultLimit: 400_000 });
	await h.settle(100_000);
	assert.equal(h.request("status").result.limit, 400_000);
	h.writeConfig({ defaultLimit: 1000 });
	await h.settle(100_000);
	assert.equal(h.notices.filter((n) => n.level === "warning").length, 3, "the same breakage after a fix is reported again");
});

test("a bad file at the start means no default, and says so", async () => {
	const h = await started({ config: "{ nope" });
	assert.equal(h.request("status").result.limit, null);
	assert.match(h.notices.at(-1)!.message, /Keeping no default limit until it is fixed\./);
});

test("/compact-at global sets, shows and removes the default for sessions without their own, keeping other keys", async () => {
	const h = await started({ config: { note: "keep me" } });
	await h.command("global");
	assert.match(h.notices.at(-1)!.message, /^No default limit\. Use \/compact-at global 250k to set one/);

	await h.command("global 250k");
	assert.match(h.notices.at(-1)!.message, /^Default limit set to 250k for sessions without their own\. Running sessions pick it up within a moment \(they compact when their next run ends\)\./);
	assert.deepEqual(h.readConfig(), { note: "keep me", defaultLimit: 250_000 });
	assert.equal(statSync(h.configFile).mode & 0o777, 0o600);
	assert.equal(h.request("status").result.source, "default");
	await h.command("global");
	assert.match(h.notices.at(-1)!.message, /^The default limit is 250k for sessions without their own/);

	await h.command("global off");
	assert.match(h.notices.at(-1)!.message, /^Default limit removed\./);
	assert.deepEqual(h.readConfig(), { note: "keep me" });
	assert.equal(h.request("status").result.limit, null);
	assert.deepEqual(h.saved, [], "the default is not a session choice");
});

test("/compact-at global refuses a bad value and never overwrites a file it cannot read", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	await h.command("global 1k");
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.message, /at least 50k/);
	await h.command("global banana");
	assert.match(h.notices.at(-1)!.message, /not a token count/);
	assert.deepEqual(h.readConfig(), { defaultLimit: 250_000 }, "refused values change nothing");

	h.writeConfig("{ my hand written notes");
	await h.command("global 300k");
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.message, /is not valid JSON; fix or delete it first\./);
	assert.equal(existsSync(`${h.configFile}.${process.pid}.tmp`), false, "no temp file is left behind");
	assert.equal(readFileSync(h.configFile, "utf8"), "{ my hand written notes", "the file is untouched");
	await h.command("global off");
	assert.match(h.notices.at(-1)!.message, /is not valid JSON/);
});

test("setting the default below the current size compacts straight away, like setting a session limit", async () => {
	const h = await started();
	h.state.tokens = 300_000;
	await h.command("global 250k");
	assert.equal(h.compactions.length, 1);
	assert.deepEqual(h.triggers, [{ limit: 250_000, tokens: 300_000 }]);
});

test("the event API understands default and global too, and answers with a message for a person", async () => {
	const h = await started();
	const global = h.request("set", { text: "global 250k" });
	assert.equal(global.ok, true);
	assert.match(global.message, /^Default limit set to 250k/);
	assert.deepEqual(global.result, { limit: 250_000, source: "default", min: 50_000 });
	assert.match(h.request("set", { text: "400k" }).message, /^Will compact when a run ends with the context at 400k or more\./);
	const back = h.request("set", { text: "default" });
	assert.deepEqual(back.result, { limit: 250_000, source: "default", min: 50_000 });
	const refused = h.request("set", { text: "global 1k" });
	assert.equal(refused.ok, false);
	assert.match(refused.error, /at least 50k/);
	assert.equal(h.request("set", { limit: 5 }).ok, false);
	assert.equal(h.request("set", { limit: "250k" }).ok, false, "a number is expected in 'limit'; text goes in 'text'");
});
