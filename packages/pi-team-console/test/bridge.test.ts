import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseAccess } from "../src/access.ts";
import piTeamConsole, { STARTUP_COUNT_RETRY_MS } from "../src/bridge/index.ts";
import { BridgeClient } from "../src/bridge/client.ts";
import { classifyForeignUserText, customNoteText, formatLimit, formatWebPrompt, toolLabel } from "../src/bridge/format.ts";
import type { AgentStatus, HubToBrowser } from "../src/protocol.ts";
import { KEY, KEY2, PNG, agentOf, agentsMsg, fixture, login, openBrowser } from "./helpers.ts";

// ─── pure helpers ────────────────────────────────────────────────────────────

test("web prompts are attributed like Discord and replies name the item they answer", () => {
	const author = { id: "arnab", name: "Arnab", origin: "web" as const };
	assert.equal(formatWebPrompt({ author, text: "go" }), "[Arnab (id: arnab)]: go");
	assert.equal(formatWebPrompt({ author, text: "approved", replyTo: { title: "Spend ]cap" } }), "[Arnab (id: arnab)]: [Re: Spend cap] approved");
	// Names cannot forge extra attribution brackets or newlines.
	assert.equal(formatWebPrompt({ author: { ...author, name: "A]\n[B" }, text: "x" }), "[A   B (id: arnab)]: x");
});

test("foreign user text is classified as Discord or terminal", () => {
	assert.deepEqual(classifyForeignUserText("[Johnny (<@123456789012345678>)]: hi"), {
		author: { id: "123456789012345678", name: "Johnny", origin: "discord" },
		text: "hi",
	});
	assert.equal(classifyForeignUserText("[<@123456789012345678>]: hi").author.origin, "discord");
	assert.deepEqual(classifyForeignUserText("plain typed text"), {
		author: { id: "terminal", name: "Terminal", origin: "terminal" },
		text: "plain typed text",
	});
});

test("token limits read as 250k and 1.5m", () => {
	assert.deepEqual([250_000, 262_144, 1_500_000, 1_000_000, 999, 50_000].map(formatLimit), ["250k", "262k", "1.5m", "1m", "999", "50k"]);
});

test("tool chips show paths but never commands or output", () => {
	assert.equal(toolLabel("bash", { command: "cat /etc/shadow" }), "🔧 running a command");
	assert.equal(toolLabel("read", { path: "/a/b.ts" }), "📄 reading /a/b.ts");
	assert.equal(toolLabel("job_run", { command: "secret" }), "⚙️ job_run");
	assert.equal(toolLabel("team_send_message", { to: "x", text: "secret" }), "📨 team message", "the hub names the recipient");
	assert.equal(toolLabel("team_reply", { reply_to: "m", text: "secret" }), "📨 ↩ reply", "learned from the result");
	assert.equal(toolLabel("team_broadcast", { teams: ["dev", "ml"], text: "secret" }), "📨 → dev, ml");
	assert.equal(toolLabel("team_broadcast", { all: true, text: "secret" }), "📨 → everyone");
	assert.equal(toolLabel("team_broadcast", { text: "secret" }), "📨 → broadcast", "no audience: the call is refused, so it is not called everyone");
	assert.equal(toolLabel("team_broadcast", { agents: ["a", "b"], text: "x" }), "📨 → 2 agents");
	assert.equal(toolLabel("team_broadcast", { teams: ["dev"], agents: ["a"], text: "x" }), "📨 → dev, 1 agent");
	assert.equal(toolLabel("team_broadcast", { teams: ["a", 1, null, "b"] }), "📨 → a, b");
	assert.equal(customNoteText("team-message", { senderName: "Dev Agent", status: "ok", secret: "x" }), "🔔 team-message · Dev Agent · ok");
});

// ─── client ──────────────────────────────────────────────────────────────────

test("the bridge client queues while the hub is down, then delivers after connecting with a status snapshot", async () => {
	let fx = await fixture();
	const dir = fx.dir;
	const registry = fx.registry;
	const socketPath = fx.hub.socketPath;
	await fx.hub.stop();

	const connections: boolean[] = [];
	let onConnected: () => void = () => undefined;
	const connectedOnce = new Promise<void>((resolveConnected) => {
		onConnected = resolveConnected;
	});
	let busy = false;
	const client = new BridgeClient({
		socketPath,
		sessionId: KEY,
		cwd: "/work/ml",
		status: () => ({ busy }),
		onPrompt: () => undefined,
		onConnectionChange: (connected) => {
			connections.push(connected);
			if (connected) onConnected();
		},
		reconnectBaseMs: 20,
	});
	client.start();
	client.send({ type: "message", role: "assistant", text: "while down" });
	client.send({ type: "status", status: { busy: true } });
	busy = true;

	fx = await fixture(dir, registry);
	try {
		await connectedOnce;
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		browser.send({ type: "open", agentKey: KEY });
		// The queued message was delivered after the reconnect and the snapshot reflects state at connect time.
		const history = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		assert.deepEqual(history.messages.map((m) => m.text), ["while down"]);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "busy");
		assert.deepEqual(connections, [true]);
		client.stop();
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.state === "offline");
		browser.close();
	} finally {
		client.stop();
		await fx.cleanup();
	}
});

// ─── extension against a real hub, with a fake Pi ────────────────────────────

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const busHandlers = new Map<string, Array<(event: any) => void>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
	const tools = new Map<string, any>();
	const sent: Array<{ text: string; options?: any }> = [];
	const sentWaiters: Array<{ count: number; resolve: () => void }> = [];
	const modelCalls: string[] = [];
	let thinking = "medium";
	const events = {
		on(channel: string, handler: (event: any) => void) {
			const list = busHandlers.get(channel) ?? [];
			list.push(handler);
			busHandlers.set(channel, list);
			return () => {
				busHandlers.set(channel, (busHandlers.get(channel) ?? []).filter((h) => h !== handler));
			};
		},
		emit(channel: string, payload: any) {
			for (const handler of busHandlers.get(channel) ?? []) handler(payload);
		},
	};
	const pi: any = {
		events,
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand(name: string, spec: any) {
			commands.set(name, spec);
		},
		registerTool(spec: any) {
			tools.set(spec.name, spec);
		},
		sendUserMessage(text: string, options?: any) {
			sent.push({ text, options });
			for (const waiter of sentWaiters.splice(0)) {
				if (sent.length >= waiter.count) waiter.resolve();
				else sentWaiters.push(waiter);
			}
		},
		getThinkingLevel: () => thinking,
		setThinkingLevel: (level: string) => {
			thinking = level;
		},
		setModel: async (model: any) => {
			modelCalls.push(`${model.provider}/${model.id}`);
			return true;
		},
		getActiveTools: () => ["read", ...tools.keys()],
		setActiveTools: () => undefined,
	};
	const fire = async (name: string, event: any, ctx: any) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
	/** Like fire, but returns what each handler returned (a returned value would change Pi's behaviour). */
	const results = async (name: string, event: any, ctx: any): Promise<unknown[]> => {
		const out: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) out.push(await handler(event, ctx));
		return out;
	};
	const waitSent = (count: number): Promise<void> =>
		sent.length >= count ? Promise.resolve() : new Promise<void>((resolve) => sentWaiters.push({ count, resolve }));
	return { pi, fire, results, commands, tools, sent, modelCalls, events, busHandlers, waitSent };
}

