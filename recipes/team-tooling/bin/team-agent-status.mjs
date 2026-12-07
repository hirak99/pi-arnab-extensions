#!/usr/bin/env -S node --experimental-strip-types --no-warnings

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The agentic-team store, resolved relative to this recipe inside the
// pi-arnab-extensions monorepo. Override with TEAM_AGENT_STORE_MODULE.
const DEFAULT_STORE_MODULE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../../packages/agentic-team/src/store.ts",
);
const START_TIME_TOLERANCE_MS = 10_000;

/**
 * @typedef {{type: "tmux", pane: string, socket?: string} | {type: "none"}} Transport
 * @typedef {{session_id: string, cwd: string, pid: number, status: string, last_seen_at: string, transport: Transport}} Registration
 * @typedef {{pid: number, ppid: number, comm: string, cwd: string, startTimeMs: number}} ProcessInfo
 * @typedef {{paneId: string, pid: number, dead: boolean}} PaneInfo
 * @typedef {{state: "running" | "stopped" | "unknown", reason: string}} StatusResult
 * @typedef {{pidExists: (pid: number) => boolean, readProcess: (pid: number) => ProcessInfo, tmuxPane: (transport: Extract<Transport, {type: "tmux"}>) => PaneInfo}} StatusDeps
 */

/** @param {unknown} error */
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

/** @param {string} value */
function normalizedPath(value) {
	return resolve(value);
}

/** @param {number} pid */
function defaultPidExists(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "EPERM") return true;
		return false;
	}
}

function procRoot() {
	return process.env.TEAM_AGENT_PROC_ROOT ?? "/proc";
}

function bootTimeMs() {
	const text = readFileSync(join(procRoot(), "stat"), "utf8");
	const match = text.match(/^btime\s+(\d+)$/m);
	if (!match) throw new Error("cannot determine system boot time");
	return Number(match[1]) * 1000;
}

function clockTicksPerSecond() {
	const value = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim();
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("invalid CLK_TCK");
	return parsed;
}

/** @type {number | undefined} */
let cachedClockTicks;

/** @param {number} pid */
function defaultReadProcess(pid) {
	const root = procRoot();
	const stat = readFileSync(join(root, String(pid), "stat"), "utf8");
	const marker = stat.lastIndexOf(") ");
	if (marker < 0) throw new Error("invalid process stat");
	const fields = stat.slice(marker + 2).trim().split(/\s+/);
	const ppid = Number(fields[1]);
	const startTicks = Number(fields[19]);
	if (!Number.isInteger(ppid) || !Number.isFinite(startTicks)) throw new Error("invalid process stat fields");
	cachedClockTicks ??= clockTicksPerSecond();
	return {
		pid,
		ppid,
		comm: readFileSync(join(root, String(pid), "comm"), "utf8").trim(),
		cwd: realpathSync(join(root, String(pid), "cwd")),
		startTimeMs: bootTimeMs() + (startTicks / cachedClockTicks) * 1000,
	};
}

