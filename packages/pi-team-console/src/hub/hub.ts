import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocket, WebSocketServer } from "ws";

import { atLeast, DEFAULT_EPHEMERAL, isEmptyAccess, levelFor, type AgentRef, type Level } from "../access.ts";
import { LoginThrottle, SessionStore, SESSION_TTL_MS, verifyAgainstDummy, verifyPassword } from "../auth.ts";
import { DEFAULT_SESSION_CONTROLS, sessionProfiles, type ConsoleConfig, type ConsolePaths } from "../config.ts";
import { MAX_IMAGE_BYTES, sniffImage } from "../image.ts";
import { isThinkingLevel, MAX_MODEL_FAVORITES, MAX_MODEL_OPTIONS, parseModelPreset, type ModelOption } from "../model-picker.ts";
import { isSubagentTool, MAX_SUBAGENT_MODELS, reportedModelRef, subagentModelText } from "../subagent-model.ts";
import { MARK_DETAILS_MAX, MARK_TITLE_MAX, PROTOCOL_VERSION, STATUS_ITEMS_MAX, TASK_ITEMS_MAX, NOTE_BODY_MAX, TOOL_DETAIL_MAX, excerpt } from "../protocol.ts";
import type {
	AgentState,
	StatusItem,
	TaskItem,
	AgentStatus,
	AgentSummary,
	BridgeToHub,
	BrowserToHub,
	ChatMessage,
	HubToBridge,
	HubToBrowser,
	MessageAuthor,
	ModelReply,
	ModelRequest,
	SessionCloseReply,
	TerminalRequest,
	TerminalUpdate,
	ToolInfo,
	UserInfo,
} from "../protocol.ts";
import { StatsRunner } from "./stats.ts";
import type { RunSource } from "./stats.ts";
import { renderIndex, renderManifest } from "./branding.ts";
import { browserTarget } from "./mount.ts";
import { scrubSecrets } from "./scrub.ts";
import { PushInputError, PushService } from "./push.ts";
import type { PushCategory } from "./push.ts";
import type { PushSender } from "./push.ts";
import { HubStore, STALE_AGENT_TTL_MS, cardPreviewOf, isValidAgentKey, previewOf, replyExcerpt, type KnownAgent } from "./store.ts";
import type { RegistryAgent, RegistrySource } from "./registry.ts";
import { launchSession, SessionLaunchError } from "./session-launcher.ts";
import { parseTmuxHint } from "../tmux.ts";
import { isScratchId, TerminalViews, tmuxTerminal, type TerminalTransport } from "./scratch-terminal.ts";
import { resolveTmuxPane, type VerifiedTmuxPane } from "./tmux-pane.ts";

const COOKIE_NAME = "pi_web_session";
const MAX_JSON_BODY = 4096;
const MAX_TEXT_CHARS = 20_000;
const MAX_BRIDGE_PAYLOAD = 16 * 1024 * 1024;
const HEARTBEAT_MS = 20_000;
const INITIAL_HISTORY_PAGE = 50;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const OLDER_PAGE = 100;
const MODEL_REQUEST_TIMEOUT_MS = 12_000;
const MAX_PENDING_MODEL_REQUESTS_PER_BROWSER = 4;
const SESSION_START_TIMEOUT_MS = 12_000;
const SESSION_CLOSE_TIMEOUT_MS = 7000;
const MAX_SESSION_REQUEST_IDS = 64;
const MAX_TERMINAL_BUFFERED_BYTES = 256 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
	"Content-Security-Policy":
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
};

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".svg": "image/svg+xml",
	".png": "image/png",
	".webmanifest": "application/manifest+json",
	".ico": "image/x-icon",
};

export interface ConfigReload {
	added: string[];
	removed: string[];
	passwordChanged: string[];
	/** True when host, port, basePath or `secure` changed; those apply only after a restart. */
	restartRequired: boolean;
}

export interface HubOptions {
	config: ConsoleConfig;
	paths: ConsolePaths;
	registry?: RegistrySource;
	registryPollMs?: number;
	/** Login throttle; tests inject one with a fake clock. */
	throttle?: LoginThrottle;
	/** Directory of the browser app; defaults to the package's web/ folder. */
	webRoot?: string;
	/** Vendored library files keyed by URL path, e.g. `/vendor/marked.js`. */
	vendor?: Record<string, string>;
	/** Directory served under /vendor/fonts/. */
	fontsDir?: string;
	/** Reads a stats source; tests inject a fake. */
	statsRun?: RunSource;
	/** Sends a Web Push; tests inject a fake. */
	pushSend?: PushSender;
	/** Push service host suffixes a subscription may use; tests add a local one. */
	pushHosts?: readonly string[];
	/** Tests can simulate the exact launch/bridge handshake without creating a terminal. */
	sessionLaunch?: typeof launchSession;
	/** Tests can exercise the browser and ACL flow without a live tmux pane. */
	terminalTransport?: TerminalTransport;
}

interface LiveAgent {
	ws: WebSocket;
	status: AgentStatus;
	cwd: string;
	pid: number;
	connectedAt: string;
	ephemeral?: true;
	scratch?: true;
	tmux?: { pane: VerifiedTmuxPane; tmuxPath: string };
	idleSince?: string;
	alive: boolean;
}

interface BrowserConn {
	ws: WebSocket;
	user: UserInfo;
	sessionToken: string;
	openKey?: string;
	alive: boolean;
	sessionRequests: Set<string>;
}

interface PendingSessionClose {
	id: string;
	bridge: WebSocket;
	finish: (error?: string) => void;
}

interface PendingModelRequest {
	browser: BrowserConn;
	bridge: WebSocket;
	agentKey: string;
	requestId: string;
	type: ModelReply["type"];
	timer: NodeJS.Timeout;
}

function defaultVendor(): { files: Record<string, string>; fontsDir: string } {
	const require = createRequire(import.meta.url);
	const dirOf = (name: string): string => dirname(require.resolve(name));
	const marked = dirOf("marked");
	const purify = dirOf("dompurify");
	const katex = dirOf("katex");
	return {
		files: {
			"/vendor/marked.js": join(marked, "marked.esm.js"),
			"/vendor/purify.js": join(purify, "purify.es.mjs"),
			"/vendor/katex.mjs": join(katex, "katex.mjs"),
			"/vendor/katex.css": join(katex, "katex.min.css"),
		},
		fontsDir: join(katex, "fonts"),
	};
}

