import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import { parseAccess } from "../src/access.ts";
import { tmuxTerminal } from "../src/hub/scratch-terminal.ts";
import { resolveTmuxPane } from "../src/hub/tmux-pane.ts";
import { tmuxHint } from "../src/tmux.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { KEY, KEY2, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

const tmux = "/usr/bin/tmux";
const skip = process.platform !== "linux" || !existsSync(tmux) || !existsSync("/bin/bash");

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
	for (let i = 0; i < 70; i++) {
		const result = await read();
		if (result !== undefined) return result;
		await setTimeout(30);
	}
	throw new Error("Fixture did not reach the expected state");
}

test("a bridge hint takes the exact socket, server PID and pane ID from tmux", () => {
	assert.deepEqual(tmuxHint({ TMUX: "/tmp/fixture,with,comma,123,0", TMUX_PANE: "%17" }),
		{ socket: "/tmp/fixture,with,comma", serverPid: 123, paneId: "%17" });
	for (const env of [
		{ TMUX: "relative,123,0", TMUX_PANE: "%0" },
		{ TMUX: "/tmp/test,0,0", TMUX_PANE: "%0" },
		{ TMUX: "/tmp/test,123,0", TMUX_PANE: "%0\n" },
		{ TMUX: "/tmp/test,123,0", TMUX_PANE: ":1.0" },
		{ TMUX: "/tmp/test,123,0", TMUX_PANE: "-a" },
		{ TMUX: "/tmp/test\n,123,0", TMUX_PANE: "%0" },
	]) assert.equal(tmuxHint(env), undefined);
});

