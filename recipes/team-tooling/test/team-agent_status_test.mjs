import test from "node:test";
import assert from "node:assert/strict";

import { assessSession, evaluateRegistration } from "../bin/team-agent-status.mjs";

const SESSION = "00000000-0000-4000-8000-000000000101";
const CWD = "/work/agent";
const LAST_SEEN = "2026-11-24T06:00:00.000Z";
const PROCESS_START = Date.parse(LAST_SEEN) - 1000;

function registration(overrides = {}) {
	return {
		agent_id: "00000000-0000-4000-8000-000000000001",
		instance_id: "00000000-0000-4000-8000-000000000011",
		session_id: SESSION,
		cwd: CWD,
		pid: 100,
		status: "active",
		last_seen_at: LAST_SEEN,
		transport: { type: "tmux", pane: "%1", socket: "/tmp/fake-tmux.sock" },
		...overrides,
	};
}

function processInfo(overrides = {}) {
	return {
		pid: 100,
		ppid: 50,
		comm: "pi",
		cwd: CWD,
		startTimeMs: PROCESS_START,
		...overrides,
	};
}

function depsFor({ processes, panes = new Map() } = {}) {
	processes ??= new Map([[100, processInfo()]]);
	return {
		pidExists(pid) {
			return processes.has(pid);
		},
		readProcess(pid) {
			const value = processes.get(pid);
			if (!value) throw new Error(`no process ${pid}`);
			return value;
		},
		tmuxPane(transport) {
			const value = panes.get(transport.pane);
			if (!value) throw new Error("pane not found");
			return value;
		},
	};
}

function liveDeps() {
	return depsFor({ panes: new Map([["%1", { paneId: "%1", pid: 50, dead: false }]]) });
}

test("active registration with matching process and pane is running", () => {
	assert.equal(evaluateRegistration(registration(), liveDeps()).state, "running");
});

test("cleanly inactive registration with absent PID is stopped", () => {
	const deps = depsFor({ processes: new Map() });
	const result = evaluateRegistration(registration({ status: "inactive", transport: { type: "none" } }), deps);
	assert.equal(result.state, "stopped");
});

test("stale active registration with absent PID is stopped", () => {
	const deps = depsFor({ processes: new Map() });
	assert.equal(evaluateRegistration(registration(), deps).state, "stopped");
});

test("inactive registration with a live matching PID is unknown", () => {
	const result = evaluateRegistration(
		registration({ status: "inactive", transport: { type: "none" } }),
		liveDeps(),
	);
	assert.equal(result.state, "unknown");
});

test("PID with a different working directory is unknown", () => {
	const deps = liveDeps();
	deps.readProcess = (pid) => processInfo({ pid, cwd: "/work/other" });
	assert.equal(evaluateRegistration(registration(), deps).state, "unknown");
});

test("PID newer than registration is treated as possible reuse", () => {
	const deps = liveDeps();
	deps.readProcess = (pid) => processInfo({ pid, startTimeMs: Date.parse(LAST_SEEN) + 60_000 });
	const result = evaluateRegistration(registration(), deps);
	assert.equal(result.state, "unknown");
	assert.match(result.reason, /PID reuse/);
});

test("live PID with missing pane is unknown rather than safe to duplicate", () => {
	const result = evaluateRegistration(registration(), depsFor());
	assert.equal(result.state, "unknown");
});

test("PID outside the registered pane is unknown", () => {
	const deps = liveDeps();
	deps.readProcess = (pid) => processInfo({ pid, ppid: 1 });
	assert.equal(evaluateRegistration(registration(), deps).state, "unknown");
});

test("active registration without tmux transport uses process liveness", () => {
	const result = evaluateRegistration(registration({ transport: { type: "none" } }), liveDeps());
	assert.equal(result.state, "running");
});

test("missing registration is unknown and blocks automatic launch", () => {
	assert.equal(assessSession([], SESSION, CWD, liveDeps()).state, "unknown");
});

test("registration for another session does not count as running", () => {
	const other = registration({ session_id: "00000000-0000-0000-0000-000000000000" });
	assert.equal(assessSession([other], SESSION, CWD, liveDeps()).state, "unknown");
});

test("multiple live registrations for one session are unknown", () => {
	const first = registration();
	const second = registration({ agent_id: "00000000-0000-4000-8000-000000000002", instance_id: "00000000-0000-4000-8000-000000000012" });
	assert.equal(assessSession([first, second], SESSION, CWD, liveDeps()).state, "unknown");
});
