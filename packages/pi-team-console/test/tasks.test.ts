import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskReader, summariseTasks, taskFileCandidates } from "../src/bridge/tasks.ts";

const task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, subject: `task ${id}`, description: "d", status, blocks: [], blockedBy: [], metadata: {}, ...extra });

test("the summary counts open and completed tasks and lists in-progress first, then pending, then the latest completed", () => {
	const s = summariseTasks({ nextId: 9, tasks: [task("1", "completed"), task("2", "pending"), task("3", "in_progress"), task("4", "completed"), task("10", "pending"), task("5", "pending")] });
	assert.deepEqual({ open: s?.open, done: s?.done }, { open: 4, done: 2 });
	assert.deepEqual(s?.items.map((i) => `${i.id}:${i.state}`), ["3:in_progress", "2:pending", "5:pending", "10:pending", "4:completed", "1:completed"]);
});

test("only open blockers are shown, owners and subjects are tidied, and the list is capped with open tasks kept first", () => {
	const s = summariseTasks(
		{ tasks: [task("1", "completed"), task("2", "pending", { blockedBy: ["1", "3", "99"], owner: " agent\n one ", subject: "  fix\n the   tests " }), task("3", "pending"), task("4", "completed", { blockedBy: ["3"] })] },
		3,
	);
	assert.deepEqual(s?.items, [
		{ id: "2", subject: "fix the tests", state: "pending", blockedBy: ["3"], owner: "agent one" },
		{ id: "3", subject: "task 3", state: "pending" },
		{ id: "4", subject: "task 4", state: "completed" },
	]);
	assert.equal(s?.open, 2);
	assert.equal(s?.done, 2, "the cap changes what is listed, never the counts");
});

test("unusable records are skipped and an unusable file gives no summary", () => {
	assert.equal(summariseTasks(null), undefined);
	assert.equal(summariseTasks({ tasks: "no" }), undefined);
	const s = summariseTasks({ tasks: [null, 5, { id: 1, status: "pending" }, { id: "a", status: "weird" }, { id: "b", status: "pending", subject: 12 }] });
	assert.deepEqual(s, { open: 1, done: 0, items: [{ id: "b", subject: "(untitled task)", state: "pending" }] });
});

test("task file locations follow the plugin: workspace session file, the agent-directory one, and the PI_TASKS override", () => {
	const env = {} as NodeJS.ProcessEnv;
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", env, "/home/u"), ["/work/ml/.pi/tasks/tasks-sid.json", "/home/u/.pi/agent/tasks/sessions/--work-ml--/tasks-sid.json"]);
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", { PI_CODING_AGENT_DIR: "/agent" }, "/home/u")[1], "/agent/tasks/sessions/--work-ml--/tasks-sid.json");
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", { PI_TASKS: "off" }, "/home/u"), []);
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", { PI_TASKS: "/shared/list.json" }, "/home/u"), ["/shared/list.json"]);
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", { PI_TASKS: "./tasks.json" }, "/home/u"), ["/work/ml/tasks.json"]);
	assert.deepEqual(taskFileCandidates("/work/ml", "sid", { PI_TASKS: "team" }, "/home/u"), ["/home/u/.pi/tasks/team.json"]);
});

test("the reader re-reads only when the file changed, keeps the last state through a bad write, and reports a vanished file once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pwu-tasks-"));
	try {
		const file = join(dir, "t.json");
		const reader = new TaskReader();
		assert.equal(reader.read([file]), null, "no file yet: nothing on disk");
		assert.equal(reader.read([file]), undefined, "still nothing: no change");
		await writeFile(file, JSON.stringify({ tasks: [task("1", "pending")] }));
		assert.equal(reader.read([file])?.open, 1);
		assert.equal(reader.read([file]), undefined, "unchanged file");
		await writeFile(file, "{ not json");
		await utimes(file, new Date(), new Date(Date.now() + 5000));
		assert.equal(reader.read([file]), undefined, "a half-written or broken file leaves the state alone");
		await writeFile(file, JSON.stringify({ tasks: [task("1", "completed"), task("2", "pending")] }));
		await utimes(file, new Date(), new Date(Date.now() + 10000));
		assert.deepEqual({ ...reader.read([file]), items: 0 }, { open: 1, done: 1, items: 0 });
		await rm(file);
		assert.equal(reader.read([file]), null, "the file went away");
		assert.equal(reader.read([file]), undefined);
		// The first candidate that exists wins.
		await mkdir(join(dir, "a"));
		await writeFile(join(dir, "a", "x.json"), JSON.stringify({ tasks: [task("7", "pending")] }));
		assert.equal(reader.read([join(dir, "missing.json"), join(dir, "a", "x.json")])?.items[0]?.id, "7");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
