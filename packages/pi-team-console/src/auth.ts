import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, KEY_LENGTH, { N: n, r, p, maxmem: 128 * n * r * 2 }, (error, key) => {
			if (error) reject(error);
			else resolve(key);
		});
	});
}

export async function hashPassword(password: string): Promise<string> {
	if (password.length < 8) throw new Error("password must be at least 8 characters");
	const salt = randomBytes(16);
	const key = await derive(password, salt, SCRYPT_N, SCRYPT_R, SCRYPT_P);
	return ["scrypt", SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const [, nText, rText, pText, saltText, keyText] = parts as [string, string, string, string, string, string];
	const n = Number(nText);
	const r = Number(rText);
	const p = Number(pText);
	if (![n, r, p].every((value) => Number.isInteger(value) && value > 0) || n > 1 << 20) return false;
	try {
		const expected = Buffer.from(keyText, "base64");
		const actual = await derive(password, Buffer.from(saltText, "base64"), n, r, p);
		return expected.length === actual.length && timingSafeEqual(expected, actual);
	} catch {
		return false;
	}
}

let dummyHash: Promise<string> | undefined;
/** Verifies against a throwaway hash so unknown users cost the same time as wrong passwords. */
export async function verifyAgainstDummy(password: string): Promise<false> {
	dummyHash ??= hashPassword("dummy-password-for-timing");
	await verifyPassword(password, await dummyHash);
	return false;
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface StoredSession {
	user: string;
	expiresAt: number;
}

/** Sessions keyed by the SHA-256 of the cookie token, so a leaked state file cannot be replayed. */
export class SessionStore {
	private sessions = new Map<string, StoredSession>();
	private readonly file: string | undefined;
	private readonly now: () => number;
	private writes = Promise.resolve();

	constructor(file: string | undefined, now: () => number = Date.now) {
		this.file = file;
		this.now = now;
	}

	static hashToken(token: string): string {
		return createHash("sha256").update(token).digest("hex");
	}

	async load(): Promise<void> {
		if (!this.file) return;
		try {
			const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, StoredSession>;
			for (const [key, value] of Object.entries(raw)) {
				if (typeof value?.user === "string" && typeof value.expiresAt === "number" && value.expiresAt > this.now()) {
					this.sessions.set(key, value);
				}
			}
		} catch {
			// Missing or unreadable: everyone simply logs in again.
		}
	}

	private persist(): Promise<void> {
		const file = this.file;
		if (!file) return Promise.resolve();
		const write = this.writes.then(async () => {
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			const temp = `${file}.${process.pid}.tmp`;
			await writeFile(temp, JSON.stringify(Object.fromEntries(this.sessions)), { mode: 0o600 });
			await chmod(temp, 0o600);
			await rename(temp, file);
		});
		this.writes = write.catch(() => undefined);
		return write;
	}

	async create(user: string): Promise<{ token: string; expiresAt: number }> {
		const token = randomBytes(32).toString("base64url");
		const expiresAt = this.now() + SESSION_TTL_MS;
		this.sessions.set(SessionStore.hashToken(token), { user, expiresAt });
		await this.persist();
		return { token, expiresAt };
	}

	get(token: string | undefined): string | undefined {
		if (!token) return undefined;
		const key = SessionStore.hashToken(token);
		const session = this.sessions.get(key);
		if (!session) return undefined;
		if (session.expiresAt <= this.now()) {
			this.sessions.delete(key);
			return undefined;
		}
		return session.user;
	}

	async destroy(token: string | undefined): Promise<void> {
		if (!token) return;
		if (this.sessions.delete(SessionStore.hashToken(token))) await this.persist();
	}

	/** Removes every session of a user (e.g. after their password changed). */
	destroyUser(user: string): Promise<void> {
		return this.destroyUsers(new Set([user]));
	}

	/** Invalidate all affected sessions in memory before any disk I/O. */
	destroyUsers(users: ReadonlySet<string>): Promise<void> {
		if (!users.size) return Promise.resolve();
		for (const [key, session] of this.sessions) if (users.has(session.user)) this.sessions.delete(key);
		return this.persist();
	}
}

/** After a failed login the same username must wait this long before trying again. */
export const LOGIN_RETRY_MS = 3000;

/**
 * Per-username login throttle: after a failed attempt, further attempts for the
 * same username are refused for three seconds. That caps guessing at one try per
 * three seconds per account without ever locking the real user out for long;
 * refused attempts do not extend the wait. Keyed by username, not IP, because
 * the server must not trust forwarded headers.
 */
export class LoginThrottle {
	private blockedUntil = new Map<string, number>();
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Milliseconds the caller must still wait, or 0 when an attempt is allowed. */
	retryAfterMs(user: string): number {
		const until = this.blockedUntil.get(user.toLowerCase());
		return until === undefined ? 0 : Math.max(0, until - this.now());
	}

	recordFailure(user: string): void {
		const now = this.now();
		this.blockedUntil.set(user.toLowerCase(), now + LOGIN_RETRY_MS);
		if (this.blockedUntil.size > 1000) {
			for (const [name, until] of this.blockedUntil) if (until <= now) this.blockedUntil.delete(name);
		}
	}

	recordSuccess(user: string): void {
		this.blockedUntil.delete(user.toLowerCase());
	}
}