function fakeCtx(cwd: string, abort: () => void = () => undefined) {
	const status: Record<string, string | undefined> = {};
	return {
		cwd,
		hasUI: true,
		model: { provider: "anthropic", id: "sonnet" },
		modelRegistry: {
			getAvailable: () => [
				{ provider: "anthropic", id: "sonnet", name: "Sonnet" },
				{ provider: "anthropic", id: "opus", name: "Opus" },
			],
			find: (provider: string, id: string) => ({ provider, id }),
			refresh: async () => ({ aborted: false, errors: new Map<string, Error>() }),
		},
		sessionManager: { getSessionId: () => KEY },
		isIdle: () => true,
		getContextUsage: (): { tokens: number | null; contextWindow: number; percent: number | null } => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
		abort,
		reload: async () => undefined,
		ui: {
			setStatus: (key: string, value: string | undefined) => {
				status[key] = value;
			},
			notify: () => undefined,
		},
		status,
	};
}

async function withExtension(
	run: (env: {
		fx: Awaited<ReturnType<typeof fixture>>;
		browser: Awaited<ReturnType<typeof openBrowser>>;
		fake: ReturnType<typeof fakePi>;
		ctx: ReturnType<typeof fakeCtx>;
		cwd: string;
	}) => Promise<void>,
): Promise<void> {
	const fx = await fixture();
	const cwd = await mkdtemp(join(tmpdir(), "pwu-cwd-"));
	await writeFile(join(fx.dir, "config.json"), "{}");
	const previous = process.env.PI_TEAM_CONSOLE_DIR;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	const fake = fakePi();
	piTeamConsole(fake.pi);
	const ctx = fakeCtx(cwd);
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		browser.send({ type: "open", agentKey: KEY });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		await fake.fire("session_start", { reason: "startup" }, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.connected === true, "bridge connect");
		try {
			await run({ fx, browser, fake, ctx, cwd });
		} finally {
			await fake.fire("session_shutdown", { reason: "quit" }, ctx);
		}
		browser.close();
	} finally {
		if (previous === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = previous;
		await fx.cleanup();
		await rm(cwd, { recursive: true, force: true });
	}
}

const messageWith = (text: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
	m.type === "message" && m.message.text === text;

test("with no hub config on the machine the bridge stays inert", async () => {
	const fx = await fixture();
	const cwd = await mkdtemp(join(tmpdir(), "pwu-cwd-"));
	const previous = process.env.PI_TEAM_CONSOLE_DIR;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	const fake = fakePi();
	piTeamConsole(fake.pi);
	const ctx = fakeCtx(cwd);
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		await browser.waitFor(agentsMsg);
		await fake.fire("session_start", { reason: "startup" }, ctx);
		// A second, deterministic round trip proves nothing connected in between.
		browser.send({ type: "pin", agentKey: KEY, on: true });
		const after = await browser.next(agentsMsg);
		assert.equal(agentOf(after as Extract<HubToBrowser, { type: "agents" }>)?.connected, false);
		assert.equal(fake.tools.size, 0);
		browser.close();
	} finally {
		await fake.fire("session_shutdown", { reason: "quit" }, ctx);
		if (previous === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = previous;
		await fx.cleanup();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("root TUI and RPC advertise ephemeral sessions, but print, JSON and opt-out do not connect", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" } }, ["arnab", "johnny"]);
	const fx = await fixture(undefined, { agents: [] }, { access });
	const oldDir = process.env.PI_TEAM_CONSOLE_DIR;
	const oldMode = process.env.PI_TEAM_CONSOLE;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	try {
		await writeFile(join(fx.dir, "config.json"), "{}");
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		await browser.waitFor(agentsMsg);
		for (const [mode, off] of [["tui", false], ["rpc", false], ["print", false], ["json", false], ["tui", true]] as const) {
			const key = `sample-${mode}-${off ? "off" : "on"}`;
			if (off) process.env.PI_TEAM_CONSOLE = " OFF ";
			else delete process.env.PI_TEAM_CONSOLE;
			const fake = fakePi();
			piTeamConsole(fake.pi);
			let said = "";
			const ctx = { ...fakeCtx("/work/fixture"), mode, sessionManager: { getSessionId: () => key } };
			const cmdCtx = { ...ctx, ui: { ...ctx.ui, notify: (text: string) => { said = text; } } };
			const command = fake.commands.get("web")!;
			try {
				await fake.fire("session_start", { reason: "startup" }, ctx);
				if (!off && (mode === "tui" || mode === "rpc")) {
					await browser.waitFor((m) => agentsMsg(m) && agentOf(m, key)?.ephemeral === true && agentOf(m, key)?.connected === true);
				} else {
					await command.handler("status", cmdCtx);
					assert.match(said, /Not connected/);
					await command.handler("start", cmdCtx);
					assert.match(said, /disabled/);
					assert.equal(fx.hub.store.knownAgents()[key], undefined);
				}
			} finally {
				await fake.fire("session_shutdown", { reason: "quit" }, ctx);
			}
		}
	} finally {
		if (oldDir === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = oldDir;
		if (oldMode === undefined) delete process.env.PI_TEAM_CONSOLE;
		else process.env.PI_TEAM_CONSOLE = oldMode;
		await fx.cleanup();
	}
});

test("only the main session of a process connects; subagent child sessions never do", async () => {
	await withExtension(async ({ browser, ctx, cwd }) => {
		// A subagent is a child session in the same process that loads the same extension.
		const child = fakePi();
		piTeamConsole(child.pi);
		const childCtx = fakeCtx(cwd);
		(childCtx as any).sessionManager = { getSessionId: () => KEY2 };
		await child.fire("session_start", { reason: "startup" }, childCtx);
		await child.fire("agent_start", {}, childCtx);
		await child.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "child output" }] } }, childCtx);
		// A deterministic round trip through the hub: the child produced nothing and did not connect.
		browser.send({ type: "pin", agentKey: KEY2, on: true });
		const agents = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(agents, KEY2)?.connected, false);
		assert.equal(agentOf(agents, KEY)?.connected, true);
		assert.equal(child.tools.size, 0);
		const manual = child.commands.get("web");
		let said = "";
		await manual?.handler("start", { ...childCtx, ui: { ...childCtx.ui, notify: (text: string) => void (said = text) } });
		assert.match(said, /not the main session/);
		// The child shutting down must not release the root's slot or disconnect it.
		await child.fire("session_shutdown", { reason: "quit" }, childCtx);
		browser.send({ type: "pin", agentKey: KEY2, on: false });
		const after = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(after, KEY)?.connected, true);
		void ctx;
	});
});

test("/web stop disconnects one session and /web start reconnects it", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const web = fake.commands.get("web");
		await web?.handler("stop", ctx);
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web?.handler("start", ctx);
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
	});
});

