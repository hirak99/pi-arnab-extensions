import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { parseAccess } from "../src/access.ts";
import type { HubToBridge, HubToBrowser } from "../src/protocol.ts";
import { agentsMsg, agentOf, fixture, KEY, KEY2, login, openBridge, openBrowser } from "./helpers.ts";

const preset = { ref: "test/vendor/model", thinking: "high" as const };
const options = [{ ref: preset.ref, provider: "test", id: "vendor/model", thinkingLevels: ["high"] }];
const catalogResult = (requestId: string) => (m: HubToBrowser) => m.type === "modelCatalogResult" && m.requestId === requestId;
const catalogRequest = (m: HubToBridge): m is Extract<HubToBridge, { type: "modelCatalog" }> => m.type === "modelCatalog";

async function openAs(fx: Awaited<ReturnType<typeof fixture>>, id = "arnab") {
	return openBrowser(fx, (await login(fx, id)).cookie ?? "");
}

test("model requests require chat access, correlate by bridge, and reply only to the requesting tab", async () => {
	const access = parseAccess({ users: { johnny: { agents: "none", teams: { ml: "view" } } } }, ["arnab", "johnny"]);
	const fx = await fixture(undefined, undefined, { access });
	try {
		const [primary, wrong] = await Promise.all([openBridge(fx, KEY, { modelPicker: true }), openBridge(fx, KEY2, { modelPicker: true })]);
		const chatCookie = (await login(fx)).cookie ?? "";
		const chat = await openBrowser(fx, chatCookie);
		const secondTab = await openBrowser(fx, chatCookie);
		const view = await openAs(fx, "johnny");
		await chat.waitFor((m) => agentsMsg(m) && agentOf(m)?.modelPicker === true);

		for (const type of ["modelCatalog", "modelApply"] as const) {
			view.send({ type, agentKey: KEY, requestId: type, preset });
			const reply = await view.waitFor((m) => (m.type === "modelCatalogResult" || m.type === "modelApplyResult") && m.type === `${type}Result` && m.requestId === type);
			assert.deepEqual(reply, { type: `${type}Result`, agentKey: KEY, requestId: type, ok: false, error: "This agent is read-only for you." });
		}
		view.send({ type: "modelCatalog", agentKey: KEY2, requestId: "hidden" });
		assert.deepEqual(await view.waitFor(catalogResult("hidden")), { type: "modelCatalogResult", agentKey: KEY2, requestId: "hidden", ok: false, error: "Unknown agent" });
		assert.equal(primary.messages.some(catalogRequest), false);

		chat.send({ type: "modelCatalog", agentKey: KEY, requestId: "same-id" });
		const first = await primary.waitFor(catalogRequest);
		secondTab.send({ type: "modelCatalog", agentKey: KEY, requestId: "same-id" });
		const second = await primary.waitFor((m): m is ReturnTypeOfRequest => catalogRequest(m) && m.requestId !== first.requestId);
		assert.notEqual(first.requestId, "same-id");
		assert.notEqual(second.requestId, first.requestId);
		wrong.send({ type: "modelCatalogResult", requestId: first.requestId, ok: true, models: [], stale: true });
		// Order a fence on the wrong bridge to ensure the mismatched reply has been processed.
		wrong.send({ type: "listUsers", requestId: "fence" });
		await wrong.waitFor((m) => m.type === "usersResult" && m.requestId === "fence");
		primary.send({ type: "modelCatalogResult", requestId: first.requestId, ok: true, models: options, current: preset, stale: false });
		primary.send({ type: "modelCatalogResult", requestId: second.requestId, ok: true, models: [], stale: true });
		assert.deepEqual(await chat.waitFor(catalogResult("same-id")), {
			type: "modelCatalogResult", agentKey: KEY, requestId: "same-id", ok: true, models: options, current: preset, stale: false,
		});
		assert.deepEqual(await secondTab.waitFor(catalogResult("same-id")), {
			type: "modelCatalogResult", agentKey: KEY, requestId: "same-id", ok: true, models: [], stale: true,
		});
		assert.equal(view.messages.some(catalogResult("same-id")), false);

		chat.send({ type: "modelApply", agentKey: KEY, requestId: "bad", preset: { ...preset, thinking: "fast" } });
		assert.deepEqual(await chat.waitFor((m) => m.type === "modelApplyResult" && m.requestId === "bad"), {
			type: "modelApplyResult", agentKey: KEY, requestId: "bad", ok: false, error: "Invalid model preset.",
		});
		assert.equal(primary.messages.some((m) => m.type === "modelApply"), false);
	} finally {
		await fx.cleanup();
	}
});