/** @param {Extract<Transport, {type: "tmux"}>} transport */
function defaultTmuxPane(transport) {
	const args = [];
	if (transport.socket) args.push("-S", transport.socket);
	args.push("display-message", "-p", "-t", transport.pane, "#{pane_id}|#{pane_pid}|#{pane_dead}");
	const output = execFileSync(process.env.TMUX_BIN ?? "tmux", args, {
		encoding: "utf8",
		timeout: 10_000,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const [paneId, rawPid, rawDead] = output.trim().split("|");
	const pid = Number(rawPid);
	if (!paneId || !Number.isInteger(pid) || !/^[01]$/.test(rawDead ?? "")) {
		throw new Error("invalid tmux pane response");
	}
	return { paneId, pid, dead: rawDead === "1" };
}

/** @param {ProcessInfo} processInfo */
function isPiProcess(processInfo) {
	return processInfo.comm === "pi" || processInfo.comm === "node";
}

/**
 * @param {number} pid
 * @param {number} ancestorPid
 * @param {(pid: number) => ProcessInfo} readProcess
 */
function isDescendant(pid, ancestorPid, readProcess) {
	const visited = new Set();
	let current = pid;
	while (current > 1 && !visited.has(current)) {
		if (current === ancestorPid) return true;
		visited.add(current);
		current = readProcess(current).ppid;
	}
	return current === ancestorPid;
}

/**
 * @param {Registration} registration
 * @param {StatusDeps} deps
 * @returns {StatusResult}
 */
export function evaluateRegistration(registration, deps) {
	const { pidExists, readProcess, tmuxPane } = deps;
	if (!pidExists(registration.pid)) {
		return { state: "stopped", reason: "registered Pi process is absent" };
	}

	let processInfo;
	try {
		processInfo = readProcess(registration.pid);
	} catch (error) {
		return { state: "unknown", reason: `cannot inspect registered PID: ${errorMessage(error)}` };
	}

	if (!isPiProcess(processInfo)) {
		return { state: "unknown", reason: "registered PID is not a Pi process" };
	}
	if (normalizedPath(processInfo.cwd) !== normalizedPath(registration.cwd)) {
		return { state: "unknown", reason: "registered PID has a different working directory" };
	}
	const lastSeenMs = Date.parse(registration.last_seen_at);
	if (
		Number.isFinite(lastSeenMs) &&
		Number.isFinite(processInfo.startTimeMs) &&
		processInfo.startTimeMs > lastSeenMs + START_TIME_TOLERANCE_MS
	) {
		return { state: "unknown", reason: "registered PID started after the registration; possible PID reuse" };
	}

	if (registration.status !== "active") {
		return { state: "unknown", reason: "inactive registration still has a live matching Pi process" };
	}
	if (registration.transport?.type === "none") {
		return { state: "running", reason: "registered Pi process is live" };
	}
	if (registration.transport?.type !== "tmux") {
		return { state: "unknown", reason: "registration has an unsupported transport" };
	}

	let pane;
	try {
		pane = tmuxPane(registration.transport);
	} catch (error) {
		return { state: "unknown", reason: `registered PID is live but tmux pane cannot be verified: ${errorMessage(error)}` };
	}
	if (pane.paneId !== registration.transport.pane || pane.dead) {
		return { state: "unknown", reason: "registered tmux pane is missing or dead" };
	}
	try {
		if (!isDescendant(registration.pid, pane.pid, readProcess)) {
			return { state: "unknown", reason: "registered PID is outside the registered tmux pane" };
		}
	} catch (error) {
		return { state: "unknown", reason: `cannot verify tmux process ancestry: ${errorMessage(error)}` };
	}
	return { state: "running", reason: "registered Pi process and tmux pane are live" };
}

/**
 * @param {Registration[]} registrations
 * @param {string} sessionId
 * @param {string} cwd
 * @param {StatusDeps} deps
 * @returns {StatusResult}
 */
export function assessSession(registrations, sessionId, cwd, deps) {
	const matches = registrations.filter(
		(registration) => registration.session_id === sessionId && normalizedPath(registration.cwd) === normalizedPath(cwd),
	);
	if (matches.length === 0) return { state: "unknown", reason: "no matching team registration exists" };

	const evaluations = matches.map((registration) => evaluateRegistration(registration, deps));
	const unknown = evaluations.find((evaluation) => evaluation.state === "unknown");
	if (unknown) return unknown;
	const running = evaluations.filter((evaluation) => evaluation.state === "running");
	if (running.length > 1) return { state: "unknown", reason: "multiple live registrations match this session" };
	if (running.length === 1) return running[0];
	return { state: "stopped", reason: "no registered Pi process is running" };
}

export async function loadRegistrations() {
	const configured = process.env.TEAM_AGENT_STORE_MODULE ?? DEFAULT_STORE_MODULE;
	const moduleUrl = configured.startsWith("file:") ? configured : pathToFileURL(configured).href;
	const { TeamStore } = await import(moduleUrl);
	const root = process.env.PI_TEAM_DIR ?? join(homedir(), ".pi", "agentic-team");
	return new TeamStore(root).listAgents(true, false);
}

async function main() {
	const [sessionId, cwd, mode] = process.argv.slice(2);
	if (!sessionId || !cwd || (mode !== undefined && mode !== "--transport") || process.argv.length > 5) {
		console.error("Usage: team-agent-status.mjs <session-id> <cwd> [--transport]");
		process.exit(2);
	}
	const registrations = await loadRegistrations();
	const deps = {
		pidExists: defaultPidExists,
		readProcess: defaultReadProcess,
		tmuxPane: defaultTmuxPane,
	};
	if (mode === "--transport") {
		// Stop needs the registered pane, never a guessed one. Report it only when
		// exactly one live registration matches this session and cwd.
		const matches = registrations.filter(
			(registration) => registration.session_id === sessionId && normalizedPath(registration.cwd) === normalizedPath(cwd),
		);
		const running = matches.filter((registration) => evaluateRegistration(registration, deps).state === "running");
		if (running.length !== 1) {
			console.log("none|no single live registration matches this session");
			return;
		}
		const transport = running[0].transport;
		if (transport?.type !== "tmux") {
			console.log("none|registration has no tmux transport");
			return;
		}
		console.log(`tmux|${transport.pane}|${transport.socket ?? ""}`);
		return;
	}
	const result = assessSession(registrations, sessionId, cwd, deps);
	console.log(`${result.state}|${result.reason}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.log(`unknown|status check failed: ${errorMessage(error)}`);
	});
}