test("Pi prompt presence is separate from turn state and does not send the prompt text", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		await fake.fire("agent_start", {}, ctx);
		const appeared = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true, "blocking UI prompt");
		await fake.fire("ui_prompt_start", { kind: "confirm", title: "private prompt fixture" }, ctx);
		const waiting = await appeared;
		assert.ok(agentsMsg(waiting));
		assert.equal(agentOf(waiting)?.state, "busy");
		assert.ok(!JSON.stringify(waiting).includes("private prompt fixture"));

		const cleared = browser.next(agentsMsg, "prompt closed while still busy");
		await fake.fire("ui_prompt_end", { kind: "confirm" }, ctx);
		const after = await cleared;
		assert.ok(agentsMsg(after));
		assert.equal(agentOf(after)?.waitingForInput, undefined);
		assert.equal(agentOf(after)?.state, "busy");

		await fake.fire("agent_settled", {}, ctx);
		const idlePrompt = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true, "idle custom UI");
		await fake.fire("ui_prompt_start", { kind: "custom" }, ctx);
		const idle = await idlePrompt;
		assert.ok(agentsMsg(idle));
		assert.equal(agentOf(idle)?.state, "idle");
	});
});

test("a blocking UI prompt is re-advertised on reconnect and never appears offline", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const web = fake.commands.get("web");
		assert.ok(web);
		const appeared = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true);
		await fake.fire("ui_prompt_start", { kind: "input" }, ctx);
		await appeared;

		const offline = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web.handler("stop", ctx);
		const disconnected = await offline;
		assert.ok(agentsMsg(disconnected));
		assert.equal(agentOf(disconnected)?.waitingForInput, undefined);

		const resumed = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		await web.handler("start", ctx);
		const reconnected = await resumed;
		assert.ok(agentsMsg(reconnected));
		assert.equal(agentOf(reconnected)?.waitingForInput, true);

		const offlineAgain = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web.handler("stop", ctx);
		await offlineAgain;
		await fake.fire("ui_prompt_end", { kind: "input" }, ctx);
		const resumedAgain = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		await web.handler("start", ctx);
		const afterClose = await resumedAgain;
		assert.ok(agentsMsg(afterClose));
		assert.equal(agentOf(afterClose)?.waitingForInput, undefined);
	});
});

test("web prompts reach the agent attributed, are not echoed back, and the reply is mirrored", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		browser.send({ type: "send", agentKey: KEY, text: "run the tests" });
		await browser.waitFor(messageWith("run the tests"));
		// The prompt is injected by the bridge; wait for it through the fake.
		await fake.waitSent(1);
		assert.equal(fake.sent[0]?.text, "[Arnab (id: arnab)]: run the tests");
		assert.equal(fake.sent[0]?.options, undefined);

		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "busy");
		// Pi reports the injected prompt as a user message; it must not appear twice.
		await fake.fire("message_end", { message: { role: "user", content: [{ type: "text", text: "[Arnab (id: arnab)]: run the tests" }] } }, ctx);
		await fake.fire("tool_execution_start", { toolCallId: "call-1", toolName: "read", args: { path: "/a.ts" } }, ctx);
		await fake.fire("tool_execution_end", { toolCallId: "call-1", toolName: "read", isError: false, durationMs: 42 }, ctx);
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All green." }] } }, ctx);
		const tool = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "tool");
		assert.equal(tool.message.text, "📄 reading /a.ts");
		assert.deepEqual(tool.message.tool, { callId: "call-1", name: "read", state: "running", detail: 'path: "/a.ts"' });
		const finished = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate");
		assert.deepEqual([finished.tool.state, finished.tool.durationMs], ["ok", 42]);
		const reply = await browser.waitFor(messageWith("All green."));
		assert.equal(reply.message.role, "assistant");

		// While busy, a second web prompt steers the running turn.
		browser.send({ type: "send", agentKey: KEY, text: "also lint" });
		await browser.waitFor(messageWith("also lint"));
		await fake.waitSent(2);
		assert.deepEqual(fake.sent[1]?.options, { deliverAs: "steer" });

		await fake.fire("agent_settled", {}, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "idle");

		// A prompt typed in the terminal is mirrored as a user message from the terminal.
		await fake.fire("message_end", { message: { role: "user", content: [{ type: "text", text: "typed locally" }] } }, ctx);
		const typed = await browser.waitFor(messageWith("typed locally"));
		assert.equal(typed.message.author?.origin, "terminal");

		const echoes = fake.sent.length;
		assert.equal(echoes, 2);
	});
});

test("slash commands are handled by the bridge and never reach the model", async () => {
	let aborted = 0;
	await withExtension(async ({ browser, fake, ctx }) => {
		(ctx as any).abort = () => {
			aborted++;
		};
		browser.send({ type: "send", agentKey: KEY, text: "/thinking high" });
		const note = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note");
		assert.match(note.message.text, /high/);
		assert.equal(fake.pi.getThinkingLevel(), "high");

		browser.send({ type: "send", agentKey: KEY, text: "/model opus" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /opus/i.test(m.message.text));
		assert.deepEqual(fake.modelCalls, ["anthropic/opus"]);

		browser.send({ type: "send", agentKey: KEY, text: "/nonsense" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Unknown command/.test(m.message.text));

		browser.send({ type: "send", agentKey: KEY, text: "/help" });
		const help = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /\/reload/.test(m.message.text));
		assert.doesNotMatch(help.message.text, /\/status/);

		// /stop interrupts only a running turn.
		browser.send({ type: "send", agentKey: KEY, text: "/stop" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Nothing is running/.test(m.message.text));
		assert.equal(aborted, 0);
		await fake.fire("agent_start", {}, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/stop" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Interrupting/.test(m.message.text));
		assert.equal(aborted, 1);
		assert.equal(fake.sent.length, 0, "no command was forwarded to the model");

		// A path is an ordinary message, not a command.
		await fake.fire("agent_settled", {}, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/home/me/file.txt is broken" });
		await browser.waitFor(messageWith("/home/me/file.txt is broken"));
	});
	assert.equal(aborted, 1);
});

test("web model commands refresh before listing and retry only an unknown model before switching", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		let refreshes = 0;
		const models = ctx.modelRegistry.getAvailable();
		ctx.modelRegistry.getAvailable = () => models;
		ctx.modelRegistry.refresh = async () => {
			refreshes++;
			models.push({ provider: "test", id: `new-model-${refreshes}`, name: `New Model ${refreshes}` });
			return { aborted: false, errors: new Map() };
		};
		const send = (text: string) => browser.send({ type: "send", agentKey: KEY, text });

		send("/model list new-model-1");
		await browser.waitFor(messageWith("• test/new-model-1 (New Model 1)"));
		send("/model opus");
		await browser.waitFor(messageWith("✅ Model set to anthropic/opus for this session."));
		assert.equal(refreshes, 1, "a known model does not trigger a refresh");
		send("/model test/new-model-2");
		await browser.waitFor(messageWith("✅ Model set to test/new-model-2 for this session."));
		assert.equal(refreshes, 2, "an unknown query is retried exactly once");
		assert.deepEqual(fake.modelCalls, ["anthropic/opus", "test/new-model-2"]);

		ctx.modelRegistry.refresh = async () => { throw new Error("private provider diagnostic"); };
		send("/model list sonnet");
		await browser.waitFor(messageWith("Could not fully refresh the model catalog; results may be cached.\n▶ anthropic/sonnet (Sonnet)"));
		send("/model list absent");
		await browser.waitFor(messageWith("Could not fully refresh the model catalog; results may be cached.\nNo models match `absent`."));
		assert.equal(fake.sent.length, 0);
	});
});

test("a model switch does not interrupt a turn started during the refresh", { timeout: 5000 }, async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const models = ctx.modelRegistry.getAvailable();
		ctx.modelRegistry.getAvailable = () => models;
		ctx.modelRegistry.refresh = async () => {
			models.push({ provider: "test", id: "new-model", name: "New Model" });
			await fake.fire("agent_start", {}, ctx);
			return { aborted: false, errors: new Map() };
		};
		browser.send({ type: "send", agentKey: KEY, text: "/model test/new-model" });
		await browser.waitFor((m) => m.type === "message" && m.message.role === "note" && m.message.text.startsWith("⏳ The agent is busy"));
		assert.deepEqual(fake.modelCalls, []);
	});
});