test("registered and ephemeral tmux terminals bind to foreground processes in their exact panes", { skip }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-verified-pane-"));
	const socket = join(dir, "shared.sock");
	const program = join(dir, "tty.mjs");
	const cmd = (args: string[]) => promisify(execFile)(tmux, ["-S", socket, "-f", "/dev/null", ...args], { timeout: 2000 });
	const file = (n: number) => join(dir, `pid-${n}`);
	const access = parseAccess({ users: { arnab: { ephemeral: "chat" }, johnny: { agents: "view", ephemeral: "view" } } }, ["arnab", "johnny"]);
	const fx = await fixture(undefined, { agents: [{ sessionId: KEY, registryId: "fixture", name: "Fixture", cwd: "/fixture", teams: [], status: "active" }] }, { access });
	try {
		await writeFile(program, `import {writeFileSync} from 'node:fs';\nimport {spawn} from 'node:child_process';\nprocess.stdin.setRawMode(true);\nconst child=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'inherit'});\nwriteFileSync(process.argv[2], JSON.stringify([process.pid,child.pid]));\nprocess.stdout.write('Fixture ready '+process.argv[3]+'\\n');\nprocess.stdin.on('data', data=>{if(data.toString()==='q'){child.kill();process.exit(0)}process.stdout.write('Input '+process.argv[3]+' '+data+'\\n');});\n`);
		await cmd(["new-session", "-d", "-s", "fixture", "-x", "100", "-y", "40", "/bin/bash", "--noprofile", "--norc", "-i"]);
		await cmd(["split-window", "-d", "-t", "=fixture:", "/bin/bash", "--noprofile", "--norc", "-i"]);
		await chmod(socket, 0o660); // standard tmux mode, safe inside this private directory
		const panes = (await cmd(["list-panes", "-t", "=fixture:", "-F", "#{pane_id}"])).stdout.trim().split("\n");
		const serverPid = Number((await cmd(["display-message", "-p", "#{pid}"])).stdout);
		const hints = panes.map((paneId) => ({ socket, serverPid, paneId }));
		assert.equal(hints.length, 2);
		for (const [i, hint] of hints.entries()) {
			const command = [process.execPath, program, file(i), `marker-${i}`].map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ");
			await cmd(["send-keys", "-l", "-t", hint.paneId, command]);
			await cmd(["send-keys", "-t", hint.paneId, "Enter"]);
		}
		const [pid, child] = await until(async () => JSON.parse(await readFile(file(0), "utf8").catch(() => "null")) as [number, number] | undefined || undefined);
		const [pid2] = await until(async () => JSON.parse(await readFile(file(1), "utf8").catch(() => "null")) as [number, number] | undefined || undefined);
		const hint = hints[0]!;
		const hint2 = hints[1]!;
		const approved = () => true;
		const verified = await resolveTmuxPane(hint, pid, tmux, approved);
		assert.notEqual(verified.panePid, pid, "Pi is a foreground job launched inside the pane's shell");
		await assert.rejects(resolveTmuxPane(hint2, pid, tmux, approved), "another pane does not attest this PID");
		await assert.rejects(resolveTmuxPane({ ...hint, serverPid: serverPid + 1 }, pid, tmux, approved));
		await assert.rejects(resolveTmuxPane(hint, child, tmux, approved), "an inherited group is not a controlling Pi");
		await chmod(dir, 0o750);
		await assert.rejects(resolveTmuxPane(hint, pid, tmux, approved));
		await chmod(dir, 0o700);

		await openBridge(fx, KEY, {}, { ephemeral: true, pid, tmux: hint });
		await openBridge(fx, KEY2, {}, { ephemeral: true, pid: pid2, tmux: hint2 });
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		const viewer = await openBrowser(fx, (await login(fx, "johnny")).cookie!);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m, KEY)?.terminal === true && agentOf(m, KEY2)?.terminal === true);
		assert.equal(agentOf(await viewer.waitFor(agentsMsg), KEY)?.terminal, undefined);
		const channel = { agentKey: KEY, requestId: "fixture-terminal" };
		for (const tab of [browser, viewer]) {
			tab.send({ type: "open", agentKey: KEY });
			await tab.waitFor((m) => m.type === "history");
			tab.send({ type: "terminalOpen", ...channel });
		}
		const screen = (m: HubToBrowser) => m.type === "terminalScreen" && m.requestId === channel.requestId && m.text.includes("Fixture ready marker-0");
		await browser.waitFor(screen);
		await viewer.waitFor((m) => m.type === "terminalState" && m.status === "closed");
		browser.send({ type: "terminalControl", ...channel, on: true });
		await browser.waitFor((m) => m.type === "terminalState" && m.status === "open" && m.control === "yours");
		browser.send({ type: "terminalText", ...channel, text: "target-only" });
		await browser.waitFor((m) => m.type === "terminalScreen" && m.text.includes("Input marker-0 target-only"));
		assert.ok(!(await cmd(["capture-pane", "-p", "-t", hint2.paneId])).stdout.includes("target-only"));

		const target = { agentKey: KEY, pid, socket, tmuxPath: tmux, verified };
		await cmd(["set-option", "-w", "-t", hint.paneId, "synchronize-panes", "on"]);
		await assert.rejects(tmuxTerminal.input(target, { text: "blocked-sync" }, approved, new AbortController().signal));
		for (const { paneId } of hints) assert.ok(!(await cmd(["capture-pane", "-p", "-t", paneId])).stdout.includes("blocked-sync"));
		await cmd(["set-option", "-w", "-t", hint.paneId, "synchronize-panes", "off"]);
		await cmd(["copy-mode", "-t", hint.paneId]);
		await assert.rejects(tmuxTerminal.input(target, { key: "Enter" }, approved, new AbortController().signal));
		await cmd(["send-keys", "-X", "-t", hint.paneId, "cancel"]);
		await cmd(["send-keys", "-t", hint.paneId, "q"]);
		await until(async () => existsSync(`/proc/${pid}/stat`) ? undefined : true);
		await assert.rejects(tmuxTerminal.capture(target, approved), "the shell becomes foreground after Pi exits");
		await browser.waitFor((m) => m.type === "terminalState" && m.status === "closed");
		assert.equal(viewer.messages.some((m) => m.type === "terminalScreen"), false);
	} finally {
		await fx.cleanup();
		await cmd(["kill-server"]).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
});
