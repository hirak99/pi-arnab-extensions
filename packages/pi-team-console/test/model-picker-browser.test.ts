import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { canPickModel, catalogOf, favoriteUnavailable, matchesModel, ModelPickerState } from "../web/model-picker-state.js";

type Outbound = { type: string; agentKey?: string; requestId?: string; preset?: { ref: string; thinking?: string }; on?: boolean };
const primary = { ref: "provider-a/alpha", provider: "provider-a", id: "alpha", name: "Tier One", thinkingLevels: ["off", "high"] };
const secondary = { ref: "provider-b/vendor/beta", provider: "provider-b", id: "vendor/beta", thinkingLevels: ["low"] };
const agent = { key: "a", access: "chat", state: "idle", connected: true, modelPicker: true, model: primary.ref, thinking: "off" };

function setup() {
	const sent: Outbound[] = [];
	const state = new ModelPickerState((message: Outbound) => (sent.push(message), true));
	state.sync(agent, true);
	const last = () => sent.at(-1)!;
	const catalogReply = (extra = {}) => ({ ...last(), type: "modelCatalogResult", ok: true, stale: false, models: [primary, secondary], ...extra });
	const open = () => {
		assert.equal(state.open(), true);
		assert.equal(last().type, "modelCatalog");
		assert.equal(last().agentKey, state.agent.key);
		state.receive(catalogReply());
	};
	return { state, sent, last, catalogReply, open };
}

test("only a ready socket and a connected chat agent explicitly advertising the picker get the trigger", () => {
	assert.equal(canPickModel(agent, true), true);
	assert.equal(canPickModel({ ...agent, state: "busy" }, true), true, "busy agents can be browsed");
	assert.equal(canPickModel(agent, false), false);
	assert.equal(canPickModel({ ...agent, connected: false }, true), false);
	assert.equal(canPickModel({ ...agent, state: "offline" }, true), false);
	assert.equal(canPickModel({ ...agent, access: "view" }, true), false);
	assert.equal(canPickModel({ ...agent, modelPicker: undefined }, true), false);
	assert.equal(canPickModel({ ...agent, modelPicker: "true" }, true), false);
});

test("search covers names, IDs and providers; nonempty catalog levels are deduplicated per model", () => {
	assert.equal(matchesModel("  ONE provider-A ", primary.name, primary.provider, primary.id), true);
	assert.equal(matchesModel("vendor BETa", secondary.ref, secondary.id), true);
	assert.equal(matchesModel("beta high", secondary.ref, secondary.id), false);
	const catalog = catalogOf([{ ...primary, thinkingLevels: ["high", "high", 4, ""] }, secondary]);
	assert.deepEqual(catalog.get(primary.ref).thinkingLevels, ["high"]);
	assert.deepEqual(catalog.get(secondary.ref).thinkingLevels, ["low"]);
});

test("browsing does not apply; Pi behavior omits thinking, defaults and exact repeats on the current model are no-ops", () => {
	const { state, open, last, sent } = setup();
	open();
	assert.deepEqual(state.draft, { ref: primary.ref, thinking: "off" });
	assert.equal(state.apply(), false);
	assert.equal(state.think(""), true);
	assert.equal(state.apply(), false);
	assert.equal(state.stage(secondary.ref), true);
	assert.equal(state.think("high"), false, "cannot use a level from another model");
	assert.equal(sent.length, 1);
	assert.deepEqual(state.draft, { ref: secondary.ref });
	assert.equal(state.apply(), true);
	assert.deepEqual(last(), { type: "modelApply", agentKey: "a", requestId: "mp-2", preset: { ref: secondary.ref } });
	assert.equal(state.apply(), false, "does not duplicate an in-flight apply");
});

test("supports thinking-only changes, blocks apply while busy and accepts the actual result", () => {
	const { state, open, last, sent } = setup();
	open();
	const panel = state.panel;
	state.sync({ ...agent, state: "busy" }, true);
	assert.equal(state.panel, panel, "routine agent summary updates preserve the open draft");
	assert.equal(state.think("high"), true);
	assert.equal(state.apply(), false);
	assert.equal(sent.length, 1);
	state.sync({ ...agent }, true);
	assert.equal(state.apply(), true);
	assert.deepEqual(last().preset, { ref: primary.ref, thinking: "high" });
	const actual = { ref: primary.ref, thinking: "off" };
	assert.deepEqual(state.receive({ ...last(), type: "modelApplyResult", ok: true, current: actual }), {
		current: actual,
		notice: "Model settings applied.",
		background: false,
	});
	assert.equal(state.canApply, false);
	assert.deepEqual(state.draft, actual);
});

