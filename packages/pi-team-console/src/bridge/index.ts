import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { createControlCommands, isControlMessage, runControlMessage } from "pi-discord-remote/extensions/control-commands.ts";
import type { ControlCommand, ControlEnv } from "pi-discord-remote/extensions/control-commands.ts";
import { beginSessionTransition } from "pi-agentic-team/src/session-transition.ts";

import { consoleDir, consolePaths } from "../config.ts";
import { teamRegistrySource } from "../hub/registry.ts";
import { MAX_IMAGE_BYTES, sniffImage } from "../image.ts";
import { STATUS_ITEMS_MAX } from "../protocol.ts";
import { MAX_MODEL_OPTIONS, parseModelPreset } from "../model-picker.ts";
import { TaskReader, taskFileCandidates } from "./tasks.ts";
import type { AgentStatus, ModelReply, ModelRequest, PromptFromWeb, SessionCloseReply, StatusItem, TaskItem } from "../protocol.ts";
import { tmuxHint } from "../tmux.ts";
import { BridgeClient } from "./client.ts";
import { createModelCatalogRefresher } from "./model-catalog.ts";
import { currentPreset, modelOption, modelRef, pickerModels, thinkingLevels } from "./model-options.ts";
import { SubagentToolModels } from "./subagent-tool-models.ts";
import { renderCallText, renderResultText } from "./render.ts";
import type { Style, WebTool } from "./render.ts";
import { classifyForeignUserText, customNoteText, formatLimit, formatWebPrompt, noteBody, toolDetail, toolLabel } from "./format.ts";

const JOB_REQUEST_CHANNEL = "pi-background-jobs:request:v1";
const JOB_RESPONSE_CHANNEL = "pi-background-jobs:response:v1";
const JOB_REQUEST_SCHEMA = "pi-background-jobs.extension-request.v1";
const JOB_RESPONSE_SCHEMA = "pi-background-jobs.extension-response.v1";
const WATCH_REQUEST_CHANNEL = "pi-watch:request:v1";
const WATCH_RESPONSE_CHANNEL = "pi-watch:response:v1";
const WATCH_REQUEST_SCHEMA = "pi-watch.extension-request.v1";
const WATCH_RESPONSE_SCHEMA = "pi-watch.extension-response.v1";
/** pi-compact-at is optional; the console only talks to it over pi.events. */
const COMPACT_REQUEST_CHANNEL = "pi-compact-at:request:v1";
const COMPACT_RESPONSE_CHANNEL = "pi-compact-at:response:v1";
const COMPACT_CHANGED_CHANNEL = "pi-compact-at:changed:v1";
const COMPACT_TRIGGERED_CHANNEL = "pi-compact-at:triggered:v1";
const COMPACT_REQUEST_SCHEMA = "pi-compact-at.extension-request.v1";
const COMPACT_RESPONSE_SCHEMA = "pi-compact-at.extension-response.v1";
/** How long a "limit reached" notice stays valid for the compaction it announces. */
const LIMIT_TRIGGER_TTL_MS = 10_000;
const STATUS_TIMEOUT_MS = 500;
/**
 * After a start or /reload the jobs and watch extensions may not have set up their session yet (they answer with an
 * error until they have), so the first count is retried at these delays until both have answered twice.
 * Exported so tests can shorten them.
 */
export const STARTUP_COUNT_RETRY_MS: number[] = [500, 1500, 4000, 10_000, 20_000];
const TOKEN_PUSH_MS = 2000;
const TASK_REREAD_MS = 1000;
const RELOAD_ACK_KEY = Symbol.for("pi-team-console.reload-ack");
/**
 * One bridge per process. Pi subagents run as child sessions in the same process
 * and load every extension, so without this each subagent would connect as a
 * separate fake agent. The first (root) session claims the slot; only its owner
 * releases it, when that runtime shuts down.
 */
const OWNER_KEY = Symbol.for("pi-team-console.bridge-owner");

const WEB_COMMANDS = createControlCommands({
	prefix: "/",
	interrupt: "stop",
	include: ["help", "model", "thinking", "reload", "compact", "interrupt"],
});

/**
 * Agents kept writing the card's content again as an ordinary reply right after the call (in a
 * measured session, 7 of 9 cards were followed by a text sharing 40 to 70 percent of the card's
 * words), so the rule says what the card is, what to put in it and what the reply may be.
 */
const CARD_IS_THE_MESSAGE =
	"The card IS your message: the person reads its title and details right in the chat. Put everything you want them to read in `details`, " +
	"and after this call write at most one short line (for example what you will do next), or nothing. " +
	"Do not restate, summarize or continue the card's content in a following message, even in other words, and do not explain how tagging works to them.";
const CARD_GUIDELINE =
	"web_highlight and web_request_review post a card that is itself a chat message. Put the full content in the card; afterwards write at most one short line, and never restate or summarize the card.";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtx = any;

