import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeDefault } from "../src/config.ts";
import { CHANGED_CHANNEL } from "../src/status-api.ts";
import { watchFile } from "../src/watch.ts";
import { LIMIT_ENTRY, harness } from "./helpers.ts";

/** Resolves with the next "limit changed" announcement; fails (rather than hangs) if none ever comes. */
function nextChange(h: ReturnType<typeof harness>): Promise<{ limit: number | null; source: string }> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no change was announced")), 5000);
		h.onBus(CHANGED_CHANNEL, (event) => {
			clearTimeout(timer);
			resolve(event);
		});
	});
}

const started = async (opts: Parameters<typeof harness>[0] = {}) => {
	const h = harness(opts);
	await h.fire("session_start", { reason: "startup" });
	return h;
};

test("an idle session announces an edit to the default file without a run or a request", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	try {
		const change = nextChange(h);
		h.writeConfig({ defaultLimit: 300_000 });
		assert.deepEqual(await change, { limit: 300_000, source: "default" });
		assert.deepEqual(h.request("status").result.limit, 300_000);
	} finally {
		await h.fire("session_shutdown");
	}
});

test("setting the default the way /compact-at global does (a rename over the file) is noticed, again and again", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	try {
		for (const limit of [300_000, 400_000, 120_000]) {
			const change = nextChange(h);
			assert.equal(writeDefault(h.configFile, limit).ok, true);
			assert.deepEqual(await change, { limit, source: "default" });
		}
	} finally {
		await h.fire("session_shutdown");
	}
});

test("removing the default, or having none to begin with and adding one, is noticed", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	try {
		let change = nextChange(h);
		rmSync(h.configFile);
		assert.deepEqual(await change, { limit: null, source: "none" });
		change = nextChange(h);
		h.writeConfig({ defaultLimit: "200k" });
		assert.deepEqual(await change, { limit: 200_000, source: "default" });
	} finally {
		await h.fire("session_shutdown");
	}
});

test("a bad edit keeps the last good default, says so once, and a fix is announced", async () => {
	const h = await started({ config: { defaultLimit: 250_000 } });
	try {
		const noticed = h.notices.length;
		h.writeConfig("{ not json");
		// The next valid edit is the first thing announced: the bad one changed nothing.
		const change = nextChange(h);
		await new Promise((resolve) => setTimeout(resolve, 400)); // let the watcher read the bad file first
		h.writeConfig({ defaultLimit: 350_000 });
		assert.deepEqual(await change, { limit: 350_000, source: "default" });
		assert.equal(h.notices.length - noticed, 1);
		assert.match(h.notices.at(-1)!.message, /is not valid JSON.*Keeping the last default \(250k\)/);
	} finally {
		await h.fire("session_shutdown");
	}
});

test("a session with its own limit is not told about the default changing, and still has its own", async () => {
	const h = await started({ config: { defaultLimit: 250_000 }, entries: [{ type: "custom", customType: LIMIT_ENTRY, data: { limit: 400_000 } }] });
	try {
		const announced: unknown[] = [];
		h.onBus(CHANGED_CHANNEL, (event) => announced.push(event));
		h.writeConfig({ defaultLimit: 300_000 });
		await new Promise((resolve) => setTimeout(resolve, 600)); // longer than the watcher's delay
		assert.deepEqual(announced, []);
		assert.deepEqual(h.request("status").result, { limit: 400_000, source: "session", min: 50_000 });
	} finally {
		await h.fire("session_shutdown");
	}
});

// The watcher never keeps the process alive (right for an extension), so a test that waits on it must.
const keepAlive = (): (() => void) => {
	const timer = setInterval(() => undefined, 1000);
	return () => clearInterval(timer);
};

test("watchFile reports the file only, once for a burst of edits, and stops when closed", async () => {
	const release = keepAlive();
	const dir = mkdtempSync(join(tmpdir(), "pi-compact-at-watch-"));
	try {
		const file = join(dir, "wanted.json");
		let calls = 0;
		let seen: () => void = () => undefined;
		const stop = watchFile(file, () => {
			calls += 1;
			seen();
		}, { debounceMs: 40 });
		const next = () => new Promise<void>((resolve) => (seen = resolve));

		const first = next();
		for (const text of ["1", "2", "3"]) writeFileSync(file, text);
		await first;
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(calls, 1, "a burst of writes is one call");

		const before = calls;
		writeFileSync(join(dir, "other.json"), "x");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(calls, before, "other files in the directory are ignored");

		stop();
		writeFileSync(file, "after");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(calls, before, "nothing after it is stopped");
	} finally {
		release();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("when the directory cannot be watched, watchFile falls back to looking now and then", async () => {
	const release = keepAlive();
	const missing = join(tmpdir(), `pi-compact-at-missing-${process.pid}`, "x.json");
	let calls = 0;
	let seen: () => void = () => undefined;
	const stop = watchFile(missing, () => {
		calls += 1;
		seen();
	}, { pollMs: 30 });
	try {
		await new Promise<void>((resolve) => (seen = resolve));
		assert.ok(calls >= 1);
	} finally {
		stop();
		release();
	}
});