type ReturnTypeOfRequest = Extract<HubToBridge, { type: "modelCatalog" }>;

test("logout closes tabs sharing that login and drops in-flight replies without signing out another login", { timeout: 5_000 }, async () => {
	const fx = await fixture();
	try {
		const bridge = await openBridge(fx, KEY, { modelPicker: true });
		const cookie = (await login(fx)).cookie ?? "";
		const requester = await openBrowser(fx, cookie);
		const shared = await openBrowser(fx, cookie);
		const separateCookie = (await login(fx)).cookie ?? "";
		const separate = await openBrowser(fx, separateCookie);
		requester.send({ type: "modelCatalog", agentKey: KEY, requestId: "pending" });
		const request = await bridge.waitFor(catalogRequest);
		const closed = Promise.all([once(requester.ws, "close"), once(shared.ws, "close")]);
		const result = await fetch(`${fx.base}/api/logout`, { method: "POST", headers: { cookie } });
		assert.equal(result.status, 200);
		assert.deepEqual((await closed).map(([code]) => code), [4003, 4003]);
		bridge.send({ type: "modelCatalogResult", requestId: request.requestId, ok: true, models: options, stale: false });
		assert.equal(requester.messages.some(catalogResult("pending")), false);
		separate.send({ type: "modelCatalog", agentKey: KEY, requestId: "separate" });
		const stillSignedIn = await bridge.waitFor((m): m is ReturnTypeOfRequest => catalogRequest(m) && m.requestId !== request.requestId);
		bridge.send({ type: "modelCatalogResult", requestId: stillSignedIn.requestId, ok: true, models: options, stale: false });
		assert.deepEqual(await separate.waitFor(catalogResult("separate")), { type: "modelCatalogResult", ok: true, agentKey: KEY, requestId: "separate", models: options, stale: false });

		// Simulate a stale socket whose login was revoked independently of the HTTP logout handler.
		await fx.hub.sessions.destroy(separateCookie.split("=")[1]);
		const staleClosed = once(separate.ws, "close");
		separate.send({ type: "modelFavorite", preset, on: true });
		assert.equal((await staleClosed)[0], 4003);
		assert.deepEqual(fx.hub.store.modelFavorites("arnab"), []);
	} finally {
		await fx.cleanup();
	}
});

test("favorites synchronize the same user’s tabs, stay private, and persist across a hub restart", async () => {
	let fx = await fixture();
	try {
		const ownerCookie = (await login(fx)).cookie ?? "";
		const viewer = await openBrowser(fx, ownerCookie);
		const secondTab = await openBrowser(fx, ownerCookie);
		const other = await openAs(fx, "johnny");
		viewer.send({ type: "modelFavorite", preset, on: true });
		for (const tab of [viewer, secondTab]) {
			assert.deepEqual(await tab.waitFor((m) => m.type === "modelFavorites"), { type: "modelFavorites", favorites: [preset] });
		}
		other.send({ type: "open", agentKey: KEY });
		await other.waitFor((m) => m.type === "history" && m.agentKey === KEY);
		const otherNewTab = await openAs(fx, "johnny");
		const otherHello = await otherNewTab.waitFor((m): m is Extract<HubToBrowser, { type: "hello" }> => m.type === "hello");
		assert.deepEqual(otherHello.modelFavorites, []);
		assert.equal(other.messages.some((m) => m.type === "modelFavorites"), false);

		fx = await fx.restart();
		const reopened = await openAs(fx);
		const hello = await reopened.waitFor((m): m is Extract<HubToBrowser, { type: "hello" }> => m.type === "hello");
		assert.deepEqual(hello.modelFavorites, [preset]);
		reopened.send({ type: "modelFavorite", preset, on: false });
		assert.deepEqual(await reopened.waitFor((m) => m.type === "modelFavorites"), { type: "modelFavorites", favorites: [] });
	} finally {
		await fx.cleanup();
	}
});