test("an agent catalog is required to apply; a partial refresh warns but allows applying available models", () => {
	const { state, open, catalogReply, last } = setup();
	open();
	state.close();
	state.open();
	assert.equal(state.catalog.size, 2);
	assert.equal(state.stage(secondary.ref), true);
	assert.equal(state.canApply, false, "refresh is still running");
	assert.deepEqual(state.receive(catalogReply({ stale: true })), { current: null });
	assert.equal(state.panel.stale, true);
	assert.equal(state.canApply, true, "the agent will validate the model against its snapshot");
	state.refresh();
	state.receive(catalogReply({ ok: false, error: "private auth details" }));
	assert.equal(state.panel.catalogError, true);
	assert.equal(state.catalog.size, 2);
	assert.equal(state.canApply, false);
	state.refresh();
	state.receive(catalogReply());
	assert.deepEqual(state.draft, { ref: secondary.ref }, "refresh does not reset the staged choice");
	state.apply();
	const outcome = state.receive({ ...last(), type: "modelApplyResult", ok: false, error: "private auth details" });
	assert.equal(outcome.current, null);
	assert.doesNotMatch(outcome.notice, /private auth details/);
	assert.equal(state.canApply, false, "refresh before retrying an apply that may have partially succeeded");
});

test("late catalog and apply replies do not leak across refresh, selection, ACL change or socket disconnect", () => {
	const { state, open, catalogReply, last } = setup();
	open();
	state.refresh();
	const oldCatalog = catalogReply();
	state.close();
	state.open();
	assert.equal(state.receive(oldCatalog), null);
	state.sync({ ...agent, model: secondary.ref }, true);
	assert.deepEqual(state.receive(catalogReply({ current: { ref: primary.ref } })), { current: null }, "summary changed after the request");
	state.stage(primary.ref);
	state.apply();
	const oldApply = { ...last(), type: "modelApplyResult", ok: true, current: { ref: primary.ref } };
	state.sync({ ...agent, key: "b" }, true);
	open();
	assert.deepEqual(state.receive(oldApply), { current: null, notice: "Model settings applied.", background: true });
	assert.equal(state.current.ref, agent.model, "an apply result from the previous agent cannot change this chip");
	assert.equal(state.receive(oldApply), null, "only report the outcome once");
	state.refresh();
	const aclReply = catalogReply();
	state.sync({ ...agent, key: "b", access: "view" }, true);
	state.pruneCache([{ ...agent }, { ...agent, key: "b", access: "view" }]);
	assert.equal(state.panel, null);
	assert.equal(state.cache.has("b"), false);
	assert.equal(state.receive(aclReply), null);
	state.sync(agent, true);
	state.open();
	const disconnectedReply = catalogReply();
	state.sync(agent, false);
	assert.equal(state.panel, null);
	assert.equal(state.receive(disconnectedReply), null);
});

test("closing a panel need not discard a pending apply for the same agent", () => {
	const { state, open, last, sent } = setup();
	open();
	state.stage(secondary.ref);
	state.apply();
	const reply = { ...last(), type: "modelApplyResult", ok: true, current: { ref: secondary.ref, thinking: "low" } };
	state.close();
	state.open();
	assert.equal(sent.length, 2, "do not race the running apply with another catalog request");
	assert.deepEqual(state.receive(reply).current, reply.current);
	assert.equal(last().type, "modelCatalog");
});

test("favorites preserve optional thinking, wait for a server update, and can be removed even when unavailable", () => {
	const { state, open, last } = setup();
	open();
	const defaultPreset = { ref: primary.ref };
	const explicitPreset = { ref: primary.ref, thinking: "high" };
	const invalidLevel = { ref: secondary.ref, thinking: "high" };
	const missing = { ref: "provider-c/missing" };
	state.setFavorites([defaultPreset, explicitPreset, explicitPreset, invalidLevel, missing]);
	assert.equal(state.favorites.length, 4);
	assert.equal(state.stageFavorite(explicitPreset), true);
	assert.deepEqual(state.draft, explicitPreset);
	assert.equal(state.stageFavorite(defaultPreset), true);
	assert.deepEqual(state.draft, defaultPreset);
	assert.match(favoriteUnavailable(invalidLevel, state.catalog), /Thinking level/);
	assert.match(favoriteUnavailable(missing, state.catalog), /Model not available/);
	assert.equal(state.stageFavorite(missing), false);
	assert.equal(state.favorite(missing, false), true);
	assert.deepEqual(last(), { type: "modelFavorite", preset: missing, on: false });
	assert.equal(state.isFavorite(missing), true, "no optimistic mutation");
	state.setFavorites(Array.from({ length: 26 }, (_, i) => ({ ref: `provider/test-${i}` })));
	assert.equal(state.favorites.length, 24);
	assert.equal(state.favorite(defaultPreset, true), false);
	state.setFavorites([explicitPreset]);
	assert.equal(state.favorite(defaultPreset, true), true);
	assert.deepEqual(last(), { type: "modelFavorite", preset: defaultPreset, on: true });
	state.reset();
	assert.equal(state.favorites.length, 0);
	assert.equal(state.cache.size, 0);
});