test("the model picker uses session scope and supported thinking levels, then confirms what Pi applied", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const sonnet = { provider: "anthropic", id: "sonnet", name: "Sonnet", reasoning: true, thinkingLevelMap: { max: "max", low: null } };
		const other = { provider: "test", id: "other", name: "Other", reasoning: false };
		const outside = { provider: "test", id: "not-scoped", name: "Not scoped", reasoning: true };
		Object.assign(ctx, { scopedModels: [{ model: sonnet }, { model: other }] });
		ctx.modelRegistry.getAvailable = () => [sonnet, other, outside];
		ctx.modelRegistry.refresh = async () => ({ aborted: false, errors: new Map([["demo", new Error("provider diagnostics")]]) });
		const choose = fake.pi.setModel;
		fake.pi.setModel = async (model: typeof other) => {
			ctx.model = model;
			fake.pi.setThinkingLevel("off");
			return choose(model);
		};

		browser.send({ type: "modelCatalog", agentKey: KEY, requestId: "catalog" });
		const list = await browser.waitFor((m) => m.type === "modelCatalogResult" && m.requestId === "catalog");
		assert.equal(list.type, "modelCatalogResult");
		assert.ok(list.ok);
		assert.equal(list.stale, true);
		assert.deepEqual(list.current, { ref: "anthropic/sonnet", thinking: "medium" });
		assert.deepEqual(list.models.map((m) => [m.ref, m.thinkingLevels]), [
			["anthropic/sonnet", ["off", "minimal", "medium", "high", "max"]], ["test/other", ["off"]],
		]);

		const apply = (requestId: string, preset: { ref: string; thinking?: string }) => {
			browser.send({ type: "modelApply", agentKey: KEY, requestId, preset });
			return browser.waitFor((m) => m.type === "modelApplyResult" && m.requestId === requestId);
		};
		const rejected = (reply: HubToBrowser, error: RegExp) => {
			assert.equal(reply.type, "modelApplyResult");
			assert.equal(reply.ok, false);
			assert.match(reply.error, error);
		};
		rejected(await apply("unscoped", { ref: "test/not-scoped" }), /not available/);
		rejected(await apply("unsupported", { ref: "test/other", thinking: "high" }), /does not support/);
		assert.deepEqual(fake.modelCalls, []);

		assert.deepEqual(await apply("level-only", { ref: "anthropic/sonnet", thinking: "max" }), {
			type: "modelApplyResult", requestId: "level-only", agentKey: KEY, ok: true, current: { ref: "anthropic/sonnet", thinking: "max" },
		});
		assert.deepEqual(fake.modelCalls, [], "changing only thinking never calls setModel");
		assert.deepEqual(await apply("switch", { ref: "test/other" }), {
			type: "modelApplyResult", requestId: "switch", agentKey: KEY, ok: true, current: { ref: "test/other", thinking: "off" },
		});
		assert.deepEqual(await apply("both", { ref: "anthropic/sonnet", thinking: "high" }), {
			type: "modelApplyResult", requestId: "both", agentKey: KEY, ok: true, current: { ref: "anthropic/sonnet", thinking: "high" },
		});
		ctx.isIdle = () => false; // Pi has started working, before the bridge status reaches the hub.
		rejected(await apply("local-busy", { ref: "test/other" }), /busy/);
		ctx.isIdle = () => true;
		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.state === "busy");
		rejected(await apply("busy", { ref: "test/other" }), /busy/);
		assert.deepEqual(fake.modelCalls, ["test/other", "anthropic/sonnet"]);
		assert.equal(fake.sent.length, 0, "structured requests are not prompts");
	});
});

test("/reload dispatches the internal command, and the next runtime acknowledges after reconnecting", async () => {
	await withExtension(async ({ browser, fake, ctx, fx }) => {
		browser.send({ type: "send", agentKey: KEY, text: "/reload" });
		await fake.waitSent(1);
		assert.deepEqual(fake.sent[0], { text: "/web-reload", options: { expandPromptTemplates: true } });

		// Simulate Pi replacing the runtime: shutdown(reload) then a fresh extension instance.
		await fake.fire("session_shutdown", { reason: "reload" }, ctx);
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		const next = fakePi();
		piTeamConsole(next.pi);
		await next.fire("session_start", { reason: "reload" }, ctx);
		await browser.waitFor(messageWith("✅ Reloaded."));
		const agents = await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		assert.ok(agents);
		await next.fire("session_shutdown", { reason: "quit" }, ctx);
		void fx;
	});
});

test("the image tool exists only once connected and accepts only real images", async () => {
	await withExtension(async ({ browser, fake, ctx, cwd }) => {
		const tool = fake.tools.get("web_send_image");
		assert.ok(tool, "registered after the bridge connected");
		await writeFile(join(cwd, "chart.png"), PNG);
		await writeFile(join(cwd, "fake.png"), "<svg onload=alert(1)>");

		const ok = await tool.execute("1", { path: "chart.png", caption: "accuracy" }, undefined, undefined, ctx);
		assert.equal(ok.details.ok, true);
		const image = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "image");
		assert.equal(image.message.image?.mediaType, "image/png");
		assert.equal(image.message.text, "accuracy");

		const bad = await tool.execute("2", { path: "fake.png" }, undefined, undefined, ctx);
		assert.equal(bad.details.ok, false);
		const both = await tool.execute("3", { path: "chart.png", base64: "AA==" }, undefined, undefined, ctx);
		assert.equal(both.details.ok, false);
		const missing = await tool.execute("4", { path: "nope.png" }, undefined, undefined, ctx);
		assert.equal(missing.details.ok, false);
	});
});

