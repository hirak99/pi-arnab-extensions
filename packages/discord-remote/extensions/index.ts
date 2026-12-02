/**
 * pi-discord-remote — control this Pi session from Discord
 *
 * Each /discord start creates a fresh text channel named after the
 * current working directory + date (e.g. "kaleidoscope-may09").  On stop
 * (or session shutdown) the channel is deleted to stay within Discord's
 * per-server channel limit.
 *
 * Bot permissions required:
 *   • Read/Send Messages, Add Reactions  (existing)
 *   • Manage Channels                    (new — for create + rename)
 *
 * Commands:
 *   /discord setup       — interactive setup (token, guildId, categoryId, allowed users)
 *   /discord start       — create channel + connect
 *   /discord stop        — delete channel + disconnect
 *   /discord status      — show connection state
 *   /discord open-config — edit config.json in the editor
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  Client,
  ChannelType,
  GatewayIntentBits,
  Partials,
  type Message,
  type TextChannel,
} from "discord.js";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";

import {
  loadConfig,
  loadEffectiveConfig,
  loadChannelBindings,
  saveChannelBinding,
  saveConfig,
  CONFIG_FILE,
  defaultConfigTemplate,
} from "./config.js";
import { refreshLiveConfig } from "./config.js";
import type { Config } from "./config.js";
import {
  makeChannelName,
  makeStaticChannelName,
  splitMessage,
  toolLabel,
  isAbortLikeError,
  sleep,
  withTimeout,
  formatErrorForDiscord,
} from "./helpers.js";
import { colorStatus } from "./status-color.js";
import { detectImageMediaType, formatByteSize } from "./image-metadata.js";
import { ReloadDispatcher } from "./reload-dispatcher.js";
import { CONTROL_COMMANDS, isControlMessage, runControlMessage } from "./control-commands.js";
import type { ControlEnv } from "./control-commands.js";

// ─── Reconnection constants ──────────────────────────────────────────────────
const RECONNECT_BASE_DELAY_MS = 2_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
const RECONNECT_MAX_ATTEMPTS = 10;
/** Grace before checking a bridged (reload-surviving) client's liveness, so an
 * in-flight login is not destroyed prematurely. */
const RELOAD_LIVENESS_GRACE_MS = 5_000;

interface RunningSubagent {
  type?: string;
  description?: string;
  reported: boolean;
}

interface BackgroundTask {
  id: string;
  name?: string;
  description?: string;
  status?: string;
}

interface RunningBackgroundTask {
  id: string;
  name?: string;
  description?: string;
  source: "tasks" | "jobs";
  reported: boolean;
}

interface WatchSnapshot {
  id: string;
  name: string;
  mode: "poll" | "stream";
  status: "running" | "paused" | "stopped";
  every_seconds?: number | null;
  broken?: boolean;
  restart_attempt?: number;
}

interface DisplayWatch extends WatchSnapshot {
  reported: boolean;
}

interface ActivityBridgeState {
  subagentsAvailable: boolean;
  runningSubagents: Map<string, RunningSubagent>;
  runningBackgroundTasks: Map<string, RunningBackgroundTask>;
  settledBackgroundTaskIds: Set<string>;
  watches: Map<string, DisplayWatch>;
}

interface ActivityBusHandoff {
  activity: ReloadDispatcher<{ channel: string; event: any }>;
  responses: Map<string, ReloadDispatcher<any>>;
  subscriptions: Array<() => void>;
}

interface GatewayHandoff {
  client: Client;
  messages: ReloadDispatcher<Message>;
  errors: ReloadDispatcher<Error>;
  disconnects: ReloadDispatcher<unknown>;
  detachTransport: () => void;
}

interface ReloadBridge {
  client: Client;
  config: Config;
  activeChannelId: string | null;
  sessionChannelName: string | null;
  sessionId: string | null;
  root: string;
  gateway?: GatewayHandoff;
  activityBus?: ActivityBusHandoff;
  activityReports?: ReloadDispatcher<string>;
  activityState?: ActivityBridgeState;
  reconnectAttempt?: number;
  reconnectFailed?: boolean;
  reconnectRemainingMs?: number | null;
  pendingReplyChannelId?: string | null;
  pendingReplyUserId?: string | null;
  injectedQueue?: string[];
}

interface ImageSendResult {
  ok: boolean;
  sentAs?: "path" | "url" | "base64";
  error?: string;
  source?: string;
  filename?: string;
  mediaType?: string;
  size?: number;
  destination?: string;
}

const RELOAD_BRIDGE_KEY = Symbol.for("pi-discord-remote.reload-bridge");

function peekReloadBridge(): ReloadBridge | null {
  return (Reflect.get(globalThis, RELOAD_BRIDGE_KEY) ?? null) as ReloadBridge | null;
}

function takeReloadBridge(): ReloadBridge | null {
  const bridge = (Reflect.get(globalThis, RELOAD_BRIDGE_KEY) ?? null) as ReloadBridge | null;
  Reflect.deleteProperty(globalThis, RELOAD_BRIDGE_KEY);
  return bridge;
}

function storeReloadBridge(bridge: ReloadBridge): void {
  Reflect.set(globalThis, RELOAD_BRIDGE_KEY, bridge);
}

// Pi creates a new extension runtime on /reload. Keep only the live transport
// across that boundary; old listeners and contexts must never survive it.
let activeSessionId: string | null = null;
let activeRoot: string | null = null;

