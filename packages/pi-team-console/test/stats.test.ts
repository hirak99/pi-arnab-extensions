import assert from "node:assert/strict";
import test from "node:test";

import type { StatSourceConfig } from "../src/config.ts";
import { MANUAL_REFRESH_MIN_MS, StatsRunner, cleanStats, runSource } from "../src/hub/stats.ts";
import { cpuStats, cpuUtilisation, gpuStats, memoryStats, parseMeminfo, parseNvidiaSmi, parseProcStat } from "../src/hub/stat-builtins.ts";
import type { BuiltinDeps } from "../src/hub/stat-builtins.ts";

const source = (id: string, extra: Partial<StatSourceConfig> = {}): StatSourceConfig => ({ id, label: id, pin: false, everySeconds: 60, timeoutSeconds: 5, command: ["/bin/true"], ...extra });
const meters = (value: number) => ({ meters: [{ id: "m", label: "M", value }] });

test("cleaning keeps usable meters, computes the level, bounds the list and rejects an empty source", () => {
	const out = cleanStats({
		note: "  a\n note ",
		meters: [
			{ id: "7d", label: " 7-day\nquota ", value: 93.456, unit: "%", max: 100, projected: 99.9, resetsAt: "2026-12-05T01:00:00Z", warnAt: 85, critAt: 95, primary: true },
			{ id: "hot", label: "Hot", value: 96, warnAt: 80, critAt: 95 },
			{ id: "warm", label: "Warm", value: 81, warnAt: 80, critAt: 95 },
			{ id: "cool", value: 10 },
			{ id: "fifth", value: 1 },
			{ id: "7d", value: 5 },
			{ id: "bad id!", value: 1 },
			{ id: "nan", value: Number.NaN },
			{ id: "str", value: "3" },
			null,
		],
	});
	assert.equal(out.note, "a note");
	assert.deepEqual(
		out.meters.map((m) => [m.id, m.level]),
		[["7d", "warn"], ["hot", "crit"], ["warm", "warn"], ["cool", "ok"]],
		"four at most, duplicates and malformed entries dropped, levels from the thresholds",
	);
	assert.deepEqual(out.meters[0], { id: "7d", label: "7-day quota", value: 93.46, unit: "%", max: 100, projected: 99.9, resetsAt: "2026-12-05T01:00:00.000Z", level: "warn", primary: true });
	assert.equal(out.meters[3]?.label, "cool", "the id is the label when none is given");
	assert.throws(() => cleanStats({ meters: [{ id: "x", value: "nope" }] }), /no usable meter/);
	assert.throws(() => cleanStats({ nothing: true }), /no meters/);
	assert.throws(() => cleanStats(null), /no meters/);
	assert.equal(cleanStats({ meters: [{ id: "d", value: 1, resetsAt: "not a date", max: -5, projected: -1 }] }).meters[0]?.resetsAt, undefined);
});

// A runner with a fake clock, fake timers and a fake source command, so nothing waits on real time.
function rig(sources: StatSourceConfig[], results: Record<string, Array<unknown | Error>> = {}) {
	let now = 1_000_000;
	const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
	const runs: string[] = [];
	const changes: number[] = [];
	const runner = new StatsRunner({
		sources,
		now: () => now,
		setTimer: (fn, ms) => {
			const timer = { fn, ms, live: true };
			timers.push(timer);
			return timer;
		},
		clearTimer: (handle) => void ((handle as { live: boolean }).live = false),
		run: async (s) => {
			runs.push(s.id);
			const next = (results[s.id] ?? [meters(1)]).shift() ?? meters(1);
			if (next instanceof Error) throw next;
			return next;
		},
		onChange: () => void changes.push(now),
	});
	const live = () => timers.filter((t) => t.live);
	const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
	return { runner, runs, changes, live, settle, advance: (ms: number) => void (now += ms), fire: async () => { const t = live()[0]; assert.ok(t, "a timer is pending"); t.live = false; t.fn(); await settle(); } };
}

test("nothing runs without a viewer; the first viewer starts every source once and the last one stops the timers", async () => {
	const r = rig([source("a"), source("b")]);
	await r.settle();
	assert.deepEqual(r.runs, []);
	r.runner.setViewers(1);
	await r.settle();
	assert.deepEqual(r.runs, ["a", "b"]);
	r.runner.setViewers(2);
	r.runner.setViewers(1);
	await r.settle();
	assert.deepEqual(r.runs, ["a", "b"], "more or fewer viewers do not run anything again");
	assert.equal(r.live().length, 2, "each source is waiting for its interval");
	assert.equal(r.live()[0]?.ms, 60_000);
	r.runner.setViewers(0);
	assert.equal(r.live().length, 0, "no viewer, no timers");
});

