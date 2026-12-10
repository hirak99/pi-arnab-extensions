import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { ConsolePaths, SessionControlsConfig, SessionProfile } from "../config.ts";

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
	profile: SessionProfile;
	key: string;
	/** Check again immediately before spawning, after any asynchronous preflight. */
	authorized: () => boolean;
}

function safeTmuxPath(path: string): boolean {
	return isAbsolute(path) && !/[\x00-\x1f\x7f;#]/.test(path);
}

/** A dedicated tmux server; never share a socket or config with interactive tmux. */
export async function launchSession({ paths, settings, profile, key, authorized }: SessionLaunch): Promise<void> {
	const { piPath, tmuxPath, maxSessions } = settings;
	if (!piPath || process.getuid?.() === 0 || !/^[0-9a-f-]{36}$/.test(key) ||
		![paths.state, paths.dir, piPath, tmuxPath, profile.cwd, bridge].every(safeTmuxPath)) {
		throw new SessionLaunchError("The session launcher is not configured for this host.");
	}
	const socket = join(paths.state, "sessions.tmux");
	const tmux = ["-S", socket, "-f", "/dev/null"];
	const env: NodeJS.ProcessEnv = {};
	for (const name of LAUNCH_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
	const paneEnv = [`PI_TEAM_CONSOLE_DIR=${paths.dir}`, "PI_TEAM_CONSOLE=on", "PI_TEAM_AGENT="];
	for (const name of ["PI_CODING_AGENT_DIR", "PI_TEAM_DIR", "PI_OFFLINE"] as const) {
		const value = env[name] ?? "";
		if (/[\x00-\x1f\x7f;#]/.test(value)) throw new SessionLaunchError("The session launcher environment is invalid.");
		paneEnv.push(`${name}=${value}`);
	}
	try {
		const cwd = await stat(profile.cwd);
		if (!cwd.isDirectory()) throw new Error();
		await access(piPath, constants.X_OK);
		await access(tmuxPath, constants.X_OK);
	} catch {
		throw new SessionLaunchError("The configured Pi executable, tmux executable, or profile directory is unavailable.");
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
	const args = [...tmux, "new-session", "-d", "-E", "-s", `pi-${key}`, "-c", profile.cwd,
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
