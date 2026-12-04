import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigError, parseConfig } from "../src/config.ts";
import type { ConsoleConfig } from "../src/config.ts";
import { logoHtml, renderIndex, renderManifest, shortName } from "../src/hub/branding.ts";
import { fakeSubscription, fixture, login, openBridge } from "./helpers.ts";
import type { Fixture } from "./helpers.ts";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "web");

test("server.name defaults to Pi Team and must be 1 to 40 characters without control characters", () => {
	assert.equal(parseConfig({}).server.name, "Pi Team");
	assert.equal(parseConfig({ server: { name: "  Hermes  " } }).server.name, "Hermes");
	assert.equal(parseConfig({ server: { name: "Pi Team · Spark" } }).server.name, "Pi Team · Spark");
	assert.equal(parseConfig({ server: { name: "x".repeat(40) } }).server.name.length, 40);
	for (const name of ["", "   ", "x".repeat(41), "bad\nname", "tab\there", 5]) {
		assert.throws(() => parseConfig({ server: { name } }), (error: Error) => error instanceof ConfigError && /server.name/.test(error.message), String(name));
	}
});

test("the logo accents the last word, the home-screen label is cut to 12 characters, and markup is escaped", () => {
	assert.equal(logoHtml("Hermes"), "<span>Hermes</span>");
	assert.equal(logoHtml("Pi Team"), "Pi <span>Team</span>");
	assert.equal(logoHtml("Pi Team · Spark"), "Pi Team · <span>Spark</span>");
	assert.equal(logoHtml('<script>alert("x")</script>'), "<span>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</span>");
	assert.equal(shortName("Hermes"), "Hermes");
	assert.equal(shortName("Pi Team · Spark Lab"), "Pi Team · Sp");
	assert.equal(shortName("Twelve chars!"), "Twelve chars");
	assert.equal(shortName("Pi Team   long name"), "Pi Team long", "repeated spaces collapse before the cut");
	assert.equal(renderIndex("<title>{{name}}</title>{{logo}}{{name}}", "A&B"), "<title>A&amp;B</title><span>A&amp;B</span>A&amp;B");
	assert.equal(renderIndex("<title>t</title>", "Hermes"), "<title>t</title>", "a page without placeholders is unchanged");
	const manifest = JSON.parse(renderManifest('{"name":"x","start_url":"/","icons":[]}', "Hermes") as string);
	assert.deepEqual([manifest.name, manifest.short_name, manifest.start_url], ["Hermes", "Hermes", "/"], "the rest of the template is kept");
	assert.equal(renderManifest("{ not json", "Hermes"), undefined);
});

async function named(name: string, extra = {}): Promise<Fixture> {
	return fixture(undefined, undefined, { webRoot: WEB, serverName: name, ...extra });
}

test("the hub serves the page, login screen and manifest under the configured name, and a reload renames them", async () => {
	const fx = await named("Hermes");
	try {
		const page = await (await fetch(`${fx.base}/`)).text();
		assert.match(page, /<title>Hermes<\/title>/);
		assert.equal(page.match(/<div class="logo[^"]*">.*?<\/div>/g)?.length, 2, "header and login logo");
		assert.equal(page.includes("<span>Hermes</span>"), true);
		assert.equal(page.includes("{{"), false, "no placeholder is left");
		assert.match(page, /name="application-name" content="Hermes"/);
		const manifest = await (await fetch(`${fx.base}/manifest.webmanifest`)).json();
		assert.deepEqual([manifest.name, manifest.short_name], ["Hermes", "Hermes"]);
		assert.equal(manifest.icons.length, 4, "the template's icons are kept");

		const current = (fx.hub as any).options.config as ConsoleConfig;
		await fx.hub.reloadConfig({ ...current, server: { ...current.server, name: "Pi Team · Spark Lab" } });
		assert.match(await (await fetch(`${fx.base}/`)).text(), /<title>Pi Team · Spark Lab<\/title>/);
		const renamed = await (await fetch(`${fx.base}/manifest.webmanifest`)).json();
		assert.deepEqual([renamed.name, renamed.short_name], ["Pi Team · Spark Lab", "Pi Team · Sp"]);

		// A change to the listener needs a restart, but the name still applies.
		await fx.hub.reloadConfig({ ...current, server: { ...current.server, port: current.server.port + 1, name: "Third" } });
		assert.match(await (await fetch(`${fx.base}/`)).text(), /<title>Third<\/title>/);
	} finally {
		await fx.cleanup();
	}
});

test("a name with markup cannot inject into the page", async () => {
	const fx = await named('<img src=x onerror=alert(1)>');
	try {
		const page = await (await fetch(`${fx.base}/`)).text();
		assert.equal(page.includes("<img"), false);
		assert.ok(page.includes("&lt;img src=x onerror=alert(1)&gt;"));
	} finally {
		await fx.cleanup();
	}
});

test("a notification title carries the console's name, so a push says which server it came from", async () => {
	let deliver: ((payload: any) => void) | undefined;
	const delivered = new Promise<any>((resolve) => (deliver = resolve));
	const fx = await named("Hermes", { pushSend: async (_sub: unknown, body: string) => deliver?.(JSON.parse(body)) });
	try {
		await fetch(`${fx.base}/api/push/subscribe`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Cookie: (await login(fx, "arnab")).cookie as string },
			body: JSON.stringify({ subscription: fakeSubscription("a") }),
		});
		const bridge = await openBridge(fx);
		bridge.send({ type: "flag", requestId: "r1", kind: "highlight", title: "t", to: ["arnab"] });
		assert.equal((await delivered).title, "Hermes · Highlight");
	} finally {
		await fx.cleanup();
	}
});
