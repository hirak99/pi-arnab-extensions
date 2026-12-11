import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import * as webpush from "web-push";

/** Push services a subscription may point at. The hub posts to the endpoint, so it must not be any URL a user names. */
export const PUSH_HOST_SUFFIXES = [".push.services.mozilla.com", "fcm.googleapis.com", ".push.apple.com", ".notify.windows.com"];

export const MAX_SUBSCRIPTIONS_PER_USER = 5;

/** What a person can be notified about: a card kind, from agents they have or have not muted. */
export const PUSH_CATEGORIES = ["review", "reviewMuted", "highlight", "highlightMuted"] as const;
export type PushCategory = (typeof PUSH_CATEGORIES)[number];
export type PushPrefs = Record<PushCategory, boolean>;
export const DEFAULT_PUSH_PREFS: PushPrefs = { review: true, reviewMuted: true, highlight: true, highlightMuted: true };
const SEND_TIMEOUT_MS = 10_000;
const PUSH_TTL_SECONDS = 12 * 3600;

export interface PushKeys {
	p256dh: string;
	auth: string;
}

export interface PushSubscriptionRecord {
	endpoint: string;
	keys: PushKeys;
	createdAt: string;
	/** The console mount where the service worker registered. Old entries are for root. */
	scope?: string;
}

export interface Vapid {
	subject: string;
	publicKey: string;
	privateKey: string;
}

/** Sends one encrypted push. Throws an error with `statusCode` when the push service refuses. */
export type PushSender = (subscription: { endpoint: string; keys: PushKeys }, payload: string, vapid: Vapid) => Promise<number | void>;

export class PushInputError extends Error {}

const defaultSender: PushSender = async (subscription, payload, vapid) => {
	const response = await webpush.sendNotification(subscription, payload, {
		vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
		TTL: PUSH_TTL_SECONDS,
		urgency: "normal",
		timeout: SEND_TIMEOUT_MS,
	});
	return response.statusCode;
};

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodedLength(value: unknown): number {
	return typeof value === "string" && BASE64URL.test(value) ? Buffer.from(value, "base64url").length : -1;
}

/** Validates a browser's PushSubscription JSON. Throws PushInputError with a message safe to show. */
export function parseSubscription(raw: unknown, hostSuffixes: readonly string[] = PUSH_HOST_SUFFIXES): { endpoint: string; keys: PushKeys } {
	const bad = (why: string): never => {
		throw new PushInputError(why);
	};
	if (!raw || typeof raw !== "object") return bad("subscription must be an object");
	const { endpoint, keys } = raw as { endpoint?: unknown; keys?: unknown };
	if (typeof endpoint !== "string" || endpoint.length > 1024) return bad("endpoint must be a URL of at most 1024 characters");
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		return bad("endpoint is not a URL");
	}
	if (url.protocol !== "https:" || url.username || url.password || (url.port !== "" && url.port !== "443")) return bad("endpoint must be a plain https URL");
	const host = url.hostname.toLowerCase();
	if (!hostSuffixes.some((suffix) => (suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix))) return bad("endpoint is not a known push service");
	if (!keys || typeof keys !== "object") return bad("keys are missing");
	const { p256dh, auth } = keys as { p256dh?: unknown; auth?: unknown };
	// A P-256 public key in uncompressed form is 65 bytes starting with 0x04; the auth secret is 16 bytes.
	if (decodedLength(p256dh) !== 65 || Buffer.from(p256dh as string, "base64url")[0] !== 4) return bad("keys.p256dh is not a P-256 public key");
	if (decodedLength(auth) !== 16) return bad("keys.auth must be 16 bytes");
	return { endpoint: url.toString(), keys: { p256dh: p256dh as string, auth: auth as string } };
}

interface PersistedPush {
	vapid: { publicKey: string; privateKey: string };
	subscriptions: Record<string, PushSubscriptionRecord[]>;
	/** Only what a person changed; everything else follows the defaults. */
	prefs?: Record<string, Partial<PushPrefs>>;
}

/**
 * Web Push keys and every user's subscriptions, in one owner-only file. The VAPID key pair is made on first
 * use and kept, so existing subscriptions stay valid across restarts.
 */
export class PushService {
	private readonly file: string;
	private readonly state: PersistedPush;
	private readonly sender: PushSender;
	private readonly hostSuffixes: readonly string[];
	private readonly scope: string;
	private writing: Promise<void> = Promise.resolve();

	private constructor(file: string, state: PersistedPush, sender: PushSender, hostSuffixes: readonly string[], scope: string) {
		this.file = file;
		this.state = state;
		this.sender = sender;
		this.hostSuffixes = hostSuffixes;
		this.scope = scope;
	}

