import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { fixture } from "./helpers.ts";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "web");

interface Shown {
	title: string;
	options: Record<string, any>;
}

// Objects made inside the stand-in worker come from another realm; copying them makes deepEqual comparable.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Runs web/sw.js in a stand-in worker scope and returns its handlers and what it did. */
async function worker(windows: Array<{ url?: string; visibilityState: string; focus: () => Promise<void>; postMessage: (m: unknown) => void }> = [], scope = "https://fixture.invalid/") {
	const handlers: Record<string, (event: any) => void> = {};
	const shown: Shown[] = [];
	const opened: string[] = [];
	const self = {
		addEventListener: (type: string, fn: (event: any) => void) => void (handlers[type] = fn),
		skipWaiting: () => undefined,
		clients: {
			claim: async () => undefined,
			matchAll: async () => windows.map((window) => ({ ...window, url: window.url ?? scope })),
			openWindow: async (url: string) => void opened.push(url),
		},
		registration: { scope, showNotification: async (title: string, options: Record<string, any>) => void shown.push({ title, options: plain(options) }) },
	};
	runInNewContext(await readFile(join(WEB, "sw.js"), "utf8"), { self, URL });
	const waited: Promise<unknown>[] = [];
	const push = async (data: unknown) => {
		await handlers.push?.({ data: data === undefined ? null : { json: () => (typeof data === "string" ? JSON.parse(data) : data) }, waitUntil: (p: Promise<unknown>) => void waited.push(p) });
		await Promise.all(waited.splice(0));
	};
	const click = async (data: Record<string, unknown>) => {
		let closed = false;
		await handlers.notificationclick?.({ notification: { data, close: () => void (closed = true) }, waitUntil: (p: Promise<unknown>) => void waited.push(p) });
		await Promise.all(waited.splice(0));
		return closed;
	};
	return { push, click, shown, opened };
}

const GOOD = { v: 1, title: "Review needed", body: "ML Engineer 1", tag: "review-k", agentKey: "01a1f90a-e00b-7786-a298-913dc193fece" };

test("the service worker shows the notification the hub sends, with the agent to open on tap", async () => {
	const w = await worker();
	await w.push(GOOD);
	assert.equal(w.shown.length, 1);
	assert.equal(w.shown[0]?.title, "Review needed");
	assert.deepEqual(w.shown[0]?.options, { body: "ML Engineer 1", tag: "review-k", icon: "https://fixture.invalid/icon-192.png", silent: false, data: { agentKey: GOOD.agentKey } });
});

test("the silent flag from the hub is passed on, and only when it is exactly true", async () => {
	const w = await worker();
	await w.push({ ...GOOD, silent: true });
	await w.push({ ...GOOD, silent: "yes" });
	await w.push({ ...GOOD });
	assert.deepEqual(w.shown.map((n) => n.options.silent), [true, false, false]);
});

test("it ignores payloads of another shape, and stays quiet while the console is on screen", async () => {
	const w = await worker();
	for (const bad of [undefined, "not json {", { v: 2, title: "x" }, { v: 1 }, { v: 1, title: 5 }, null]) await w.push(bad);
	assert.deepEqual(w.shown, []);

	const visible = await worker([{ visibilityState: "visible", focus: async () => undefined, postMessage: () => undefined }]);
	await visible.push(GOOD);
	assert.deepEqual(visible.shown, [], "someone is looking: no notification on top");
	const hidden = await worker([{ visibilityState: "hidden", focus: async () => undefined, postMessage: () => undefined }]);
	await hidden.push(GOOD);
	assert.equal(hidden.shown.length, 1, "a console tab in the background still gets one");
});

test("text from the payload is length-limited", async () => {
	const w = await worker();
	await w.push({ ...GOOD, title: "t".repeat(500), body: "b".repeat(500), tag: "g".repeat(500) });
	assert.deepEqual([w.shown[0]?.title.length, w.shown[0]?.options.body.length, w.shown[0]?.options.tag.length], [80, 120, 80]);
});