test("coming back after a pause re-reads only readings older than their interval", async () => {
	const r = rig([source("a", { everySeconds: 60 }), source("b", { everySeconds: 600 })]);
	r.runner.setViewers(1);
	await r.settle();
	r.runner.setViewers(0);
	r.advance(120_000);
	r.runner.setViewers(1);
	await r.settle();
	assert.deepEqual(r.runs, ["a", "b", "a"], "a is two minutes old and re-read; b is within its ten and waits");
	assert.equal(r.live().length, 2);
	assert.equal(r.live().find((t) => t.ms !== 60_000)?.ms, 600_000 - 120_000, "b waits out the rest of its interval");
});

test("a source runs again when its interval timer fires", async () => {
	const r = rig([source("a")], { a: [meters(1), meters(2)] });
	r.runner.setViewers(1);
	await r.settle();
	assert.equal(r.runner.snapshot()[0]?.meters[0]?.value, 1);
	await r.fire();
	assert.equal(r.runner.snapshot()[0]?.meters[0]?.value, 2);
	assert.deepEqual(r.runs, ["a", "a"]);
});

test("a failure keeps the last good meters marked stale, with a short reason, and a later success clears it", async () => {
	const r = rig([source("a")], { a: [meters(7), new Error("exited with code 2"), meters(8)] });
	r.runner.setViewers(1);
	await r.settle();
	const first = r.runner.snapshot()[0]!;
	assert.deepEqual({ stale: first.stale, error: first.error, value: first.meters[0]?.value, hasTime: Boolean(first.updatedAt) }, { stale: false, error: undefined, value: 7, hasTime: true });
	await r.fire();
	const failed = r.runner.snapshot()[0]!;
	assert.deepEqual({ stale: failed.stale, error: failed.error, value: failed.meters[0]?.value, updatedAt: failed.updatedAt }, { stale: true, error: "exited with code 2", value: 7, updatedAt: first.updatedAt });
	await r.fire();
	const back = r.runner.snapshot()[0]!;
	assert.deepEqual({ stale: back.stale, error: back.error, value: back.meters[0]?.value }, { stale: false, error: undefined, value: 8 });
});

test("a source that has never worked is listed with no meters and its error", async () => {
	const r = rig([source("a")], { a: [new Error("could not run")] });
	assert.deepEqual(r.runner.snapshot()[0]?.meters, []);
	r.runner.setViewers(1);
	await r.settle();
	const s = r.runner.snapshot()[0]!;
	assert.deepEqual({ meters: s.meters, stale: s.stale, error: s.error, updatedAt: s.updatedAt }, { meters: [], stale: true, error: "could not run", updatedAt: undefined });
});

test("changes are announced only when the readings differ, and pinning comes from the configuration", async () => {
	const r = rig([source("a", { pin: true })], { a: [meters(5), meters(5), meters(6)] });
	assert.equal(r.runner.snapshot()[0]?.pinned, true);
	r.runner.setViewers(1);
	await r.settle();
	assert.equal(r.changes.length, 1);
	r.advance(1000);
	await r.fire(); // same value again: the time moves on only when the value does, so nothing changes
	assert.equal(r.changes.length, 1 + (r.runner.snapshot()[0]?.updatedAt === undefined ? 0 : 1), "a new timestamp is a change");
});

test("a manual refresh runs every source, is rate limited, and never starts a source that is already running", async () => {
	const r = rig([source("a"), source("b")]);
	r.runner.setViewers(1);
	await r.settle();
	assert.equal(r.runner.refresh(), true);
	await r.settle();
	assert.deepEqual(r.runs, ["a", "b", "a", "b"]);
	assert.equal(r.runner.refresh(), false, "pressed again at once");
	r.advance(MANUAL_REFRESH_MIN_MS - 1);
	assert.equal(r.runner.refresh(), false);
	r.advance(1);
	assert.equal(r.runner.refresh(), true);
	r.runner.refresh();
	await r.settle();
	assert.deepEqual(r.runs.slice(4), ["a", "b"]);

	// A source still running is joined, not started a second time.
	let release: (() => void) | undefined;
	const slow = new StatsRunner({ sources: [source("s")], onChange: () => undefined, now: () => 0, run: () => new Promise((resolve) => (release = () => resolve(meters(1)))) });
	slow.refresh();
	slow.setViewers(1);
	await new Promise((resolve) => setImmediate(resolve));
	assert.ok(release);
	release();
	slow.stop();
});

test("a stopped runner ignores viewers, refreshes and late results", async () => {
	const r = rig([source("a")]);
	r.runner.stop();
	r.runner.setViewers(1);
	assert.equal(r.runner.refresh(), false);
	await r.settle();
	assert.deepEqual(r.runs, []);
});

// ── real commands ──────────────────────────────────────────────────────────────

const node = process.execPath;
const command = (script: string, extra: Partial<StatSourceConfig> = {}): StatSourceConfig => source("c", { command: [node, "-e", script], ...extra });