test("review, highlight and user-list tools post cards, explain mistakes, and the old text tags do nothing", async () => {
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		const names = ["web_send_image", "web_request_review", "web_highlight", "web_list_users"];
		for (const name of names) {
			assert.ok(fake.tools.get(name), `${name} registered once connected`);
			assert.equal(typeof fake.tools.get(name).renderCall, "function", `${name} has a terminal call renderer`);
			assert.equal(typeof fake.tools.get(name).renderResult, "function", `${name} has a terminal result renderer`);
		}
		// The renderers produce the readable row through Pi's Text component.
		const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
		const call = fake.tools.get("web_request_review").renderCall({ title: "Ship it?", to: ["arnab"] }, theme, {});
		assert.equal(call.render(200).join("\n").trim(), "⚑ Review requested Ship it? → @arnab");
		const row = fake.tools.get("web_request_review").renderResult({ details: { ok: true } }, { expanded: false, isPartial: false }, theme, { args: { title: "t", details: "Body text" } });
		assert.match(row.render(200).join("\n"), /✓ posted to the web UI[^\n]*\n\s+Body text/);
		assert.match(fake.tools.get("web_request_review").description, /\[Re: <title>\]/);
		// A person's "tag me" has to lead to a tool call, not a typed @name.
		for (const name of ["web_request_review", "web_highlight"]) {
			const description = fake.tools.get(name).description as string;
			assert.match(description, /asks to be tagged/);
			assert.match(description, /\(id: …\)/);
			assert.match(description, /Never type @name to notify someone/);
			// The card is the message: what to put in it, and what the reply may be.
			assert.match(description, /The card IS your message/);
			assert.match(description, /everything you want them to read in `details`/);
			assert.match(description, /at most one short line/);
			assert.match(description, /Do not restate, summarize or continue the card's content in a following message/);
			assert.match(description, /do not explain how tagging works/);
			// Both tools carry the same two prompt rules (Pi lists identical rules once).
			const [tagging, repeating] = fake.tools.get(name).promptGuidelines as string[];
			assert.match(tagging ?? "", /^Use web_highlight, or web_request_review .* tag, ping or notify them/);
			assert.match(repeating ?? "", /never restate or summarize the card/);
		}
		assert.deepEqual(fake.tools.get("web_highlight").promptGuidelines, fake.tools.get("web_request_review").promptGuidelines);

		// Two users are configured, so the addressee is required.
		const unaddressed = await fake.tools.get("web_request_review").execute("0", { title: "Ship it?" }, undefined, undefined, ctx);
		assert.equal(unaddressed.details.ok, false);
		assert.match(unaddressed.content[0].text, /^to is required: .*valid ids: arnab, johnny/);

		const review = await fake.tools.get("web_request_review").execute("1", { title: "Ship it?", details: "All green.", to: ["arnab"] }, undefined, undefined, ctx);
		assert.equal(review.details.ok, true);
		assert.match(review.content[0].text, /\[Re: Ship it\?\]/);
		assert.match(review.content[0].text, /card is your message .* do not restate or summarize it, and end with at most one short line/);
		const card = await browser.waitFor(messageWith("[Review Needed] Ship it?\nAll green."));
		assert.equal(card.message.role, "assistant");
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 1);

		const highlight = await fake.tools.get("web_highlight").execute("2", { title: "Best run", to: ["all"] }, undefined, undefined, ctx);
		assert.equal(highlight.details.ok, true);
		assert.match(highlight.content[0].text, /card is your message .* do not restate or summarize it, and end with at most one short line/);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.highlights === 1);

		const bad = await fake.tools.get("web_request_review").execute("3", { title: "x", to: ["nobody"] }, undefined, undefined, ctx);
		assert.equal(bad.details.ok, false);
		assert.match(bad.content[0].text, /unknown user id "nobody"; valid ids: /);

		const users = await fake.tools.get("web_list_users").execute("4", {}, undefined, undefined, ctx);
		assert.equal(users.details.ok, true);
		assert.ok(users.details.users.some((user: { id: string }) => user.id === "arnab"));

		// A text tag in an ordinary reply is just text now.
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "[Review Needed] not a tool call" }] } }, ctx);
		await browser.waitFor(messageWith("[Review Needed] not a tool call"));
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").filter((mark) => mark.kind === "flag").length, 1);
	});
});

test("the tools fail fast and clearly once the bridge is stopped", async () => {
	await withExtension(async ({ fake, ctx }) => {
		const tool = fake.tools.get("web_request_review");
		await fake.fire("session_shutdown", { reason: "quit" }, ctx);
		const result = await tool.execute("1", { title: "Anyone there?" }, undefined, undefined, ctx);
		assert.equal(result.details.ok, false);
		assert.match(result.content[0].text, /not connected/);
	});
});

test("after a start or reload the counts are retried until the jobs and watch extensions are ready, with no turn needed", async () => {
	// Right after /reload those extensions answer with an error until they have their session. Only the delays are
	// shortened here; the test waits for the outcome, not for time.
	const saved = STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...Array(12).fill(20));
	try {
		await withExtension(async ({ browser, fake }) => {
			let ready = false;
			const answer = (request: string, response: string, schema: string, key: string, items: unknown[]) =>
				fake.events.on(request, (event) => {
					fake.events.emit(response, {
						schema_version: schema,
						request_id: event.request_id,
						operation: "status",
						...(ready ? { ok: true, result: { [key]: items } } : { ok: false, error: "session is not initialized" }),
					});
				});
			answer("pi-background-jobs:request:v1", "pi-background-jobs:response:v1", "pi-background-jobs.extension-response.v1", "tasks", [{ id: "a", name: "train", status: "running" }]);
			answer("pi-watch:request:v1", "pi-watch:response:v1", "pi-watch.extension-response.v1", "watches", [{ id: "w", name: "w", status: "running" }]);
			await new Promise((done) => setTimeout(done, 100)); // some attempts fail first
			ready = true;
			const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobs === 1 && agentOf(m)?.watches === 1, "counts after retry");
			assert.deepEqual(agentOf(status)?.jobItems, [{ name: "train" }]);
		});
	} finally {
		STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...saved);
	}
});

test("a team_reply chip learns its recipient from the tool result and is renamed", async () => {
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		const dev1 = "6259e1f1-4d47-4b46-b166-e8eeba132156";
		fx.registry.agents.push({ sessionId: "01a1f8f8-0000-7000-8000-00000000d001", registryId: dev1, name: "Dev Agent 1", teams: ["dev"], cwd: "/work/dev", status: "active" });
		await fx.hub.syncRegistry();
		await fake.fire("tool_execution_start", { toolCallId: "r1", toolName: "team_reply", args: { reply_to: "m1", text: "Done." } }, ctx);
		const chip = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.tool?.callId === "r1");
		assert.equal(chip.message.text, "📨 ↩ reply");
		await fake.fire("tool_execution_end", { toolCallId: "r1", toolName: "team_reply", isError: false, durationMs: 12, result: { details: { to: dev1, reply_to: "m1" } } }, ctx);
		const done = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === "r1");
		assert.equal(done.tool.label, "📨 → Dev Agent 1");
		assert.equal(done.tool.detail, 'to: Dev Agent 1 (6259e1f1)\nreply_to: "m1"\n\nDone.');
		assert.deepEqual([done.tool.state, done.tool.durationMs], ["ok", 12]);
	});
});

