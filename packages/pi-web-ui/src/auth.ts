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

	private async persist(): Promise<void> {
		if (!this.file) return;
		await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
		const temp = `${this.file}.${process.pid}.tmp`;
		await writeFile(temp, JSON.stringify(Object.fromEntries(this.sessions)), { mode: 0o600 });
		await chmod(temp, 0o600);
		await rename(temp, this.file);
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
	async destroyUser(user: string): Promise<void> {
		for (const [key, session] of this.sessions) if (session.user === user) this.sessions.delete(key);
		await this.persist();
	}
}

/**
 * Per-username login throttle: after five consecutive failures further attempts
 * are refused for an exponentially growing delay (1s, 2s, 4s … capped at 15 min).
 * Keyed by username, not IP, because the server must not trust forwarded headers.
 */
export class LoginThrottle {
	private failures = new Map<string, { count: number; until: number }>();
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Milliseconds the caller must still wait, or 0 when an attempt is allowed. */
	retryAfterMs(user: string): number {
		const entry = this.failures.get(user.toLowerCase());
		return entry ? Math.max(0, entry.until - this.now()) : 0;
	}

	recordFailure(user: string): void {
		const key = user.toLowerCase();
		const count = (this.failures.get(key)?.count ?? 0) + 1;
		const delay = count >= 5 ? Math.min(1000 * 2 ** (count - 5), 15 * 60 * 1000) : 0;
		this.failures.set(key, { count, until: this.now() + delay });
		if (this.failures.size > 1000) {
			for (const [name, value] of this.failures) if (value.until <= this.now()) this.failures.delete(name);
		}
	}

	recordSuccess(user: string): void {
		this.failures.delete(user.toLowerCase());
	}
}