test("tapping brings the open console forward and tells it which agent, or opens one with the agent in the URL", async () => {
	const calls: string[] = [];
	const messages: unknown[] = [];
	const open = await worker([{ visibilityState: "hidden", focus: async () => void calls.push("focus"), postMessage: (m) => void messages.push(plain(m)) }]);
	assert.equal(await open.click({ agentKey: GOOD.agentKey }), true, "the notification is dismissed");
	assert.deepEqual(calls, ["focus"]);
	assert.deepEqual(messages, [{ type: "open-agent", agentKey: GOOD.agentKey }]);
	assert.deepEqual(open.opened, []);

	const closedApp = await worker();
	await closedApp.click({ agentKey: GOOD.agentKey });
	await closedApp.click({ agentKey: "a b&c" });
	await closedApp.click({});
	assert.deepEqual(closedApp.opened, [`https://fixture.invalid/?agent=${GOOD.agentKey}`, "https://fixture.invalid/?agent=a%20b%26c", "https://fixture.invalid/"]);
});

test("a mounted worker ignores other windows and opens only its own scope", async () => {
	const scope = "https://fixture.invalid/tools/agents/";
	const focus: string[] = [];
	const windowAt = (url: string) => ({ url, visibilityState: "visible", focus: async () => void focus.push(url), postMessage: () => undefined });
	const other = [windowAt("https://fixture.invalid/"), windowAt("https://fixture.invalid/tools/agents-unrelated/index.html")];
	const mounted = await worker(other, scope);
	await mounted.push(GOOD);
	assert.equal(mounted.shown[0]?.options.icon, `${scope}icon-192.png`);
	await mounted.click({ agentKey: GOOD.agentKey });
	assert.deepEqual(mounted.opened, [`${scope}?agent=${GOOD.agentKey}`]);
	assert.deepEqual(focus, []);
	const index = `${scope}index.html`;
	const open = await worker([...other, windowAt(index)], scope);
	await open.push(GOOD);
	assert.equal(open.shown.length, 0);
	await open.click({ agentKey: GOOD.agentKey });
	assert.deepEqual(focus, [index]);
});

test("the manifest is valid and every icon it names exists at the size it claims", async () => {
	const manifest = JSON.parse(await readFile(join(WEB, "manifest.webmanifest"), "utf8"));
	assert.equal(manifest.display, "standalone");
	for (const mount of ["https://fixture.invalid/", "https://fixture.invalid/tools/agents/"]) {
		const url = new URL("manifest.webmanifest", mount);
		assert.equal(new URL(manifest.start_url, url).href, mount);
		assert.equal(new URL(manifest.scope, url).href, mount);
		for (const icon of manifest.icons) assert.ok(new URL(icon.src, url).href.startsWith(mount));
	}
	assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
	for (const icon of manifest.icons as Array<{ src: string; sizes: string; type: string }>) {
		const bytes = await readFile(join(WEB, icon.src));
		if (icon.type === "image/png") {
			const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
			assert.equal(`${w}x${h}`, icon.sizes, icon.src);
		} else assert.match(bytes.toString("utf8"), /^<svg /);
	}
	const sizes = (manifest.icons as Array<{ sizes: string; purpose?: string }>).map((i) => `${i.sizes}${i.purpose ? `:${i.purpose}` : ""}`);
	assert.ok(sizes.includes("192x192") && sizes.includes("512x512") && sizes.includes("512x512:maskable"), "the sizes installers ask for");
	const apple = await readFile(join(WEB, "apple-touch-icon.png"));
	assert.equal(apple.readUInt32BE(16), 180);
	const html = await readFile(join(WEB, "index.html"), "utf8");
	for (const needle of ['rel="manifest" href="{{mount}}manifest.webmanifest"', 'rel="apple-touch-icon"', 'name="theme-color"']) assert.ok(html.includes(needle), needle);
});

test("the hub serves the worker, manifest and icons with the right types and without caching", async () => {
	const fx = await fixture(undefined, undefined, { webRoot: WEB });
	try {
		const expected: Record<string, string> = {
			"/sw.js": "text/javascript; charset=utf-8",
			"/manifest.webmanifest": "application/manifest+json",
			"/icon-192.png": "image/png",
			"/icon.svg": "image/svg+xml",
		};
		for (const [path, type] of Object.entries(expected)) {
			const res = await fetch(`${fx.base}${path}`);
			assert.equal(res.status, 200, path);
			assert.equal(res.headers.get("content-type"), type, path);
			assert.equal(res.headers.get("cache-control"), "no-store", path);
			assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
		}
	} finally {
		await fx.cleanup();
	}
});