test("the context figure is cleared when Pi reports it unknown after compaction, and returns with the next response", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const known = (percent: number) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.contextPercent === percent;
		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor(known(10));

		// Pi: no token count until the first response after compaction.
		ctx.getContextUsage = () => ({ tokens: null, contextWindow: 1000, percent: null });
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 50000 } }, ctx);
		const cleared = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.contextWindow === 1000 && agentOf(m)?.contextPercent === undefined && agentOf(m)?.contextTokens === undefined);
		assert.equal(agentOf(cleared)?.contextWindow, 1000, "the window stays known, so the popover can say 'unknown of N'");

		ctx.getContextUsage = () => ({ tokens: 40, contextWindow: 1000, percent: 4 });
		await fake.fire("agent_end", {}, ctx);
		const back = await browser.waitFor(known(4));
		assert.equal(agentOf(back)?.contextTokens, 40);
	});
});

test("a custom message (a team message, a job notification) reaches the chat as a note carrying its text", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const noteWith = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && m.message.text.startsWith("🔔");
		await fake.fire("message_end", { message: { role: "custom", customType: "team-message", details: { senderName: "Dev Agent 1" }, content: "Run finished, results attached.", display: true } }, ctx);
		const note = await browser.waitFor(noteWith);
		assert.equal(note.message.text, "🔔 team-message · Dev Agent 1");
		assert.equal(note.message.body, "Run finished, results attached.");

		await fake.fire("message_end", { message: { role: "custom", customType: "job", details: { name: "train" }, content: [{ type: "text", text: "exit 0" }], display: true } }, ctx);
		const parts = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => noteWith(m) && m.message.text.includes("train"));
		assert.equal(parts.message.body, "exit 0");

		// A hidden custom message is not shown at all.
		await fake.fire("message_end", { message: { role: "custom", customType: "team-message", details: {}, content: "hidden text", display: false } }, ctx);
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "after hidden" }] } }, ctx);
		const seen = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && (m.message.text === "after hidden" || m.message.body === "hidden text"));
		assert.equal(seen.message.text, "after hidden");
	});
});

test("job and watch counts come from the status APIs without polling", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		// Answer the bridge's status requests the way pi-background-jobs and pi-watch do.
		fake.events.on("pi-background-jobs:request:v1", (event) => {
			fake.events.emit("pi-background-jobs:response:v1", {
				schema_version: "pi-background-jobs.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { tasks: [{ id: "a", name: "x", status: "running" }, { id: "b", name: "y", status: "exited" }] },
			});
		});
		fake.events.on("pi-watch:request:v1", (event) => {
			fake.events.emit("pi-watch:response:v1", {
				schema_version: "pi-watch.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { watches: [{ id: "w", name: "w", status: "running" }, { id: "p", name: "p", status: "paused" }] },
			});
		});
		await fake.fire("agent_start", {}, ctx);
		const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobs === 1 && agentOf(m)?.watches === 1);
		assert.equal(agentOf(status)?.model, "anthropic/sonnet");
		assert.equal(agentOf(status)?.contextPercent, 10);
		assert.deepEqual([agentOf(status)?.contextTokens, agentOf(status)?.contextWindow], [100, 1000]);

		fake.events.emit("subagents:started", { id: "s1" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 1);
		fake.events.emit("subagents:completed", { id: "s1" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 0);
	});
});

test("running jobs, watchers and subagents are reported by name, with subagent tokens so far", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		fake.events.on("pi-background-jobs:request:v1", (event) => {
			fake.events.emit("pi-background-jobs:response:v1", {
				schema_version: "pi-background-jobs.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { tasks: [{ id: "a", name: "  build\n the   docs ", status: "running" }, { id: "b", name: "old", status: "exited" }] },
			});
		});
		fake.events.on("pi-watch:request:v1", (event) => {
			fake.events.emit("pi-watch:response:v1", {
				schema_version: "pi-watch.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { watches: [{ id: "w", name: "ci", mode: "poll", every_seconds: 60, status: "running" }, { id: "p", name: "paused one", status: "paused" }] },
			});
		});
		await fake.fire("agent_start", {}, ctx);
		const named = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobItems?.length === 1 && agentOf(m)?.watchItems?.length === 1);
		// Only running ones are listed, names are tidied, and a watcher shows its mode and interval but never a command.
		assert.deepEqual(agentOf(named)?.jobItems, [{ name: "build the docs" }]);
		assert.deepEqual(agentOf(named)?.watchItems, [{ name: "ci", detail: "poll every 60s" }]);

		fake.events.emit("subagents:started", { id: "s1", type: "Explore", description: "read the logs", startedAt: 1000, depth: 1 });
		fake.events.emit("subagents:started", { id: "s2", type: "general-purpose", description: "check the schema", startedAt: 2000, depth: 2 });
		const listed = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.length === 2);
		assert.deepEqual(agentOf(listed)?.subagentItems, [
			{ name: "read the logs", detail: "Explore", startedAt: 1000, depth: 1, tokens: 0 },
			{ name: "check the schema", detail: "general-purpose", startedAt: 2000, depth: 2, tokens: 0 },
		]);

		// Spend arrives per message; the running total is pushed (batched), cache reads excluded.
		fake.events.emit("subagents:usage", { id: "s1", usage: { input: 100, output: 50, cacheRead: 9999 } });
		fake.events.emit("subagents:usage", { id: "s1", usage: { input: 10, output: 5, cacheRead: 9999 } });
		fake.events.emit("subagents:usage", { id: "unknown", usage: { input: 1, output: 1 } });
		const spent = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.tokens === 165);
		assert.equal(agentOf(spent)?.subagentItems?.[1]?.tokens, 0);

		// Finishing removes it from the list and the count.
		fake.events.emit("subagents:completed", { id: "s1" });
		const rest = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 1);
		assert.deepEqual(agentOf(rest)?.subagentItems?.map((i) => i.name), ["check the schema"]);
	});
});