	static async open(file: string, options: { sender?: PushSender; hostSuffixes?: readonly string[]; scope?: string } = {}): Promise<PushService> {
		let state: PersistedPush | undefined;
		try {
			const raw = JSON.parse(await readFile(file, "utf8")) as Partial<PersistedPush>;
			if (typeof raw.vapid?.publicKey === "string" && typeof raw.vapid.privateKey === "string") {
				state = {
					vapid: raw.vapid,
					subscriptions: raw.subscriptions && typeof raw.subscriptions === "object" ? raw.subscriptions : {},
					prefs: raw.prefs && typeof raw.prefs === "object" ? raw.prefs : {},
				};
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
		}
		const fresh = !state;
		state ??= { vapid: webpush.generateVAPIDKeys(), subscriptions: {} };
		const service = new PushService(file, state, options.sender ?? defaultSender, options.hostSuffixes ?? PUSH_HOST_SUFFIXES, options.scope ?? "/");
		if (fresh) await service.save();
		return service;
	}

	get publicKey(): string {
		return this.state.vapid.publicKey;
	}

	/** A person's notification switches, defaults filled in. */
	prefs(user: string): PushPrefs {
		const stored = this.state.prefs?.[user] ?? {};
		const result = { ...DEFAULT_PUSH_PREFS };
		for (const category of PUSH_CATEGORIES) if (typeof stored[category] === "boolean") result[category] = stored[category] as boolean;
		return result;
	}

	/** Changes some of a person's switches. Unknown names and non-boolean values are refused as a whole. */
	async setPrefs(user: string, raw: unknown): Promise<PushPrefs> {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PushInputError("prefs must be an object");
		const changes: Partial<PushPrefs> = {};
		for (const [name, value] of Object.entries(raw)) {
			if (!(PUSH_CATEGORIES as readonly string[]).includes(name)) throw new PushInputError(`unknown notification switch "${name.slice(0, 40)}"`);
			if (typeof value !== "boolean") throw new PushInputError(`${name} must be true or false`);
			changes[name as PushCategory] = value;
		}
		this.state.prefs = { ...this.state.prefs, [user]: { ...this.state.prefs?.[user], ...changes } };
		await this.save();
		return this.prefs(user);
	}

	private subscriptionsAtMount(user: string): PushSubscriptionRecord[] {
		return (this.state.subscriptions[user] ?? []).filter((entry) => (entry.scope ?? "/") === this.scope);
	}

	count(user: string): number {
		return this.subscriptionsAtMount(user).length;
	}

	/** Adds (or moves) a subscription to a user. The newest five per user are kept. */
	async add(user: string, raw: unknown): Promise<void> {
		const sub = parseSubscription(raw, this.hostSuffixes);
		this.dropEndpoint(sub.endpoint);
		const list = this.state.subscriptions[user] ?? [];
		list.push({ ...sub, createdAt: new Date().toISOString(), ...(this.scope === "/" ? {} : { scope: this.scope }) });
		this.state.subscriptions[user] = list.slice(-MAX_SUBSCRIPTIONS_PER_USER);
		await this.save();
	}

	/** Removes a subscription, but only from the given user's list. */
	async remove(user: string, endpoint: unknown): Promise<boolean> {
		const list = this.state.subscriptions[user];
		if (!list || typeof endpoint !== "string") return false;
		const next = list.filter((entry) => entry.endpoint !== endpoint);
		if (next.length === list.length) return false;
		if (next.length > 0) this.state.subscriptions[user] = next;
		else delete this.state.subscriptions[user];
		await this.save();
		return true;
	}

	/** Forgets all of a user's subscriptions (a removed user). */
	async removeUser(user: string): Promise<void> {
		if (!this.state.subscriptions[user] && !this.state.prefs?.[user]) return;
		delete this.state.subscriptions[user];
		if (this.state.prefs) delete this.state.prefs[user];
		await this.save();
	}

	/**
	 * Sends the payload to every subscription of the user. A subscription the push service reports gone
	 * (404 or 410) is deleted; any other failure is logged by status only and leaves it in place.
	 */
	async notify(user: string, payload: string, subject: string): Promise<{ sent: number; removed: number }> {
		const vapid: Vapid = { subject, ...this.state.vapid };
		let sent = 0;
		let removed = 0;
		for (const entry of this.subscriptionsAtMount(user)) {
			try {
				const accepted = await this.sender({ endpoint: entry.endpoint, keys: entry.keys }, payload, vapid);
				sent += 1;
				// Review requests are rare, so one line each is cheap and shows what the push service answered.
				console.error(`[pi-team-console] push to ${user} accepted${accepted ? ` (HTTP ${accepted})` : ""}`);
			} catch (error) {
				const status = (error as { statusCode?: number }).statusCode;
				if (status === 404 || status === 410) {
					if (await this.remove(user, entry.endpoint)) removed += 1;
				} else {
					console.error(`[pi-team-console] push to ${user} failed${status ? ` (HTTP ${status})` : ""}`);
				}
			}
		}
		return { sent, removed };
	}

	private dropEndpoint(endpoint: string): void {
		for (const [user, list] of Object.entries(this.state.subscriptions)) {
			const next = list.filter((entry) => entry.endpoint !== endpoint);
			if (next.length === 0) delete this.state.subscriptions[user];
			else this.state.subscriptions[user] = next;
		}
	}

	private save(): Promise<void> {
		this.writing = this.writing.then(async () => {
			await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
			const temp = `${this.file}.${process.pid}.tmp`;
			await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
			await chmod(temp, 0o600);
			await rename(temp, this.file);
		});
		return this.writing;
	}
}
