import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { consolePaths, DEFAULT_SESSION_CONTROLS, SCRATCH_PROFILE } from "../src/config.ts";
import { launchSession } from "../src/hub/session-launcher.ts";

const key = "12345678-1111-2222-3333-444444444444";

test("Scratch preflight rejects shared or symlinked roots and refuses to reuse a workspace", { skip: !process.getuid?.() }, async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-scratch-test-"));
	const launch = (scratchRoot: string, authorized = () => true) => launchSession({
		paths: consolePaths(dir),
		settings: { ...DEFAULT_SESSION_CONTROLS, scratchRoot, piPath: process.execPath, tmuxPath: process.execPath },
		profile: SCRATCH_PROFILE, key, authorized,
	});
	try {
		const shared = join(dir, "shared");
		await mkdir(shared, { mode: 0o700 });
		await chmod(shared, 0o755);
		await assert.rejects(launch(shared), /must be a private directory/);
		assert.deepEqual(await readdir(shared), []);
		const writableParent = join(dir, "writable-parent");
		await mkdir(writableParent, { mode: 0o700 });
		await chmod(writableParent, 0o770);
		const child = join(writableParent, "root");
		await assert.rejects(launch(child), /trusted parent directories/);
		assert.deepEqual(await readdir(child), []);

		const privateRoot = join(dir, "private");
		await mkdir(privateRoot, { mode: 0o700 });
		const alias = join(dir, "alias");
		await symlink(privateRoot, alias);
		await assert.rejects(launch(alias), /must be a private directory/);
		assert.deepEqual(await readdir(privateRoot), []);

		let checks = 0;
		await assert.rejects(launch(privateRoot, () => ++checks === 1), /Permission to start sessions changed/);
		assert.deepEqual(await readdir(privateRoot), []);

		const existing = join(privateRoot, key);
		await mkdir(existing, { mode: 0o700 });
		await writeFile(join(existing, "keep.txt"), "kept");
		await assert.rejects(launch(privateRoot), /Could not create a new private Scratch workspace/);
		assert.deepEqual(await readdir(existing), ["keep.txt"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
