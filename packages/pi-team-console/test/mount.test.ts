import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { WebSocket } from "ws";

import { hashPassword } from "../src/auth.ts";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.ts";
import { browserTarget } from "../src/hub/mount.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { Client, KEY, PNG, fixture, openBridge } from "./helpers.ts";

const BASE = "/tools/agents";
const WEB = fileURLToPath(new URL("../web/", import.meta.url));

test("basePath defaults to root, normalizes a trailing slash, and rejects unsafe paths", () => {
	assert.equal(parseConfig({}).server.basePath, "/");
	assert.equal(parseConfig({ server: { basePath: "/" } }).server.basePath, "/");
	assert.equal(parseConfig({ server: { basePath: `${BASE}/` } }).server.basePath, BASE);
	for (const basePath of [null, 1, "", "agents", "//apps", "/apps//", "/apps/../agents", "/./agents", "/%61gents", "/agents?x", "/agents#x", "/agents;", "/a\\b", "/a\nb", "/a b", "/" + "x".repeat(256)]) {
		assert.throws(() => parseConfig({ server: { basePath } }), /server\.basePath/, String(basePath));
	}
});

test("raw request targets cannot enter or escape the mount through URL normalization", () => {
	const at = (url: string) => browserTarget(url, `${BASE}/`);
	assert.deepEqual(at(`${BASE}/api/me?search=%2f`), { path: "/api/me" });
	assert.deepEqual(at(`${BASE}?agent=fixed`), { path: "/", redirect: `${BASE}/?agent=fixed` });
	for (const url of ["/api/me", "/tools/agents-next/", "//tools/agents/", `${BASE}//ws`, `${BASE}%2fws`, `${BASE}/%5cws`, `${BASE}/%ff`, `${BASE}/%00`, `${BASE}/%2e%2e/agents/ws`, `/other/../tools/agents/ws`, `http://host${BASE}/ws`]) {
		assert.equal(at(url), undefined, url);
	}
});

function failedUpgrade(url: string, origin: string, cookie: string): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { headers: { Origin: origin, Cookie: cookie } });
		ws.once("unexpected-response", (_req, response) => {
			response.resume();
			resolve(response.statusCode);
		});
		ws.once("error", reject);
		ws.once("open", () => {
			ws.close();
			reject(new Error("WebSocket upgrade unexpectedly succeeded"));
		});
	});
}

test("one nested mount serves and authenticates assets, push, images and WebSockets without root aliases", async () => {
	const config = {
		...DEFAULT_CONFIG,
		server: { ...DEFAULT_CONFIG.server, port: 0, basePath: BASE, secure: true },
		users: { sample: { displayName: "Fixture", passwordHash: await hashPassword("fixture-password") } },
	};
	const fx = await fixture(undefined, undefined, { config, webRoot: WEB });
	try {
		const request = (path: string, init?: RequestInit) => fetch(`${fx.base}${path}`, init);
		const wsBase = fx.base.replace("http:", "ws:");
		const redirect = await request(`${BASE}?agent=${KEY}`, { redirect: "manual", headers: {
			"X-Forwarded-Host": "evil.example", "X-Forwarded-Prefix": "/spoofed",
		} });
		assert.equal(redirect.status, 308);
		assert.equal(redirect.headers.get("location"), `${BASE}/?agent=${KEY}`);
		assert.equal(redirect.headers.get("cache-control"), "no-store");
		for (const path of ["/", "/index.html", "/app.js", "/api/me", "/sw.js", `${BASE}-other/`, `${BASE}%2fapp.js`]) {
			assert.equal((await request(path, { headers: { "X-Forwarded-Prefix": BASE } })).status, 404, path);
		}
		const page = await request(`${BASE}/`);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.ok(html.includes(`src="${BASE}/app.js"`));
		assert.ok(html.includes(`href="${BASE}/vendor/katex.css"`));
		assert.match(page.headers.get("content-security-policy") ?? "", /base-uri 'none'/);
		for (const path of ["/index.html", "/styles.css", "/app.js", "/vendor/marked.js", "/sw.js", "/manifest.webmanifest", "/icon-192.png"]) {
			assert.equal((await request(`${BASE}${path}`)).status, 200, path);
		}
		const legacy = await fx.hub.sessions.create("sample");
		const oldCookie = `pi_web_session=${legacy.token}`;
		assert.equal((await request(`${BASE}/api/me`, { headers: { cookie: oldCookie } })).status, 401);
		const login = await request(`${BASE}/api/login`, {
			method: "POST", headers: { origin: fx.base, "content-type": "application/json" },
			body: JSON.stringify({ user: "sample", password: "fixture-password" }),
		});
		assert.equal(login.status, 200);
		const cookieHeader = login.headers.get("set-cookie") ?? "";
		assert.match(cookieHeader, /^pi_web_session_[0-9a-f]+=/);
		assert.ok(cookieHeader.includes(`; Path=${BASE}/;`));
		assert.match(cookieHeader, /; HttpOnly; SameSite=Strict;.*; Secure$/);
		const cookie = `${cookieHeader.split(";", 1)[0]}; ${oldCookie}`;
		const headers = { cookie, origin: fx.base };
		assert.equal((await request(`${BASE}/api/me`, { headers })).status, 200);
		assert.equal((await request(`${BASE}/api/push/key`, { headers })).status, 200);
		const image = await fx.hub.store.saveImage(PNG, "image/png", "fixture.png", KEY);
		assert.equal((await request(`${BASE}/api/image/${image.id}`)).status, 401);
		const picture = await request(`${BASE}/api/image/${image.id}`, { headers });
		assert.equal(picture.status, 200);
		assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);
		assert.equal((await request(`/api/image/${image.id}`, { headers })).status, 404);
		assert.equal(await failedUpgrade(`${wsBase}/ws`, fx.base, cookie), 404);
		assert.equal(await failedUpgrade(`${wsBase}${BASE}/ws`, "https://evil.example", cookie), 403);
		assert.equal(await failedUpgrade(`${wsBase}${BASE}/ws`, fx.base, oldCookie), 403);
		const ws = new WebSocket(`${wsBase}${BASE}/ws`, { headers: { Cookie: cookie, Origin: fx.base } });
		const client = new Client<HubToBrowser>(ws);
		await client.waitFor((msg) => msg.type === "hello");
		const bridge = await openBridge(fx, KEY);
		client.send({ type: "send", agentKey: KEY, text: "fixture prompt" });
		const prompt = await bridge.waitFor((msg) => msg.type === "prompt");
		assert.ok(prompt.type === "prompt" && prompt.text === "fixture prompt");
		const logout = await request(`${BASE}/api/logout`, { method: "POST", headers });
		assert.equal(logout.status, 200);
		assert.ok(logout.headers.get("set-cookie")?.includes(`; Path=${BASE}/; Max-Age=0`));
		assert.equal((await request(`${BASE}/api/me`, { headers })).status, 401);
		assert.equal(fx.hub.sessions.get(legacy.token), "sample", "logout did not consume the other mount's token");
		const reload = await fx.hub.reloadConfig({ ...config, server: { ...config.server, basePath: "/" } });
		assert.equal(reload.restartRequired, true);
		assert.equal((await request("/")).status, 404);
		assert.equal((await request(`${BASE}/`)).status, 200);
	} finally {
		await fx.cleanup();
	}
});
