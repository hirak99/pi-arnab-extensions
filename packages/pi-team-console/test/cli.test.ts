import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { verifyPassword } from "../src/auth.ts";
import { parseArgs, runCli } from "../src/cli.ts";
import type { CliIo } from "../src/cli.ts";

function io(dir: string, passwords: string[] = [], stdin = ""): CliIo & { stdout: string[]; stderr: string[] } {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const queue = [...passwords];
	return {
		stdout,
		stderr,
		out: (text) => void stdout.push(text),
		err: (text) => void stderr.push(text),
		askPassword: async () => queue.shift() ?? "",
		readStdin: async () => stdin,
		env: { PI_TEAM_CONSOLE_DIR: dir },
	};
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "pwu-cli-"));
	try {
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("init writes a private starter config with a verifiable first user and refuses to overwrite", async () => {
	await withDir(async (dir) => {
		const first = io(dir, ["correct-horse-battery", "correct-horse-battery"]);
		assert.equal(await runCli(["init", "--user", "arnab", "--name", "Arnab"], first), 0);
		const path = join(dir, "config.json");
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		const config = JSON.parse(await readFile(path, "utf8"));
		assert.equal(config.users.arnab.displayName, "Arnab");
		assert.equal(config.server.secure, false);
		assert.ok(await verifyPassword("correct-horse-battery", config.users.arnab.passwordHash));
		assert.doesNotMatch(await readFile(path, "utf8"), /correct-horse/);
		assert.doesNotMatch(first.stdout.join(""), /correct-horse/);

		const again = io(dir, ["correct-horse-battery", "correct-horse-battery"]);
		assert.equal(await runCli(["init"], again), 1);
		assert.match(again.stderr.join(""), /already exists/);
	});
});

test("add-user adds and updates users while preserving the rest of the config", async () => {
	await withDir(async (dir) => {
		await runCli(["init", "--user", "arnab"], io(dir, ["first-password-1", "first-password-1"]));
		assert.equal(await runCli(["add-user", "johnny", "--name", "Johnny", "--password-stdin"], io(dir, [], "johnny-password-9\n")), 0);
		let config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
		assert.deepEqual(Object.keys(config.users).sort(), ["arnab", "johnny"]);
		assert.ok(await verifyPassword("johnny-password-9", config.users.johnny.passwordHash));
		assert.ok(await verifyPassword("first-password-1", config.users.arnab.passwordHash));

		// Changing a password keeps the existing display name.
		assert.equal(await runCli(["add-user", "johnny", "--password-stdin"], io(dir, [], "another-password-2")), 0);
		config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
		assert.equal(config.users.johnny.displayName, "Johnny");
		assert.ok(await verifyPassword("another-password-2", config.users.johnny.passwordHash));
		assert.equal((await stat(join(dir, "config.json"))).mode & 0o777, 0o600);
	});
});

test("password and argument problems fail cleanly without writing anything", async () => {
	await withDir(async (dir) => {
		const short = io(dir, ["short", "short"]);
		assert.equal(await runCli(["init"], short), 1);
		assert.match(short.stderr.join(""), /at least 10/);
		const mismatch = io(dir, ["long-enough-pw-1", "long-enough-pw-2"]);
		assert.equal(await runCli(["init"], mismatch), 1);
		assert.match(mismatch.stderr.join(""), /do not match/);
		await assert.rejects(stat(join(dir, "config.json")));

		assert.equal(await runCli(["add-user", "x"], io(dir)), 1, "no config yet");
		assert.equal(await runCli(["init", "--user", "bad id"], io(dir)), 1);
		assert.equal(await runCli(["bogus"], io(dir)), 2);
		assert.equal(await runCli(["init", "--user"], io(dir)), 2);
		assert.equal(await runCli(["help"], io(dir)), 0);
		assert.equal(await runCli(["serve"], io(dir)), 1, "serve without a config explains how to create one");
	});
});

test("flags parse in both --key value and --key=value forms", () => {
	const parsed = parseArgs(["add-user", "bob", "--name=Bob B", "--password-stdin"]);
	assert.equal(parsed.command, "add-user");
	assert.deepEqual(parsed.positional, ["bob"]);
	assert.equal(parsed.flags.get("name"), "Bob B");
	assert.equal(parsed.flags.get("password-stdin"), true);
});

test("add-user and init refuse the reserved id 'all', and add-user keeps the access section", async () => {
	await withDir(async (dir) => {
		const first = io(dir, ["correct-horse-battery", "correct-horse-battery"]);
		assert.equal(await runCli(["init", "--user", "all"], first), 1);
		assert.match(first.stderr.join(""), /reserved/);

		assert.equal(await runCli(["init", "--user", "arnab", "--password-stdin"], io(dir, [], "arnab-password-9\n")), 0);
		const path = join(dir, "config.json");
		const config = JSON.parse(await readFile(path, "utf8"));
		await (await import("node:fs/promises")).writeFile(path, JSON.stringify({ ...config, access: { users: { arnab: { agents: "view" } } } }));

		const refused = io(dir);
		assert.equal(await runCli(["add-user", "all", "--password-stdin"], refused), 1);
		assert.match(refused.stderr.join(""), /reserved/);

		assert.equal(await runCli(["add-user", "sam", "--password-stdin"], io(dir, [], "sam-password-9\n")), 0);
		const after = JSON.parse(await readFile(path, "utf8"));
		assert.deepEqual(after.access, { default: {}, users: { arnab: { agents: "view" } } }, "the access section survives a user being added");
		assert.ok(after.users.sam);
	});
});