test("subagent models reach the running summary and the exact tool chip, including after a background tool returns", async () => {
	await withExtension(async ({ browser, fake, ctx, fx }) => {
		const startTool = (toolCallId: string, toolName = "Agent") => fake.fire("tool_execution_start", { toolCallId, toolName, args: { model: "request/wrong" } }, ctx);
		const endTool = (toolCallId: string, details: Record<string, unknown>) => fake.fire("tool_execution_end", { toolCallId, toolName: "Agent", result: { details } }, ctx);
		const modelUpdate = (id: string, model: string) => browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === id && !!m.tool.subagentModels?.includes(model));
		const info = (id: string) => ({ id, type: "Explore", description: "same description" });
		const usage = (id: string, model: string, workflowId?: string) => fake.events.emit("subagents:usage", { id, model, workflowId, usage: { input: 100, output: 50 } });

		await startTool("bg");
		fake.events.emit("subagents:created", { ...info("background"), status: "queued" });
		await endTool("bg", { status: "background", agentId: "background", modelName: "requested", tokens: "" });
		const queued = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === "bg" && m.tool.state === "ok");
		assert.equal(queued.tool.subagentModels, undefined, "a queued call must not show the requested model");
		fake.events.emit("subagents:started", info("background"));
		const running = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 1);
		assert.equal(agentOf(running)?.subagentItems?.[0]?.model, undefined);
		usage("background", "local/resolved-alpha");
		const background = await modelUpdate("bg", "local/resolved-alpha");
		assert.equal(background.tool.state, "ok", "adding a model should not revert the tool state");
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.model === "local/resolved-alpha");

		await startTool("fg");
		fake.events.emit("subagents:started", info("foreground"));
		const progress = (modelName: string, tokens: string) => fake.fire("tool_execution_update", { toolCallId: "fg", toolName: "Agent", partialResult: { details: { status: "running", modelName, tokens } } }, ctx);
		await progress("wrong before startup", "");
		await progress("Resolved Beta", "123 tokens");
		const during = await modelUpdate("fg", "Resolved Beta");
		assert.equal(during.tool.state, "running");
		assert.equal(browser.messages.some((m) => m.type === "toolUpdate" && m.tool.subagentModels?.includes("wrong before startup")), false);
		usage("foreground", "local/resolved-beta");
		fake.events.emit("subagents:completed", info("foreground"));
		await endTool("fg", { status: "completed", agentId: "foreground", modelName: "Resolved Beta", tokens: "123 tokens" });
		await modelUpdate("fg", "local/resolved-beta");

		await startTool("workflow", "SubagentWorkflow");
		fake.events.emit("subagents:workflow_started", { id: "wf", toolCallId: "workflow" });
		for (const [id, model] of [["w1", "local/first"], ["w2", "local/second"]] as const) {
			fake.events.emit("subagents:started", info(id));
			usage(id, model, "wf");
		}
		assert.deepEqual((await modelUpdate("workflow", "local/second")).tool.subagentModels, ["local/first", "local/second"]);
		await fx.hub.idle();
		const { messages: history } = await fx.hub.store.tail(KEY, 100);
		assert.deepEqual(history.find((m) => m.tool?.callId === "bg")?.tool?.subagentModels, ["local/resolved-alpha"]);
		assert.deepEqual(history.find((m) => m.tool?.callId === "fg")?.tool?.subagentModels, ["local/resolved-beta"]);
	});
});

test("the task list is read from the plugin's session file when a task tool ends, and again after a subagent finishes", async () => {
	await withExtension(async ({ browser, fake, ctx, cwd }) => {
		const file = join(cwd, ".pi", "tasks", `tasks-${KEY}.json`);
		const task = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, subject: `task ${id}`, description: "", status, blocks: [], blockedBy: [], metadata: {}, ...extra });
		await mkdir(join(cwd, ".pi", "tasks"), { recursive: true });
		await writeFile(file, JSON.stringify({ nextId: 4, tasks: [task("1", "completed"), task("2", "in_progress"), task("3", "pending", { blockedBy: ["2"] })] }));
		await fake.fire("tool_execution_end", { toolName: "TaskCreate" }, ctx);
		const first = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.tasks === 2);
		assert.equal(agentOf(first)?.tasksDone, 1);
		assert.deepEqual(agentOf(first)?.taskItems?.map((t) => `${t.id}:${t.state}`), ["2:in_progress", "3:pending", "1:completed"]);
		assert.deepEqual(agentOf(first)?.taskItems?.[1]?.blockedBy, ["2"]);

		// The task plugin updates the file on the same event that ends a subagent, so a later re-read catches it.
		fake.events.emit("subagents:completed", { id: "s1" });
		await writeFile(file, JSON.stringify({ nextId: 4, tasks: [task("1", "completed"), task("2", "completed"), task("3", "pending")] }));
		const later = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.tasks === 1);
		assert.equal(agentOf(later)?.tasksDone, 2);
		assert.equal(agentOf(later)?.taskItems?.find((t) => t.id === "3")?.blockedBy, undefined, "a finished blocker is no longer shown");

		// Other tools do not trigger a re-read.
		await fake.fire("tool_execution_end", { toolName: "bash" }, ctx);
	});
});

test("compaction shows as working with a note at the start and the end, whoever started it", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const note = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
			m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		const stateIs = (state: string, activity?: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> =>
			agentsMsg(m) && agentOf(m)?.state === state && agentOf(m)?.activity === activity;

		// Automatic compaction while no turn is running: the agent must not look idle.
		await fake.fire("session_before_compact", { reason: "threshold" }, ctx);
		await browser.waitFor(note(/Compacting the conversation \(the context is nearly full\)/));
		await browser.waitFor(stateIs("busy", "compacting context…"));
		await fake.fire("session_compact", { reason: "threshold", compactionEntry: { tokensBefore: 182000 } }, ctx);
		await browser.waitFor(note(/Conversation compacted \(it was 182k tokens\)/));
		await browser.waitFor(stateIs("idle"));

		// A failure and a cancellation both end the working state and say why.
		await fake.fire("session_before_compact", { reason: "overflow" }, ctx);
		await browser.waitFor(note(/overflowed/));
		await fake.fire("session_compact_failed", { reason: "overflow", errorMessage: "Compaction failed: provider error" }, ctx);
		await browser.waitFor(note(/Compaction failed: provider error/));
		await browser.waitFor(stateIs("idle"));
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await fake.fire("session_compact_failed", { reason: "manual", aborted: true }, ctx);
		await browser.waitFor(note(/Compaction cancelled/));
		await browser.waitFor(stateIs("idle"));

		// The handlers never return a value, which would cancel or replace another extension's compaction.
		assert.deepEqual(await fake.results("session_before_compact", { reason: "manual" }, ctx), [undefined]);
		assert.deepEqual(await fake.results("session_compact", { compactionEntry: {} }, ctx), [undefined]);
		assert.deepEqual(await fake.results("session_compact_failed", { aborted: true }, ctx), [undefined]);
	});
});

test("/compact starts compaction with optional instructions, refuses while working, and announces once", async () => {
	const compactCalls: Array<string | undefined> = [];
	await withExtension(async ({ browser, fake, ctx }) => {
		let called: (() => void) | undefined;
		(ctx as any).compact = (options: { customInstructions?: string }) => {
			compactCalls.push(options.customInstructions);
			called?.();
		};
		const note = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
			m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);

		browser.send({ type: "send", agentKey: KEY, text: "/compact keep the schema decisions" });
		await browser.waitFor(note(/Compacting the conversation…/));
		assert.deepEqual(compactCalls, ["keep the schema decisions"]);
		// Pi's start event follows; the command already announced it, so no second note.
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 50000 } }, ctx);
		await browser.waitFor(note(/Conversation compacted/));

		// While a turn runs, compaction would interrupt it, so the command refuses.
		await fake.fire("agent_start", {}, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/compact" });
		await browser.waitFor(note(/The agent is busy.*`\/stop`/));
		assert.equal(compactCalls.length, 1);
		await fake.fire("agent_settled", {}, ctx);

		// Without instructions, none are passed.
		const second = new Promise<void>((resolve) => (called = resolve));
		browser.send({ type: "send", agentKey: KEY, text: "/compact" });
		await second;
		assert.deepEqual(compactCalls, ["keep the schema decisions", undefined]);
		assert.equal(fake.sent.length, 0, "the command never reaches the model");
	});
});

