import { execFile } from "node:child_process";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";

import { parseTmuxHint, type TmuxHint } from "../tmux.ts";

const run = promisify(execFile);
const TTY = /^\/dev\/pts\/[0-9]{1,10}(?![\s\S])/;
const PID_LIMIT = 2 ** 31 - 1;
const TMUX_OPTIONS = { timeout: 1500, maxBuffer: 4096 };

interface ProcessIdentity {
	group: number;
	session: number;
	tty: number;
	foreground: number;
	start: string;
}

export interface VerifiedTmuxPane extends TmuxHint {
	panePid: number;
	ttyPath: string;
	ttyDevice: number;
	piStart: string;
	paneStart: string;
	socketInode: string;
	foregroundCommand: string;
}

function safePid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1 && pid <= PID_LIMIT;
}

async function processIdentity(pid: number): Promise<ProcessIdentity> {
	if (process.platform !== "linux" || !safePid(pid)) throw new Error();
	const path = `/proc/${pid}/stat`;
	const info = await stat(path);
	if (info.uid !== process.getuid?.()) throw new Error();
	const raw = await readFile(path, "utf8");
	// Linux allows spaces and ')' in the comm field. Fields after the last ')' start with state.
	const tail = raw.lastIndexOf(") ");
	if (!raw.startsWith(`${pid} (`) || tail < 0) throw new Error();
	const fields = raw.slice(tail + 2).trim().split(/\s+/);
	if (!fields[0] || /[TXZtx]/.test(fields[0]) || !/^[0-9]+$/.test(fields[19] ?? "")) throw new Error();
	return { group: Number(fields[2]), session: Number(fields[3]), tty: Number(fields[4]) >>> 0, foreground: Number(fields[5]), start: fields[19]! };
}

async function socketIdentity(path: string): Promise<string> {
	const uid = process.getuid?.();
	const info = await lstat(path, { bigint: true });
	if (uid === undefined || !info.isSocket() || info.uid !== BigInt(uid) || (info.mode & 0o007n) !== 0n) throw new Error();
	const parent = dirname(path);
	if (await realpath(parent) !== parent) throw new Error();
	for (let dir = parent; ; dir = dirname(dir)) {
		const directory = await lstat(dir);
		if (!directory.isDirectory() || (directory.uid !== 0 && directory.uid !== uid) ||
			((directory.mode & 0o022) !== 0 && (directory.mode & 0o1000) === 0)) throw new Error();
		// tmux's usual 0660 socket is safe inside its private 0700 directory.
		if (dir === parent && (info.mode & 0o070n) !== 0n && (directory.uid !== uid || (directory.mode & 0o077) !== 0)) throw new Error();
		if (dirname(dir) === dir) break;
	}
	return `${info.dev}:${info.ino}`;
}

function matchesProcesses(pid: number, pi: ProcessIdentity, pane: ProcessIdentity, tty: number): boolean {
	// Owning the foreground group distinguishes this Pi from a nested Pi or
	// subagent inheriting the same tty and foreground group from its parent.
	return tty > 0 && pi.tty === tty && pane.tty === tty && pi.session === pane.session &&
		pi.group === pid && pi.foreground === pid && pane.foreground === pid;
}

export async function resolveTmuxPane(hint: TmuxHint, pid: number, tmuxPath: string, allowed: () => boolean): Promise<VerifiedTmuxPane> {
	if (!parseTmuxHint(hint) || !safePid(pid) || !isAbsolute(tmuxPath)) throw new Error();
	const socketInode = await socketIdentity(hint.socket);
	if (!allowed()) throw new Error();
	const { stdout } = await run(tmuxPath, ["-S", hint.socket, "display-message", "-p", "-t", hint.paneId,
		"#{pid}|#{pane_id}|#{pane_pid}|#{pane_tty}|#{pane_dead}|#{pane_in_mode}|#{synchronize-panes}|#{pane_current_command}"], TMUX_OPTIONS);
	if (!stdout.endsWith("\n") || stdout.indexOf("\n") !== stdout.length - 1) throw new Error();
	const [server, paneId, paneProc, ttyPath, dead, mode, sync, foregroundCommand, extra] = stdout.slice(0, -1).split("|");
	const panePid = Number(paneProc);
	if (server !== String(hint.serverPid) || paneId !== hint.paneId || paneProc !== String(panePid) || !safePid(panePid) ||
		!ttyPath || !TTY.test(ttyPath) || dead !== "0" || mode !== "0" || sync !== "0" ||
		!foregroundCommand || !/^[A-Za-z0-9_.+@-]{1,100}(?![\s\S])/.test(foregroundCommand) || extra !== undefined) throw new Error();
	const [tty, pi, pane] = await Promise.all([stat(ttyPath), processIdentity(pid), processIdentity(panePid)]);
	if (!tty.isCharacterDevice() || !matchesProcesses(pid, pi, pane, tty.rdev) || await socketIdentity(hint.socket) !== socketInode || !allowed()) throw new Error();
	return { ...hint, panePid, ttyPath, ttyDevice: tty.rdev, piStart: pi.start, paneStart: pane.start, socketInode, foregroundCommand };
}

export async function checkTmuxPane(pane: VerifiedTmuxPane, pid: number): Promise<void> {
	const [pi, parent, socketInode] = await Promise.all([processIdentity(pid), processIdentity(pane.panePid), socketIdentity(pane.socket)]);
	if (pi.start !== pane.piStart || parent.start !== pane.paneStart || socketInode !== pane.socketInode ||
		!matchesProcesses(pid, pi, parent, pane.ttyDevice)) throw new Error();
}

/** Exact pane selector and server-side tmux format guards; no browser arguments. */
export function tmuxPaneChecks(pane: VerifiedTmuxPane): ReadonlyArray<readonly [string, string]> {
	return [["pid", String(pane.serverPid)], ["pane_id", pane.paneId], ["pane_tty", pane.ttyPath], ["pane_pid", String(pane.panePid)],
		["pane_dead", "0"], ["pane_in_mode", "0"], ["synchronize-panes", "0"], ["pane_current_command", pane.foregroundCommand]];
}
