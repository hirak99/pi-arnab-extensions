import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ConsolePaths, SessionControlsConfig, SessionLaunchProfile } from "../config.ts";

const run = promisify(execFile);
const bridge = fileURLToPath(new URL("../bridge/index.ts", import.meta.url));
const COMMAND_OPTIONS = { timeout: 5000, maxBuffer: 16_384 };
// The pane must not expose arbitrary hub-service variables (credentials,
// Node hooks, etc.) to a conversational Pi. Pi loads its own settings/auth.
const LAUNCH_ENV = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "LANG", "LC_ALL", "LC_CTYPE",
	"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
	"PI_CODING_AGENT_DIR", "PI_TEAM_DIR", "PI_OFFLINE"] as const;

/** Errors here must be safe to send to a web client (no argv, paths or diagnostics). */
export class SessionLaunchError extends Error {}

export interface SessionLaunch {
	paths: ConsolePaths;
	settings: SessionControlsConfig;
	profile: SessionLaunchProfile;
	key: string;
	/** Check again immediately before spawning, after any asynchronous preflight. */
	authorized: () => boolean;
}

function safeTmuxPath(path: string): boolean {
	return isAbsolute(path) && !/[\x00-\x1f\x7f;#]/.test(path);
}

async function locatePi(explicit: string | undefined, home: string, path: readonly string[]): Promise<string | undefined> {
	const candidates = explicit ? [explicit] : [...path.map((dir) => join(dir, "pi")), join(home, ".local", "bin", "pi")];
	for (const file of candidates) {
		if (!safeTmuxPath(file)) continue;
		try {
			const info = await stat(file);
			if (!info.isFile()) continue;
			await access(file, constants.X_OK);
			return file;
		} catch {
			// Try the next absolute location; never run a lookup through a shell.
		}
	}
	return undefined;
}

async function createScratch(root: string, key: string, authorized: () => boolean): Promise<string> {
	let resolved: string;
	try {
		await mkdir(root, { recursive: true, mode: 0o700 });
		const uid = process.getuid?.();
		const info = await lstat(root);
		if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) throw new Error();
		resolved = await realpath(root);
		if (!safeTmuxPath(resolved)) throw new Error();
		// Use and validate the canonical path, not any symlinked ancestor in
		// the configured spelling.
		const canonical = await lstat(resolved);
		if (!canonical.isDirectory() || canonical.uid !== uid || (canonical.mode & 0o077) !== 0) throw new Error();
		// Reject roots that another local user could replace through an ancestor.
		// A trusted sticky directory (e.g. /tmp) protects the child entry.
		for (let current = resolved, parent = dirname(current); parent !== current; current = parent, parent = dirname(current)) {
			const ancestor = await stat(parent);
			if ((ancestor.uid !== uid && ancestor.uid !== 0) ||
				((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)) throw new Error();
		}
	} catch {
		throw new SessionLaunchError("The Scratch root must be a private directory owned by the hub account, with trusted parent directories.");
	}
	if (!authorized()) throw new SessionLaunchError("Permission to start sessions changed.");
	const cwd = join(resolved, key);
	try {
		// Do not follow a symlink or reuse a directory left by another session.
		await mkdir(cwd, { mode: 0o700 });
	} catch {
		throw new SessionLaunchError("Could not create a new private Scratch workspace.");
	}
	return cwd;
}

/** A dedicated tmux server; never share a socket or config with interactive tmux. */
export async function launchSession({ paths, settings, profile, key, authorized }: SessionLaunch): Promise<void> {
	const { tmuxPath, maxSessions } = settings;
	const home = homedir();
	const fixedCwd = "cwd" in profile ? profile.cwd : undefined;
	const root = settings.scratchRoot ?? join(home, "pi-scratch");
	if (process.getuid?.() === 0 || !/^[0-9a-f-]{36}$/.test(key) ||
		![paths.state, paths.dir, tmuxPath, fixedCwd ?? root, bridge].every(safeTmuxPath)) {
		throw new SessionLaunchError("The session launcher is not configured for this host.");
	}
	const socket = join(paths.state, "sessions.tmux");
	const tmux = ["-S", socket, "-f", "/dev/null"];
	const servicePath = (process.env.PATH ?? "").split(delimiter).filter(safeTmuxPath);
	const piPath = await locatePi(settings.piPath, home, servicePath);
	if (!piPath) throw new SessionLaunchError("Pi was not found. Install Pi for the hub account or set sessionControls.piPath.");
	const env: NodeJS.ProcessEnv = {};
	for (const name of LAUNCH_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
	// Ensure a Pi launcher with an env shebang can use the same Node as
	// the hub, including when a user service uses an absolute ExecStart.
	env.PATH = [...new Set([dirname(process.execPath), ...servicePath].filter(safeTmuxPath))].join(delimiter);
	const paneEnv = [`PATH=${env.PATH}`, `PI_TEAM_CONSOLE_DIR=${paths.dir}`, "PI_TEAM_CONSOLE=on", "PI_TEAM_AGENT=",
		`PI_TEAM_CONSOLE_SCRATCH_ID=${fixedCwd === undefined ? key : ""}`];
	for (const name of ["PI_CODING_AGENT_DIR", "PI_TEAM_DIR", "PI_OFFLINE"] as const) {
		const value = env[name] ?? "";
		if (/[\x00-\x1f\x7f;#]/.test(value)) throw new SessionLaunchError("The session launcher environment is invalid.");
		paneEnv.push(`${name}=${value}`);
	}
	try {
		if (fixedCwd !== undefined && !(await stat(fixedCwd)).isDirectory()) throw new Error();
		await access(tmuxPath, constants.X_OK);
	} catch {
		throw new SessionLaunchError("The configured tmux executable or profile directory is unavailable.");
	}
	let socketExists = true;
	try {
		const info = await stat(socket);
		if (!info.isSocket()) throw new Error();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new SessionLaunchError("The session launcher socket is unavailable.");
		socketExists = false;
	}
	if (socketExists) {
		let stdout: string;
		try {
			({ stdout } = await run(tmuxPath, [...tmux, "list-sessions", "-F", "#{session_name}"], { ...COMMAND_OPTIONS, env }));
		} catch {
			throw new SessionLaunchError("The session launcher socket could not be queried. Check the host before retrying.");
		}
		if (stdout.trim().split("\n").length >= maxSessions) throw new SessionLaunchError("The console's running session limit has been reached.");
	}
	if (!authorized()) throw new SessionLaunchError("Permission to start sessions changed.");
	const cwd = fixedCwd ?? await createScratch(root, key, authorized);
	const args = [...tmux, "new-session", "-d", "-E", "-s", `pi-${key}`, "-c", cwd,
		...paneEnv.flatMap((item) => ["-e", item]),
		// With multiple command arguments tmux execs Pi directly, not through a shell.
		piPath, "--session-id", key, "-e", bridge];
	if (!authorized()) throw new SessionLaunchError("Permission to start sessions changed.");
	try {
		if (process.env.INVOCATION_ID) {
			// Detach the tmux server from the hub's service cgroup. Otherwise a
			// hub-only restart would terminate any sessions it had launched.
			await run("/usr/bin/systemd-run", ["--user", "--scope", "--collect", "--quiet", `--unit=pi-team-console-${key}`, tmuxPath, ...args], { ...COMMAND_OPTIONS, env });
		} else {
			await run(tmuxPath, args, { ...COMMAND_OPTIONS, env });
		}
	} catch {
		throw new SessionLaunchError("Pi could not be launched. Check the host launcher before retrying.");
	}
}