/** Stands in for pi-compact-at: answers status and set over the event bus like the real extension. */
function fakeCompactAt(fake: { events: { on: (n: string, h: (e: any) => void) => unknown; emit: (n: string, e: any) => void } }, state: { limit: number | null; ready: boolean; readyAtAsk?: number; source?: "session" | "default" }) {
	let asks = 0;
	fake.events.on("pi-compact-at:request:v1", (event) => {
		if (++asks >= (state.readyAtAsk ?? Infinity)) state.ready = true;
		if (!state.ready) return; // the real one does not answer before its session has started
		const reply = (body: Record<string, unknown>) =>
			fake.events.emit("pi-compact-at:response:v1", { schema_version: "pi-compact-at.extension-response.v1", request_id: event.request_id, operation: event.operation, ...body });
		const source = state.limit === null ? "none" : (state.source ?? "session");
		let message = `fake status: ${state.limit}`; // the extension words the answers; the console shows them as they are
		if (event.operation === "set") {
			const wanted = String(event.text).toLowerCase();
			const limit = wanted === "off" ? null : /^\d+k$/.test(wanted) ? Number.parseInt(wanted, 10) * 1000 : undefined;
			if (limit === undefined || (limit !== null && limit < 50_000)) return reply({ ok: false, error: "The limit must be at least 50k tokens, or compaction would repeat every run." });
			state.limit = limit;
			state.source = "session";
			fake.events.emit("pi-compact-at:changed:v1", { limit, source: limit === null ? "none" : "session" });
			message = `fake set: ${limit}`;
		}
		reply({ ok: true, message, result: { limit: state.limit, source: state.limit === null ? "none" : source, min: 50_000 } });
	});
}

const limitOf = (m: HubToBrowser) => (agentsMsg(m) ? agentOf(m)?.compactAt : "no agents message");

test("the compaction limit of pi-compact-at is reported when that extension is loaded, kept current, and absent when it is not", async () => {
	const saved = STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...Array(12).fill(20));
	try {
		await withExtension(async ({ browser, fake, ctx }) => {
			// Silent for the first three questions (the start and two retries), as before its session has started.
			const state = { limit: 250_000 as number | null, ready: false, readyAtAsk: 4 };
			fakeCompactAt(fake, state);
			// Jobs and watches are ready at once; the retries must go on until pi-compact-at is too
			// (they would otherwise stop after two answers from those).
			for (const [request, response, schema, key] of [
				["pi-background-jobs:request:v1", "pi-background-jobs:response:v1", "pi-background-jobs.extension-response.v1", "tasks"],
				["pi-watch:request:v1", "pi-watch:response:v1", "pi-watch.extension-response.v1", "watches"],
			] as const)
				fake.events.on(request, (event) => fake.events.emit(response, { schema_version: schema, request_id: event.request_id, operation: "status", ok: true, result: { [key]: [] } }));
			await fake.fire("agent_start", {}, ctx);
			assert.equal(agentOf(await browser.waitFor(agentsMsg, "current"))?.compactAt, undefined, "asked and not answered yet: nothing is claimed");
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 250_000, "found by the startup retries");

			// Set from the terminal (not the console): the extension announces it.
			state.limit = 300_000;
			fake.events.emit("pi-compact-at:changed:v1", { limit: 300_000 });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 300_000, "announced change");
			fake.events.emit("pi-compact-at:changed:v1", { limit: null });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === null, "removed: available, none set");
			fake.events.emit("pi-compact-at:changed:v1", { limit: -5 });
			fake.events.emit("pi-compact-at:changed:v1", { limit: "soon" });
			fake.events.emit("pi-compact-at:changed:v1", { limit: 1e300 });
			fake.events.emit("pi-compact-at:changed:v1", { limit: 400_000 });
			const after = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 400_000, "junk is ignored");
			assert.equal(agentOf(after)?.compactAt, 400_000);
		});
	} finally {
		STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...saved);
	}
});

test("without pi-compact-at there is no limit in the status, and /compact-at says it is not loaded", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		await fake.fire("agent_start", {}, ctx);
		const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.model === "anthropic/sonnet");
		assert.equal("compactAt" in (agentOf(status) ?? {}), false);
		browser.send({ type: "send", agentKey: KEY, text: "/compact-at 250k" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /pi-compact-at extension is not loaded/.test(m.message.text));
		assert.equal(fake.sent.length, 0, "the command never reaches the model");
	});
});

test("/compact-at passes what is typed to the extension and shows its answer as worded, or why a value was refused", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const state = { limit: null as number | null, ready: true };
		fakeCompactAt(fake, state);
		await fake.fire("agent_start", {}, ctx);
		const noteIs = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		const run = async (text: string, pattern: RegExp) => {
			const seen = browser.waitFor(noteIs(pattern), text);
			browser.send({ type: "send", agentKey: KEY, text });
			await seen;
		};
		await run("/compact-at", /^fake status: null$/);
		await run("/compact-at 250k", /^fake set: 250000$/);
		assert.equal(state.limit, 250_000);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 250_000, "the status follows");
		await run("/compact-at", /^fake status: 250000$/);
		await run("/compact-at 1k", /^❌ The limit must be at least 50k/);
		assert.equal(state.limit, 250_000, "a refused value changes nothing");
		await run("/compact-at off", /^fake set: null$/);
		assert.equal(state.limit, null);
		assert.equal(fake.sent.length, 0, "no command reaches the model");
	});
});

test("the limit's origin is reported: the default from the config file, or the session's own", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const state = { limit: 250_000 as number | null, ready: true, source: "default" as "session" | "default" };
		fakeCompactAt(fake, state);
		await fake.fire("agent_start", {}, ctx);
		const mine = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 250_000 && agentOf(m)?.compactAtDefault === true;
		await browser.waitFor(mine, "the default is marked as such");

		// The session takes its own limit (same number): the mark goes, though the number does not change.
		fake.events.emit("pi-compact-at:changed:v1", { limit: 250_000, source: "session" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 250_000 && agentOf(m)?.compactAtDefault === undefined, "own limit, no mark");
		fake.events.emit("pi-compact-at:changed:v1", { limit: 300_000, source: "default" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 300_000 && agentOf(m)?.compactAtDefault === true, "default again");
		fake.events.emit("pi-compact-at:changed:v1", { limit: null, source: "none" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === null && agentOf(m)?.compactAtDefault === undefined, "no limit: nothing to mark");
	});
});

test("a compaction caused by the limit says so, once; a manual one from the terminal says it was requested", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const noteIs = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		fake.events.emit("pi-compact-at:triggered:v1", { limit: 250_000, tokens: 262_144 });
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await browser.waitFor(noteIs(/Compacting the conversation \(the context reached your 250k limit, at 262k\)…/));
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 262144 } }, ctx);
		await browser.waitFor(noteIs(/Conversation compacted/));

		// The notice was used up: a later compaction is not blamed on the limit.
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await browser.waitFor(noteIs(/Compacting the conversation \(requested manually\)…/));
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 1000 } }, ctx);
		await browser.waitFor(noteIs(/Conversation compacted/));
	});
});

export type { AgentStatus };
