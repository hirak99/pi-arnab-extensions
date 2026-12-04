import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LoginThrottle, SessionStore, SESSION_TTL_MS, hashPassword, verifyAgainstDummy, verifyPassword } from "../src/auth.ts";
import { ConfigError, DEFAULT_CONFIG, consoleDir, consolePaths, loadConfig, parseConfig, saveConfig } from "../src/config.ts";

test("passwords hash with scrypt and verify only when correct", async () => {
	const hash = await hashPassword("correct horse battery");
	assert.match(hash, /^scrypt\$16384\$8\$1\$/);
	assert.equal(await verifyPassword("correct horse battery", hash), true);
	assert.equal(await verifyPassword("wrong password!!", hash), false);
	assert.equal(await verifyPassword("anything", "not-a-hash"), false);
	assert.equal(await verifyPassword("anything", "scrypt$99999999999$8$1$AA==$AA=="), false);
	assert.equal(await verifyAgainstDummy("x"), false);
	await assert.rejects(hashPassword("short"), /at least 8/);
});

test("sessions expire, persist hashed tokens, and can be destroyed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "web-ui-auth-"));
	try {
		let now = 1_000;
		const file = join(dir, "state", "sessions.json");
		const store = new SessionStore(file, () => now);
		const { token } = await store.create("arnab");
		assert.equal(store.get(token), "arnab");
		assert.equal(store.get("bogus"), undefined);
		const persisted = await readFile(file, "utf8");
		assert.ok(!persisted.includes(token), "plain token must not be stored");
		assert.equal((await stat(file)).mode & 0o777, 0o600);

		const reloaded = new SessionStore(file, () => now);
		await reloaded.load();
		assert.equal(reloaded.get(token), "arnab");

		now += SESSION_TTL_MS + 1;
		assert.equal(reloaded.get(token), undefined);

		now = 1_000;
		const second = await store.create("arnab");
		await store.destroy(second.token);
		assert.equal(store.get(second.token), undefined);
		const third = await store.create("johnny");
		await store.destroyUser("johnny");
		assert.equal(store.get(third.token), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a failed login makes the same user wait three seconds, with no escalation or long lockout", () => {
	let now = 1_000_000;
	const throttle = new LoginThrottle(() => now);
	assert.equal(throttle.retryAfterMs("arnab"), 0);
	throttle.recordFailure("Arnab");
	assert.equal(throttle.retryAfterMs("ARNAB"), 3000, "case-insensitive");
	assert.equal(throttle.retryAfterMs("someone-else"), 0, "other users are unaffected");
	now += 1000;
	assert.equal(throttle.retryAfterMs("arnab"), 2000);
	now += 2000;
	assert.equal(throttle.retryAfterMs("arnab"), 0, "allowed again after three seconds");

	// Repeated failures never grow the wait.
	for (let i = 0; i < 50; i++) {
		throttle.recordFailure("arnab");
		now += 3000;
		assert.equal(throttle.retryAfterMs("arnab"), 0);
	}
	throttle.recordFailure("arnab");
	assert.equal(throttle.retryAfterMs("arnab"), 3000);
	throttle.recordSuccess("arnab");
	assert.equal(throttle.retryAfterMs("arnab"), 0);
});

test("refused attempts during the wait do not extend it", () => {
	let now = 0;
	const throttle = new LoginThrottle(() => now);
	throttle.recordFailure("arnab");
	// The hub refuses attempts while throttled without recording another failure, so an
	// attacker hammering the account cannot keep the real user waiting past three seconds.
	for (let i = 0; i < 10; i++) {
		now += 200;
		assert.ok(throttle.retryAfterMs("arnab") > 0);
	}
	now += 1000;
	assert.equal(throttle.retryAfterMs("arnab"), 0);
});

test("config validation fills defaults and rejects malformed input precisely", async () => {
	assert.deepEqual(parseConfig({}), DEFAULT_CONFIG);
	const hash = await hashPassword("password-123");
	const parsed = parseConfig({ server: { port: 9000, secure: true }, users: { arnab: { displayName: "Arnab", passwordHash: hash } } });
	assert.equal(parsed.server.port, 9000);
	assert.equal(parsed.server.host, "127.0.0.1");
	assert.equal(parsed.users.arnab?.displayName, "Arnab");
	assert.throws(() => parseConfig([]), ConfigError);
	assert.throws(() => parseConfig({ server: { port: "x" } }), /server.port/);
	assert.throws(() => parseConfig({ server: { secure: "yes" } }), /server.secure/);
	assert.throws(() => parseConfig({ users: { "bad id": { passwordHash: hash } } }), /user id/);
	assert.throws(() => parseConfig({ users: { a: { passwordHash: "plaintext" } } }), /scrypt hash/);
	assert.throws(() => parseConfig({ history: { maxMessagesPerAgent: 3 } }), /maxMessagesPerAgent/);
});

test("config files are written atomically with owner-only permissions", async () => {
	const dir = await mkdtemp(join(tmpdir(), "web-ui-config-"));
	try {
		const paths = consolePaths(dir);
		await assert.rejects(loadConfig(paths.config), /pi-team-console init/);
		await saveConfig(paths.config, DEFAULT_CONFIG);
		assert.equal((await stat(paths.config)).mode & 0o777, 0o600);
		assert.deepEqual(await loadConfig(paths.config), DEFAULT_CONFIG);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("the console folder follows the environment, then the new name, and still finds a pre-rename folder", async () => {
	const home = await mkdtemp(join(tmpdir(), "pwu-home-"));
	try {
		const current = join(home, ".pi", "agent", "pi-team-console");
		const legacy = join(home, ".pi", "agent", "pi-web-ui");
		// Nothing set up yet: the new name.
		assert.equal(consoleDir({}, home), current);
		// A machine set up before the rename keeps using its old folder...
		await mkdir(legacy, { recursive: true });
		assert.equal(consoleDir({}, home), legacy);
		// ...until the new folder exists, which always wins.
		await mkdir(current, { recursive: true });
		assert.equal(consoleDir({}, home), current);
		// The environment wins over both; the old variable name still works but loses to the new one.
		assert.equal(consoleDir({ PI_TEAM_CONSOLE_DIR: " /x/new " }, home), "/x/new");
		assert.equal(consoleDir({ PI_WEB_UI_DIR: "/x/old" }, home), "/x/old");
		assert.equal(consoleDir({ PI_TEAM_CONSOLE_DIR: "/x/new", PI_WEB_UI_DIR: "/x/old" }, home), "/x/new");
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test("serverStats validation: bounds, one of command or builtin, absolute command paths, pin limit", () => {
	const ok = parseConfig({
		serverStats: {
			sources: [
				{ id: "cpu", label: "CPU", builtin: "cpu", pin: true },
				{ id: "claude", label: "Claude", command: ["/usr/bin/env", "usage", "claude"], everySeconds: 600, timeoutSeconds: 40 },
			],
		},
	});
	assert.deepEqual(ok.serverStats.sources[0], { id: "cpu", label: "CPU", pin: true, everySeconds: 15, timeoutSeconds: 30, builtin: "cpu" });
	assert.deepEqual(ok.serverStats.sources[1], { id: "claude", label: "Claude", pin: false, everySeconds: 600, timeoutSeconds: 40, command: ["/usr/bin/env", "usage", "claude"] });
	assert.equal(parseConfig({ serverStats: { sources: [{ id: "x", command: ["/bin/true"] }] } }).serverStats.sources[0]?.everySeconds, 300, "commands default to every 5 minutes");

	const bad = (source: unknown, pattern: RegExp) => assert.throws(() => parseConfig({ serverStats: { sources: [source] } }), pattern);
	bad({ id: "x" }, /exactly one of/);
	bad({ id: "x", builtin: "cpu", command: ["/bin/true"] }, /exactly one of/);
	bad({ id: "x", command: ["true"] }, /absolute path/);
	bad({ id: "x", command: [] }, /array of 1-16/);
	bad({ id: "x", command: ["/bin/true", 5] }, /array of 1-16/);
	bad({ id: "x", builtin: "disk" }, /builtin must be one of/);
	bad({ id: "Bad Id", builtin: "cpu" }, /\.id must be/);
	bad({ id: "x", label: "a".repeat(17), builtin: "cpu" }, /label must be 1-16/);
	bad({ id: "x", builtin: "cpu", everySeconds: 1 }, /everySeconds/);
	bad({ id: "x", builtin: "cpu", everySeconds: 1.5 }, /everySeconds/);
	bad({ id: "x", builtin: "cpu", timeoutSeconds: 500 }, /timeoutSeconds/);
	bad({ id: "x", builtin: "cpu", pin: "yes" }, /pin must be/);
	bad("nope", /must be an object/);
	assert.throws(() => parseConfig({ serverStats: { sources: [{ id: "a", builtin: "cpu" }, { id: "a", builtin: "gpu" }] } }), /used twice/);
	assert.throws(() => parseConfig({ serverStats: { sources: "x" } }), /must be an array/);
	assert.throws(() => parseConfig({ serverStats: [] }), /must be an object/);
	const many = Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, builtin: "cpu" }));
	assert.throws(() => parseConfig({ serverStats: { sources: many } }), /at most 12/);
	const pinned = Array.from({ length: 4 }, (_, i) => ({ id: `p${i}`, builtin: "cpu", pin: true }));
	assert.throws(() => parseConfig({ serverStats: { sources: pinned } }), /at most 3 stats sources may be pinned/);
	assert.equal(parseConfig({ serverStats: { sources: pinned.slice(0, 3) } }).serverStats.sources.length, 3);
});

test("push.subject must be a mailto: or https: URL and defaults to a placeholder", () => {
	assert.equal(parseConfig({}).push.subject, "mailto:pi-team-console@example.invalid");
	assert.equal(parseConfig({ push: { subject: "mailto:ops@team.example" } }).push.subject, "mailto:ops@team.example");
	assert.equal(parseConfig({ push: { subject: "https://team.example/contact" } }).push.subject, "https://team.example/contact");
	for (const subject of ["ops@team.example", "http://team.example", "mailto:", "javascript:alert(1)", 5, "mailto:a b@c.d"]) {
		assert.throws(() => parseConfig({ push: { subject } }), /push.subject/, String(subject));
	}
	assert.throws(() => parseConfig({ push: [] }), /push must be an object/);
});

test("push.silent defaults to true and must be a boolean", () => {
	assert.equal(parseConfig({}).push.silent, true);
	assert.equal(parseConfig({ push: { silent: false } }).push.silent, false);
	assert.throws(() => parseConfig({ push: { silent: "no" } }), /push.silent/);
});