// ─── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  /** Mutable runtime state — never persisted to disk. */
  interface RuntimeState {
    /** The channel ID this session is listening on (created or fallback). */
    activeChannelId: string | null;
    /** Channel name at creation time (for display). */
    sessionChannelName: string | null;
  }

  let client: Client | null = null;
  let gateway: GatewayHandoff | undefined;
  let activeConfig: Config | null = null;
  const runtime: RuntimeState = { activeChannelId: null, sessionChannelName: null };

  let agentBusy = false;
  // Latest Pi context for control commands (!status, !model, !!). Refreshed by
  // session_start and every agent event; a reload creates a fresh runtime that
  // captures its own, so a stale one is never used across a reload.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let controlCtx: any = null;
  let reloadPending = false;
  let pendingReplyChannelId: string | null = null;
  let pendingReplyUserId: string | null = null;
  let postedThinkingNotice = false;
  let postedAssistantReply = false;
  // Provider-error tracking across Pi's automatic retries. agent_end fires after
  // every failed attempt (and Pi may retry afterwards), so this is reset only
  // on success or when the run settles — never at agent_start.
  let providerErrorCount = 0;
  let lastProviderError: string | null = null;
  let providerErrorUserId: string | null = null;
  let lastImageArtifactPath: string | null = null;
  let discordTypingActive = false;
  let discordTypingTimer: ReturnType<typeof setTimeout> | null = null;
  const DISCORD_TYPING_REFRESH_MS = 8_000;
  // Raw texts of prompts we injected from Discord, awaiting their message_end.
  // Used to keep echo from bouncing Discord-originated messages back to Discord.
  const injectedQueue: string[] = [];

  // Visual turn boundary in the channel. Unicode box-drawing horizontal line —
  // renders as a line unconditionally, unlike '---' which depends on Discord's
  // markdown parsing.
  const TURN_DIVIDER = "────────────────────";

  // ── Reconnection state ────────────────────────────────────────────────
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDueAt: number | null = null;
  let isShuttingDown = false;
  let reconnectFailed = false;
  let connectionTransition: Promise<void> | null = null;
  let lifecycleEpoch = 0;
  // Captured at connect time so reconnect can reuse them
  let connectNotify: ((msg: string, level: "success" | "error" | "warning" | "info") => void) | null = null;
  let connectSetStatus: ((key: string, val: string | undefined) => void) | null = null;
  let reloadLivenessTimer: ReturnType<typeof setTimeout> | null = null;

  function clearReloadLivenessTimer(): void {
    if (reloadLivenessTimer) {
      clearTimeout(reloadLivenessTimer);
      reloadLivenessTimer = null;
    }
  }

  // ── Optional activity tracking (pi-subagents, pi-background-tasks, pi-watch)
  // All integrations use only the shared pi.events bus. Missing plugins
  // therefore leave these features inert without imports or startup errors.
  let subagentsAvailable = false;
  const runningSubagents = new Map<string, RunningSubagent>();

  const BG_REQUEST_CHANNEL = "pi-background-tasks:request:v1";
  const BG_RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
  const BG_TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";
  const BG_REQUEST_SCHEMA = "pi-background-tasks.extension-request.v1";
  const BG_RESPONSE_SCHEMA = "pi-background-tasks.extension-response.v1";
  const BG_TERMINAL_SCHEMA = "pi-background-tasks.extension-terminal.v1";
  const JOB_REQUEST_CHANNEL = "pi-background-jobs:request:v1";
  const JOB_RESPONSE_CHANNEL = "pi-background-jobs:response:v1";
  const JOB_REQUEST_SCHEMA = "pi-background-jobs.extension-request.v1";
  const JOB_RESPONSE_SCHEMA = "pi-background-jobs.extension-response.v1";
  const JOB_FINISHED_CUSTOM_TYPE = "background-job-finished";
  const BG_FINISHED_CUSTOM_TYPE = "background-task-notification";

  const runningBackgroundTasks = new Map<string, RunningBackgroundTask>();
  const settledBackgroundTaskIds = new Set<string>();
  const pendingBackgroundStatusRequests = new Map<
    string,
    (tasks: BackgroundTask[] | undefined) => void
  >();
  const pendingJobStatusRequests = new Map<
    string,
    (tasks: BackgroundTask[] | undefined) => void
  >();

  const WATCH_REQUEST_CHANNEL = "pi-watch:request:v1";
  const WATCH_RESPONSE_CHANNEL = "pi-watch:response:v1";
  const WATCH_REQUEST_SCHEMA = "pi-watch.extension-request.v1";
  const WATCH_RESPONSE_SCHEMA = "pi-watch.extension-response.v1";

  const watches = new Map<string, DisplayWatch>();
  const pendingWatchStatusRequests = new Map<
    string,
    (watches: WatchSnapshot[] | undefined) => void
  >();
  const bridgedActivityReports = peekReloadBridge()?.activityReports;
  let activityReports = bridgedActivityReports ?? new ReloadDispatcher<string>();

  function activityLabel(value: string | undefined, fallback: string): string {
    const label = value?.trim() || fallback;
    return label.length > 80 ? label.slice(0, 80) + "…" : label;
  }

  function customNotificationLabel(customType: unknown, details: unknown): string {
    const type = activityLabel(typeof customType === "string" ? customType : undefined, "custom");
    const record = details !== null && typeof details === "object" && !Array.isArray(details)
      ? details as Record<string, unknown>
      : {};
    const stringDetail = (...keys: string[]): string | undefined => {
      for (const key of keys) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
      return undefined;
    };
    const label = stringDetail("senderName", "description", "name");
    const status = stringDetail("status");
    const identifier = stringDetail("messageId", "id");
    const summary = [
      label ? activityLabel(label, "") : undefined,
      status ? activityLabel(status, "") : undefined,
      identifier ? `${identifier.length > 12 ? `${identifier.slice(0, 8)}…` : identifier}` : undefined,
    ].filter((value): value is string => value !== undefined);
    return `🔔 **${type}**${summary.length ? ` · ${summary.join(" · ")}` : ""}`;
  }

  // Display name for a subagent: its short task description wins, falling
  // back to the agent type, then to a generic label.
  function subagentLabel(meta: RunningSubagent | undefined): string {
    return activityLabel(meta?.description, meta?.type?.trim() || "subagent");
  }

  function backgroundTaskLabel(meta: BackgroundTask | RunningBackgroundTask): string {
    return activityLabel(meta.name?.trim() || meta.description, meta.id || "Background task");
  }

  const ACTIVITY_CHANNELS = [
    "subagents:ready",
    "subagents:started",
    "subagents:completed",
    "subagents:failed",
    "subagents:disposed",
    BG_TERMINAL_CHANNEL,
  ];
  const STATUS_RESPONSE_CHANNELS = [BG_RESPONSE_CHANNEL, JOB_RESPONSE_CHANNEL, WATCH_RESPONSE_CHANNEL];
  const bridgedActivityBus = peekReloadBridge()?.activityBus;
  let activityBus: ActivityBusHandoff = bridgedActivityBus ?? {
    activity: new ReloadDispatcher<{ channel: string; event: any }>(),
    responses: new Map<string, ReloadDispatcher<any>>(),
    subscriptions: [],
  };

  // Pi unsubscribes every pi.events.on() handler of a runtime when /reload
  // invalidates it, so handlers registered by a previous runtime cannot be
  // carried across a reload. The dispatchers (and any events buffered in them)
  // are what the bridge preserves; each runtime attaches its own subscriptions.
  // Releasing the inherited ones first is idempotent and also prevents double
  // delivery on a Pi version that leaves them active.
  function subscribeActivityBus(): void {
    for (const unsubscribe of activityBus.subscriptions.splice(0)) {
      try { unsubscribe(); } catch { /* already released with the old runtime */ }
    }
    for (const channel of ACTIVITY_CHANNELS) {
      activityBus.subscriptions.push(pi.events.on(channel, (event: any) =>
        activityBus.activity.publish({ channel, event }),
      ));
    }
    for (const channel of STATUS_RESPONSE_CHANNELS) {
      let dispatcher = activityBus.responses.get(channel);
      if (!dispatcher) {
        dispatcher = new ReloadDispatcher<any>();
        activityBus.responses.set(channel, dispatcher);
      }
      const target = dispatcher;
      activityBus.subscriptions.push(pi.events.on(channel, (event: any) => target.publish(event)));
    }
  }

  function bindActivityBus(): void {
    activityBus.activity.bind(handleActivityEvent);
    for (const [channel, dispatcher] of activityBus.responses) {
      dispatcher.bind((event) => handleActivityEvent({ channel, event }));
    }
  }

  function detachActivityBus(bus: ActivityBusHandoff): void {
    bus.activity.detach();
    for (const dispatcher of bus.responses.values()) dispatcher.detach();
  }

  function handleActivityEvent({ channel, event }: { channel: string; event: any }): Promise<void> | undefined {
    if (channel === "subagents:ready") {
      subagentsAvailable = true;
    } else if (channel === "subagents:started") {
      if (event?.id) {
        runningSubagents.set(event.id, {
          type: event?.type,
          description: event?.description,
          reported: false,
        });
      }
    } else if (channel === "subagents:completed") {
      return onSubagentSettled(event, true);
    } else if (channel === "subagents:failed") {
      return onSubagentSettled(event, false);
    } else if (channel === "subagents:disposed") {
      subagentsAvailable = false;
      runningSubagents.clear();
    } else if (channel === BG_RESPONSE_CHANNEL) {
      if (event?.schema_version !== BG_RESPONSE_SCHEMA || event?.operation !== "status") return;
      const settle = pendingBackgroundStatusRequests.get(event?.request_id);
      if (!settle) return;
      if (!event?.ok) {
        settle(undefined);
        return;
      }
      const tasks = event?.result?.tasks;
      if (!Array.isArray(tasks)) return;
      settle(tasks.filter((task: any): task is BackgroundTask => typeof task?.id === "string" && task.id.length > 0));
    } else if (channel === JOB_RESPONSE_CHANNEL) {
      if (event?.schema_version !== JOB_RESPONSE_SCHEMA || event?.operation !== "status") return;
      const settle = pendingJobStatusRequests.get(event?.request_id);
      if (!settle) return;
      if (!event?.ok) {
        settle(undefined);
        return;
      }
      const tasks = event?.result?.tasks;
      if (!Array.isArray(tasks)) return;
      settle(tasks.filter((task: any): task is BackgroundTask => typeof task?.id === "string" && task.id.length > 0));
    } else if (channel === WATCH_RESPONSE_CHANNEL) {
      if (event?.schema_version !== WATCH_RESPONSE_SCHEMA || event?.operation !== "status") return;
      const settle = pendingWatchStatusRequests.get(event?.request_id);
      if (!settle) return;
      if (!event?.ok) {
        settle(undefined);
        return;
      }
      const snapshots = event?.result?.watches;
      if (!Array.isArray(snapshots)) return;
      settle(snapshots.filter((watch: any): watch is WatchSnapshot =>
        typeof watch?.id === "string" &&
        watch.id.length > 0 &&
        typeof watch?.name === "string" &&
        (watch?.mode === "poll" || watch?.mode === "stream") &&
        (watch?.status === "running" || watch?.status === "paused" || watch?.status === "stopped"),
      ));
    } else if (channel === BG_TERMINAL_CHANNEL) {
      return onBackgroundTaskSettled(event);
    }
  }

  function disposeActivityBus(bus: ActivityBusHandoff): void {
    detachActivityBus(bus);
    for (const dispatcher of bus.responses.values()) dispatcher.dispose();
    bus.activity.dispose();
    bus.responses.clear();
    for (const unsubscribe of bus.subscriptions.splice(0)) unsubscribe();
  }

  subscribeActivityBus();
  if (!bridgedActivityBus) bindActivityBus();
  if (!bridgedActivityReports) activityReports.bind(sendActivityStatus);

  async function discardReloadBridge(preserved: ReloadBridge): Promise<void> {
    if (preserved.activityBus) {
      disposeActivityBus(preserved.activityBus);
      if (activityBus === preserved.activityBus) {
        activityBus = {
          activity: new ReloadDispatcher<{ channel: string; event: any }>(),
          responses: new Map<string, ReloadDispatcher<any>>(),
          subscriptions: [],
        };
        subscribeActivityBus();
        bindActivityBus();
      }
    }
    disposeGateway(preserved.gateway);
    if (preserved.activityReports) {
      preserved.activityReports.dispose();
      if (activityReports === preserved.activityReports) {
        activityReports = new ReloadDispatcher<string>();
        activityReports.bind(sendActivityStatus);
      }
    }
    await preserved.client.destroy().catch(() => {});
  }

  function queueActivityReport(text: string): Promise<void> {
    return activityReports.publish(text);
  }

  function onSubagentSettled(event: any, succeeded: boolean): Promise<void> | undefined {
    if (!event?.id) return;
    const meta = runningSubagents.get(event.id);
    // Unknown id — either never tracked or already settled. Ignore.
    if (!meta) return;
    runningSubagents.delete(event.id);
    // Always announce completion, including agents that started and finished
    // within one turn and agents that finish after Pi has become idle.
    return queueActivityReport(`${succeeded ? "✅ Finished" : "❌ Failed"}: ${subagentLabel(meta)}`);
  }

  // A status response from pi-background-tasks is produced in a microtask.
  // The fallback therefore gives an installed plugin a chance to answer while
  // resolving immediately enough to stay invisible when no plugin is present.
  function queryBackgroundTasks(): Promise<BackgroundTask[] | undefined> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      const settle = (tasks: BackgroundTask[] | undefined): void => {
        if (settled) return;
        settled = true;
        pendingBackgroundStatusRequests.delete(requestId);
        resolve(tasks);
      };
      pendingBackgroundStatusRequests.set(requestId, settle);
      try {
        pi.events.emit(BG_REQUEST_CHANNEL, {
          schema_version: BG_REQUEST_SCHEMA,
          request_id: requestId,
          operation: "status",
          payload: {},
        });
      } catch {
        settle(undefined);
        return;
      }
      queueMicrotask(() => settle(undefined));
    });
  }

  async function refreshRunningBackgroundTasks(): Promise<void> {
    const [legacyTasks, jobs] = await Promise.all([queryBackgroundTasks(), queryBackgroundJobs()]);
    if (!legacyTasks && !jobs) return;
    const next = new Map<string, RunningBackgroundTask>();
    const preserve = (source: "tasks" | "jobs"): void => {
      for (const [id, task] of runningBackgroundTasks) {
        if (task.source === source && !settledBackgroundTaskIds.has(id)) next.set(id, task);
      }
    };
    const apply = (tasks: BackgroundTask[], source: "tasks" | "jobs"): void => {
      for (const task of tasks) {
        if (task.status !== "running" || settledBackgroundTaskIds.has(task.id)) continue;
        const previous = runningBackgroundTasks.get(task.id);
        next.set(task.id, {
          id: task.id,
          name: task.name,
          description: task.description,
          source,
          reported: previous?.reported ?? false,
        });
      }
    };
    // An absent or malformed provider preserves only its own last snapshot.
    if (legacyTasks) apply(legacyTasks, "tasks"); else preserve("tasks");
    if (jobs) apply(jobs, "jobs"); else preserve("jobs");
    runningBackgroundTasks.clear();
    for (const [id, task] of next) runningBackgroundTasks.set(id, task);
  }

  function queryBackgroundJobs(): Promise<BackgroundTask[] | undefined> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      const settle = (tasks: BackgroundTask[] | undefined): void => {
        if (settled) return;
        settled = true;
        pendingJobStatusRequests.delete(requestId);
        resolve(tasks);
      };
      pendingJobStatusRequests.set(requestId, settle);
      try {
        pi.events.emit(JOB_REQUEST_CHANNEL, {
          schema_version: JOB_REQUEST_SCHEMA,
          request_id: requestId,
          operation: "status",
          payload: {},
        });
      } catch {
        settle(undefined);
        return;
      }
      queueMicrotask(() => settle(undefined));
    });
  }

  // pi-watch answers with every durable watch, including paused and stopped
  // definitions. As with background tasks, an absent plugin leaves the last
  // successful snapshot untouched and never affects the other sections.
  function queryWatches(): Promise<WatchSnapshot[] | undefined> {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      const settle = (snapshots: WatchSnapshot[] | undefined): void => {
        if (settled) return;
        settled = true;
        pendingWatchStatusRequests.delete(requestId);
        resolve(snapshots);
      };
      pendingWatchStatusRequests.set(requestId, settle);
      try {
        pi.events.emit(WATCH_REQUEST_CHANNEL, {
          schema_version: WATCH_REQUEST_SCHEMA,
          request_id: requestId,
          operation: "status",
          payload: {},
        });
      } catch {
        settle(undefined);
        return;
      }
      queueMicrotask(() => settle(undefined));
    });
  }

  async function refreshWatches(): Promise<void> {
    const snapshots = await queryWatches();
    if (!snapshots) return;
    const next = new Map<string, DisplayWatch>();
    for (const watch of snapshots) {
      next.set(watch.id, {
        ...watch,
        reported: watches.get(watch.id)?.reported ?? false,
      });
    }
    watches.clear();
    for (const [id, watch] of next) watches.set(id, watch);
  }

  function formatWatchInterval(seconds: number | null | undefined): string | null {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
    if (seconds < 120) return `${seconds}s`;
    if (seconds % 3600 === 0) return `${seconds / 3600}h`;
    if (seconds % 60 === 0) return `${seconds / 60}m`;
    return `${seconds}s`;
  }

  function watchActivityLine(watch: DisplayWatch): string {
    const name = activityLabel(watch.name, watch.id);
    const base = `${name} · ${watch.mode}`;
    if (watch.broken) {
      const retry = typeof watch.restart_attempt === "number" && watch.restart_attempt > 0
        ? `, retry #${watch.restart_attempt}`
        : "";
      return `👀 (Broken${retry}) ${base}`;
    }
    if (watch.status === "paused") return `👀 (Paused) ${base}`;
    if (watch.status === "stopped") return `👀 (Stopped) ${base}`;
    const interval = watch.mode === "poll" ? formatWatchInterval(watch.every_seconds) : null;
    const marker = watch.reported ? "" : "(New) ";
    watch.reported = true;
    return `👀 ${marker}${base}${interval ? ` · every ${interval}` : ""}`;
  }

  function settleBackgroundTask(task: BackgroundTask | undefined): Promise<void> | undefined {
    if (!task?.id || settledBackgroundTaskIds.has(task.id)) return;
    let prefix: string;
    if (task.status === "completed") prefix = "✅ Finished";
    else if (task.status === "failed") prefix = "❌ Failed";
    else if (task.status === "killed") prefix = "🛑 Stopped";
    else return;

    settledBackgroundTaskIds.add(task.id);
    runningBackgroundTasks.delete(task.id);
    // Terminal snapshots carry their own metadata, so even short-lived jobs
    // that never appeared in a running snapshot get immediate feedback.
    return queueActivityReport(`${prefix}: ${backgroundTaskLabel(task)}`);
  }

  function onBackgroundTaskSettled(event: any): Promise<void> | undefined {
    if (event?.schema_version !== BG_TERMINAL_SCHEMA) return;
    return settleBackgroundTask(event?.task as BackgroundTask | undefined);
  }

  // ── Shared send helpers ──────────────────────────────────────────────────

  // Where activity should be mirrored right now: the channel that started the
  // current turn, or — when echo is enabled — the session channel for turns
  // typed in the pi terminal.
  function mirrorTargetChannelId(): string | null {
    return pendingReplyChannelId ?? (activeConfig?.echo ? runtime.activeChannelId : null);
  }

  function stopDiscordTyping(): void {
    discordTypingActive = false;
    if (discordTypingTimer) {
      clearTimeout(discordTypingTimer);
      discordTypingTimer = null;
    }
  }

  async function sendDiscordTyping(): Promise<void> {
    const channelId = mirrorTargetChannelId();
    if (!client || !channelId) return;
    try {
      const channel = (await client.channels.fetch(channelId)) as TextChannel | null;
      if (channel?.isTextBased()) await channel.sendTyping();
    } catch (err) {
      console.error("[pi-discord-remote] Failed to send typing indicator:", err);
    }
  }

  function scheduleDiscordTypingRefresh(): void {
    if (!discordTypingActive || discordTypingTimer) return;
    discordTypingTimer = setTimeout(() => {
      discordTypingTimer = null;
      if (!discordTypingActive) return;
      void sendDiscordTyping().finally(scheduleDiscordTypingRefresh);
    }, DISCORD_TYPING_REFRESH_MS);
    discordTypingTimer.unref();
  }

  // Pi's built-in Working indicator appears at turn_start and disappears at
  // agent_end. Discord typing expires after roughly ten seconds, so refresh it
  // while that same lifecycle is active. There is no Discord API to retract an
  // already-sent typing indicator immediately.
  async function startDiscordTyping(): Promise<void> {
    if (discordTypingActive || !client || !mirrorTargetChannelId()) return;
    discordTypingActive = true;
    await sendDiscordTyping();
    scheduleDiscordTypingRefresh();
  }

  async function sendToActiveChannel(text: string, targetChannelId?: string): Promise<void> {
    const channelId = targetChannelId ?? mirrorTargetChannelId();
    if (!client || !channelId) return;
    try {
      const channel = (await client.channels.fetch(channelId)) as TextChannel | null;
      if (!channel?.isTextBased()) return;
      await (channel as TextChannel).send(text);
      if (discordTypingActive) await sendDiscordTyping();
    } catch (err) {
      console.error("[pi-discord-remote] Failed to send message:", err);
    }
  }

  // Activity updates belong to the persistent session channel, including
  // completions that arrive after the originating turn's reply state is cleared.
  async function sendActivityStatus(text: string): Promise<void> {
    await sendToActiveChannel(text, runtime.activeChannelId ?? mirrorTargetChannelId() ?? undefined);
  }

  // Snapshot all activity at each agent_end. New entries are marked only in
  // their first snapshot; subsequent snapshots omit the marker.
  async function postRunningActivity(): Promise<void> {
    const lines: string[] = [];
    if (subagentsAvailable) {
      for (const meta of runningSubagents.values()) {
        const marker = meta.reported ? "" : "(New) ";
        meta.reported = true;
        lines.push(`🤖 ${marker}${subagentLabel(meta)}`);
      }
    }
    for (const meta of runningBackgroundTasks.values()) {
      const marker = meta.reported ? "" : "(New) ";
      meta.reported = true;
      lines.push(`🧵 ${marker}${backgroundTaskLabel(meta)}`);
    }
    for (const watch of watches.values()) lines.push(watchActivityLine(watch));
    if (lines.length === 0) return;
    for (const chunk of splitMessage(["Running -", ...lines].join("\n"))) {
      await queueActivityReport(chunk);
    }
  }

  function getTargetChannelId(overrideChannelId?: string): string | null {
    const override = overrideChannelId?.trim();
    return override || runtime.activeChannelId || activeConfig?.channelId || pendingReplyChannelId || null;
  }

  async function sendMessageViaDiscordRest(params: {
    channelId: string;
    token: string;
    content?: string;
    filename?: string;
    mediaType?: string;
    bytes?: Buffer;
  }): Promise<{ ok: boolean; error?: string }> {
    const url = `https://discord.com/api/v10/channels/${params.channelId}/messages`;
    const form = new FormData();

    if (params.bytes) {
      const fileName = params.filename ?? "image.png";
      const type = params.mediaType ?? "image/png";
      const payload = {
        content: params.content ?? "",
        attachments: [{ id: 0, filename: fileName }],
      };
      form.append("payload_json", JSON.stringify(payload));
      form.append("files[0]", new Blob([new Uint8Array(params.bytes)], { type }), fileName);
    } else {
      form.append("content", params.content ?? "");
    }

    const resp = await withTimeout(
      fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bot ${params.token}`,
        },
        body: form,
      }),
      20_000,
      "discord_rest_send",
    );

    if (!resp.ok) {
      const body = await resp.text().catch(() => "");
      if (resp.status === 404) return { ok: false, error: `unknown_channel:${params.channelId}` };
      return { ok: false, error: `discord_http_${resp.status}:${body.slice(0, 200)}` };
    }

    return { ok: true };
  }

  async function sendAttachmentToActiveChannel(params: {
    channelId?: string;
    path?: string;
    url?: string;
    base64?: string;
    mediaType?: string;
    filename?: string;
    caption?: string;
  }): Promise<ImageSendResult> {
    const targetChannelId = getTargetChannelId(params.channelId);
    if (!client?.isReady()) {
      return { ok: false, error: "discord_not_connected" };
    }
    if (!targetChannelId) {
      return { ok: false, error: "no_active_channel" };
    }

    const sendOnce = async (): Promise<ImageSendResult> => {
      const channel = (await withTimeout(
        client!.channels.fetch(targetChannelId),
        15_000,
        "fetch_channel",
      )) as TextChannel | null;
      if (!channel?.isTextBased()) return { ok: false, error: "channel_unavailable" };
      if (activeConfig?.guildId && "guildId" in channel && channel.guildId !== activeConfig.guildId) {
        return { ok: false, error: `wrong_guild:${targetChannelId}` };
      }

      const content = params.caption?.trim() || undefined;
      const destination = channel.name ? `#${channel.name}` : targetChannelId;
      const token = activeConfig?.token?.trim();
      if (!token) return { ok: false, error: "missing_bot_token" };

      if (params.path) {
        const filePath = params.path.trim();
        if (!existsSync(filePath)) return { ok: false, error: `file_not_found:${filePath}` };
        const buffer = await withTimeout(readFile(filePath), 5_000, "read_file");
        const name = params.filename?.trim() || basename(filePath);
        const mediaType = params.mediaType?.trim() || detectImageMediaType(buffer, name);
        const sent = await sendMessageViaDiscordRest({
          channelId: targetChannelId,
          token,
          content,
          filename: name,
          mediaType,
          bytes: buffer,
        });
        if (!sent.ok) return { ok: false, error: sent.error ?? "send_path_failed" };
        return { ok: true, sentAs: "path", source: filePath, filename: name, mediaType, size: buffer.length, destination };
      }

      if (params.url) {
        const body = content ? `${content}\n${params.url.trim()}` : params.url.trim();
        const sent = await sendMessageViaDiscordRest({
          channelId: targetChannelId,
          token,
          content: body,
        });
        if (!sent.ok) return { ok: false, error: sent.error ?? "send_url_failed" };
        return { ok: true, sentAs: "url", source: params.url.trim(), destination };
      }

      if (params.base64) {
        const mediaType = params.mediaType?.trim() || "image/png";
        const ext = mediaType.split("/")[1] ?? "png";
        const buffer = Buffer.from(params.base64.trim(), "base64");
        const name = params.filename?.trim() || `image.${ext}`;
        const sent = await sendMessageViaDiscordRest({
          channelId: targetChannelId,
          token,
          content,
          filename: name,
          mediaType,
          bytes: buffer,
        });
        if (!sent.ok) return { ok: false, error: sent.error ?? "send_base64_failed" };
        return { ok: true, sentAs: "base64", source: "inline image data", filename: name, mediaType, size: buffer.length, destination };
      }

      return { ok: false, error: "missing_source" };
    };

    const toError = (err: any): string => {
      const msg = String(err?.message ?? "send_failed");
      const code = String(err?.code ?? "");
      if (code === "10003" || msg.toLowerCase().includes("unknown channel")) {
        return `unknown_channel:${targetChannelId}`;
      }
      return msg;
    };

    try {
      return await sendOnce();
    } catch (err: any) {
      if (isAbortLikeError(err)) {
        try {
          await sleep(300);
          return await sendOnce();
        } catch (retryErr: any) {
          return { ok: false, error: toError(retryErr) };
        }
      }
      return { ok: false, error: toError(err) };
    }
  }

  // ── Mirror assistant output ───────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("agent_start", async (_event: any, ctx: any) => {
    if (ctx) controlCtx = ctx;
    agentBusy = true;
    stopDiscordTyping();
    postedThinkingNotice = false;
    postedAssistantReply = false;
    lastImageArtifactPath = null;
  });

  // This is the same event that displays Pi's built-in ⠏ Working indicator.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("turn_start", async (_event: any) => {
    await startDiscordTyping();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("tool_result", async (event: any) => {
    // Capture latest browser image artifact path for follow-up discord_send_image calls.
    if (event.toolName === "agent_browser") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const artifacts: any[] = event.details?.artifacts ?? [];
      for (const artifact of artifacts) {
        if (artifact?.kind === "image") {
          const candidate = artifact.absolutePath ?? artifact.path;
          if (candidate && existsSync(candidate)) {
            lastImageArtifactPath = candidate;
          }
        }
      }
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("message_update", async (event: any) => {
    if (!mirrorTargetChannelId()) return;
    if (event.message.role !== "assistant") return;

    if (postedThinkingNotice) return;
    const hasThinking = (event.message.content as Array<{ type: string }>)
      .some((c) => c.type === "thinking");
    if (hasThinking) {
      postedThinkingNotice = true;
      await sendToActiveChannel("💭 _Thinking…_");
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("tool_execution_start", async (event: any) => {
    if (!mirrorTargetChannelId()) return;
    await sendToActiveChannel(toolLabel(event.toolName, event.args));
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("message_end", async (event: any) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const content = event.message.content as Array<any>;

    // Mirror displayable custom messages generically so Discord tracks the
    // same extension notifications as the CLI. Both background plugins share
    // the specialized terminal path, which also works without echo and shares
    // deduplication with the legacy plugin's EventBus notification.
    if (event.message.role === "custom") {
      if (event.message.display === false) return;
      if (event.message.customType === BG_FINISHED_CUSTOM_TYPE || event.message.customType === JOB_FINISHED_CUSTOM_TYPE) {
        await settleBackgroundTask(event.message.details as BackgroundTask | undefined);
        return;
      }
      if (!activeConfig?.echo || !client || !runtime.activeChannelId) return;
      const notification = customNotificationLabel(event.message.customType, event.message.details);
      for (const chunk of splitMessage(notification)) {
        await sendActivityStatus(chunk);
      }
      return;
    }

    if (event.message.role === "user") {
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("");
      if (!text.trim()) return;
      // A prompt we injected from Discord — consume it so echo doesn't bounce
      // it back into the channel it came from.
      if (injectedQueue.length && injectedQueue[0] === text) {
        injectedQueue.shift();
        return;
      }
      // A prompt typed in the pi terminal — mirror it when echo is enabled.
      if (activeConfig?.echo && client && runtime.activeChannelId) {
        try {
          const channel = (await client.channels.fetch(runtime.activeChannelId)) as TextChannel | null;
          if (channel?.isTextBased()) {
            const prefix = "🖥️ **Terminal**: ";
            const chunks = splitMessage(prefix + text);
            chunks[chunks.length - 1] += "\n\n" + TURN_DIVIDER;
            for (const chunk of chunks) {
              await (channel as TextChannel).send(chunk);
            }
          }
        } catch (err) {
          console.error("[pi-discord-remote] Failed to echo user message:", err);
        }
      }
      return;
    }

    // Surface provider/request failures. Pi records them as assistant messages
    // with stopReason "error" and (usually) empty content, which the text
    // mirroring below would silently skip.
    if (event.message.role === "assistant") {
      const stopReason = event.message.stopReason;
      if (stopReason === "error") {
        providerErrorCount += 1;
        lastProviderError = formatErrorForDiscord(event.message.errorMessage);
        providerErrorUserId = pendingReplyUserId ?? providerErrorUserId;
        // Only the first error of a streak is announced; repeats during Pi's
        // automatic retries would be noise. Final failure is reported at
        // agent_settled.
        if (providerErrorCount === 1) {
          await sendActivityStatus(
            `⚠️ Provider error (Pi may retry automatically):\n${lastProviderError}`,
          );
        }
      } else if (stopReason !== "aborted" && providerErrorCount > 0) {
        const n = providerErrorCount;
        providerErrorCount = 0;
        lastProviderError = null;
        providerErrorUserId = null;
        await sendActivityStatus(`✅ Recovered after ${n} provider error${n === 1 ? "" : "s"}.`);
      }
    }

    // Mirror each completed assistant message independently. Steering user
    // messages therefore appear between the replies that preceded and followed
    // them, exactly as they do in Pi's transcript.
    if (event.message.role === "assistant") {
      const text = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string)
        .join("")
        .trim();
      if (!text || !mirrorTargetChannelId() || !client) return;
      for (const chunk of splitMessage(text)) {
        await sendToActiveChannel(chunk);
      }
      postedAssistantReply = true;
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("agent_end", async (_event: any) => {
    // agentBusy stays true here — steering or follow-up work can start another
    // run right after agent_end. It is released by agent_settled.
    stopDiscordTyping();
    const targetChannelId = mirrorTargetChannelId();
    if (!targetChannelId || !client) {
      pendingReplyChannelId = null;
      pendingReplyUserId = null;
      postedAssistantReply = false;
      return;
    }

    // Refresh on demand rather than polling: the optional background-task
    // plugin returns every retained task, and we keep only running jobs.
    // pi-watch returns every durable watch, including paused/stopped ones.
    await refreshRunningBackgroundTasks();
    await refreshWatches();

    // Replies have already been posted at message_end. Keep the completion
    // mention and visual boundary as run-level metadata, not a reply buffer.
    const hasRunningSubagents = subagentsAvailable && runningSubagents.size > 0;
    const hasRunningBackgroundTasks = runningBackgroundTasks.size > 0;
    if (postedAssistantReply || hasRunningSubagents || hasRunningBackgroundTasks || watches.size > 0) {
      const mention = pendingReplyUserId ? `<@${pendingReplyUserId}> ` : "";
      await sendToActiveChannel(mention + TURN_DIVIDER);
      postedAssistantReply = false;
    }
    await postRunningActivity();
    pendingReplyChannelId = null;
    pendingReplyUserId = null;
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("agent_settled", async (event: any) => {
    // No remaining automatic work (runs, retries, steering, follow-ups) —
    // the session is truly idle and new Discord messages start fresh turns.
    agentBusy = false;
    // The run ended with no further retry/compaction/queued work. If the last
    // provider request failed, the run died without a reply — say so.
    const failedError = lastProviderError;
    const failedCount = providerErrorCount;
    const failedUserId = providerErrorUserId;
    providerErrorCount = 0;
    lastProviderError = null;
    providerErrorUserId = null;
    if (failedError && !event?.aborted) {
      const mention = failedUserId ? `<@${failedUserId}> ` : "";
      await sendActivityStatus(
        `${mention}❌ Run failed after ${failedCount} provider error${failedCount === 1 ? "" : "s"}:\n${failedError}`,
      );
    }
    if (event?.aborted) {
      await sendToActiveChannel(
        "🛑 Agent interrupted",
        runtime.activeChannelId ?? mirrorTargetChannelId() ?? undefined,
      );
    }
    if (reloadPending) {
      reloadPending = false;
      requestDiscordReload();
    }
  });

  // ── Compaction lifecycle notifications ────────────────────────────────
  // Pi fires these extension events on both automatic (threshold/overflow)
  // and manual (/compact) compaction. session_before_compact is awaited by
  // the session before compaction begins — this handler must stay fast and
  // must NOT return a value (returning { cancel: true } would cancel it).

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("session_before_compact", async (event: any) => {
    const reason =
      event?.reason === "manual"
        ? "manual /compact"
        : event?.reason === "overflow"
          ? "context overflow recovery"
          : "context threshold reached";
    await sendActivityStatus(`🗜️ Compacting context… (${reason})`);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("session_compact", async (event: any) => {
    const tokensBefore = event?.compactionEntry?.tokensBefore;
    const suffix =
      typeof tokensBefore === "number" && tokensBefore > 0
        ? ` — ${tokensBefore.toLocaleString("en-US")} tokens before`
        : "";
    await sendActivityStatus(`✅ Compaction done${suffix}.`);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("session_compact_failed", async (event: any) => {
    if (event?.aborted) {
      await sendActivityStatus("🛑 Compaction cancelled.");
      return;
    }
    await sendActivityStatus(
      `❌ Compaction failed: ${event?.errorMessage ?? "unknown error"}`,
    );
  });

  // ── Auto-connect on interactive sessions (per-project opt-in) ───────
  // Fires when a session starts. "new", "resume", and the generic "startup"
  // reason are auto-connected when the project opts in. Some Pi launch paths
  // resume an existing session with reason "startup" rather than "resume".
  // Subagent child sessions also use "startup" and load normal extensions,
  // but have no dialog-capable UI. Restrict autoStart to interactive sessions
  // so children (including in-memory children) never create independent
  // Discord mirrors. This deliberately avoids parentSession lineage checks:
  // legitimate top-level handoffs and forks also carry parentSession.
  // Headless sessions are manual-only. "reload" only adopts a valid
  // same-session bridged client; without one it remains disconnected and
  // never applies initial-launch autoStart policy.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pi.on("session_start", async (event: any, ctx: any) => {
    lifecycleEpoch++;
    controlCtx = ctx ?? null;
    connectNotify = (msg, level) => ctx.ui.notify(msg, level);
    connectSetStatus = (key, val) => ctx.ui.setStatus(key, val);
    activeSessionId = ctx.sessionManager?.getSessionId?.() ?? null;
    activeRoot = ctx?.cwd ?? process.cwd();
    const preserved = takeReloadBridge();
    if (event?.reason === "reload") {
      if (preserved && preserved.sessionId === activeSessionId && preserved.root === activeRoot) {
        client = preserved.client;
        activeConfig = preserved.config;
        // Pick up edits to live settings (displayNames, allowedUserIds, echo,
        // steer, reactions) made since the session connected. Connection
        // identity is kept; a failed or stale re-read keeps the old config.
        try {
          const reloadEpoch = lifecycleEpoch;
          const fresh = await loadEffectiveConfig(activeRoot ?? undefined);
          if (fresh && reloadEpoch === lifecycleEpoch && activeConfig) {
            activeConfig = refreshLiveConfig(activeConfig, fresh);
          }
        } catch (error) {
          console.error("[pi-discord-remote] Config refresh on reload failed; keeping previous settings:", error);
        }
        gateway = preserved.gateway;
        runtime.activeChannelId = preserved.activeChannelId;
        runtime.sessionChannelName = preserved.sessionChannelName;
        pendingReplyChannelId = preserved.pendingReplyChannelId ?? null;
        pendingReplyUserId = preserved.pendingReplyUserId ?? null;
        injectedQueue.splice(0, injectedQueue.length, ...(preserved.injectedQueue ?? []));
        if (preserved.activityState) {
          subagentsAvailable = preserved.activityState.subagentsAvailable;
          runningSubagents.clear();
          for (const [id, value] of preserved.activityState.runningSubagents) runningSubagents.set(id, value);
          runningBackgroundTasks.clear();
          for (const [id, value] of preserved.activityState.runningBackgroundTasks) runningBackgroundTasks.set(id, value);
          settledBackgroundTaskIds.clear();
          for (const id of preserved.activityState.settledBackgroundTaskIds) settledBackgroundTaskIds.add(id);
          watches.clear();
          for (const [id, value] of preserved.activityState.watches) watches.set(id, value);
        }
        isShuttingDown = false;
        reconnectAttempt = preserved.reconnectAttempt ?? 0;
        reconnectFailed = preserved.reconnectFailed ?? false;
        activityReports.bind(sendActivityStatus);
        bindActivityBus();
        attachClientHandlers(client);
        await Promise.all([refreshRunningBackgroundTasks(), refreshWatches()]);
        const channelLabel = runtime.sessionChannelName ?? runtime.activeChannelId ?? "unknown";
        connectSetStatus("pi-discord-remote", colorStatus(`💬 Discord: #${channelLabel}`, "success"));
        // The bridged socket may have died during the reload window (or a
        // reconnect may already have failed before it). Resume an existing
        // reconnect schedule at its remaining delay; otherwise verify a
        // settled connection after a short grace period.
        if (reconnectFailed) {
          connectSetStatus("pi-discord-remote", colorStatus("❌ Discord: reconnect failed", "error"));
        } else if (preserved.reconnectRemainingMs != null) {
          scheduleReconnect(Math.max(0, preserved.reconnectRemainingMs));
        } else {
          const bridged = client;
          reloadLivenessTimer = setTimeout(() => {
            reloadLivenessTimer = null;
            if (client !== bridged || isShuttingDown) return;
            if (!client.isReady()) {
              console.error("[pi-discord-remote] Bridged Discord client not ready after reload; reconnecting…");
              connectNotify?.("Discord client unhealthy after reload; reconnecting…", "warning");
              scheduleReconnect();
            }
          }, RELOAD_LIVENESS_GRACE_MS);
        }
        const ack = Reflect.get(globalThis, RELOAD_ACK_KEY) as { sessionId: string | null; channelId: string } | undefined;
        Reflect.deleteProperty(globalThis, RELOAD_ACK_KEY);
        if (ack && ack.sessionId === activeSessionId && ack.channelId === runtime.activeChannelId) {
          await sendToActiveChannel("✅ Reloaded.", ack.channelId);
        }
        return;
      }
      // No valid bridge: reload never applies autoStart. Clean up an
      // invalid/mismatched bridge and leave this session disconnected.
      if (preserved) await discardReloadBridge(preserved);
      return;
    }
    if (preserved) await discardReloadBridge(preserved);
    if (event?.reason !== "new" && event?.reason !== "resume" && event?.reason !== "startup") return;
    if (!ctx?.hasUI) return;
    if (client) return;
    const startEpoch = lifecycleEpoch;
    const cfg = await loadEffectiveConfig(ctx?.cwd);
    if (cfg?.autoStart && lifecycleEpoch === startEpoch) {
      await trackConnectionTransition(startClient(
      cfg,
      ctx?.cwd ?? process.cwd(),
      connectNotify,
      connectSetStatus,
      ));
    }
  });

  // ── Cleanup helper ───────────────────────────────────────────────────────

  async function deleteSessionChannel(
    setStatusFn: (key: string, val: string | undefined) => void,
  ): Promise<void> {
    if (!client || !runtime.activeChannelId) return;

    if (activeConfig?.staticChannel) {
      // Static channel: preserve history. Post a closing notice, then deny
      // SendMessages to @everyone (the everyone-role id equals the guild id),
      // making the channel read-only until a new session adopts it.
      // The project→channel binding is kept, so the next session in this
      // project reuses this exact channel.
      try {
        const channel = (await client.channels.fetch(runtime.activeChannelId)) as TextChannel | null;
        if (channel?.isTextBased()) {
          await (channel as TextChannel).send(
            "🔒 _Session ended — this channel is now read-only. History is preserved; " +
              "starting a session in this project again will reopen it._",
          );
          await (channel as TextChannel).permissionOverwrites
            .edit((channel as TextChannel).guildId, { SendMessages: false })
            .catch(() => {});
        }
      } catch (err) {
        console.error("[pi-discord-remote] Failed to lock static channel:", err);
      }
      runtime.activeChannelId = null;
      runtime.sessionChannelName = null;
      setStatusFn("pi-discord-remote", undefined);
      return;
    }

    try {
      const channel = (await client.channels.fetch(runtime.activeChannelId)) as TextChannel | null;
      if (channel) await channel.delete("Pi session ended");
    } catch (err) {
      console.error("[pi-discord-remote] Failed to delete channel:", err);
    }
    runtime.activeChannelId = null;
    runtime.sessionChannelName = null;
    setStatusFn("pi-discord-remote", undefined);
  }

  // ── Reconnect logic ────────────────────────────────────────────────────────

  function clearReconnectTimer(): void {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectDueAt = null;
  }

  function scheduleReconnect(resumeDelayMs?: number): void {
    clearReconnectTimer();
    if (resumeDelayMs === undefined) reconnectAttempt++;

    if (reconnectAttempt > RECONNECT_MAX_ATTEMPTS) {
      console.error(
        `[pi-discord-remote] Max reconnect attempts (${RECONNECT_MAX_ATTEMPTS}) reached. Giving up.`,
      );
      reconnectFailed = true;
      connectNotify?.(
        `❌ Discord reconnect failed after ${RECONNECT_MAX_ATTEMPTS} attempts. Run /discord start to retry.`,
        "error",
      );
      connectSetStatus?.("pi-discord-remote", colorStatus("❌ Discord: reconnect failed", "error"));
      return;
    }

    // Exponential backoff with jitter: 2s, 4s, 8s, 16s, … up to 60s
    const baseDelay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (reconnectAttempt - 1), RECONNECT_MAX_DELAY_MS);
    const jitter = Math.random() * 1_000;
    const delay = resumeDelayMs ?? baseDelay + jitter;

    console.log(
      `[pi-discord-remote] Reconnect attempt ${reconnectAttempt}/${RECONNECT_MAX_ATTEMPTS} in ${Math.round(delay)}ms`,
    );
    connectSetStatus?.("pi-discord-remote", colorStatus(`🔄 Discord: reconnecting (${reconnectAttempt}/${RECONNECT_MAX_ATTEMPTS})…`, "warning"));

    reconnectDueAt = Date.now() + delay;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectDueAt = null;
      if (isShuttingDown) return;
      void trackConnectionTransition(attemptReconnect());
    }, delay);
  }

  async function trackConnectionTransition(operation: Promise<void>): Promise<void> {
    connectionTransition = operation;
    try {
      await operation;
    } finally {
      if (connectionTransition === operation) connectionTransition = null;
    }
  }

  async function attemptReconnect(): Promise<void> {
    if (!activeConfig) return;

    // Destroy the old client if it still exists
    if (client) {
      await client.destroy().catch(() => {});
      client = null;
    }

    const cfg = activeConfig;
    const notify = connectNotify ?? ((_m: string, _l: any) => {});
    const setStatus = connectSetStatus ?? ((_k: string, _v: any) => {});

    console.log("[pi-discord-remote] Reconnecting to Discord…");

    const operationClient = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    client = operationClient;

    attachClientHandlers(operationClient);

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("ready timeout")), 30_000);
      operationClient.once("ready", () => {
        clearTimeout(timeout);
        resolve();
      });
    });

    try {
      await operationClient.login(cfg.token);
      await readyPromise;
      if (client !== operationClient) return;

      // Successfully reconnected — restore channel reference
      clearReconnectTimer();
      reconnectAttempt = 0;
      reconnectFailed = false;
      const channelLabel = runtime.sessionChannelName ?? runtime.activeChannelId ?? "unknown";
      console.log(`[pi-discord-remote] Reconnected successfully → #${channelLabel}`);
      notify(`✅ Discord reconnected → #${channelLabel}`, "success");
      setStatus("pi-discord-remote", colorStatus(`💬 Discord: #${channelLabel}`, "success"));

      // Post a notice in the channel so the user knows we're back
      if (runtime.activeChannelId) {
        try {
          const ch = (await operationClient.channels.fetch(runtime.activeChannelId)) as TextChannel | null;
          if (ch?.isTextBased()) {
            await ch.send("🔌 _Reconnected — ready for commands._").catch(() => {});
          }
        } catch {
          // Channel may have been deleted — that's fine
        }
      }
    } catch (err: any) {
      if (client !== operationClient || !activeConfig) return;
      console.error("[pi-discord-remote] Reconnect failed:", err.message);
      scheduleReconnect();
    }
  }

  // ── Control commands (!status, !model, !!, …) ────────────────────────────

  const RELOAD_ACK_KEY = Symbol.for("pi-discord-remote.reload-ack");

  /** Dispatches the internal command that calls ctx.reload(), which only command handlers may do. */
  function requestDiscordReload(): void {
    if (runtime.activeChannelId) {
      Reflect.set(globalThis, RELOAD_ACK_KEY, {
        sessionId: activeSessionId,
        channelId: runtime.activeChannelId,
      });
    }
    pi.sendUserMessage("/discord-reload", { expandPromptTemplates: true });
  }

  function buildControlEnv(): ControlEnv {
    const ctx = controlCtx;
    if (!ctx) throw new Error("the session is not ready yet; try again in a moment");
    return {
      isBusy: () => agentBusy,
      statusLines: () => [
        `**Model:** ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none selected"}`,
        `**Thinking:** ${pi.getThinkingLevel()}`,
        `**State:** ${agentBusy ? "busy" : "idle"}${reloadPending ? " (reload queued)" : ""}`,
        `**Session:** ${activeSessionId ?? "unknown"}`,
        `**Directory:** ${ctx.cwd}`,
      ],
      currentModel: () => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
      availableModels: () =>
        (ctx.modelRegistry.getAvailable() as Array<{ provider: string; id: string; name?: string }>).map((m) => ({
          ref: `${m.provider}/${m.id}`,
          provider: m.provider,
          id: m.id,
          name: m.name,
        })),
      setModel: async (m) => {
        const found = ctx.modelRegistry.find(m.provider, m.id);
        if (!found) throw new Error(`model ${m.ref} is no longer available`);
        return pi.setModel(found);
      },
      currentThinking: () => pi.getThinkingLevel(),
      setThinking: (level) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pi.setThinkingLevel(level as any);
        return pi.getThinkingLevel();
      },
      requestReload: () => {
        if (agentBusy) {
          reloadPending = true;
          return "queued";
        }
        requestDiscordReload();
        return "now";
      },
      interrupt: () => {
        if (!agentBusy) return false;
        ctx.abort();
        return true;
      },
    };
  }

  function buildMessageHandler() {
    return async (message: Message) => {
      if (!activeConfig) return;
      if (message.author.bot) return;
      if (message.channelId !== runtime.activeChannelId) return;

      if (
        activeConfig.allowedUserIds?.length &&
        !activeConfig.allowedUserIds.includes(message.author.id)
      ) {
        await message.reply("❌ Your user ID is not on the allow-list.").catch(() => {});
        return;
      }

      // Control messages (leading "!") are handled here and never reach the
      // model — including unknown ones, which get an error instead.
      if (isControlMessage(message.content)) {
        let reply: string;
        try {
          reply = await runControlMessage(message.content, buildControlEnv(), CONTROL_COMMANDS);
        } catch (error) {
          reply = `❌ Control command failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        await message.reply({ content: reply, allowedMentions: { parse: [] } }).catch(() => {});
        return;
      }

      // Attribute the prompt to its Discord author so the agent knows who is driving.
      // displayNames wins: a string overrides the friendly name, null marks the
      // default user whose messages get no prefix. Otherwise fall back to server
      // nickname, global display name, and finally the username. Include the
      // <@userID> mention token unless it is already the sole attribution.
      const displayName = activeConfig?.displayNames?.[message.author.id];
      const resolvedName =
        displayName ??
        message.member?.displayName ??
        message.author.displayName ??
        message.author.username;
      const mention = `<@${message.author.id}>`;
      const attribution =
        displayName === null
          ? null
          : resolvedName === message.author.username
            ? mention
            : `${resolvedName} (${mention})`;
      const injected = attribution === null ? message.content : `[${attribution}]: ${message.content}`;

      if (agentBusy) {
        if (activeConfig.steer) {
          // Steering: inject into the running turn. The message is delivered
          // after the current assistant turn finishes its tool calls, before
          // the next LLM call — the agent sees it immediately at its next step.
          if (activeConfig.reactions !== false) {
            await message.react("⏩").catch(() => {});
          }
          injectedQueue.push(injected);
          pi.sendUserMessage(injected, { deliverAs: "steer" });
        } else {
          await message.reply("⏳ Still processing the previous message — please wait.").catch(() => {});
        }
        return;
      }

      if (activeConfig.reactions !== false) {
        await message.react("⏳").catch(() => {});
      }

      pendingReplyChannelId = message.channelId;
      pendingReplyUserId = message.author.id;
      injectedQueue.push(injected);
      pi.sendUserMessage(injected);
    };
  }

  // ── Session cleanup ───────────────────────────────────────────────────────

  pi.on("session_shutdown", async (event: any) => {
    lifecycleEpoch++;
    // Do not transfer a half-completed login/channel setup or reconnect.
    // The old runtime remains fully attached while this transition settles,
    // then the bridge captures its final state.
    if (event?.reason === "reload" && connectionTransition) await connectionTransition;
    stopDiscordTyping();
    clearReloadLivenessTimer();
    // Stable transport/bus listeners survive reload and buffer events while
    // runtime-owned consumers are detached. Full shutdown disposes only our
    // own subscriptions, never unrelated EventBus or Discord listeners.
    if (event?.reason === "reload") {
      activityReports.detach();
      detachActivityBus(activityBus);
      detachGatewayConsumers();
    } else {
      disposeActivityBus(activityBus);
      activityReports.dispose();
    }
    for (const settle of [...pendingBackgroundStatusRequests.values()]) settle(undefined);
    for (const settle of [...pendingJobStatusRequests.values()]) settle(undefined);
    for (const settle of [...pendingWatchStatusRequests.values()]) settle(undefined);
    const reconnectRemainingMs = reconnectTimer && reconnectDueAt !== null
      ? Math.max(0, reconnectDueAt - Date.now())
      : null;
    clearReconnectTimer();
    isShuttingDown = true;
    // Hand the live client and buffered event dispatchers to the replacement
    // runtime. No gateway listener removal or channel teardown occurs.
    if (event?.reason === "reload") {
      if (client) {
        if (!activeConfig) {
          // Invariant violation: a client without its config cannot be handed
          // off or safely re-adopted. Destroy it instead.
          console.error("[pi-discord-remote] Client alive without config during reload; destroying it");
          await client.destroy().catch(() => {});
          disposeGateway(gateway);
          disposeActivityBus(activityBus);
          activityReports.dispose();
        } else {
          storeReloadBridge({
            client,
            config: activeConfig,
            activeChannelId: runtime.activeChannelId,
            sessionChannelName: runtime.sessionChannelName,
            sessionId: activeSessionId,
            root: activeRoot ?? process.cwd(),
            gateway,
            activityBus,
            activityReports,
            activityState: {
              subagentsAvailable,
              runningSubagents,
              runningBackgroundTasks,
              settledBackgroundTaskIds,
              watches,
            },
            reconnectAttempt,
            reconnectFailed,
            reconnectRemainingMs,
            pendingReplyChannelId,
            pendingReplyUserId,
            injectedQueue: [...injectedQueue],
          });
        }
        client = null;
        gateway = undefined;
        activeConfig = null;
        runtime.activeChannelId = null;
        runtime.sessionChannelName = null;
      } else {
        disposeGateway(gateway);
        gateway = undefined;
        disposeActivityBus(activityBus);
        activityReports.dispose();
      }
      connectNotify = null;
      connectSetStatus = null;
      isShuttingDown = false;
      activeSessionId = null;
      activeRoot = null;
      return;
    }
    if (client) {
      await deleteSessionChannel((_k, _v) => {});
      await client.destroy().catch(() => {});
      client = null;
      activeConfig = null;
      runtime.activeChannelId = null;
      runtime.sessionChannelName = null;
    }
    disposeGateway(gateway);
    gateway = undefined;
    activityReports.dispose();
    activeSessionId = null;
    activeRoot = null;
  });

  function attachClientHandlers(target: Client): void {
    if (!gateway || gateway.client !== target) {
      gateway?.detachTransport();
      const messages = gateway?.messages ?? new ReloadDispatcher<Message>();
      const errors = gateway?.errors ?? new ReloadDispatcher<Error>();
      const disconnects = gateway?.disconnects ?? new ReloadDispatcher<unknown>();
      const onMessage = (message: Message) => { void messages.publish(message); };
      const onError = (error: Error) => { void errors.publish(error); };
      const onDisconnect = (event: unknown) => { void disconnects.publish(event); };
      target.on("messageCreate", onMessage);
      target.on("error", onError);
      target.on("shardDisconnect", onDisconnect);
      gateway = {
        client: target,
        messages,
        errors,
        disconnects,
        detachTransport: () => {
          target.off("messageCreate", onMessage);
          target.off("error", onError);
          target.off("shardDisconnect", onDisconnect);
        },
      };
    }
    gateway.messages.bind(buildMessageHandler());
    gateway.errors.bind((err) => {
      console.error("[pi-discord-remote] Discord client error:", err);
      connectSetStatus?.("pi-discord-remote", colorStatus("⚠️ Discord: error", "error"));
    });
    gateway.disconnects.bind(() => {
      stopDiscordTyping();
      if (isShuttingDown) return;
      console.error("[pi-discord-remote] Discord WebSocket disconnected, starting reconnect…");
      connectSetStatus?.("pi-discord-remote", colorStatus("🔄 Discord: reconnecting…", "warning"));
      scheduleReconnect();
    });
  }

  function detachGatewayConsumers(): void {
    gateway?.messages.detach();
    gateway?.errors.detach();
    gateway?.disconnects.detach();
  }

  function disposeGateway(handoff: GatewayHandoff | undefined): void {
    if (!handoff) return;
    handoff.detachTransport();
    handoff.messages.dispose();
    handoff.errors.dispose();
    handoff.disconnects.dispose();
  }

  // Auto-connect removed — user must run /discord start explicitly.

  // ── Connect + channel-create helper ──────────────────────────────────────

  async function startClient(
    cfg: Config,
    cwd: string,
    notifyFn: (msg: string, level: "success" | "error" | "warning" | "info") => void,
    setStatusFn: (key: string, val: string | undefined) => void,
  ): Promise<void> {
    if (client) {
      notifyFn("Already connected to Discord.", "warning");
      return;
    }

    activeConfig = cfg;
    isShuttingDown = false;
    reconnectAttempt = 0;
    reconnectFailed = false;
    clearReconnectTimer();

    // Capture closures for reconnect reuse
    connectNotify = notifyFn;
    connectSetStatus = setStatusFn;

    client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });

    const operationClient = client;
    attachClientHandlers(operationClient);

    // ── Await login + ready so we can surface immediate errors ─────────
    // Register the ready listener BEFORE login to avoid a race window
    // where ready fires before the Promise is constructed.
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("ready timeout (30s)")), 30_000);
      operationClient.once("ready", async (c) => {
        clearTimeout(timeout);
        // Channel creation/adoption happens inside this single ready handler
        // An explicit channelName is honored on its own — no date suffix,
        // whether or not staticChannel is set. Without it, static channels
        // use the project slug and per-session channels get the date suffix.
        const channelName =
          (cfg.channelName?.trim() || cfg.staticChannel)
            ? makeStaticChannelName(cwd, cfg.channelName)
            : makeChannelName(cwd);
        try {
          const guild = await c.guilds.fetch(cfg.guildId);
          let channel: TextChannel | null = null;
          let resumed = false;

          if (cfg.staticChannel) {
            // Reuse an existing channel when possible: first the persisted
            // binding for this project, then a name search in the guild.
            // (The everyone-role id equals the guild id, so a send-deny
            // overwrite set at lock time is what makes a found channel
            // read-only; it is cleared below on adoption.)
            const bound = (await loadChannelBindings())[cwd];
            if (bound) {
              try {
                const fetched = (await c.channels.fetch(bound.channelId)) as TextChannel | null;
                if (
                  fetched?.isTextBased() &&
                  "guildId" in fetched &&
                  fetched.guildId === cfg.guildId
                ) {
                  channel = fetched as TextChannel;
                }
                // Stale binding (channel deleted or moved) — fall through to
                // the name search, which rebinds on adoption/create.
              } catch {
                // Fetch failed — fall through to the name search.
              }
            }
            if (!channel) {
              const all = await guild.channels.fetch();
              const match = all.find(
                (ch): ch is TextChannel =>
                  !!ch &&
                  ch.type === ChannelType.GuildText &&
                  ch.name.toLowerCase() === channelName,
              );
              channel = match ?? null;
            }
          }

          if (channel) {
            // Adopt a static channel: reopen it and say so. The binding
            // identifies the channel (ID — unique, rename-proof); the config
            // names it. If the current name drifted — channelName changed,
            // or someone renamed the channel in Discord — rename it back so
            // the declared name wins and history stays in one place.
            resumed = true;
            if (channel.name.toLowerCase() !== channelName.toLowerCase()) {
              try {
                await channel.edit({ name: channelName });
                console.log(
                  `[pi-discord-remote] Renamed static channel #${channel.name} → #${channelName}`,
                );
              } catch (err) {
                console.error("[pi-discord-remote] Failed to rename static channel:", err);
              }
            }
            try {
              await channel.permissionOverwrites.edit(channel.guildId, { SendMessages: null });
            } catch (err) {
              console.error("[pi-discord-remote] Failed to unlock static channel:", err);
            }
            runtime.activeChannelId = channel.id;
            runtime.sessionChannelName = channelName;
            await saveChannelBinding(cwd, { channelId: channel.id, channelName });
            try {
              await channel.send("🔓 _Session started — this channel is live again._");
            } catch {
              // Non-fatal — the channel works even if the notice fails.
            }
          } else {
            const newChannel = await guild.channels.create({
              name: channelName,
              type: ChannelType.GuildText,
              ...(cfg.categoryId ? { parent: cfg.categoryId } : {}),
              topic: `Pi session — ${cwd}`,
            });
            runtime.activeChannelId = newChannel.id;
            runtime.sessionChannelName = channelName;
            if (cfg.staticChannel) {
              await saveChannelBinding(cwd, { channelId: newChannel.id, channelName });
            }
          }

          const label = `💬 Discord: #${runtime.sessionChannelName ?? channelName}`;
          connectNotify?.(
            resumed
              ? `Reusing #${runtime.sessionChannelName} (static channel)`
              : `Connected as ${c.user.tag} → #${channelName}`,
            "success",
          );
          connectSetStatus?.("pi-discord-remote", colorStatus(label, "success"));
        } catch (err) {
          // Channel creation failed — fall back to configured channelId
          console.error("[pi-discord-remote] Could not create channel:", err);
          connectNotify?.(
            `⚠️ Could not create channel (check Manage Channels permission). Falling back to configured channelId.`,
            "warning",
          );
          runtime.activeChannelId = cfg.channelId ?? null;
          connectSetStatus?.("pi-discord-remote", colorStatus(`💬 Discord: ${c.user.tag} (fallback)`, "success"));
        }
        resolve();
      });
    });

    try {
      connectSetStatus?.("pi-discord-remote", colorStatus("💬 Discord: connecting…", "info"));
      await operationClient.login(cfg.token);
      await readyPromise;
      if (client !== operationClient) return;
    } catch (err: any) {
      // A stopped/replaced client belongs to a newer lifecycle owner.
      if (client !== operationClient) return;
      // Initial login failure — clean up and notify immediately
      stopDiscordTyping();
      console.error("[pi-discord-remote] Initial login failed:", err.message);
      await operationClient.destroy().catch(() => {});
      client = null;
      activeConfig = null;
      connectNotify = null;
      connectSetStatus = null;
      notifyFn(`❌ Failed to connect: ${err.message}`, "error");
      setStatusFn("pi-discord-remote", undefined);
    }
  }

  // ── System prompt hint: advertise the active image destination ─────────

  pi.on("before_agent_start", async (event, _ctx) => {
    if (!client?.isReady()) return;
    const activeChannelId = runtime.activeChannelId ?? activeConfig?.channelId;
    if (!activeChannelId) return;
    return {
      systemPrompt:
        event.systemPrompt +
        `\n\nActive Discord session channel ID: ${activeChannelId}. When using discord_send_image, pass this as channelId.`,
    };
  });

  // ── Tool: discord_send_image (opt-in; no automatic forwarding) ──────────
  pi.registerTool({
    name: "discord_send_image",
    label: "Send Image To Discord",
    description:
      "Send a single image to the active Discord session channel. " +
      "Use only when the user explicitly asks to send an image. " +
      "Provide exactly one source: local file path, URL, or base64.",
    parameters: Type.Object({
      channelId: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      url: Type.Optional(Type.String()),
      base64: Type.Optional(Type.String()),
      mediaType: Type.Optional(Type.String()),
      filename: Type.Optional(Type.String()),
      caption: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const normalized = { ...params };
      let provided = [normalized.path, normalized.url, normalized.base64].filter(Boolean).length;
      if (provided === 0 && lastImageArtifactPath) {
        normalized.path = lastImageArtifactPath;
        provided = 1;
      }

      if (provided !== 1) {
        const text = "Provide exactly one image source: path, url, or base64.";
        if (ctx.hasUI) ctx.ui.notify(`⚠ Image not sent: ${text}`, "error");
        return {
          content: [{ type: "text", text }],
          details: { ok: false, error: "invalid_source_count" },
        };
      }

      let result: ImageSendResult;
      try {
        result = await withTimeout(
          sendAttachmentToActiveChannel(normalized),
          30_000,
          "discord_send_image_total",
        );
      } catch (err: any) {
        const msg = String(err?.message ?? "send_failed");
        result = { ok: false, error: msg };
      }
      if (!result.ok) {
        const text = `Failed to send image to Discord: ${result.error}`;
        if (ctx.hasUI) ctx.ui.notify(`⚠ ${text}`, "error");
        return {
          content: [{ type: "text", text }],
          details: result,
        };
      }

      if (ctx.hasUI) {
        const lines = [result.sentAs === "url" ? "🖼 Image URL posted to Discord" : "🖼 Image sent to Discord"];
        if (result.source) lines.push(`Source: ${result.source}`);
        if (result.filename) {
          const metadata = [result.mediaType, result.size === undefined ? undefined : formatByteSize(result.size)]
            .filter(Boolean)
            .join(" · ");
          lines.push(`Attachment: ${result.filename}${metadata ? ` · ${metadata}` : ""}`);
        }
        if (result.destination) lines.push(`Destination: ${result.destination}`);
        ctx.ui.notify(lines.join("\n"), "info");
      }

      return {
        content: [{ type: "text", text: `Image sent to Discord (${result.sentAs}).` }],
        details: result,
      };
    },
  });

  // ── Command ───────────────────────────────────────────────────────────────

  // Internal target of Discord's !reload. Only command handlers can call
  // ctx.reload(), so the bridge dispatches this via sendUserMessage.
  pi.registerCommand("discord-reload", {
    description: "Reload Pi (used by Discord !reload)",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: async (_args: any, ctx: any) => {
      try {
        await ctx.reload();
      } catch (error) {
        Reflect.deleteProperty(globalThis, RELOAD_ACK_KEY);
        throw error;
      }
      return;
    },
  });

  pi.registerCommand("discord", {
    description: "Control this Pi session from Discord (creates a new channel per session)",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: async (args: any, ctx: any) => {
      const parts = (args ?? "").trim().split(/\s+/);
      const cmd = parts[0] || "help";

      switch (cmd) {
        // ── setup ─────────────────────────────────────────────────────────
        case "setup": {
          const existing = await loadConfig();

          const token = await ctx.ui.input("Discord Bot Token:", existing?.token ?? "");
          if (!token) return;

          const guildId = await ctx.ui.input(
            "Guild (Server) ID:",
            existing?.guildId ?? "",
          );
          if (!guildId) return;

          const categoryId = await ctx.ui.input(
            "Category ID for new channels (leave empty = server root):",
            existing?.categoryId ?? "",
          );

          const allowedRaw = await ctx.ui.input(
            "Allowed Discord user IDs (comma-separated, leave empty = allow all):",
            existing?.allowedUserIds?.join(", ") ?? "",
          );
          const allowedUserIds = allowedRaw
            ? allowedRaw.split(",").map((s: string) => s.trim()).filter(Boolean)
            : undefined;

          const cfg: Config = {
            token,
            guildId,
            ...(categoryId ? { categoryId } : {}),
            ...(allowedUserIds ? { allowedUserIds } : {}),
            reactions: true,
          };

          await saveConfig(cfg);
          ctx.ui.notify(`Config saved → ${CONFIG_FILE}`, "success");
          break;
        }

        // ── start ─────────────────────────────────────────────────────────
        case "start": {
          // Project overrides (.pi/discord-remote.json) win over the global
          // config — autoStart is the usual per-project key, but a project
          // can also pin its own categoryId/guildId here.
          activeSessionId = ctx.sessionManager?.getSessionId?.() ?? null;
          activeRoot = ctx.cwd;
          const startEpoch = lifecycleEpoch;
          const cfg = await loadEffectiveConfig(ctx.cwd);
          if (startEpoch !== lifecycleEpoch) return;
          if (!cfg) {
            ctx.ui.notify("No config found. Run /discord setup first.", "error");
            return;
          }
          await trackConnectionTransition(startClient(
            cfg,
            ctx.cwd,
            (msg, level) => ctx.ui.notify(msg, level),
            (key, val) => ctx.ui.setStatus(key, val),
          ));
          break;
        }

        // ── stop ──────────────────────────────────────────────────────────
        case "stop": {
          lifecycleEpoch++;
          stopDiscordTyping();
          if (!client) {
            ctx.ui.notify("Not connected.", "warning");
            return;
          }
          isShuttingDown = true;
          clearReconnectTimer();
          reconnectAttempt = 0;
          reconnectFailed = false;
          await deleteSessionChannel((key, val) => ctx.ui.setStatus(key, val));
          await client.destroy().catch(() => {});
          client = null;
          disposeGateway(gateway);
          gateway = undefined;
          activeConfig = null;
          runtime.activeChannelId = null;
          runtime.sessionChannelName = null;
          connectNotify = null;
          connectSetStatus = null;
          ctx.ui.notify("Disconnected from Discord. Channel deleted.", "info");
          break;
        }

        // ── status ────────────────────────────────────────────────────────
        case "status": {
          if (client?.isReady()) {
            ctx.ui.notify(
              `✅ Connected as ${client.user.tag}\n` +
                `   Channel: #${runtime.sessionChannelName ?? runtime.activeChannelId ?? "(fallback)"}\n` +
                `   Channel ID: ${runtime.activeChannelId ?? "(unknown)"}\n` +
                `   Allow-list: ${activeConfig?.allowedUserIds?.join(", ") || "everyone"}`,
              "info",
            );
          } else if (client) {
            ctx.ui.notify("⏳ Connecting…", "info");
          } else if (reconnectTimer) {
            ctx.ui.notify(
              `🔄 Reconnecting (attempt ${reconnectAttempt}/${RECONNECT_MAX_ATTEMPTS})…`,
              "info",
            );
          } else if (reconnectFailed) {
            ctx.ui.notify(
              `❌ Reconnect failed after ${RECONNECT_MAX_ATTEMPTS} attempts. Run /discord stop then start to retry.`,
              "error",
            );
          } else {
            ctx.ui.notify("❌ Not connected. Run /discord start.", "info");
          }
          break;
        }

        // ── open-config ───────────────────────────────────────────────────
        case "open-config": {
          const raw = existsSync(CONFIG_FILE)
            ? await readFile(CONFIG_FILE, "utf-8")
            : defaultConfigTemplate();

          const edited = await ctx.ui.editor("pi-discord-remote config.json", raw);
          if (!edited) return;

          try {
            const parsed = JSON.parse(edited) as Config;
            await saveConfig(parsed);
            ctx.ui.notify("Config saved.", "success");
          } catch {
            ctx.ui.notify("Invalid JSON — config not saved.", "error");
          }
          break;
        }

        // ── help ──────────────────────────────────────────────────────────
        default: {
          ctx.ui.notify(
            [
              "/discord setup       — configure bot token, guild, category",
              "/discord start       — create channel + connect",
              "/discord stop        — delete channel + disconnect",
              "/discord status      — show connection state",
              "/discord open-config — edit config JSON",
            ].join("\n"),
            "info",
          );
        }
      }
    },
  });
}