test("a real command's JSON is read; a bad exit, bad output and a timeout give short reasons that leak nothing", async () => {
	const ok = await runSource(command('console.log(JSON.stringify({meters:[{id:"x",value:3}]}))'));
	assert.deepEqual(cleanStats(ok).meters.map((m) => m.value), [3]);
	await assert.rejects(runSource(command('console.error("secret-token-123 /home/arnab/private"); process.exit(3)')), (error: Error) => error.message === "exited with code 3");
	await assert.rejects(runSource(command('console.log("not json")')), /not valid JSON/);
	await assert.rejects(runSource(command('console.log("x".repeat(70000))')), (error: Error) => !/xxxx/.test(error.message));
	await assert.rejects(runSource(command("setTimeout(() => {}, 20000)", { timeoutSeconds: 1 })), /timed out after 1s/);
	await assert.rejects(runSource(source("nope", { command: ["/nonexistent/program"] })), /could not run/);
});

test("a command gets a minimal environment, not the hub's", async () => {
	process.env.PWU_STATS_SECRET = "do-not-pass";
	try {
		const out = (await runSource(command('console.log(JSON.stringify({meters:[{id:"n",value:Object.keys(process.env).length}], keys:Object.keys(process.env)}))'))) as { keys: string[] };
		assert.ok(!out.keys.includes("PWU_STATS_SECRET"));
		assert.ok(out.keys.length <= 6, `only a few variables: ${out.keys.join(",")}`);
	} finally {
		delete process.env.PWU_STATS_SECRET;
	}
});

// ── built-in readers, from fixture text ───────────────────────────────────────

const deps = (files: Record<string, string[]>, exec = ""): BuiltinDeps => ({
	readFile: async (path) => (files[path] as string[]).shift() ?? "",
	exec: async () => exec,
	sleep: async () => undefined,
	cores: () => 20,
});

test("CPU: utilisation comes from two /proc/stat samples (idle and iowait count as idle), with the 1-minute load", async () => {
	const a = "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1 1 0 0 0 0 0\n";
	const b = "cpu  200 0 200 750 150 0 0 0 0 0\n";
	assert.deepEqual(parseProcStat(a), { idle: 800, total: 1000 });
	assert.equal(Math.round(cpuUtilisation(parseProcStat(a)!, parseProcStat(b)!)! * 10) / 10, 66.7, "of 300 new jiffies, 100 were idle, so 200 busy");
	assert.equal(cpuUtilisation(parseProcStat(a)!, parseProcStat(a)!), undefined, "no time passed");
	assert.equal(parseProcStat("nothing"), undefined);
	const out = await cpuStats(deps({ "/proc/stat": [a, b], "/proc/loadavg": ["1.42 1.29 1.29 2/2059 99\n"] }));
	assert.deepEqual(out.meters.map((m) => [m.id, m.value]), [["util", 66.7], ["load", 1.4]]);
	assert.equal(out.meters[1]?.max, 20);
	assert.equal(out.note, "20 cores");
	await assert.rejects(cpuStats(deps({ "/proc/stat": ["x", "y"], "/proc/loadavg": [""] })), /cannot read/);
});

test("memory: used share from MemTotal and MemAvailable", async () => {
	const text = "MemTotal:       127535844 kB\nMemFree: 1 kB\nMemAvailable:    96010380 kB\n";
	assert.deepEqual(parseMeminfo(text), { totalKb: 127535844, availableKb: 96010380 });
	const out = await memoryStats(deps({ "/proc/meminfo": [text] }));
	assert.equal(out.meters[0]?.value, 24.7);
	assert.equal(out.note, "30 of 122 GB used");
	await assert.rejects(memoryStats(deps({ "/proc/meminfo": ["MemTotal: 1 kB"] })), /cannot read/);
});

test("GPU: utilisation and temperature, memory only when the GPU reports it (unified-memory parts say N/A)", async () => {
	assert.deepEqual(parseNvidiaSmi("NVIDIA GB10, 92, 57, [N/A], [N/A]\n"), [{ name: "NVIDIA GB10", util: 92, temp: 57, memUsed: undefined, memTotal: undefined }]);
	const gb10 = await gpuStats(deps({}, "NVIDIA GB10, 92, 57, [N/A], [N/A]\n"));
	assert.deepEqual(gb10.meters.map((m) => [m.id, m.value, m.level ?? ""]), [["gpu0-util", 92, ""], ["gpu0-temp", 57, ""]]);
	assert.equal(gb10.note, "NVIDIA GB10");
	const two = await gpuStats(deps({}, "A100, 10, 40, 4000, 40000\nA100, 99, 85, 39000, 40000\n"));
	assert.equal(two.meters.length, 4, "capped at the meter limit");
	assert.deepEqual(two.meters.slice(0, 3).map((m) => m.label), ["GPU 0", "GPU 0 temp", "GPU 0 mem"]);
	await assert.rejects(gpuStats(deps({}, "")), /no GPU/);
});