export default function piTeamConsole(pi: ExtensionAPI): void {
	let ctxRef: AnyCtx | null = null;
	let sessionId: string | null = null;
	let client: BridgeClient | null = null;
	let enabled = false;
	let busy = false;
	let waitingForInput = false;
	let activity: string | null = null;
	/** Set from the moment Pi starts compacting until it ends, whatever triggered it. */
	let compacting = false;
	/** The /compact command already told the user, so the start event does not say it again. */
	let compactAnnounced = false;
	/** The pi-compact-at limit: a number, null for "available, none set", undefined when it is not loaded (or has not answered yet). */
	let compactAt: number | null | undefined;
	/** The limit that is about to cause a compaction, so its start note can say why. */
	let limitTrigger: { limit: number; tokens: number; at: number } | undefined;
	/** True when the limit in force is the default from pi-compact-at's file, not this session's own. */
	let compactAtDefault = false;
	type CompactAtReply = { ok: boolean; message?: string; result?: { limit?: unknown; source?: unknown }; error?: string };
	const pendingCompactAt = new Map<string, (reply: CompactAtReply | undefined) => void>();
	let jobs = 0;
	let watches = 0;
	let jobItems: StatusItem[] = [];
	let watchItems: StatusItem[] = [];
	/** Running subagents by id, with what the status lists show. */
	const subagents = new Map<string, { name: string; type: string; startedAt: number; depth: number; tokens: number; model?: string }>();
	const subagentToolModels = new SubagentToolModels((toolCallId, models) => client?.send({ type: "toolModels", toolCallId, models }));
	let tokenPushTimer: NodeJS.Timeout | undefined;
	/** Re-read the task file shortly after a subagent ends: the task plugin updates it on the same event. */
	let taskRefreshTimer: NodeJS.Timeout | undefined;
	/** Retries of the first job/watch count after a start or reload (see settleCounts). */
	let settleTimer: NodeJS.Timeout | undefined;
	let tasks = 0;
	let tasksDone = 0;
	let taskItems: TaskItem[] = [];
	const taskReader = new TaskReader();
	const refreshModelCatalog = createModelCatalogRefresher();
	let applyingModel = false;
	let reloadPending = false;
	let closingSession = false;
	let releaseShutdown: (() => void) | undefined;
	let epoch = 0;
	/** Texts we injected from the web, so message_end does not echo them back as terminal input. */
	const injected: string[] = [];
	let responseUnsubscribers: Array<() => void> = [];
	const pendingStatus = new Map<string, (tasks: Array<Record<string, unknown>> | undefined) => void>();
	let toolRegistered = false;
	const WEB_TOOL_NAMES = ["web_send_image", "web_request_review", "web_highlight", "web_list_users"];
	/** Identity of this runtime instance, for the process-wide owner slot. */
	const self = {};
	let isRoot = false;

	// ── status ────────────────────────────────────────────────────────────────

	function currentStatus(): AgentStatus {
		const ctx = ctxRef;
		// null: Pi says the size is unknown (right after compaction, until the next response). It has to be
		// sent, because the hub merges updates and would otherwise keep showing the pre-compaction figure.
		let contextPercent: number | null | undefined;
		let contextTokens: number | null | undefined;
		let contextWindow: number | undefined;
		try {
			const usage = ctx?.getContextUsage?.();
			if (usage && typeof usage.contextWindow === "number") {
				contextPercent = typeof usage.percent === "number" ? Math.round(usage.percent) : null;
				contextTokens = typeof usage.tokens === "number" ? Math.round(usage.tokens) : null;
			}
			if (typeof usage?.contextWindow === "number" && usage.contextWindow > 0) contextWindow = Math.round(usage.contextWindow);
		} catch {
			// Context usage is best-effort.
		}
		const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		let thinking: string | undefined;
		try {
			thinking = pi.getThinkingLevel();
		} catch {
			thinking = undefined;
		}
		// Compaction spends tokens and can run while no turn is active, so it reads as working.
		return {
			modelPicker: true,
			sessionClose: !!ctx && canRequestShutdown(ctx),
			busy: working(),
			waitingForInput,
			activity: compacting ? "compacting context…" : activity,
			...(model ? { model } : {}),
			...(thinking ? { thinking } : {}),
			...(contextPercent !== undefined ? { contextPercent } : {}),
			...(contextTokens !== undefined ? { contextTokens } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(compactAt !== undefined ? { compactAt } : {}),
			// Sent as false too: the hub merges updates, so an omitted field would keep showing "default".
			...(compactAt !== undefined ? { compactAtDefault: compactAt !== null && compactAtDefault } : {}),
			jobs,
			watches,
			subagents: subagents.size,
			tasks,
			tasksDone,
			taskItems,
			jobItems,
			watchItems,
			subagentItems: subagentItems(),
		};
	}

	/** Oldest first, capped; the count in `subagents` covers any that do not fit. */
	function subagentItems(): StatusItem[] {
		return [...subagents.values()]
			.sort((a, b) => a.startedAt - b.startedAt)
			.slice(0, STATUS_ITEMS_MAX)
			.map(({ name, type, startedAt, depth, tokens, model }) => ({ name, detail: type, startedAt, depth, tokens, ...(model ? { model } : {}) }));
	}

	const clip = (value: unknown, max = 80): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

	/** A turn or a compaction is running. */
	const working = (): boolean => busy || compacting;

	function pushStatus(): void {
		client?.sendStatus();
	}

	function queryStatus(requestChannel: string, schema: string): Promise<Array<Record<string, unknown>> | undefined> {
		const requestId = randomUUID();
		return new Promise((resolveQuery) => {
			const timer = setTimeout(() => {
				pendingStatus.delete(requestId);
				resolveQuery(undefined);
			}, STATUS_TIMEOUT_MS);
			timer.unref();
			pendingStatus.set(requestId, (list) => {
				clearTimeout(timer);
				pendingStatus.delete(requestId);
				resolveQuery(list);
			});
			try {
				pi.events.emit(requestChannel, { schema_version: schema, request_id: requestId, operation: "status", payload: {} });
			} catch {
				clearTimeout(timer);
				pendingStatus.delete(requestId);
				resolveQuery(undefined);
			}
		});
	}

	/** Reads the task list from the task plugin's file; true when it changed. */
	function refreshTasks(): boolean {
		const cwd: string | undefined = ctxRef?.cwd;
		if (!cwd || !sessionId) return false;
		const summary = taskReader.read(taskFileCandidates(cwd, sessionId));
		if (summary === undefined) return false;
		tasks = summary?.open ?? 0;
		tasksDone = summary?.done ?? 0;
		taskItems = summary?.items ?? [];
		return true;
	}

	/** Asks pi-compact-at; undefined when it is not loaded (or not ready), which is normal. */
	function askCompactAt(operation: "status" | "set", extra: Record<string, unknown> = {}): Promise<CompactAtReply | undefined> {
		const requestId = randomUUID();
		return new Promise((resolveAsk) => {
			const timer = setTimeout(() => {
				pendingCompactAt.delete(requestId);
				resolveAsk(undefined);
			}, STATUS_TIMEOUT_MS);
			timer.unref();
			pendingCompactAt.set(requestId, (reply) => {
				clearTimeout(timer);
				pendingCompactAt.delete(requestId);
				resolveAsk(reply);
			});
			try {
				pi.events.emit(COMPACT_REQUEST_CHANNEL, { schema_version: COMPACT_REQUEST_SCHEMA, request_id: requestId, operation, ...extra });
			} catch {
				clearTimeout(timer);
				pendingCompactAt.delete(requestId);
				resolveAsk(undefined);
			}
		});
	}

	/** Takes the limit in force from the extension: a sane token count, or null for none, and where it came from. True when it changed. */
	function takeCompactAt(limit: unknown, source?: unknown): boolean {
		const next = limit === null ? null : typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
		if (next === undefined) return false;
		const fromDefault = next !== null && source === "default";
		if (next === compactAt && fromDefault === compactAtDefault) return false;
		compactAt = next;
		compactAtDefault = fromDefault;
		return true;
	}

	/** True when both status APIs answered. `probe`: also look for pi-compact-at, which is only worth asking after a start or reload. */
	async function refreshCounts(probe = false): Promise<boolean> {
		if (!enabled) return false;
		const myEpoch = epoch;
		const tasksChanged = refreshTasks();
		const [jobList, watchList, limitReply] = await Promise.all([
			queryStatus(JOB_REQUEST_CHANNEL, JOB_REQUEST_SCHEMA),
			queryStatus(WATCH_REQUEST_CHANNEL, WATCH_REQUEST_SCHEMA),
			probe || compactAt !== undefined ? askCompactAt("status") : Promise.resolve(undefined),
		]);
		if (myEpoch !== epoch || !enabled) return false;
		let changed = tasksChanged;
		if (limitReply?.ok && takeCompactAt(limitReply.result?.limit, limitReply.result?.source)) changed = true;
		if (jobList) {
			const running = jobList.filter((task) => task.status === "running");
			const items = running.slice(0, STATUS_ITEMS_MAX).map((task) => ({ name: clip(task.name) || "(unnamed job)" }));
			if (running.length !== jobs || JSON.stringify(items) !== JSON.stringify(jobItems)) {
				jobs = running.length;
				jobItems = items;
				changed = true;
			}
		}
		if (watchList) {
			const running = watchList.filter((watch) => watch.status === "running");
			const items = running.slice(0, STATUS_ITEMS_MAX).map((watch) => {
				const every = typeof watch.every_seconds === "number" ? ` every ${watch.every_seconds}s` : "";
				return { name: clip(watch.name) || "(unnamed watch)", detail: `${String(watch.mode ?? "watch")}${every}` };
			});
			if (running.length !== watches || JSON.stringify(items) !== JSON.stringify(watchItems)) {
				watches = running.length;
				watchItems = items;
				changed = true;
			}
		}
		if (changed) pushStatus();
		return Boolean(jobList && watchList);
	}

	/** Keeps asking after a start or reload until both APIs have answered twice (see STARTUP_COUNT_RETRY_MS). */
	function settleCounts(): void {
		const myEpoch = epoch;
		let answered = 0;
		const attempt = (index: number): void => {
			const delay = STARTUP_COUNT_RETRY_MS[index];
			if (delay === undefined) return;
			settleTimer = setTimeout(async () => {
				if (myEpoch !== epoch || !enabled) return;
				answered = (await refreshCounts(true)) ? answered + 1 : 0;
				// pi-compact-at may simply not be loaded, so its silence only ends the retries with the schedule.
				if (answered < 2 || compactAt === undefined) attempt(index + 1);
			}, delay);
			settleTimer.unref();
		};
		attempt(0);
	}

	// Pi unsubscribes every pi.events.on handler of a runtime on /reload, so
	// subscriptions are made fresh in each runtime and released on shutdown.
	function subscribeBus(): void {
		unsubscribeBus();
		const respond = (schema: string, key: "tasks" | "watches") => (event: AnyCtx) => {
			if (event?.schema_version !== schema || event?.operation !== "status") return;
			const settle = pendingStatus.get(event?.request_id);
			if (!settle) return;
			const list = event?.ok ? event?.result?.[key] : undefined;
			settle(Array.isArray(list) ? list : undefined);
		};
		responseUnsubscribers.push(pi.events.on(JOB_RESPONSE_CHANNEL, respond(JOB_RESPONSE_SCHEMA, "tasks")));
		responseUnsubscribers.push(pi.events.on(WATCH_RESPONSE_CHANNEL, respond(WATCH_RESPONSE_SCHEMA, "watches")));
		responseUnsubscribers.push(
			pi.events.on(COMPACT_RESPONSE_CHANNEL, (event: AnyCtx) => {
				if (event?.schema_version !== COMPACT_RESPONSE_SCHEMA) return;
				pendingCompactAt.get(event?.request_id)?.({
					ok: event?.ok === true,
					result: event?.result,
					...(typeof event?.message === "string" ? { message: event.message } : {}),
					...(typeof event?.error === "string" ? { error: event.error } : {}),
				});
			}),
		);
		responseUnsubscribers.push(
			pi.events.on(COMPACT_CHANGED_CHANNEL, (event: AnyCtx) => {
				if (takeCompactAt(event?.limit, event?.source)) pushStatus();
			}),
		);
		responseUnsubscribers.push(
			pi.events.on(COMPACT_TRIGGERED_CHANNEL, (event: AnyCtx) => {
				const limit = Number(event?.limit);
				const tokens = Number(event?.tokens);
				if (Number.isFinite(limit) && Number.isFinite(tokens)) limitTrigger = { limit, tokens, at: Date.now() };
			}),
		);
		responseUnsubscribers.push(
			pi.events.on("subagents:started", (event: AnyCtx) => {
				if (event?.id) {
					subagentToolModels.startAgent(event.id);
					subagents.set(String(event.id), {
						name: clip(event.description) || clip(event.type) || "subagent",
						type: clip(event.type, 40),
						startedAt: typeof event.startedAt === "number" ? event.startedAt : Date.now(),
						depth: typeof event.depth === "number" ? event.depth : 1,
						tokens: 0,
					});
					pushStatus();
				}
			}),
		);
		responseUnsubscribers.push(
			pi.events.on("subagents:created", (event: AnyCtx) => {
				if (event?.status === "queued") subagentToolModels.startAgent(event.id);
			}),
			pi.events.on("subagents:workflow_started", (event: AnyCtx) => subagentToolModels.startWorkflow(event?.id, event?.toolCallId)),
			pi.events.on("subagents:workflow_settled", (event: AnyCtx) => subagentToolModels.endWorkflow(event?.id)),
		);
		// Show model changes immediately; only token-only status changes need throttling.
		responseUnsubscribers.push(
			pi.events.on("subagents:usage", (event: AnyCtx) => {
				const agent = subagents.get(String(event?.id));
				if (!agent) return;
				const model = subagentToolModels.observe(event?.id, event?.model, event?.workflowId);
				agent.tokens += (Number(event?.usage?.input) || 0) + (Number(event?.usage?.output) || 0);
				if (model && model !== agent.model) {
					agent.model = model;
					pushStatus();
					return;
				}
				if (tokenPushTimer) return;
				tokenPushTimer = setTimeout(() => {
					tokenPushTimer = undefined;
					pushStatus();
				}, TOKEN_PUSH_MS);
				tokenPushTimer.unref();
			}),
		);
		for (const channel of ["subagents:completed", "subagents:failed"]) {
			responseUnsubscribers.push(
				pi.events.on(channel, (event: AnyCtx) => {
					subagentToolModels.endAgent(event?.id);
					if (event?.id && subagents.delete(String(event.id))) pushStatus();
					void refreshCounts();
					if (taskRefreshTimer) clearTimeout(taskRefreshTimer);
					taskRefreshTimer = setTimeout(() => {
						taskRefreshTimer = undefined;
						void refreshCounts();
					}, TASK_REREAD_MS);
					taskRefreshTimer.unref();
				}),
			);
		}
		responseUnsubscribers.push(
			pi.events.on("subagents:disposed", () => {
				subagentToolModels.clear();
				if (subagents.size > 0) {
					subagents.clear();
					pushStatus();
				}
			}),
		);
		responseUnsubscribers.push(pi.events.on("pi-background-tasks:terminal:v1", () => void refreshCounts()));
	}

	function unsubscribeBus(): void {
		if (tokenPushTimer) clearTimeout(tokenPushTimer);
		tokenPushTimer = undefined;
		if (taskRefreshTimer) clearTimeout(taskRefreshTimer);
		taskRefreshTimer = undefined;
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = undefined;
		for (const unsubscribe of responseUnsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				// Already released with the old runtime.
			}
		}
	}

	// ── connection ────────────────────────────────────────────────────────────

	function claimRoot(): boolean {
		const owner = Reflect.get(globalThis, OWNER_KEY);
		if (owner === undefined || owner === self) {
			Reflect.set(globalThis, OWNER_KEY, self);
			return true;
		}
		return false;
	}

	function releaseRoot(): void {
		if (Reflect.get(globalThis, OWNER_KEY) === self) Reflect.deleteProperty(globalThis, OWNER_KEY);
	}

	function bridgeAllowed(ctx: AnyCtx): boolean {
		return process.env.PI_TEAM_CONSOLE?.trim().toLowerCase() !== "off" && ctx.mode !== "print" && ctx.mode !== "json";
	}

	function canRequestShutdown(ctx: AnyCtx): boolean {
		return isRoot && (ctx.mode === "tui" || ctx.mode === "rpc") && bridgeAllowed(ctx) && typeof ctx.shutdown === "function";
	}

	async function handleSessionClose(requestId: string, expiresAt: number, current: () => boolean): Promise<void> {
		if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/.test(requestId)) return;
		const connection = client;
		const id = sessionId;
		const currentEpoch = epoch;
		const send = (result: Pick<Extract<SessionCloseReply, { ok: false }>, "reason"> | true): void => {
			if (client !== connection || epoch !== currentEpoch || !current()) return;
			connection?.send({ type: "sessionCloseResult", requestId, ...(result === true ? { ok: true } : { ok: false, ...result }) });
		};
		if (!connection?.connected || !id || closingSession || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) {
			return send({ reason: "unavailable" });
		}
		const release = beginSessionTransition(id);
		if (!release) return send({ reason: "busy" });
		closingSession = true;
		let accepted = false;
		try {
			const readRegistry = teamRegistrySource();
			const tools = new Set(pi.getAllTools().map((tool) => tool.name));
			const [registry, jobList, watchList] = await Promise.all([
				readRegistry(), queryStatus(JOB_REQUEST_CHANNEL, JOB_REQUEST_SCHEMA), queryStatus(WATCH_REQUEST_CHANNEL, WATCH_REQUEST_SCHEMA),
			]);
			if (registry.some((agent) => agent.status !== "deleted" && agent.sessionId === id)) return send({ reason: "registered" });
			if ((!jobList && tools.has("job_status")) || (!watchList && tools.has("watch_list"))) return send({ reason: "unavailable" });
			const ctx = ctxRef;
			if (!ctx || client !== connection || !current() || epoch !== currentEpoch || Date.now() >= expiresAt ||
				ctx.sessionManager?.getSessionId?.() !== id || !canRequestShutdown(ctx)) return send({ reason: "unavailable" });
			if (working() || waitingForInput || applyingModel || reloadPending || jobs > 0 || watches > 0 || subagents.size > 0 ||
				jobList?.some((item) => item.status === "running") || watchList?.some((item) => item.status === "running") ||
				ctx.isIdle?.() !== true || ctx.hasPendingMessages?.() !== false) return send({ reason: "busy" });
			releaseShutdown = release;
			ctx.shutdown();
			accepted = true;
			send(true);
		} catch {
			send({ reason: "unavailable" });
		} finally {
			if (!accepted) {
				if (releaseShutdown === release) releaseShutdown = undefined;
				release();
				if (epoch === currentEpoch) closingSession = false;
			}
		}
	}

	function startBridge(ctx: AnyCtx): void {
		if (!sessionId || client) return;
		enabled = true;
		closingSession = false;
		epoch++;
		subscribeBus();
		const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
		const tmux = ctx.mode === "tui" && process.stdin.isTTY && process.stdout.isTTY ? tmuxHint(process.env) : undefined;
		client = new BridgeClient({
			socketPath: consolePaths(consoleDir()).socket,
			sessionId,
			cwd: ctx.cwd ?? process.cwd(),
			status: currentStatus,
			...(interactive ? { ephemeral: true } : {}),
			...(tmux ? { tmux } : {}),
			// Child Pi processes can inherit the environment; only the launch ID qualifies.
			...(interactive && process.env.PI_TEAM_CONSOLE_SCRATCH_ID === sessionId ? { scratch: true } : {}),
			onPrompt: (prompt) => handlePrompt(prompt),
			onModelRequest: (request) => void handleModelRequest(request),
			onSessionClose: (requestId, expiresAt, current) => void handleSessionClose(requestId, expiresAt, current),
			onConnectionChange: (connected) => {
				if (ctx.hasUI) ctx.ui.setStatus("pi-team-console", connected ? "🌐 web" : "🌐 web (waiting for hub)");
				if (connected) onConnected();
			},
			onHubError: (message) => {
				if (ctx.hasUI) ctx.ui.notify(`pi-team-console: ${message}`, "warning");
			},
		});
		client.start();
		void refreshCounts(true);
		settleCounts();
	}

	function stopBridge(ctx?: AnyCtx): void {
		enabled = false;
		epoch++;
		client?.stop();
		client = null;
		unsubscribeBus();
		for (const settle of pendingStatus.values()) settle(undefined);
		pendingStatus.clear();
		for (const settle of pendingCompactAt.values()) settle(undefined);
		pendingCompactAt.clear();
		if (ctx?.hasUI) ctx.ui.setStatus("pi-team-console", undefined);
	}

	function onConnected(): void {
		// A prompt may have opened or closed between the hello snapshot and welcome.
		pushStatus();
		registerWebTools();
		const ack = Reflect.get(globalThis, RELOAD_ACK_KEY) as { sessionId: string } | undefined;
		if (ack && ack.sessionId === sessionId) {
			Reflect.deleteProperty(globalThis, RELOAD_ACK_KEY);
			client?.send({ type: "message", role: "note", text: "✅ Reloaded." });
		}
		void refreshCounts();
	}

	// ── prompts from the web ──────────────────────────────────────────────────

	function handlePrompt(prompt: PromptFromWeb): void {
		if (!client) return;
		if (isControlMessage(prompt.text, "/")) {
			void runControl(prompt.text);
			return;
		}
		const text = formatWebPrompt(prompt);
		injected.push(text);
		if (injected.length > 50) injected.shift();
		if (working()) pi.sendUserMessage(text, { deliverAs: "steer" });
		else pi.sendUserMessage(text);
	}

	async function handleModelRequest(request: ModelRequest): Promise<void> {
		const connection = client;
		const ctx = ctxRef;
		if (!connection || !ctx) return;
		const { requestId } = request;
		const resultType = request.type === "modelCatalog" ? "modelCatalogResult" : "modelApplyResult";
		const send = (reply: ModelReply): void => {
			if (client === connection) connection.send(reply);
		};
		const fail = (error: string): void => send({ type: resultType, requestId, ok: false, error });
		if (request.type === "modelCatalog") {
			try {
				const stale = !(await refreshModelCatalog(ctx.modelRegistry));
				if (client !== connection) return;
				const models = pickerModels(ctx).slice(0, MAX_MODEL_OPTIONS).flatMap((model) => modelOption(model) ?? []);
				const current = currentPreset(ctxRef?.model, pi.getThinkingLevel());
				send({ type: "modelCatalogResult", requestId, ok: true, models, stale, ...(current ? { current } : {}) });
			} catch {
				fail("Could not read this agent’s model catalog.");
			}
			return;
		}
		const isBusy = (): boolean => working() || !ctx.isIdle();
		if (isBusy()) return fail("The agent is busy. Wait until it is idle to apply.");
		if (applyingModel) return fail("A model change is already in progress.");
		const preset = parseModelPreset(request.preset);
		if (!preset) return fail("Invalid model preset.");
		applyingModel = true;
		try {
			const model = pickerModels(ctx).find((entry) => modelRef(entry) === preset.ref);
			if (!model) return fail("This model is not available for this agent.");
			if (preset.thinking !== undefined && !thinkingLevels(model).includes(preset.thinking)) return fail("This model does not support the chosen thinking level.");
			const old = currentPreset(ctx.model, pi.getThinkingLevel());
			const switching = old?.ref !== preset.ref;
			if (switching && !(await pi.setModel(model))) return fail("Pi could not switch to this model. Check the provider sign-in.");
			if (client !== connection) return;
			const activeModel = ctxRef?.model;
			if (!activeModel || modelRef(activeModel) !== preset.ref) return fail("The active model changed during this request. Check its current settings.");
			if (preset.thinking !== undefined && pi.getThinkingLevel() !== preset.thinking) {
				if (isBusy()) return fail("The model switched, but the agent started working before the thinking level could be changed.");
				pi.setThinkingLevel(preset.thinking);
			}
			const current = currentPreset(ctxRef?.model, pi.getThinkingLevel());
			if (!current) return fail("Pi did not report the resulting model.");
			send({ type: "modelApplyResult", requestId, ok: true, current });
		} catch {
			fail("Could not apply the selection. The status chip shows the resulting settings.");
		} finally {
			applyingModel = false;
			if (client === connection) pushStatus();
		}
	}

	async function runControl(text: string): Promise<void> {
		const commandClient = client;
		let reply: string;
		try {
			reply = await runControlMessage(text, buildControlEnv(), [...WEB_COMMANDS, compactAtCommand], "/");
		} catch (error) {
			reply = `❌ Command failed: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!commandClient || client !== commandClient) return;
		commandClient.send({ type: "message", role: "note", text: reply });
		pushStatus();
	}

	const compactAtCommand: ControlCommand = {
		name: "compact-at",
		usage: "/compact-at [250k|off|default|global 250k]",
		description: "Show or set the token limit at which the conversation is compacted: for this session, or (global) as the default for sessions without their own",
		run: async (args) => {
			const text = args.trim();
			const missing = "ℹ️ The pi-compact-at extension is not loaded in this agent, so there is no compaction limit. Add it to the extensions list and /reload.";
			const reply = await askCompactAt(text === "" ? "status" : "set", text === "" ? {} : { text });
			if (!reply) return missing;
			if (!reply.ok) return `❌ ${(reply.error ?? "Could not set the limit").slice(0, 300)}`;
			if (takeCompactAt(reply.result?.limit, reply.result?.source)) pushStatus();
			// The extension words the answer, so the TUI and the console say the same thing.
			return (reply.message ?? "Done.").slice(0, 600);
		},
	};

	function buildControlEnv(): ControlEnv {
		const commandClient = client;
		const ctx = ctxRef;
		if (!ctx) throw new Error("the session is not ready yet; try again in a moment");
		return {
			isBusy: working,
			statusLines: () => [],
			currentModel: () => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
			availableModels: () =>
				(ctx.modelRegistry.getAvailable() as Array<{ provider: string; id: string; name?: string }>).map((m) => ({
					ref: `${m.provider}/${m.id}`,
					provider: m.provider,
					id: m.id,
					...(m.name !== undefined ? { name: m.name } : {}),
				})),
			refreshModels: () => refreshModelCatalog(ctx.modelRegistry),
			setModel: async (m) => {
				if (client !== commandClient) throw new Error("the session changed; retry the model command");
				if (working() || !ctx.isIdle()) throw new Error("the agent is busy; retry when idle");
				if (applyingModel) throw new Error("a model change is already in progress");
				const found = ctx.modelRegistry.find(m.provider, m.id);
				if (!found) throw new Error(`model ${m.ref} is no longer available`);
				applyingModel = true;
				try {
					return await pi.setModel(found);
				} finally {
					applyingModel = false;
				}
			},
			currentThinking: () => pi.getThinkingLevel(),
			setThinking: (level) => {
				if (applyingModel) throw new Error("a model change is already in progress");
				pi.setThinkingLevel(level as AnyCtx);
				return pi.getThinkingLevel();
			},
			requestReload: () => {
				if (working()) {
					reloadPending = true;
					return "queued";
				}
				dispatchReload();
				return "now";
			},
			// abort() also cancels a running compaction.
			interrupt: () => {
				if (!working()) return false;
				ctx.abort();
				return true;
			},
			compact: (instructions) => {
				if (working()) return "busy";
				compactAnnounced = true;
				ctx.compact({
					...(instructions ? { customInstructions: instructions } : {}),
					// Success and failure are reported by the session_compact* events below.
					onComplete: () => undefined,
					onError: () => undefined,
				});
				return "started";
			},
		};
	}

	/** Only command handlers may call ctx.reload(), so dispatch the internal command. */
	function dispatchReload(): void {
		if (sessionId) Reflect.set(globalThis, RELOAD_ACK_KEY, { sessionId });
		pi.sendUserMessage("/web-reload", { expandPromptTemplates: true });
	}

	pi.registerCommand("web-reload", {
		description: "Reload Pi (used by the web UI's /reload)",
		handler: async (_args: string, ctx: AnyCtx) => {
			try {
				await ctx.reload();
			} catch (error) {
				Reflect.deleteProperty(globalThis, RELOAD_ACK_KEY);
				throw error;
			}
		},
	});

	// ── agent tools (registered only while connected)

	/** Terminal display for a web tool: a one-line call and a result that shows the card text. */
	function toolRenderers(tool: WebTool) {
		const styleFor = (theme: AnyCtx): Style => ({ fg: (color, value) => theme.fg(color, value), bold: (value) => theme.bold(value) });
		return {
			renderCall(args: AnyCtx, theme: AnyCtx, context: AnyCtx) {
				const component = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
				component.setText(renderCallText(tool, args, styleFor(theme)));
				return component;
			},
			renderResult(result: AnyCtx, options: AnyCtx, theme: AnyCtx, context: AnyCtx) {
				const component = (context?.lastComponent as Text | undefined) ?? new Text("", 0, 0);
				const expandHint = typeof context?.keyHint === "function" ? (context.keyHint("app.tools.expand", "to expand") as string) : undefined;
				component.setText(
					renderResultText(tool, context?.args, result, { expanded: Boolean(options?.expanded), isPartial: Boolean(options?.isPartial), ...(expandHint ? { expandHint } : {}) }, styleFor(theme)),
				);
				return component;
			},
		};
	}

	let requestCounter = 0;
	const nextRequestId = (): string => `${sessionId ?? "session"}-${++requestCounter}`;

	function registerMarkTool(name: "web_request_review" | "web_highlight", kind: "flag" | "highlight"): void {
		const review = kind === "flag";
		pi.registerTool({
			name,
			label: review ? "Request Review In Web UI" : "Highlight In Web UI",
			description: review
				? "Ask the person using the web UI for a decision or review. Posts a card with your title and details in the chat " +
					"and lists it on their review board until they answer. Their reply arrives as a message that starts with " +
					"[Re: <title>]. Use it sparingly, only when you need their input to continue or a decision only they can make; " +
					"for everything else just write your message. Also use it when a person asks to be tagged or notified about something " +
					"that needs their decision. `to` names who it is for: their id, shown as `(id: …)` in the prefix of their messages " +
					"(or see web_list_users). It is required when the web UI has more than one user, and [\"all\"] addresses everyone. " +
					"Never type @name to notify someone; use this tool. " + CARD_IS_THE_MESSAGE
				: "Highlight a key result in the web UI so it stays easy to find: posts a card with your title and details and " +
					"lists it on the board's Highlights tab. Use it sparingly, for a finished result worth keeping (a table, a " +
					"number, a conclusion), not for routine progress. Also use it when a person asks to be tagged, pinged or notified. " +
					"`to` names who it is for: their id, shown as `(id: …)` in the prefix of their messages (or see web_list_users). " +
					"It is required when the web UI has more than one user, and [\"all\"] addresses everyone. " +
					"Never type @name to notify someone; use this tool. " + CARD_IS_THE_MESSAGE,
			promptSnippet: review ? "Ask the web UI user to review or decide something" : "Highlight a key result in the web UI",
			promptGuidelines: [
				"Use web_highlight, or web_request_review when you need their decision, when a web UI user asks you to tag, ping or notify them: pass their id (the value in `(id: …)` in their message prefix) as `to`. Never type @name to notify someone.",
				CARD_GUIDELINE,
			],
			...toolRenderers(name),
			parameters: Type.Object({
				title: Type.String({ description: "One-line summary, at most 100 characters. It becomes the card title and the reply tag." }),
				details: Type.Optional(Type.String({ description: "Markdown body shown in the card: the question, options or the result itself." })),
				to: Type.Optional(
					Type.Array(Type.String(), {
						description: 'User ids this is for (see web_list_users), or ["all"] for everyone. Required unless there is only one user.',
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return fail("The web UI is not connected.");
				try {
					const reply = await client.request({
						type: "flag",
						requestId: nextRequestId(),
						kind,
						title: params.title,
						...(params.details !== undefined ? { details: params.details } : {}),
						...(params.to !== undefined ? { to: params.to } : {}),
					});
					if (reply.type !== "flagResult") return fail("Unexpected answer from the web UI hub.");
					if (!reply.ok) return fail(reply.error ?? "The web UI rejected the request.");
					const text = review
						? "Review requested. The card is your message and the person already reads it in the chat: do not restate or summarize it, and end with at most one short line. The answer will arrive as a message that starts with [Re: " + params.title.trim() + "]."
						: "Highlighted. The card is your message and the person already reads it in the chat: do not restate or summarize it, and end with at most one short line.";
					return { content: [{ type: "text" as const, text }], details: { ok: true } };
				} catch (error) {
					return fail(error instanceof Error ? error.message : String(error));
				}
			},
		});
	}

	function registerWebTools(): void {
		if (toolRegistered) return;
		toolRegistered = true;
		pi.registerTool({
			name: "web_send_image",
			label: "Send Image To Web UI",
			description:
				"Send one image to this session's web UI chat. Use only when the user asks to show an image or chart. " +
				"Provide a local file path or base64 data. PNG, JPEG, GIF and WebP up to 8 MiB are accepted.",
			promptSnippet: "Show an image (chart, screenshot) in the web UI chat",
			...toolRenderers("web_send_image"),
			parameters: Type.Object({
				path: Type.Optional(Type.String({ description: "Local image file path" })),
				base64: Type.Optional(Type.String({ description: "Base64 image data" })),
				filename: Type.Optional(Type.String()),
				caption: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx: AnyCtx) {
				const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return fail("The web UI is not connected.");
				if (Boolean(params.path) === Boolean(params.base64)) return fail("Provide exactly one of path or base64.");
				let bytes: Buffer;
				let filename = params.filename;
				try {
					if (params.path) {
						const file = resolve(ctx?.cwd ?? process.cwd(), params.path);
						const info = await stat(file);
						if (!info.isFile() || info.size > MAX_IMAGE_BYTES) return fail("Image must be a regular file of at most 8 MiB.");
						bytes = await readFile(file);
						filename ??= basename(file);
					} else {
						bytes = Buffer.from(params.base64 as string, "base64");
					}
				} catch (error) {
					return fail(`Could not read the image: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return fail("Image must be non-empty and at most 8 MiB.");
				const mediaType = sniffImage(bytes);
				if (!mediaType) return fail("Not a supported image (PNG, JPEG, GIF or WebP).");
				client.send({
					type: "image",
					mediaType,
					...(filename ? { filename } : {}),
					...(params.caption ? { caption: params.caption } : {}),
					dataBase64: bytes.toString("base64"),
				});
				return { content: [{ type: "text" as const, text: "Image sent to the web UI." }], details: { ok: true, mediaType, bytes: bytes.length } };
			},
		});
		registerMarkTool("web_request_review", "flag");
		registerMarkTool("web_highlight", "highlight");
		pi.registerTool({
			name: "web_list_users",
			label: "List Web UI Users",
			description:
				"List the people who use the web UI, as {id, displayName}. Use it to find the id to pass as `to` in " +
				"web_request_review or web_highlight when a specific person should see an item.",
			promptSnippet: "List web UI user ids and names",
			...toolRenderers("web_list_users"),
			parameters: Type.Object({}),
			async execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: { ok: boolean; error?: string; users?: Array<{ id: string; displayName: string }> } }> {
				const unavailable = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return unavailable("The web UI is not connected.");
				try {
					const reply = await client.request({ type: "listUsers", requestId: nextRequestId() });
					if (reply.type !== "usersResult") return unavailable("Unexpected answer from the web UI hub.");
					const lines = reply.users.map((user) => `${user.id}: ${user.displayName}`);
					return { content: [{ type: "text" as const, text: lines.join("\n") || "No users." }], details: { ok: true, users: reply.users } };
				} catch (error) {
					return unavailable(error instanceof Error ? error.message : String(error));
				}
			},
		});
		try {
			const active = pi.getActiveTools();
			const missing = WEB_TOOL_NAMES.filter((name) => !active.includes(name));
			if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
		} catch {
			// Older Pi versions activate dynamically registered tools on their own.
		}
	}

	// ── mirrored events ───────────────────────────────────────────────────────

	// Pi emits one start/end pair for the outermost blocking UI prompt. Only
	// mirror its presence: titles and answers can contain private data.
	pi.on("ui_prompt_start", async () => {
		if (!isRoot || waitingForInput) return;
		waitingForInput = true;
		pushStatus();
	});
	pi.on("ui_prompt_end", async () => {
		if (!waitingForInput) return;
		waitingForInput = false;
		pushStatus();
	});

	pi.on("agent_start", async (_event: AnyCtx, ctx: AnyCtx) => {
		if (ctx) ctxRef = ctx;
		busy = true;
		pushStatus();
		void refreshCounts();
	});

	pi.on("tool_execution_start", async (event: AnyCtx) => {
		if (!client) return;
		activity = String(event.toolName ?? "").slice(0, 60) || null;
		const detail = toolDetail(String(event.toolName ?? ""), event.args);
		client.send({
			type: "tool",
			label: toolLabel(event.toolName, event.args),
			...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
			toolName: String(event.toolName ?? "").slice(0, 60),
			...(detail ? { detail } : {}),
		});
		pushStatus();
	});

	pi.on("tool_execution_update", async (event: AnyCtx) => {
		if (client && event.toolName === "Agent") subagentToolModels.progress(event.toolCallId, event.partialResult);
	});

	pi.on("tool_execution_end", async (event: AnyCtx) => {
		if (!client) return;
		if (event.toolName === "Agent") subagentToolModels.result(event.toolCallId, event.result);
		activity = null;
		pushStatus();
		if (typeof event.toolCallId === "string") {
			client.send({
				type: "toolEnd",
				toolCallId: event.toolCallId,
				isError: event.isError === true,
				...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
				// A reply learns who it went to from its own result.
				...(event.toolName === "team_reply" && typeof event.result?.details?.to === "string" && event.result.details.to.length <= 60 ? { target: event.result.details.to } : {}),
			});
		}
		if (/^(job_|watch_|Task)/.test(String(event.toolName))) void refreshCounts();
	});

	pi.on("model_select", async () => pushStatus());
	pi.on("thinking_level_select", async () => pushStatus());

	pi.on("message_end", async (event: AnyCtx) => {
		if (!client) return;
		const message = event.message;
		const content = (Array.isArray(message.content) ? message.content : []) as Array<{ type: string; text?: string }>;
		const text = content
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join("")
			.trim();

		if (message.role === "custom") {
			if (message.display === false) return;
			const body = noteBody(message.content);
			client.send({ type: "message", role: "note", text: customNoteText(message.customType, message.details), ...(body ? { body } : {}) });
			void refreshCounts();
			return;
		}
		if (message.role === "user") {
			if (!text) return;
			const index = injected.indexOf(text);
			if (index >= 0) {
				injected.splice(index, 1);
				return;
			}
			const foreign = classifyForeignUserText(text);
			client.send({ type: "message", role: "user", text: foreign.text, author: foreign.author });
			return;
		}
		if (message.role === "assistant") {
			if (message.stopReason === "error") {
				const detail = typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 300) : "request failed";
				client.send({ type: "message", role: "note", text: `⚠️ Provider error: ${detail}` });
			} else if (message.stopReason === "aborted") {
				client.send({ type: "message", role: "note", text: "🛑 Agent interrupted" });
			}
			if (text) client.send({ type: "message", role: "assistant", text });
		}
	});

	// ── compaction ────────────────────────────────────────────────────────────
	// Handlers must return nothing: a return value would cancel or replace another extension's compaction.

	pi.on("session_before_compact", async (event: AnyCtx) => {
		compacting = true;
		if (!compactAnnounced && client) {
			const trigger = limitTrigger && Date.now() - limitTrigger.at < LIMIT_TRIGGER_TTL_MS ? limitTrigger : undefined;
			const why = trigger
				? ` (the context reached your ${formatLimit(trigger.limit)} limit, at ${formatLimit(trigger.tokens)})`
				: event?.reason === "threshold"
					? " (the context is nearly full)"
					: event?.reason === "overflow"
						? " (the context overflowed; the turn is retried afterwards)"
						: event?.reason === "manual"
							? " (requested manually)"
							: "";
			client.send({ type: "message", role: "note", text: `🗜️ Compacting the conversation${why}…` });
		}
		compactAnnounced = false;
		limitTrigger = undefined;
		pushStatus();
	});

	pi.on("session_compact", async (event: AnyCtx) => {
		endCompaction();
		const before = Number(event?.compactionEntry?.tokensBefore);
		const detail = Number.isFinite(before) && before > 0 ? ` (it was ${Math.round(before / 1000)}k tokens)` : "";
		client?.send({ type: "message", role: "note", text: `✅ Conversation compacted${detail}.` });
	});

	pi.on("session_compact_failed", async (event: AnyCtx) => {
		endCompaction();
		const text = event?.aborted ? "🛑 Compaction cancelled." : `⚠️ ${String(event?.errorMessage ?? "Compaction failed").slice(0, 300)}`;
		client?.send({ type: "message", role: "note", text });
	});

	function endCompaction(): void {
		compacting = false;
		compactAnnounced = false;
		pushStatus();
		if (reloadPending && !busy) {
			reloadPending = false;
			dispatchReload();
		}
	}

	pi.on("agent_settled", async () => {
		busy = false;
		activity = null;
		pushStatus();
		void refreshCounts();
		if (reloadPending) {
			reloadPending = false;
			dispatchReload();
		}
	});

	// ── lifecycle ─────────────────────────────────────────────────────────────

	pi.on("session_start", async (event: AnyCtx, ctx: AnyCtx) => {
		ctxRef = ctx;
		sessionId = ctx.sessionManager?.getSessionId?.() ?? null;
		busy = false;
		waitingForInput = false;
		compacting = false;
		compactAnnounced = false;
		activity = null;
		taskReader.forget();
		tasks = 0;
		tasksDone = 0;
		taskItems = [];
		// Every root session connects by default when a hub is configured on this
		// machine; with no config the extension stays inert. /web stop lasts until
		// the next session start or reload.
		isRoot = claimRoot();
		if (isRoot && bridgeAllowed(ctx) && existsSync(consolePaths(consoleDir()).config)) startBridge(ctx);
		void event;
	});

	pi.on("session_shutdown", async () => {
		releaseShutdown?.();
		releaseShutdown = undefined;
		stopBridge();
		releaseRoot();
		isRoot = false;
		waitingForInput = false;
		ctxRef = null;
		sessionId = null;
	});

	pi.registerCommand("web", {
		description: "Connect this session to the pi-team-console hub: /web start | stop | status",
		handler: async (args: string, ctx: AnyCtx) => {
			ctxRef = ctx;
			const sub = (args ?? "").trim().split(/\s+/)[0] || "status";
			const say = (text: string, level: "info" | "warning" | "error" = "info"): void => {
				if (ctx.hasUI) ctx.ui.notify(text, level);
			};
			if (sub === "start") {
				if (client) return say("Already connected to the web hub.");
				if (!bridgeAllowed(ctx)) return say("Team Console is disabled for this session.", "warning");
				if (!isRoot) return say("This is not the main session of its process (for example a subagent), so it does not connect.", "warning");
				sessionId = ctx.sessionManager?.getSessionId?.() ?? sessionId;
				startBridge(ctx);
				return say(`Connecting to the web hub at ${consolePaths(consoleDir()).socket}. If it is not running, start it with \`pi-team-console serve\`; this session reconnects automatically.`);
			}
			if (sub === "stop") {
				if (!client) return say("Not connected.");
				stopBridge(ctx);
				return say("Disconnected from the web hub.");
			}
			if (sub === "status") {
				return say(client ? (client.connected ? "Connected to the web hub." : "Waiting for the web hub (retrying).") : (existsSync(consolePaths(consoleDir()).config) ? "Not connected. Use /web start." : "Not connected: no web UI config on this machine (run pi-team-console init)."));
			}
			return say("Usage: /web start | stop | status", "warning");
		},
	});
}