function parseCookies(header: string | undefined): Record<string, string> {
	const cookies: Record<string, string> = {};
	for (const part of (header ?? "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
	}
	return cookies;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Bounds and cleans the item lists a bridge reports; everything else in the status is passed through. */
function cleanStatus(status: AgentStatus): AgentStatus {
	const clean = (raw: unknown, withModel = false): StatusItem[] | undefined => {
		if (!Array.isArray(raw)) return undefined;
		const items: StatusItem[] = [];
		for (const entry of raw.slice(0, STATUS_ITEMS_MAX)) {
			if (!entry || typeof entry !== "object" || typeof entry.name !== "string") continue;
			const number = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
			const startedAt = number(entry.startedAt);
			const depth = number(entry.depth);
			const tokens = number(entry.tokens);
			const model = withModel ? reportedModelRef(entry.model) : undefined;
			items.push({
				name: entry.name.slice(0, 120),
				...(typeof entry.detail === "string" && entry.detail ? { detail: entry.detail.slice(0, 80) } : {}),
				...(model ? { model: scrubSecrets(model) } : {}),
				...(startedAt !== undefined ? { startedAt } : {}),
				...(depth !== undefined ? { depth: Math.min(depth, 20) } : {}),
				...(tokens !== undefined ? { tokens } : {}),
			});
		}
		return items;
	};
	const cleanTasks = (raw: unknown): TaskItem[] | undefined => {
		if (!Array.isArray(raw)) return undefined;
		const items: TaskItem[] = [];
		for (const entry of raw.slice(0, TASK_ITEMS_MAX * 5)) {
			if (items.length >= TASK_ITEMS_MAX) break;
			if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || typeof entry.subject !== "string") continue;
			if (entry.state !== "pending" && entry.state !== "in_progress" && entry.state !== "completed") continue;
			const blockedBy = Array.isArray(entry.blockedBy) ? entry.blockedBy.filter((id: unknown): id is string => typeof id === "string").slice(0, 10).map((id: string) => id.slice(0, 20)) : [];
			items.push({
				id: entry.id.slice(0, 20),
				subject: entry.subject.slice(0, 120),
				state: entry.state,
				...(blockedBy.length ? { blockedBy } : {}),
				...(typeof entry.owner === "string" && entry.owner ? { owner: entry.owner.slice(0, 60) } : {}),
			});
		}
		return items;
	};
	const { jobItems, watchItems, subagentItems, taskItems, ...rest } = status as AgentStatus & Record<string, unknown>;
	const tasks = cleanTasks(taskItems);
	const jobs = clean(jobItems);
	const watches = clean(watchItems);
	const subagents = clean(subagentItems, true);
	return {
		...(rest as AgentStatus),
		...(jobs ? { jobItems: jobs } : {}),
		...(watches ? { watchItems: watches } : {}),
		...(subagents ? { subagentItems: subagents } : {}),
		...(tasks ? { taskItems: tasks } : {}),
	};
}

export class Hub {
	readonly store: HubStore;
	readonly sessions: SessionStore;
	private readonly options: HubOptions;
	private readonly throttle: LoginThrottle;
	private readonly mountRoot: string;
	private readonly cookieName: string;
	private readonly webRoot: string;
	private readonly vendor: Record<string, string>;
	private readonly fontsDir: string;
	private registry = new Map<string, RegistryAgent>();
	private registrySignature = "";
	private live = new Map<string, LiveAgent>();
	private browsers = new Set<BrowserConn>();
	private readonly terminal: TerminalViews<BrowserConn>;
	private pendingModels = new Map<string, PendingModelRequest>();
	private startingSession: { key: string; ready: (connected: boolean) => void } | undefined;
	private pendingCloses = new Map<string, PendingSessionClose>();
	private acceptedCloses = new Map<string, WebSocket>();
	private sendingPrompts = new Map<string, number>();
	private httpServer: Server | undefined;
	private agentServer: Server | undefined;
	private browserWss: WebSocketServer | undefined;
	private agentWss: WebSocketServer | undefined;
	private heartbeat: NodeJS.Timeout | undefined;
	private registryTimer: NodeJS.Timeout | undefined;
	private agentsTimer: NodeJS.Timeout | undefined;
	private pruneTimer: NodeJS.Timeout | undefined;
	private ephemeralTimer: NodeJS.Timeout | undefined;
	private registryHealthy = false;
	private archivedRegistrations = new Map<string, Set<string>>();
	private ephemeralPrune: Promise<string[]> | undefined;
	private purging = new Map<string, Promise<void>>();
	private registryRefresh: Promise<void> | undefined;
	/** Per bridge connection: the tail of its sequential message queue. */
	private bridgeTails = new Map<WebSocket, Promise<void>>();
	private bridgeKeys = new Map<WebSocket, string>();
	private pendingHellos = new Map<WebSocket, string>();
	private browserWork = new Set<Promise<void>>();
	private closingBridges = new Map<string, Promise<void>>();
	private stopped = false;
	private stats: StatsRunner;
	private push: PushService | undefined;

	constructor(options: HubOptions) {
		this.options = options;
		this.terminal = new TerminalViews(options.terminalTransport ?? tmuxTerminal, (browser, message) => this.sendTerminal(browser, message));
		const basePath = options.config.server.basePath;
		this.mountRoot = basePath === "/" ? "/" : `${basePath}/`;
		// Keep existing root sessions compatible. A legacy root cookie also
		// reaches prefixed URLs, so give the new scope an independent name.
		this.cookieName = basePath === "/" ? COOKIE_NAME : `${COOKIE_NAME}_${createHash("sha256").update(basePath).digest("hex").slice(0, 16)}`;
		this.stats = this.newStatsRunner();
		this.throttle = options.throttle ?? new LoginThrottle();
		this.store = new HubStore(options.paths, options.config.history.maxMessagesPerAgent);
		this.sessions = new SessionStore(options.paths.sessionsFile);
		this.webRoot = resolve(options.webRoot ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web"));
		if (options.vendor) {
			this.vendor = options.vendor;
			this.fontsDir = options.fontsDir ?? "";
		} else {
			const defaults = defaultVendor();
			this.vendor = defaults.files;
			this.fontsDir = defaults.fontsDir;
		}
	}

	private newStatsRunner(): StatsRunner {
		const { statsRun } = this.options;
		const runner: StatsRunner = new StatsRunner({
			sources: this.options.config.serverStats.sources,
			// A runner replaced by a config reload may still finish a run; its late results are ignored.
			onChange: () => {
				if (this.stats === runner) this.broadcastStats();
			},
			...(statsRun ? { run: statsRun } : {}),
		});
		return runner;
	}

	get port(): number {
		return (this.httpServer?.address() as AddressInfo | null)?.port ?? 0;
	}

	get socketPath(): string {
		return this.options.paths.socket;
	}

	// ── lifecycle ──────────────────────────────────────────────────────────────

	async start(): Promise<void> {
		await mkdir(this.options.paths.state, { recursive: true, mode: 0o700 });
		await chmod(this.options.paths.state, 0o700);
		await this.claimSocket();
		this.agentServer = createServer((_req, res) => {
			res.writeHead(404).end();
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			this.agentServer?.once("error", rejectListen);
			this.agentServer?.listen(this.options.paths.socket, () => resolveListen());
		});
		await chmod(this.options.paths.socket, 0o600);
		await this.store.load();
		const now = Date.now();
		// A crash may leave a session marked connected; grant it a new grace and
		// retention window rather than guessing that an idle session was absent.
		for (const key of Object.keys(this.store.knownAgents())) this.store.setDisconnected(key, now);
		this.push = await PushService.open(this.options.paths.pushFile, {
			scope: this.mountRoot,
			...(this.options.pushSend ? { sender: this.options.pushSend } : {}),
			...(this.options.pushHosts ? { hostSuffixes: this.options.pushHosts } : {}),
		});
		this.store.pruneCleared(Object.keys(this.options.config.users));
		await this.sessions.load();
		await this.refreshRegistry();
		await this.pruneStaleAgents();

		this.agentWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_PAYLOAD });
		this.agentServer.on("upgrade", (req, socket, head) => {
			if (this.stopped || new URL(req.url ?? "/", "http://hub").pathname !== "/agent") {
				socket.destroy();
				return;
			}
			this.agentWss?.handleUpgrade(req, socket, head, (ws) => this.onBridgeConnection(ws));
		});

		this.browserWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
		this.httpServer = createServer((req, res) => {
			this.handleHttp(req, res).catch((error) => {
				console.error("[pi-team-console] request failed:", error);
				if (!res.headersSent) this.json(res, 500, { error: "Internal error" });
				else res.end();
			});
		});
		this.httpServer.on("upgrade", (req, socket, head) => {
			if (browserTarget(req.url, this.mountRoot)?.path !== "/ws") {
				socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			const token = parseCookies(req.headers.cookie)[this.cookieName];
			const user = this.authenticate(req);
			if (this.stopped || !token || !user || !this.originOk(req, true)) {
				socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
				return;
			}
			this.browserWss?.handleUpgrade(req, socket, head, (ws) => this.onBrowserConnection(ws, user, token));
		});
		await new Promise<void>((resolveListen, rejectListen) => {
			this.httpServer?.once("error", rejectListen);
			this.httpServer?.listen(this.options.config.server.port, this.options.config.server.host, () => resolveListen());
		});

		this.heartbeat = setInterval(() => this.pingAll(), HEARTBEAT_MS);
		this.heartbeat.unref();
		this.registryTimer = setInterval(() => void this.syncRegistry(), this.options.registryPollMs ?? 3000);
		this.registryTimer.unref();
		this.pruneTimer = setInterval(() => void this.pruneExpired(), PRUNE_INTERVAL_MS);
		this.pruneTimer.unref();
		this.scheduleEphemeralExpiry();
	}

	/**
	 * Applies a re-read config without restarting: users (added, removed, changed
	 * password or name) and the history size take effect immediately. A removed
	 * user, or one whose password changed, is signed out everywhere. The listening
	 * address, mount path, and `secure` need a restart, so they are only reported. Changed
	 * `serverStats` sources take effect at once; readings start again from scratch.
	 */
	async reloadConfig(next: ConsoleConfig): Promise<ConfigReload> {
		const previous = this.options.config;
		const added = Object.keys(next.users).filter((id) => !previous.users[id]);
		const removed = Object.keys(previous.users).filter((id) => !next.users[id]);
		const passwordChanged = Object.keys(next.users).filter((id) => previous.users[id] && previous.users[id]?.passwordHash !== next.users[id]?.passwordHash);
		const restartRequired =
			previous.server.host !== next.server.host || previous.server.port !== next.server.port ||
			previous.server.basePath !== next.server.basePath || previous.server.secure !== next.server.secure;
		this.options.config = {
			...next,
			// Keep the running listener settings so behaviour matches what is actually bound.
			// The name is not part of the listener, so it always applies.
			server: restartRequired ? { ...previous.server, name: next.server.name } : next.server,
		};
		const signedOut = new Set([...removed, ...passwordChanged]);
		const revokeSessions = this.sessions.destroyUsers(signedOut);
		for (const browser of this.browsers) if (signedOut.has(browser.user.id)) this.signOutBrowser(browser);
		this.store.setMaxMessages(next.history.maxMessagesPerAgent);
		if (JSON.stringify(previous.serverStats) !== JSON.stringify(next.serverStats)) {
			this.stats.stop();
			this.stats = this.newStatsRunner();
			this.stats.setViewers(this.browsers.size);
			this.broadcastStats();
		}
		for (const key of this.live.keys()) this.rememberEphemeral(key);
		this.scheduleEphemeralExpiry();
		// Someone whose access to the open agent was withdrawn stops receiving it at once; the agent list follows.
		this.closeViewsWithoutAccess();
		this.scheduleAgents();
		await Promise.all([revokeSessions, (async () => {
			for (const id of removed) await this.push?.removeUser(id);
		})()]);
		return { added, removed, passwordChanged, restartRequired };
	}

	/** Drops cleared marks past their retention and refreshes any board that was showing them. */
	pruneCleared(now = Date.now()): void {
		for (const key of this.store.pruneCleared(Object.keys(this.options.config.users), now)) this.broadcastMarks(key);
	}

	/**
	 * Deletes all data of agents that are no longer registered, are not connected,
	 * and have been silent for 30 days. Registered agents are never pruned: the
	 * registry decides how long they exist.
	 */
	async pruneStaleAgents(now = Date.now()): Promise<string[]> {
		const pruned: string[] = [];
		for (const key of this.store.allAgentKeys()) {
			if (this.stopped || (this.options.registry && !this.registryHealthy)) break;
			if (this.registry.has(key) || this.live.has(key) || this.store.knownAgents()[key]?.ephemeral) continue;
			const last = await this.store.lastActivity(key);
			if (this.stopped || (this.options.registry && !this.registryHealthy)) break;
			if (this.registry.has(key) || this.live.has(key) || this.store.knownAgents()[key]?.ephemeral) continue;
			if (last === undefined || now - last < STALE_AGENT_TTL_MS) continue;
			await this.store.pruneAgent(key);
			pruned.push(key);
		}
		if (pruned.length > 0) this.scheduleAgents();
		return pruned;
	}

	async pruneExpired(now = Date.now()): Promise<void> {
		this.pruneCleared(now);
		await this.pruneEphemeralAgents(now);
		await this.pruneStaleAgents(now).catch((error) => console.error("[pi-team-console] pruning failed:", error));
	}

	/** One sweep at a time. A bridge reconnect waits for a purge already in progress for its key. */
	pruneEphemeralAgents(now = Date.now()): Promise<string[]> {
		this.ephemeralPrune ??= this.sweepEphemeral(now).finally(() => { this.ephemeralPrune = undefined; });
		return this.ephemeralPrune;
	}

	private async sweepEphemeral(now: number): Promise<string[]> {
		await this.syncRegistry();
		const expired = (key: string): boolean => {
			const known = this.store.knownAgents()[key];
			return !this.stopped && (!this.options.registry || this.registryHealthy) && known?.ephemeral === true &&
				!this.registry.has(key) && !this.live.has(key) && !this.store.hasPin(key) &&
				![...this.pendingHellos.values()].includes(key) &&
				known.disconnectedAt !== undefined && now - known.disconnectedAt >= this.ephemeralRetentionMs();
		};
		const pruned: string[] = [];
		for (const key of Object.keys(this.store.knownAgents())) {
			if (!isValidAgentKey(key) || !expired(key)) continue;
			// Drain in-flight writes before committing the purge. A hello received
			// while draining cancels it; a hello after commit waits for a clean slate.
			const bridgeWork = [...this.bridgeKeys.entries()].filter(([, session]) => session === key).map(([ws]) => this.bridgeTails.get(ws));
			const pending = [this.closingBridges.get(key), ...bridgeWork, ...this.browserWork];
			const operation = (async () => {
				await Promise.all(pending);
				if (pending.some(Boolean)) await this.syncRegistry();
				if (!expired(key)) return;
				// Commit point: a later registration can re-admit this key, but
				// cannot revive already-expired data once deletion is underway.
				await this.store.pruneAgent(key);
				pruned.push(key);
			})();
			this.purging.set(key, operation);
			try {
				await operation;
			} catch (error) {
				console.error("[pi-team-console] ephemeral pruning failed:", error);
			} finally {
				this.purging.delete(key);
			}
		}
		if (pruned.length) this.scheduleAgents();
		return pruned;
	}

	/** Resolves once messages already received from bridges have been handled. */
	async idle(): Promise<void> {
		await Promise.all([...this.bridgeTails.values()]);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.terminal.stop();
		this.startingSession?.ready(false);
		for (const pending of this.pendingCloses.values()) pending.finish("The hub is stopping.");
		for (const timer of [this.heartbeat, this.registryTimer, this.agentsTimer, this.pruneTimer, this.ephemeralTimer]) if (timer) clearTimeout(timer);
		this.stats.stop();
		const httpClosed = new Promise<void>((done) => (this.httpServer ? this.httpServer.close(() => done()) : done()));
		this.httpServer?.closeAllConnections();
		const closeClients = async (server: WebSocketServer | undefined): Promise<void> => {
			if (!server) return;
			for (const ws of server.clients) ws.terminate();
			await new Promise<void>((done) => server.close(() => done()));
		};
		await Promise.all([httpClosed, closeClients(this.browserWss), closeClients(this.agentWss)]);
		await this.ephemeralPrune;
		await Promise.all([...this.closingBridges.values(), ...this.bridgeTails.values(), ...this.browserWork]);
		await this.store.flush();
		// Keep the listening socket reserved until durable writes have finished.
		await new Promise<void>((done) => (this.agentServer ? this.agentServer.close(() => done()) : done()));
	}

	/** Removes a stale socket file, but refuses to start when another hub is listening on it. */
	private async claimSocket(): Promise<void> {
		const path = this.options.paths.socket;
		try {
			await stat(path);
		} catch {
			return;
		}
		const alive = await new Promise<boolean>((done) => {
			const probe = connect(path);
			probe.once("connect", () => {
				probe.destroy();
				done(true);
			});
			probe.once("error", () => done(false));
		});
		if (alive) throw new Error(`another pi-team-console hub is already listening on ${path}`);
		await rm(path, { force: true });
	}

	// ── registry ───────────────────────────────────────────────────────────────

	/** Re-reads the registry now; concurrent callers share one read. */
	syncRegistry(): Promise<void> {
		this.registryRefresh ??= this.refreshRegistry(true).finally(() => {
			this.registryRefresh = undefined;
		});
		return this.registryRefresh;
	}

	private closeViewsWithoutAccess(): void {
		for (const browser of this.browsers) if (browser.openKey && !this.canSee(browser.user.id, browser.openKey)) delete browser.openKey;
		this.terminal.validate();
	}

	private async refreshRegistry(notify = false): Promise<void> {
		if (!this.options.registry || this.stopped) return;
		let agents: RegistryAgent[];
		try {
			agents = await this.options.registry();
		} catch (error) {
			this.registryHealthy = false;
			this.closeViewsWithoutAccess();
			if (notify) this.scheduleAgents();
			console.error("[pi-team-console] registry read failed:", error);
			return;
		}
		const recovered = !this.registryHealthy;
		this.registryHealthy = true;
		const signature = JSON.stringify(agents);
		if (signature === this.registrySignature && !recovered) return;
		this.registrySignature = signature;
		this.registry = new Map(agents.filter((agent) => agent.status !== "deleted").map((agent) => [agent.sessionId, agent]));
		const archived = new Map<string, Set<string>>();
		for (const { sessionId, registryId, status } of agents) {
			if (status !== "deleted") continue;
			const ids = archived.get(sessionId) ?? new Set<string>();
			ids.add(registryId);
			archived.set(sessionId, ids);
		}
		this.archivedRegistrations = archived;
		for (const agent of this.registry.values()) {
			if (!isValidAgentKey(agent.sessionId)) continue;
			const remember = () => {
				if (this.registry.get(agent.sessionId) !== agent) return;
				this.store.rememberAgent(agent.sessionId, {
					name: agent.name,
					cwd: agent.cwd,
					registryId: agent.registryId,
					teams: agent.teams,
					ephemeral: undefined,
					disconnectedAt: undefined,
				});
			};
			const pending = this.purging.get(agent.sessionId);
			if (pending) void pending.then(remember, remember);
			else remember();
		}
		for (const key of this.live.keys()) this.rememberEphemeral(key);
		this.scheduleEphemeralExpiry();
		// A team change can withdraw access just as a config change can.
		this.closeViewsWithoutAccess();
		if (notify) this.scheduleAgents();
	}

	// ── HTTP ───────────────────────────────────────────────────────────────────

	private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS, ...headers });
		res.end(JSON.stringify(body));
	}

	private readBody(req: IncomingMessage): Promise<string> {
		return new Promise((resolveBody, rejectBody) => {
			let size = 0;
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_JSON_BODY) {
					rejectBody(new Error("body too large"));
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
			req.on("error", rejectBody);
		});
	}

	private originOk(req: IncomingMessage, required: boolean): boolean {
		const origin = req.headers.origin;
		if (!origin) return !required;
		try {
			return new URL(origin).host === req.headers.host;
		} catch {
			return false;
		}
	}

	private authenticate(req: IncomingMessage): UserInfo | undefined {
		const token = parseCookies(req.headers.cookie)[this.cookieName];
		const id = this.sessions.get(token);
		const user = id ? this.options.config.users[id] : undefined;
		return id && user ? { id, displayName: user.displayName } : undefined;
	}

	private sessionCookie(token: string, maxAgeSeconds: number): string {
		const secure = this.options.config.server.secure ? "; Secure" : "";
		return `${this.cookieName}=${token}; HttpOnly; SameSite=Strict; Path=${this.mountRoot}; Max-Age=${maxAgeSeconds}${secure}`;
	}

	private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const target = browserTarget(req.url, this.mountRoot);
		if (!target) return this.json(res, 404, { error: "Not found" });
		if (target.redirect) {
			if (req.method !== "GET" && req.method !== "HEAD") return this.json(res, 404, { error: "Not found" });
			res.writeHead(308, { ...SECURITY_HEADERS, Location: target.redirect, "Cache-Control": "no-store" });
			res.end();
			return;
		}
		const { path } = target;

		if (path === "/api/login" && req.method === "POST") return this.login(req, res);
		if (path === "/api/logout" && req.method === "POST") {
			if (!this.originOk(req, false)) return this.json(res, 403, { error: "Bad origin" });
			const token = parseCookies(req.headers.cookie)[this.cookieName];
			const destroyed = this.sessions.destroy(token);
			for (const browser of this.browsers) if (browser.sessionToken === token) this.signOutBrowser(browser);
			await destroyed;
			return this.json(res, 200, { ok: true }, { "Set-Cookie": this.sessionCookie("", 0) });
		}
		if (path === "/api/me" && req.method === "GET") {
			const user = this.authenticate(req);
			return user ? this.json(res, 200, { user }) : this.json(res, 401, { error: "Not signed in" });
		}
		if (path.startsWith("/api/push/")) return this.pushApi(path, req, res);
		if (path.startsWith("/api/image/") && req.method === "GET") {
			const viewer = this.authenticate(req);
			if (!viewer) return this.json(res, 401, { error: "Not signed in" });
			const image = await this.store.readImage(path.slice("/api/image/".length));
			if (this.authenticate(req)?.id !== viewer.id) return this.json(res, 401, { error: "Not signed in" });
			if (!image || (image.agentKey && !this.canSee(viewer.id, image.agentKey))) return this.json(res, 404, { error: "Not found" });
			res.writeHead(200, {
				"Content-Type": image.mediaType,
				"Content-Length": image.bytes.length,
				"Cache-Control": "private, no-store",
				...SECURITY_HEADERS,
				"Content-Security-Policy": "default-src 'none'; sandbox",
			});
			res.end(image.bytes);
			return;
		}
		if (path.startsWith("/api/")) return this.json(res, 404, { error: "Not found" });
		if (req.method !== "GET" && req.method !== "HEAD") return this.json(res, 405, { error: "Method not allowed" });
		return this.serveStatic(path, req, res);
	}

	/** Web Push: the public key and the signed-in user's own subscriptions. */
	private async pushApi(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
		const user = this.authenticate(req);
		if (!user) return this.json(res, 401, { error: "Not signed in" });
		const push = this.push;
		if (!push) return this.json(res, 503, { error: "Notifications are not ready" });
		if (path === "/api/push/key" && req.method === "GET") return this.json(res, 200, { publicKey: push.publicKey });
		if (path === "/api/push/prefs" && req.method === "GET") return this.json(res, 200, { prefs: push.prefs(user.id) });
		if (!["/api/push/subscribe", "/api/push/unsubscribe", "/api/push/prefs"].includes(path) || req.method !== "POST") return this.json(res, 404, { error: "Not found" });
		if (!this.originOk(req, false)) return this.json(res, 403, { error: "Bad origin" });
		if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return this.json(res, 415, { error: "Expected JSON" });
		let body: unknown;
		try {
			body = JSON.parse(await this.readBody(req));
		} catch {
			return this.json(res, 400, { error: "Invalid request" });
		}
		if (!isRecord(body)) return this.json(res, 400, { error: "Invalid request" });
		if (path === "/api/push/unsubscribe") return this.json(res, 200, { ok: true, removed: await push.remove(user.id, body.endpoint) });
		try {
			if (path === "/api/push/prefs") return this.json(res, 200, { ok: true, prefs: await push.setPrefs(user.id, body) });
			await push.add(user.id, body.subscription);
		} catch (error) {
			if (error instanceof PushInputError) return this.json(res, 400, { error: error.message });
			throw error;
		}
		return this.json(res, 200, { ok: true });
	}

	/**
	 * Tells the people a card is addressed to ("tagged"). Only users with a subscription are touched, and each person's
	 * four switches (review or highlight, from agents they have or have not muted) decide. The push carries no
	 * message text: just the kind of card and which agent posted it.
	 */
	private async notifyCard(key: string, kind: "flag" | "highlight", to: string[]): Promise<void> {
		const push = this.push;
		if (!push) return;
		const everyone = Object.keys(this.options.config.users);
		const targets = (to.includes("all") ? everyone : to.filter((id) => everyone.includes(id))).filter((id) => this.canSee(id, key));
		const name = this.store.alias(key) || this.registry.get(key)?.name || this.store.knownAgents()[key]?.name || key.slice(0, 8);
		const label = kind === "flag" ? "review" : "highlight";
		const payload = JSON.stringify({
			v: 1,
			title: `${this.options.config.server.name} · ${kind === "flag" ? "Review needed" : "Highlight"}`,
			body: name,
			tag: `${label}-${key}`,
			agentKey: key,
			silent: this.options.config.push.silent,
		});
		for (const id of targets) {
			if (!this.canSee(id, key) || push.count(id) === 0) continue;
			const category: PushCategory = this.store.isMuted(id, key) ? `${label}Muted` : label;
			if (!push.prefs(id)[category]) continue;
			await push.notify(id, payload, this.options.config.push.subject);
		}
	}

	private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!this.originOk(req, false)) return this.json(res, 403, { error: "Bad origin" });
		if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return this.json(res, 415, { error: "Expected JSON" });
		let body: unknown;
		try {
			body = JSON.parse(await this.readBody(req));
		} catch {
			return this.json(res, 400, { error: "Invalid request" });
		}
		if (!isRecord(body) || typeof body.user !== "string" || typeof body.password !== "string" || body.user.length > 64 || body.password.length > 256) {
			return this.json(res, 400, { error: "Invalid request" });
		}
		const waitMs = this.throttle.retryAfterMs(body.user);
		if (waitMs > 0) {
			const seconds = Math.ceil(waitMs / 1000);
			return this.json(res, 429, { error: `Please wait ${seconds}s before trying again`, retryAfter: seconds }, { "Retry-After": String(seconds) });
		}
		const user = this.options.config.users[body.user];
		const ok = user ? await verifyPassword(body.password, user.passwordHash) : await verifyAgainstDummy(body.password);
		// Password verification is asynchronous; a config reload may have revoked this credential.
		if (!ok || !user || this.options.config.users[body.user]?.passwordHash !== user.passwordHash) {
			this.throttle.recordFailure(body.user);
			return this.json(res, 401, { error: "Invalid username or password" });
		}
		this.throttle.recordSuccess(body.user);
		const { token } = await this.sessions.create(body.user);
		const info: UserInfo = { id: body.user, displayName: user.displayName };
		return this.json(res, 200, { user: info }, { "Set-Cookie": this.sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000)) });
	}

	private async serveStatic(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
		let file: string | undefined;
		if (this.vendor[path]) file = this.vendor[path];
		else if (path.startsWith("/vendor/fonts/")) {
			const name = path.slice("/vendor/fonts/".length);
			if (this.fontsDir && name === basename(name) && /^[\w.-]+$/.test(name)) file = join(this.fontsDir, name);
		} else {
			const relative = path === "/" ? "index.html" : normalize(decodeURIComponent(path)).replace(/^[/\\]+/, "");
			const candidate = resolve(this.webRoot, relative);
			if (candidate === this.webRoot || candidate.startsWith(this.webRoot + sep)) file = candidate;
		}
		let bytes: Buffer | undefined;
		if (file) {
			try {
				bytes = await readFile(file);
			} catch {
				bytes = undefined;
			}
		}
		if (file && bytes && file === join(this.webRoot, "index.html")) {
			bytes = Buffer.from(renderIndex(bytes.toString("utf8"), this.options.config.server.name, this.mountRoot), "utf8");
		} else if (file && bytes && file === join(this.webRoot, "manifest.webmanifest")) {
			const manifest = renderManifest(bytes.toString("utf8"), this.options.config.server.name);
			bytes = manifest === undefined ? undefined : Buffer.from(manifest, "utf8");
		}
		if (!file || !bytes) {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS });
			res.end("Not found");
			return;
		}
		res.writeHead(200, {
			"Content-Type": CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
			"Content-Length": bytes.length,
			// Cloudflare caches .js/.css by extension and rewrites `no-cache` to a multi-hour
			// browser lifetime, which leaves browsers on a stale frontend after an update.
			// The app's own files are tiny, so forbid caching; vendored libraries only change
			// with npm installs and may be cached.
			"Cache-Control": this.vendor[path] || path.startsWith("/vendor/") ? "no-cache" : "no-store",
			...SECURITY_HEADERS,
		});
		res.end(req.method === "HEAD" ? undefined : bytes);
	}

	// ── agent summaries ────────────────────────────────────────────────────────

	/** What the access rules need to know about an agent: its team agent id and teams, or none if it is not in the registry. */
	private agentRef(key: string): AgentRef | undefined {
		const reg = this.registry.get(key);
		if (reg) return { registryId: reg.registryId, teams: reg.teams };
		const known = this.store.knownAgents()[key];
		if (!known?.registryId || known.ephemeral) return undefined;
		// Remembered before teams were recorded: with access rules in force an unknown team could hide a team-level
		// "none", so such an agent counts as outside the registry (the fail-closed side) until the registry lists it.
		if (!known.teams && !isEmptyAccess(this.options.config.access)) return undefined;
		return { registryId: known.registryId, teams: known.teams ?? [] };
	}

	private get ephemeralPolicy() {
		return this.options.config.access.ephemeral ?? DEFAULT_EPHEMERAL;
	}

	private ephemeralRetentionMs(): number {
		return this.ephemeralPolicy.retentionHours * 3_600_000;
	}

	private scratchLabel(key: string, known: Record<string, KnownAgent>): string {
		const hex = key.replaceAll("-", "");
		const reserved = new Set(Object.values(known).map((agent) => agent.scratchName));
		let length = 7;
		while (length < hex.length && reserved.has(`Scratch · ${hex.slice(0, length)}`)) length++;
		return `Scratch · ${hex.slice(0, length)}`;
	}

	private rememberEphemeral(key: string): void {
		const live = this.live.get(key);
		const agents = this.store.knownAgents();
		const known = agents[key];
		if (!live?.ephemeral || live.ws.readyState !== WebSocket.OPEN || (this.options.registry && !this.registryHealthy) ||
			this.registry.has(key) || this.purging.has(key)) return;
		const archived = this.archivedRegistrations.get(key);
		const leavingTeam = known?.registryId !== undefined && archived?.has(known.registryId) === true;
		// A new admission needs an enabled policy and no prior team identity.
		// Keep tracking already-ephemeral sessions and completed demotions even
		// while hidden, so the team ACL cannot survive an archive.
		if (!known?.ephemeral && !leavingTeam && (known || archived || !this.ephemeralPolicy.enabled)) return;
		const scratchName = known?.scratchName ?? (live.scratch ? this.scratchLabel(key, agents) : undefined);
		this.store.rememberAgent(key, {
			name: scratchName ?? (basename(live.cwd).slice(0, 120) || "Pi session"),
			...(scratchName ? { scratchName } : {}),
			cwd: undefined,
			registryId: undefined,
			teams: undefined,
			ephemeral: true,
			disconnectedAt: undefined,
		});
	}

	private ephemeralVisible(userId: string, key: string): boolean {
		if (!this.ephemeralPolicy.enabled || (this.options.registry && !this.registryHealthy)) return false;
		const known = this.store.knownAgents()[key];
		if (!known?.ephemeral) return false;
		const live = this.live.get(key);
		if (live) return live.ephemeral === true;
		if (this.store.isPinned(userId, key)) return true;
		if (known.disconnectedAt === undefined) return false;
		const elapsed = Date.now() - known.disconnectedAt;
		return elapsed < this.ephemeralPolicy.graceSeconds * 1000 ||
			(elapsed < this.ephemeralRetentionMs() && this.store.flagSummary(key, userId).flags > 0);
	}

	private scheduleEphemeralExpiry(): void {
		if (this.ephemeralTimer) clearTimeout(this.ephemeralTimer);
		this.ephemeralTimer = undefined;
		if (this.stopped || !this.ephemeralPolicy.enabled) return;
		const now = Date.now();
		let next = Infinity;
		for (const [key, agent] of Object.entries(this.store.knownAgents())) {
			if (!agent.ephemeral || agent.disconnectedAt === undefined || this.live.has(key)) continue;
			for (const duration of [this.ephemeralPolicy.graceSeconds * 1000, this.ephemeralRetentionMs()]) {
				const deadline = agent.disconnectedAt + duration;
				if (deadline > now && deadline < next) next = deadline;
			}
		}
		if (!Number.isFinite(next)) return;
		this.ephemeralTimer = setTimeout(() => {
			this.scheduleEphemeralExpiry();
			this.scheduleAgents();
			void this.pruneEphemeralAgents().catch((error) => console.error("[pi-team-console] ephemeral pruning failed:", error));
		}, Math.min(next - now, 2_147_483_647));
		this.ephemeralTimer.unref();
	}

	/** The user's level on the agent: none means it does not exist for them. */
	private levelOf(userId: string, key: string): Level {
		if (!Object.hasOwn(this.options.config.users, userId) || this.purging.has(key)) return "none";
		const agent = this.agentRef(key);
		if (!agent && !this.ephemeralVisible(userId, key)) return "none";
		return levelFor(this.options.config.access, userId, agent, Object.keys(this.options.config.users).length);
	}

	private canSee(userId: string, key: string): boolean {
		return atLeast(this.levelOf(userId, key), "view");
	}

	private canChat(userId: string, key: string): boolean {
		return atLeast(this.levelOf(userId, key), "chat");
	}

	/** Ids of the users who may see the agent. */
	private usersWhoCanSee(key: string): string[] {
		return Object.keys(this.options.config.users).filter((id) => this.canSee(id, key));
	}

	private agentKeysFor(user: string): string[] {
		const keys = new Set<string>(this.registry.keys());
		for (const [key, known] of Object.entries(this.store.knownAgents())) {
			if (known.ephemeral || this.store.isPinned(user, key)) keys.add(key);
		}
		return [...keys].filter(isValidAgentKey).filter((key) => this.canSee(user, key));
	}

	private async summary(user: string, key: string): Promise<AgentSummary> {
		const reg = this.registry.get(key);
		const known = this.store.knownAgents()[key];
		const ephemeral = !reg && known?.ephemeral === true;
		const live = reg || ephemeral ? this.live.get(key) : undefined;
		const cwd = live?.cwd ?? reg?.cwd ?? known?.cwd;
		const name = reg?.name ?? known?.name ?? (cwd ? basename(cwd) : key.slice(0, 8));
		const state: AgentState = live ? (live.status.busy ? "busy" : (live.status.subagents ?? 0) > 0 ? "waiting" : "idle") : "offline";
		const flags = this.store.flagSummary(key, user);
		const muted = this.store.isMuted(user, key);
		const lastMessageAt = await this.store.lastMessageAt(key);
		const alias = this.store.alias(key);
		const status = live?.status;
		return {
			key,
			name,
			access: this.canChat(user, key) ? "chat" : "view",
			...(alias ? { alias } : {}),
			teams: reg?.teams ?? known?.teams ?? [],
			...(ephemeral ? { ephemeral: true, ...(known?.scratchName ? { scratch: true } : {}) } : cwd ? { cwd } : {}),
			...(reg ? { registryId: reg.registryId } : known?.registryId ? { registryId: known.registryId } : {}),
			state,
			connected: Boolean(live),
			...(status?.waitingForInput === true ? { waitingForInput: true } : {}),
			...(status?.activity ? { activity: status.activity } : {}),
			...(status?.model ? { model: status.model } : {}),
			...(status?.thinking ? { thinking: status.thinking } : {}),
			...(status?.modelPicker === true ? { modelPicker: true } : {}),
			...(typeof status?.contextPercent === "number" ? { contextPercent: status.contextPercent } : {}),
			// Token counts are shown to people, so only sane whole numbers pass.
			...(Number.isSafeInteger(status?.contextTokens) && (status?.contextTokens as number) >= 0 ? { contextTokens: status?.contextTokens as number } : {}),
			...(Number.isSafeInteger(status?.contextWindow) && (status?.contextWindow as number) > 0 ? { contextWindow: status?.contextWindow as number } : {}),
			...(status?.compactAt === null || (Number.isSafeInteger(status?.compactAt) && (status?.compactAt as number) > 0) ? { compactAt: status?.compactAt as number | null } : {}),
			...(status?.compactAtDefault === true && typeof status?.compactAt === "number" ? { compactAtDefault: true } : {}),
			jobs: status?.jobs ?? 0,
			watches: status?.watches ?? 0,
			subagents: status?.subagents ?? 0,
			tasks: status?.tasks ?? 0,
			tasksDone: status?.tasksDone ?? 0,
			...(status?.taskItems?.length ? { taskItems: status.taskItems } : {}),
			...(status?.jobItems?.length ? { jobItems: status.jobItems } : {}),
			...(status?.watchItems?.length ? { watchItems: status.watchItems } : {}),
			...(status?.subagentItems?.length ? { subagentItems: status.subagentItems } : {}),
			...(live?.idleSince ? { idleSince: live.idleSince } : {}),
			...(lastMessageAt ? { lastMessageAt } : {}),
			flags: flags.flags,
			...(flags.flagTitle !== undefined ? { flagTitle: flags.flagTitle } : {}),
			highlights: flags.highlights,
			bookmarks: flags.bookmarks,
			unread: muted ? 0 : await this.store.unread(user, key),
			pinned: this.store.isPinned(user, key),
			...(muted ? { muted: true } : {}),
		};
	}

	private async agentsMessage(user: string): Promise<HubToBrowser> {
		const keys = this.agentKeysFor(user);
		const agents = (await Promise.all(keys.map((key) => this.summary(user, key)))).filter((agent) => this.canSee(user, agent.key));
		const names = new Map<string, number>();
		for (const agent of agents) if (agent.ephemeral) names.set(agent.name, (names.get(agent.name) ?? 0) + 1);
		for (const agent of agents) {
			if (agent.ephemeral && (names.get(agent.name) ?? 0) > 1) agent.name += ` · ${agent.key.slice(-8)}`;
			agent.access = this.canChat(user, agent.key) ? "chat" : "view";
			if (this.closeCandidate(user, agent.key)) agent.canCloseSession = true;
			if (this.terminalCandidate(user, agent.key)) agent.terminal = true;
		}
		const teams = [...new Set(agents.flatMap((agent) => agent.teams))].sort((a, b) => a.localeCompare(b));
		const profiles = this.canManageSessions(user)
			? sessionProfiles(this.options.config.sessionControls ?? DEFAULT_SESSION_CONTROLS).map(({ id, label }) => ({ id, label }))
			: undefined;
		return { type: "agents", agents, teams, ...(profiles?.length ? { sessionControls: { profiles } } : {}) };
	}

	private send(ws: WebSocket, message: HubToBrowser | HubToBridge): void {
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	}

	private scheduleAgents(): void {
		if (this.agentsTimer || this.stopped) return;
		this.agentsTimer = setTimeout(() => {
			this.agentsTimer = undefined;
			this.closeViewsWithoutAccess();
			void this.broadcastAgents();
		}, 100);
	}

	private async broadcastAgents(): Promise<void> {
		for (const browser of this.browsers) {
			try {
				this.send(browser.ws, await this.agentsMessage(browser.user.id));
			} catch (error) {
				console.error("[pi-team-console] agents broadcast failed:", error);
			}
		}
	}

	private broadcastToViewers(key: string, message: (browser: BrowserConn) => HubToBrowser): void {
		for (const browser of this.browsers) if (browser.openKey === key && this.canSee(browser.user.id, key)) this.send(browser.ws, message(browser));
	}

	private broadcastMarks(key: string): void {
		this.broadcastToViewers(key, (browser) => ({ type: "marks", agentKey: key, marks: this.store.marksFor(key, browser.user.id) }));
		this.scheduleAgents();
	}

	/** Team agent id (lower case) to the agent's name, from the registry. */
	private teamNames(): Map<string, string> {
		const byId = new Map<string, string>();
		for (const agent of this.registry.values()) byId.set(agent.registryId.toLowerCase(), agent.name);
		return byId;
	}

	/**
	 * Replaces team agent ids in a tool's arguments by the agent's name (`"<id>"` becomes `Name (<first 8 of the id>)`),
	 * and returns the names found. Ids the registry does not know are left as they are.
	 */
	private nameTeamAgents(text: string): { text: string; names: string[] } {
		const names: string[] = [];
		const byId = this.teamNames();
		const replaced = text.replace(/"?\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b"?/gi, (whole, id: string) => {
			const name = byId.get(id.toLowerCase());
			if (!name) return whole;
			names.push(name);
			return `${name} (${id.slice(0, 8)})`;
		});
		return { text: replaced, names };
	}

	/** Records how a tool call finished and tells the browsers looking at the agent. */
	private async updateTool(key: string, callId: string, change: Partial<ToolInfo> | ((tool: ToolInfo) => Partial<ToolInfo>), onlyIf?: (tool: ToolInfo) => boolean): Promise<void> {
		const updated = await this.store.patchTool(key, callId, change, onlyIf);
		if (updated?.tool) this.broadcastToViewers(key, () => ({ type: "toolUpdate", agentKey: key, messageId: updated.id, tool: updated.tool as ToolInfo }));
	}

	/** Calls that were running when the agent stopped or disconnected end without a result. */
	private async endRunningTools(key: string): Promise<void> {
		try {
			for (const callId of await this.store.runningTools(key)) await this.updateTool(key, callId, { state: "ended" }, (tool) => tool.state === "running");
		} catch (error) {
			console.error("[pi-team-console] could not close running tool chips:", error);
		}
	}

	private async appendAndBroadcast(key: string, input: Parameters<HubStore["appendMessage"]>[1]): Promise<ChatMessage> {
		const message = await this.store.appendMessage(key, input);
		this.broadcastToViewers(key, () => ({ type: "message", agentKey: key, message }));
		this.scheduleAgents();
		return message;
	}

	// ── heartbeat ──────────────────────────────────────────────────────────────

	private pingAll(): void {
		for (const browser of this.browsers) {
			if (!this.browserAuthenticated(browser)) continue;
			if (!browser.alive) browser.ws.terminate();
			else {
				browser.alive = false;
				browser.ws.ping();
			}
		}
		for (const agent of this.live.values()) {
			if (!agent.alive) agent.ws.terminate();
			else {
				agent.alive = false;
				agent.ws.ping();
			}
		}
	}

	// ── bridge connections ─────────────────────────────────────────────────────

	private onBridgeConnection(ws: WebSocket): void {
		let key: string | undefined;
		// Messages from one bridge are handled strictly in order, even when handling awaits.
		this.bridgeTails.set(ws, Promise.resolve());
		ws.on("message", (data) => {
			let message: BridgeToHub;
			try {
				message = JSON.parse(data.toString()) as BridgeToHub;
			} catch {
				return;
			}
			// Don't let history writes or a later close discard a reply already received.
			if (key && message?.type === "sessionCloseResult") {
				this.onSessionCloseReply(ws, key, message);
				return;
			}
			if (key && (message?.type === "modelCatalogResult" || message?.type === "modelApplyResult")) {
				this.onModelBridgeReply(ws, key, message);
				return;
			}
			const tail = (this.bridgeTails.get(ws) ?? Promise.resolve()).then(async () => {
				try {
					key = (await this.onBridgeMessage(ws, key, message)) ?? key;
				} catch (error) {
					console.error("[pi-team-console] bridge message failed:", error);
				}
			});
			this.bridgeTails.set(ws, tail);
		});
		ws.on("pong", () => {
			const agent = key ? this.live.get(key) : undefined;
			if (agent && agent.ws === ws) agent.alive = true;
		});
		ws.on("close", () => {
			this.closeModelRequests(ws);
			const pending = this.bridgeTails.get(ws) ?? Promise.resolve();
			const closedKey = key;
			if (closedKey) {
				const closing = this.pendingCloses.get(closedKey);
				if (closing?.bridge === ws) closing.finish("The session disconnected before confirming shutdown.");
				if (this.acceptedCloses.get(closedKey) === ws) this.acceptedCloses.delete(closedKey);
				const owned = this.live.get(closedKey)?.ws === ws;
				const recorded = owned && this.activeAgent(closedKey) !== undefined;
				if (owned) {
					this.live.delete(closedKey);
					this.terminal.validate();
					this.store.setDisconnected(closedKey, Date.now());
					this.scheduleEphemeralExpiry();
					this.scheduleAgents();
				}
				const closed = Promise.all([this.closingBridges.get(closedKey), pending]).then(async () => {
					if (recorded && !this.live.has(closedKey)) await this.endRunningTools(closedKey);
				}).catch((error) => console.error("[pi-team-console] close handling failed:", error));
				this.closingBridges.set(closedKey, closed);
				void closed.then(() => {
					if (this.closingBridges.get(closedKey) === closed) this.closingBridges.delete(closedKey);
				});
			}
			void pending.then(() => {
				this.bridgeTails.delete(ws);
				this.bridgeKeys.delete(ws);
			});
		});
		ws.on("error", () => undefined);
	}

	private async onBridgeMessage(ws: WebSocket, key: string | undefined, message: BridgeToHub): Promise<string | undefined> {
		if (!isRecord(message) || typeof message.type !== "string") return undefined;
		if (message.type === "hello") {
			if (key || !isValidAgentKey(message.sessionId) || typeof message.cwd !== "string") {
				this.send(ws, { type: "error", message: "invalid hello" });
				ws.close();
				return undefined;
			}
			// Resolve registrations before the session can be classified as ephemeral.
			this.pendingHellos.set(ws, message.sessionId);
			try {
				await this.purging.get(message.sessionId)?.catch(() => undefined);
				if (!this.registry.has(message.sessionId)) await this.syncRegistry();
			} finally {
				this.pendingHellos.delete(ws);
			}
			if (this.stopped || ws.readyState !== WebSocket.OPEN) return undefined;
			const previous = this.live.get(message.sessionId);
			if (previous && previous.ws !== ws) previous.ws.close(4001, "replaced");
			const now = new Date().toISOString();
			const status = isRecord(message.status) ? (message.status as AgentStatus) : {};
			const scratch = message.ephemeral === true && message.scratch === true && basename(message.cwd) === message.sessionId && isScratchId(message.sessionId);
			this.bridgeKeys.set(ws, message.sessionId);
			const live: LiveAgent = {
				ws,
				status,
				cwd: message.cwd,
				pid: typeof message.pid === "number" ? message.pid : 0,
				connectedAt: now,
				...(message.ephemeral === true ? { ephemeral: true } : {}),
				...(scratch ? { scratch: true } : {}),
				...(status.busy ? {} : { idleSince: now }),
				alive: true,
			};
			this.live.set(message.sessionId, live);
			const hint = message.ephemeral === true ? parseTmuxHint(message.tmux) : undefined;
			if (hint) {
				const key = message.sessionId;
				const tmuxPath = this.terminalTmuxPath();
				const current = () => !this.stopped && this.live.get(key) === live && ws.readyState === WebSocket.OPEN && this.terminalTmuxPath() === tmuxPath;
				void resolveTmuxPane(hint, live.pid, tmuxPath, current).then((pane) => {
					if (!current()) return;
					live.tmux = { pane, tmuxPath };
					this.scheduleAgents();
				}).catch(() => undefined); // No local socket paths or process information sent to the browser.
			}
			const reg = this.registry.get(message.sessionId);
			if (reg) {
				this.store.rememberAgent(message.sessionId, {
					name: reg.name,
					cwd: message.cwd,
					registryId: reg.registryId,
					teams: reg.teams,
					ephemeral: undefined,
					disconnectedAt: undefined,
				});
			} else this.rememberEphemeral(message.sessionId);
			this.terminal.validate();
			this.scheduleEphemeralExpiry();
			this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION });
			if (this.startingSession?.key === message.sessionId && message.ephemeral === true && !reg && this.activeAgent(message.sessionId)?.ws === ws) {
				this.startingSession.ready(true);
			}
			this.scheduleAgents();
			return message.sessionId;
		}
		if (!key) return undefined;
		const agent = this.live.get(key);
		if (!agent || agent.ws !== ws) return undefined;

		switch (message.type) {
			case "status": {
				if (!isRecord(message.status)) return undefined;
				const wasBusy = Boolean(agent.status.busy);
				agent.status = { ...agent.status, ...cleanStatus(message.status as AgentStatus) };
				const busy = Boolean(agent.status.busy);
				if (wasBusy && !busy) {
					agent.idleSince = new Date().toISOString();
					// Anything still marked running will never report back.
					if (this.activeAgent(key)) await this.endRunningTools(key);
				}
				else if (!wasBusy && busy) delete agent.idleSince;
				if (!busy) agent.status.activity = null;
				this.scheduleAgents();
				return undefined;
			}
			case "message": {
				if (!(await this.recordable(key))) return undefined;
				if (typeof message.text !== "string" || !message.text.trim()) return undefined;
				if (message.role !== "user" && message.role !== "assistant" && message.role !== "note") return undefined;
				const text = message.text.slice(0, 200_000);
				const author = message.role === "user" ? this.sanitizeAuthor(message.author) : undefined;
				// A notification's full text, shortened and scrubbed; off entirely when messageDetails is false.
				const body =
					message.role === "note" && this.options.config.messageDetails && typeof message.body === "string" ? scrubSecrets(message.body.slice(0, NOTE_BODY_MAX)).trim() : "";
				await this.appendAndBroadcast(key, { role: message.role, text, ...(author ? { author } : {}), ...(body ? { body } : {}) });
				return undefined;
			}
			case "tool": {
				if (!(await this.recordable(key))) return undefined;
				if (typeof message.label !== "string" || !message.label.trim()) return undefined;
				let label = message.label;
				const callId = typeof message.toolCallId === "string" && message.toolCallId.length > 0 && message.toolCallId.length <= 120 ? message.toolCallId : undefined;
				let tool: ToolInfo | undefined;
				if (callId) {
					const name = typeof message.toolName === "string" ? message.toolName.replace(/\s+/g, " ").trim().slice(0, 60) : "";
					// The exact command, shortened and scrubbed; off entirely when toolDetails is false.
					const raw = this.options.config.toolDetails && typeof message.detail === "string" ? message.detail.slice(0, TOOL_DETAIL_MAX) : "";
					// Only team tools: a bash command is shown exactly as run.
					const named = name.startsWith("team_") ? this.nameTeamAgents(raw) : { text: raw, names: [] };
					const detail = scrubSecrets(named.text);
					tool = { callId, name: name || "tool", state: "running", ...(detail ? { detail } : {}) };
					// A team message names who it went to, right on the chip.
					if (name === "team_send_message" && named.names.length === 1) label = `📨 → ${named.names[0]}`;
					// A broadcast to chosen agents: the bridge only counted them ("2 agents"); the names replace the count.
					if (name === "team_broadcast" && named.names.length) {
						const shown = named.names.slice(0, 4).join(", ") + (named.names.length > 4 ? ` +${named.names.length - 4}` : "");
						label = label.replace(/\d+ agents?$/, shown);
					}
				}
				await this.appendAndBroadcast(key, { role: "tool", text: label.slice(0, 300), ...(tool ? { tool } : {}) });
				return undefined;
			}
			case "toolModels": {
				if (!(await this.recordable(key))) return undefined;
				if (typeof message.toolCallId !== "string" || !Array.isArray(message.models)) return undefined;
				const models = new Set<string>();
				for (const entry of message.models.slice(0, MAX_SUBAGENT_MODELS)) {
					const model = reportedModelRef(entry) ?? subagentModelText(entry);
					if (model) models.add(scrubSecrets(model));
				}
				if (models.size) await this.updateTool(key, message.toolCallId, { subagentModels: [...models] }, (tool) => isSubagentTool(tool.name));
				return undefined;
			}
			case "toolEnd": {
				if (!(await this.recordable(key))) return undefined;
				if (typeof message.toolCallId !== "string") return undefined;
				const duration = typeof message.durationMs === "number" && Number.isFinite(message.durationMs) && message.durationMs >= 0 ? Math.round(Math.min(message.durationMs, 86_400_000)) : undefined;
				const state = message.isError === true ? "error" : "ok";
				const recipient = typeof message.target === "string" ? this.teamNames().get(message.target.toLowerCase()) : undefined;
				await this.updateTool(key, message.toolCallId, (tool) => ({
					state,
					...(duration !== undefined ? { durationMs: duration } : {}),
					// A reply now knows who it went to: the chip names them and the panel starts with them.
					...(recipient && tool.name === "team_reply" ? { label: `📨 → ${recipient}`, detail: `to: ${recipient} (${(message.target as string).toLowerCase().slice(0, 8)})${tool.detail ? `\n${tool.detail}` : ""}` } : {}),
				}));
				return undefined;
			}
			case "listUsers": {
				if (typeof message.requestId !== "string") return undefined;
				const users = (!(await this.recordable(key)) ? [] : Object.entries(this.options.config.users))
					.filter(([id]) => this.canSee(id, key))
					.map(([id, entry]) => ({ id, displayName: entry.displayName }));
				this.send(ws, { type: "usersResult", requestId: message.requestId, users });
				return undefined;
			}
			case "flag": {
				if (typeof message.requestId !== "string") return undefined;
				const result = await this.postMarkedCard(key, message);
				this.send(ws, { type: "flagResult", requestId: message.requestId, ...result });
				return undefined;
			}
			case "image": {
				if (!(await this.recordable(key))) return undefined;
				if (typeof message.dataBase64 !== "string") return undefined;
				const bytes = Buffer.from(message.dataBase64, "base64");
				const mediaType = sniffImage(bytes);
				if (!mediaType || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
					this.send(ws, { type: "error", message: "image rejected: not a supported image or too large" });
					return undefined;
				}
				const filename = typeof message.filename === "string" ? basename(message.filename).slice(0, 120) : undefined;
				const image = await this.store.saveImage(bytes, mediaType, filename, key);
				await this.appendAndBroadcast(key, {
					role: "image",
					text: typeof message.caption === "string" ? message.caption.slice(0, 2000) : "",
					image,
				});
				return undefined;
			}
			default:
				return undefined;
		}
	}

	/**
	 * Validates a review request or highlight from an agent and posts it as a
	 * marked card. Errors are written for the agent to read and correct.
	 */
	private async postMarkedCard(
		key: string,
		request: Extract<BridgeToHub, { type: "flag" }>,
	): Promise<{ ok: true } | { ok: false; error: string }> {
		const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
		if (request.kind !== "flag" && request.kind !== "highlight") return fail("kind must be flag or highlight");
		if (!(await this.recordable(key))) {
			return fail("This session is not in the team registry, so the web UI cannot show it. Register it with team_register first.");
		}
		const title = typeof request.title === "string" ? request.title.replace(/\s+/g, " ").trim() : "";
		if (!title || title.length > MARK_TITLE_MAX) return fail(`title must be 1 to ${MARK_TITLE_MAX} characters (a short one-line summary)`);
		if (request.details !== undefined && (typeof request.details !== "string" || request.details.length > MARK_DETAILS_MAX)) {
			return fail(`details must be text of at most ${MARK_DETAILS_MAX} characters`);
		}
		const recipients = this.resolveRecipients(request.to);
		if ("error" in recipients) return fail(recipients.error);
		const viewers = this.usersWhoCanSee(key);
		const blocked = recipients.ids.includes("all") ? [] : recipients.ids.filter((id) => !viewers.includes(id));
		if (blocked.length > 0 || viewers.length === 0) {
			const who = viewers.length > 0 ? `${blocked.join(", ")} cannot see this agent` : "nobody can see this agent";
			return fail(`${who}, so the card was not posted${viewers.length > 0 ? `. Users who can: ${viewers.join(", ")} (or ["all"] for all of them)` : ""}.`);
		}

		const label = request.kind === "flag" ? "[Review Needed]" : "[Highlight]";
		const details = request.details?.trim();
		const stored = await this.appendAndBroadcast(key, { role: "assistant", text: `${label} ${title}${details ? `\n${details}` : ""}` });
		this.store.addMark({
			agentKey: key,
			messageId: stored.id,
			kind: request.kind,
			title,
			preview: cardPreviewOf(stored.text),
			by: "agent",
			to: recipients.ids,
		});
		this.broadcastMarks(key);
		this.notifyCard(key, request.kind, recipients.ids).catch((error) => console.error("[pi-team-console] push failed:", error));
		return { ok: true };
	}

	/**
	 * Accepts user ids (with or without @, any case) or "all". `to` may be omitted only
	 * when there is a single user, who is then the addressee. Returns the normalised
	 * list: either ["all"] or specific ids.
	 */
	private resolveRecipients(to: unknown): { ids: string[] } | { error: string } {
		const known = Object.keys(this.options.config.users);
		const valid = `valid ids: ${known.join(", ")} (or ["all"])`;
		if (to === undefined || to === null) {
			if (known.length === 1) return { ids: known };
			return { error: `to is required: name who this is for with user ids, or ["all"] for everyone; ${valid}` };
		}
		const list = typeof to === "string" ? [to] : to;
		if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) return { error: `to must be a list of user ids, or ["all"]; ${valid}` };
		if (list.length === 0) return { error: `to must not be empty: name who this is for, or ["all"]; ${valid}` };
		const ids = new Set<string>();
		const unknown: string[] = [];
		for (const raw of list as string[]) {
			const name = raw.trim().replace(/^@/, "");
			if (name.toLowerCase() === "all") return { ids: ["all"] };
			const id = known.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
			if (id) ids.add(id);
			else unknown.push(raw.slice(0, 40));
		}
		if (unknown.length > 0) return { error: `unknown user id ${unknown.map((u) => `"${u}"`).join(", ")}; ${valid}` };
		return { ids: [...ids] };
	}

	/** A registered bridge or one currently eligible for unregistered use. */
	private activeAgent(key: string): LiveAgent | undefined {
		const live = this.live.get(key);
		if (this.registry.has(key)) return live;
		return this.ephemeralPolicy.enabled && (!this.options.registry || this.registryHealthy) &&
			live?.ephemeral && this.store.knownAgents()[key]?.ephemeral ? live : undefined;
	}

	/** Content is stored for registered agents and explicitly advertised TUI/RPC sessions. */
	private async recordable(key: string): Promise<boolean> {
		if (this.registry.has(key)) return true;
		if (!this.store.knownAgents()[key]?.ephemeral) await this.syncRegistry();
		return !this.purging.has(key) && this.activeAgent(key) !== undefined;
	}

	private sanitizeAuthor(author: unknown): MessageAuthor | undefined {
		if (!isRecord(author) || typeof author.id !== "string" || typeof author.name !== "string") return undefined;
		const origin = author.origin === "discord" || author.origin === "terminal" || author.origin === "web" ? author.origin : "other";
		return { id: author.id.slice(0, 64), name: author.name.slice(0, 64), origin };
	}

	// ── ephemeral lifecycle controls ───────────────────────────────────────────

	private canManageSessions(user: string): boolean {
		const { access, users, sessionControls = DEFAULT_SESSION_CONTROLS } = this.options.config;
		return !this.stopped && this.registryHealthy && this.ephemeralPolicy.enabled && sessionControls.enabled && Object.hasOwn(users, user) &&
			(sessionControls.users === undefined || sessionControls.users.includes(user)) && levelFor(access, user, undefined, Object.keys(users).length) === "chat";
	}

	private sessionClosing(key: string): boolean {
		const bridge = this.live.get(key)?.ws;
		return bridge !== undefined && (this.pendingCloses.get(key)?.bridge === bridge || this.acceptedCloses.get(key) === bridge);
	}

	private closeCandidate(user: string, key: string): LiveAgent | undefined {
		if (!this.canManageSessions(user) || this.registry.has(key) || this.pendingCloses.has(key) || this.sessionClosing(key) ||
			this.sendingPrompts.has(key) || !this.canChat(user, key)) return undefined;
		const live = this.activeAgent(key);
		if (!live?.ephemeral || live.ws.readyState !== WebSocket.OPEN || live.status.sessionClose !== true ||
			live.status.busy !== false || live.status.waitingForInput || (live.status.jobs ?? 0) > 0 || (live.status.watches ?? 0) > 0 ||
			(live.status.subagents ?? 0) > 0) return undefined;
		if ([...this.pendingModels.values()].some((pending) => pending.agentKey === key && pending.type === "modelApplyResult")) return undefined;
		return live;
	}

	private async handleSessionControl(browser: BrowserConn, request: Extract<BrowserToHub, { type: "startSession" | "closeSession" }>): Promise<void> {
		const user = browser.user.id;
		const { requestId } = request;
		if (typeof requestId !== "string" || !/^[\w-]{1,80}$/.test(requestId) || browser.sessionRequests.has(requestId)) return;
		browser.sessionRequests.add(requestId);
		if (browser.sessionRequests.size > MAX_SESSION_REQUEST_IDS) browser.sessionRequests.delete(browser.sessionRequests.values().next().value!);
		const action = request.type === "startSession" ? "start" : "close";
		const respond = (error?: string, agentKey?: string): void => {
			if (this.browserAuthenticated(browser)) this.send(browser.ws, { type: "sessionControlResult", requestId, action, ok: !error, ...(error ? { error } : {}), ...(agentKey ? { agentKey } : {}) });
		};
		if (!this.canManageSessions(user)) return respond("You don't have permission to manage ephemeral sessions.");
		await this.syncRegistry();
		if (!this.browserAuthenticated(browser) || !this.canManageSessions(user)) return respond("Permission to manage sessions changed.");

		if (request.type === "closeSession") {
			const key = request.agentKey;
			if (!isValidAgentKey(key)) return respond("Unknown session.");
			const agent = this.closeCandidate(user, key);
			if (!agent) return respond("That session can't be closed. It must be an idle, connected ephemeral session with an updated bridge.");
			if (this.pendingCloses.size >= 8) return respond("Wait for pending closes to finish.");
			const error = await new Promise<string | undefined>((resolveClose) => {
				const id = randomUUID();
				const finish = (reason?: string): void => {
					clearTimeout(timer);
					if (this.pendingCloses.get(key)?.id === id) this.pendingCloses.delete(key);
					this.scheduleAgents();
					resolveClose(reason);
				};
				const timer = setTimeout(() => finish("No shutdown confirmation. Check the session before retrying."), SESSION_CLOSE_TIMEOUT_MS);
				timer.unref();
				this.pendingCloses.set(key, { id, bridge: agent.ws, finish });
				this.terminal.validate();
				this.scheduleAgents();
				this.send(agent.ws, { type: "sessionClose", requestId: id, expiresAt: Date.now() + SESSION_CLOSE_TIMEOUT_MS - 500 });
			});
			return respond(this.canManageSessions(user) ? error : "Permission to manage sessions changed.");
		}

		const settings = this.options.config.sessionControls ?? DEFAULT_SESSION_CONTROLS;
		const profile = sessionProfiles(settings).find((p) => p.id === request.profileId);
		if (!profile) return respond("Unknown session profile.");
		if (this.startingSession) return respond("A session is already starting. Wait for it to connect.");
		const key = randomUUID();
		let ready!: (value: boolean) => void;
		const connected = new Promise<boolean>((resolveReady) => { ready = resolveReady; });
		this.startingSession = { key, ready };
		const timer = setTimeout(() => ready(false), SESSION_START_TIMEOUT_MS);
		timer.unref();
		try {
			const canManage = () => this.browserAuthenticated(browser) && this.canManageSessions(user);
			const launchSettings = JSON.stringify(settings);
			const authorized = () => canManage() && JSON.stringify(this.options.config.sessionControls ?? DEFAULT_SESSION_CONTROLS) === launchSettings;
			await (this.options.sessionLaunch ?? launchSession)({ paths: this.options.paths, settings, profile, key, authorized });
			if (!(await connected)) return respond("Pi was launched but didn't connect. Check the host terminal before retrying.");
			if (canManage() && this.canSee(user, key) && this.activeAgent(key) && !this.registry.has(key)) return respond(undefined, key);
			return respond("The session is no longer available to you.");
		} catch (error) {
			return respond(error instanceof SessionLaunchError ? error.message : "The session could not be started.");
		} finally {
			clearTimeout(timer);
			this.startingSession = undefined;
		}
	}

	private onSessionCloseReply(ws: WebSocket, key: string, reply: SessionCloseReply): void {
		const pending = this.pendingCloses.get(key);
		if (!pending || pending.bridge !== ws || pending.id !== reply.requestId || this.live.get(key)?.ws !== ws) return;
		if (reply.ok === true) {
			this.acceptedCloses.set(key, ws);
			pending.finish();
		} else pending.finish(reply.reason === "busy" ? "Pi is not idle. Wait for it to finish before closing."
			: reply.reason === "registered" ? "This session is now registered and cannot be closed here."
				: "The Pi session couldn't accept a shutdown request.");
	}

	// ── Pi terminals ─────────────────────────────────────────────────────────

	private terminalCandidate(user: string, key: string): LiveAgent | undefined {
		if (this.stopped || (this.options.registry && !this.registryHealthy) || this.sessionClosing(key) || !this.canChat(user, key)) return undefined;
		const agent = this.activeAgent(key);
		if (!agent || agent.ws.readyState !== WebSocket.OPEN || !Number.isSafeInteger(agent.pid) || agent.pid <= 1) return undefined;
		if (agent.tmux?.tmuxPath === this.terminalTmuxPath() || (agent.scratch && isScratchId(key))) return agent;
		return undefined;
	}

	private terminalTmuxPath(): string {
		return (this.options.config.sessionControls ?? DEFAULT_SESSION_CONTROLS).tmuxPath;
	}

	private sendTerminal(browser: BrowserConn, message: TerminalUpdate): void {
		if (!this.browserAuthenticated(browser)) return;
		if (browser.ws.bufferedAmount > MAX_TERMINAL_BUFFERED_BYTES) browser.ws.terminate();
		else this.send(browser.ws, message);
	}

	private handleTerminal(browser: BrowserConn, request: TerminalRequest): void {
		const { agentKey, requestId } = request;
		if (!isValidAgentKey(agentKey) || typeof requestId !== "string" || !/^[\w-]{1,80}$/.test(requestId)) return;
		if (request.type !== "terminalOpen") return this.terminal.handle(browser, request);
		if (!this.terminal.admitOpen(browser)) return;
		const agent = browser.openKey === agentKey ? this.terminalCandidate(browser.user.id, agentKey) : undefined;
		const failed = (error: string) => this.sendTerminal(browser, { type: "terminalState", agentKey, requestId, status: "closed", error });
		if (!agent) return failed("This terminal is not available.");
		const tmuxPath = this.terminalTmuxPath();
		const allowed = () => this.browserAuthenticated(browser) && browser.openKey === agentKey &&
			this.terminalCandidate(browser.user.id, agentKey) === agent && tmuxPath === this.terminalTmuxPath();
		const verified = agent.tmux?.tmuxPath === tmuxPath ? agent.tmux.pane : undefined;
		const socket = verified?.socket ?? join(this.options.paths.state, "sessions.tmux");
		if (!this.terminal.open(browser, browser.user.id, { agentKey, pid: agent.pid, tmuxPath, socket, ...(verified ? { verified } : {}) }, requestId, allowed)) {
			failed("Too many terminals are open. Try again after another terminal is closed.");
		}
	}

	// ── model picker request routing ───────────────────────────────────────────

	private forwardModelRequest(browser: BrowserConn, message: ModelRequest & { agentKey: string }): void {
		const { requestId, agentKey } = message;
		if (typeof requestId !== "string" || !/^[\w-]{1,80}$/.test(requestId) || !isValidAgentKey(agentKey)) return;
		const type = message.type === "modelCatalog" ? "modelCatalogResult" : "modelApplyResult";
		const fail = (error: string): void => this.send(browser.ws, { type, agentKey, requestId, ok: false, error });
		const user = browser.user.id;
		if (!Object.hasOwn(this.options.config.users, user) || !this.canSee(user, agentKey)) return fail("Unknown agent");
		if (!this.canChat(user, agentKey)) return fail("This agent is read-only for you.");
		if (this.sessionClosing(agentKey)) return fail("This session is closing.");
		const agent = this.activeAgent(agentKey);
		if (!agent || agent.ws.readyState !== WebSocket.OPEN) return fail("This agent is not connected.");
		if (agent.status.modelPicker !== true) return fail("Reload this agent to use the model picker.");
		if (message.type === "modelApply" && agent.status.busy) return fail("The agent is busy. Wait until it is idle to apply.");
		const preset = message.type === "modelApply" ? parseModelPreset(message.preset) : undefined;
		if (message.type === "modelApply" && !preset) return fail("Invalid model preset.");
		const pending = [...this.pendingModels.values()].filter((entry) => entry.browser === browser);
		if (pending.some((entry) => entry.requestId === requestId)) return;
		if (pending.length >= MAX_PENDING_MODEL_REQUESTS_PER_BROWSER) return fail("Wait for the previous model requests to finish.");

		// The browser's request id is only meaningful to that tab. Give the bridge a distinct id.
		const id = randomUUID();
		const timer = setTimeout(() => {
			this.pendingModels.delete(id);
			fail("No response from the agent. Check its current settings before retrying.");
		}, MODEL_REQUEST_TIMEOUT_MS);
		timer.unref();
		this.pendingModels.set(id, { browser, bridge: agent.ws, agentKey, requestId, type, timer });
		this.send(agent.ws, preset ? { type: "modelApply", requestId: id, preset } : { type: "modelCatalog", requestId: id });
	}

	private closeModelRequests(ws: WebSocket): void {
		for (const [id, pending] of this.pendingModels) {
			if (pending.bridge !== ws && pending.browser.ws !== ws) continue;
			clearTimeout(pending.timer);
			this.pendingModels.delete(id);
			if (pending.bridge === ws) this.send(pending.browser.ws, { type: pending.type, agentKey: pending.agentKey, requestId: pending.requestId, ok: false, error: "The agent disconnected." });
		}
	}

	private onModelBridgeReply(ws: WebSocket, key: string, reply: ModelReply): void {
		const pending = this.pendingModels.get(reply.requestId);
		if (!pending || pending.bridge !== ws || pending.agentKey !== key || pending.type !== reply.type) return;
		clearTimeout(pending.timer);
		this.pendingModels.delete(reply.requestId);
		const { browser, requestId, agentKey } = pending;
		if (!this.browserAuthenticated(browser)) return;
		const user = browser.user.id;
		const base = { agentKey, requestId };
		const fail = (error: string): void => this.send(browser.ws, { ...base, type: reply.type, ok: false, error });
		if (!this.canChat(user, key) || this.activeAgent(key)?.ws !== ws) return fail("Access to this agent changed.");
		if (reply.ok !== true) return fail(typeof reply.error === "string" ? scrubSecrets(reply.error.slice(0, 200)) : "Model request failed.");
		const current = parseModelPreset(reply.current);
		if (reply.type === "modelApplyResult") {
			if (!current) return fail("Pi did not report the resulting model.");
			return this.send(browser.ws, { ...base, type: reply.type, ok: true, current });
		}
		if (!Array.isArray(reply.models)) return fail("The agent did not return a model list.");
		const models: ModelOption[] = [];
		for (const entry of reply.models.slice(0, MAX_MODEL_OPTIONS)) {
			if (!isRecord(entry) || typeof entry.provider !== "string" || typeof entry.id !== "string" || entry.ref !== `${entry.provider}/${entry.id}` || !parseModelPreset({ ref: entry.ref })) continue;
			const thinkingLevels = Array.isArray(entry.thinkingLevels) ? [...new Set(entry.thinkingLevels.slice(0, 20).filter(isThinkingLevel))] : [];
			models.push({ ref: entry.ref, provider: entry.provider, id: entry.id, thinkingLevels, ...(typeof entry.name === "string" ? { name: entry.name.slice(0, 120) } : {}) });
		}
		this.send(browser.ws, { ...base, type: reply.type, ok: true, models, stale: reply.stale === true, ...(current ? { current } : {}) });
	}

	// ── browser connections ────────────────────────────────────────────────────

	private signOutBrowser(browser: BrowserConn): void {
		browser.ws.close(4003, "signed out");
		this.terminal.forget(browser);
	}

	private browserAuthenticated(browser: BrowserConn): boolean {
		if (browser.ws.readyState !== WebSocket.OPEN) return false;
		if (this.sessions.get(browser.sessionToken) === browser.user.id && Object.hasOwn(this.options.config.users, browser.user.id)) return true;
		this.signOutBrowser(browser);
		return false;
	}

	private onBrowserConnection(ws: WebSocket, user: UserInfo, sessionToken: string): void {
		const browser: BrowserConn = { ws, user, sessionToken, alive: true, sessionRequests: new Set() };
		this.browsers.add(browser);
		const users = Object.fromEntries(Object.entries(this.options.config.users).map(([id, entry]) => [id, entry.displayName]));
		this.send(ws, { type: "hello", user, protocol: PROTOCOL_VERSION, users, modelFavorites: this.store.modelFavorites(user.id) });
		void this.agentsMessage(user.id).then((message) => this.send(ws, message));
		if (this.stats.configured) {
			this.send(ws, { type: "stats", sources: this.stats.snapshot() });
			this.stats.setViewers(this.browsers.size);
		}
		ws.on("pong", () => {
			browser.alive = true;
		});
		ws.on("message", (data) => {
			let message: unknown;
			try {
				message = JSON.parse(data.toString());
			} catch {
				return;
			}
			const work = this.onBrowserMessage(browser, message).catch((error) => {
				console.error("[pi-team-console] browser message failed:", error);
				this.send(ws, { type: "error", message: "Request failed" });
			});
			this.browserWork.add(work);
			void work.then(() => this.browserWork.delete(work));
		});
		ws.on("close", () => {
			this.terminal.forget(browser);
			this.closeModelRequests(ws);
			this.browsers.delete(browser);
			this.stats.setViewers(this.browsers.size);
		});
		ws.on("error", () => undefined);
	}

	private broadcastStats(): void {
		const message: HubToBrowser = { type: "stats", sources: this.stats.snapshot() };
		for (const browser of this.browsers) this.send(browser.ws, message);
	}

	private async onBrowserMessage(browser: BrowserConn, raw: unknown): Promise<void> {
		if (!this.browserAuthenticated(browser) || !isRecord(raw) || typeof raw.type !== "string") return;
		const message = raw as unknown as BrowserToHub;
		const user = browser.user;
		const fail = (text: string): void => this.send(browser.ws, { type: "error", message: text });
		const keyOf = (value: unknown): string | undefined => (isValidAgentKey(value) ? value : undefined);

		switch (message.type) {
			case "terminalOpen":
			case "terminalClose":
			case "terminalControl":
			case "terminalKey":
			case "terminalText":
				this.handleTerminal(browser, message);
				return;
			case "startSession":
			case "closeSession":
				await this.handleSessionControl(browser, message);
				return;
			case "modelCatalog":
			case "modelApply":
				this.forwardModelRequest(browser, message);
				return;
			case "modelFavorite": {
				if (!Object.hasOwn(this.options.config.users, user.id)) return;
				const preset = parseModelPreset(message.preset);
				if (!preset || typeof message.on !== "boolean") return fail("Invalid model favorite.");
				if (!this.store.setModelFavorite(user.id, preset, message.on)) return fail(`You can save up to ${MAX_MODEL_FAVORITES} model favorites.`);
				const favorites = this.store.modelFavorites(user.id);
				for (const tab of this.browsers) if (tab.user.id === user.id && this.browserAuthenticated(tab)) this.send(tab.ws, { type: "modelFavorites", favorites });
				return;
			}
			case "refreshStats": {
				// Rate limited inside; the answer is the current numbers either way, and fresh ones follow when they arrive.
				if (this.stats.configured) {
					this.stats.refresh();
					this.send(browser.ws, { type: "stats", sources: this.stats.snapshot() });
				}
				return;
			}
			case "open": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key)) return fail("Unknown agent");
				if (browser.openKey !== key) this.terminal.close(browser);
				browser.openKey = key;
				const { messages, hasMore } = await this.store.tail(key, INITIAL_HISTORY_PAGE);
				if (!this.browserAuthenticated(browser) || browser.openKey !== key || !this.canSee(user.id, key)) return;
				this.send(browser.ws, { type: "history", agentKey: key, messages, marks: this.store.marksFor(key, user.id), hasMore });
				return;
			}
			case "older": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key) || typeof message.beforeSeq !== "number") return;
				const { messages, hasMore } = await this.store.older(key, message.beforeSeq, OLDER_PAGE);
				if (!this.browserAuthenticated(browser) || !this.canSee(user.id, key)) return;
				this.send(browser.ws, { type: "history", agentKey: key, messages, marks: this.store.marksFor(key, user.id), hasMore, older: true });
				return;
			}
			case "newer": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key) || typeof message.afterSeq !== "number") return;
				const { messages, hasNewer } = await this.store.newer(key, message.afterSeq, OLDER_PAGE);
				if (!this.browserAuthenticated(browser) || !this.canSee(user.id, key)) return;
				this.send(browser.ws, { type: "history", agentKey: key, messages, marks: this.store.marksFor(key, user.id), hasMore: false, hasNewer, newer: true });
				return;
			}
			case "around": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key) || typeof message.messageId !== "string") return;
				const window = await this.store.around(key, message.messageId);
				if (!this.browserAuthenticated(browser) || !this.canSee(user.id, key)) return;
				if (!window) return fail("That message is no longer in the history.");
				this.send(browser.ws, { type: "history", agentKey: key, messages: window.messages, marks: this.store.marksFor(key, user.id), hasMore: window.hasMore, hasNewer: window.hasNewer, around: message.messageId });
				return;
			}
			case "send": {
				const key = keyOf(message.agentKey);
				const text = typeof message.text === "string" ? message.text.trim() : "";
				if (!key || !text) return;
				if (!this.canSee(user.id, key)) return fail("Unknown agent");
				if (!this.canChat(user.id, key)) return fail("You can view this agent but not message it.");
				if (text.length > MAX_TEXT_CHARS) return fail(`Message too long (max ${MAX_TEXT_CHARS} characters)`);
				const live = this.activeAgent(key);
				if (!live) return fail("This agent is not connected to the web UI");
				const allowed = () => this.browserAuthenticated(browser) && this.canChat(user.id, key) && this.activeAgent(key) === live && !this.sessionClosing(key);
				if (!allowed()) return fail("This session is closing.");
				// Reserve delivery before the first await. Don't accept a close in
				// the middle of persisting and forwarding this prompt.
				this.sendingPrompts.set(key, (this.sendingPrompts.get(key) ?? 0) + 1);
				try {
					let replyTo: ChatMessage["replyTo"];
					if (typeof message.replyToMessageId === "string") {
						const target = await this.store.getMessage(key, message.replyToMessageId);
						if (!allowed()) return;
						if (target) {
							const mark = this.store.marksFor(key, user.id).find((m) => m.messageId === target.id && m.state === "set" && m.kind !== "bookmark");
							replyTo = { messageId: target.id, title: mark?.title ? excerpt(mark.title) : replyExcerpt(target.text) };
							// A reply answers the review for everyone; "Reviewed" is the personal dismissal.
							if (!message.keepMark && this.store.answerFlags(key, target.id, user.id).length > 0) this.broadcastMarks(key);
						}
					}
					if (!allowed()) return;
					const author: MessageAuthor = { id: user.id, name: user.displayName, origin: "web" };
					const stored = await this.appendAndBroadcast(key, { role: "user", text, author, ...(replyTo ? { replyTo } : {}) });
					if (!allowed()) return;
					this.send(live.ws, {
						type: "prompt",
						messageId: stored.id,
						author,
						text,
						...(replyTo ? { replyTo: { title: replyTo.title } } : {}),
					});
				} finally {
					const count = this.sendingPrompts.get(key) ?? 1;
					if (count === 1) this.sendingPrompts.delete(key);
					else this.sendingPrompts.set(key, count - 1);
				}
				return;
			}
			case "mark": {
				const key = keyOf(message.agentKey);
				if (!key || typeof message.messageId !== "string") return;
				if (message.kind !== "bookmark" && message.kind !== "highlight") return;
				if (!this.canSee(user.id, key)) return fail("Unknown agent");
				// A bookmark is the viewer's own; a highlight is shared with everyone, so it takes chat.
				if (message.kind === "highlight" && !this.canChat(user.id, key)) return fail("You can view this agent but not change what is shared on it.");
				if (message.on) {
					const target = await this.store.getMessage(key, message.messageId);
					if (!this.browserAuthenticated(browser) || !this.canSee(user.id, key) || (message.kind === "highlight" && !this.canChat(user.id, key))) return;
					if (!target) return fail("Message not found");
					const flat = previewOf(target.text);
					this.store.addMark({
						agentKey: key,
						messageId: target.id,
						kind: message.kind,
						title: message.kind === "bookmark" ? flat.slice(0, 80) || "Bookmark" : flat.slice(0, 80) || "Highlight",
						preview: cardPreviewOf(target.text),
						by: user.id,
						...(message.kind === "bookmark" ? { owner: user.id } : {}),
					});
				} else {
					this.store.clearMarksOnMessage(key, message.messageId, message.kind, user.id);
				}
				this.broadcastMarks(key);
				return;
			}
			case "clearMark": {
				if (typeof message.markId !== "string") return;
				const target = this.store.getMark(message.markId);
				if (!target || !this.canSee(user.id, target.agentKey)) return;
				// Dismissing an agent's card or one's own bookmark is personal; closing someone's highlight is shared.
				if (target.by !== "agent" && target.kind !== "bookmark" && !this.canChat(user.id, target.agentKey)) return fail("You can view this agent but not change what is shared on it.");
				const mark = this.store.clearMark(message.markId, user.id);
				if (mark) this.broadcastMarks(mark.agentKey);
				return;
			}
			case "pin": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key)) return;
				this.store.setPinned(user.id, key, Boolean(message.on));
				this.send(browser.ws, await this.agentsMessage(user.id));
				return;
			}
			case "mute": {
				const key = keyOf(message.agentKey);
				if (!key || !this.canSee(user.id, key)) return;
				this.store.setMuted(user.id, key, Boolean(message.on));
				this.send(browser.ws, await this.agentsMessage(user.id));
				return;
			}
			case "alias": {
				const key = keyOf(message.agentKey);
				if (!key || typeof message.alias !== "string" || !this.canChat(user.id, key)) return;
				this.store.setAlias(key, message.alias);
				this.scheduleAgents();
				return;
			}
			case "read": {
				const key = keyOf(message.agentKey);
				if (!key || typeof message.upToSeq !== "number" || !this.canSee(user.id, key)) return;
				this.store.setLastRead(user.id, key, message.upToSeq);
				this.send(browser.ws, await this.agentsMessage(user.id));
				return;
			}
			default:
				return;
		}
	}
}
