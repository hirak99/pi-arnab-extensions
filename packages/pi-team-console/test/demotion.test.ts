import assert from "node:assert/strict";
import test from "node:test";

import { parseAccess } from "../src/access.ts";
import type { RegistryAgent } from "../src/hub/registry.ts";
import type { HubToBrowser } from "../src/protocol.ts";
import { KEY, PNG, agentOf, agentsMsg, fixture, login, openBridge, openBrowser } from "./helpers.ts";

const USERS = ["arnab", "johnny"];
const DAY = 86_400_000;
const history = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history";
const error = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "error" }> => m.type === "error";
const absent = (m: HubToBrowser): boolean => agentsMsg(m) && !agentOf(m, KEY);
const session = (m: HubToBrowser): boolean => agentsMsg(m) && agentOf(m, KEY)?.ephemeral === true && agentOf(m, KEY)?.connected === true;
const entry = (): RegistryAgent => ({ sessionId: KEY, registryId: "fixture-registration", name: "Team fixture", teams: ["demo"], cwd: "/work/team", status: "active" });

test("archiving switches the whole live conversation to ephemeral access, and registering again restores team access", async () => {
	const access = parseAccess({ users: { arnab: { ephemeral: "chat" } } }, USERS);
	const fx = await fixture(undefined, { agents: [entry()] }, { access });
	let unblockRead = () => {};
	try {
		const ownCookie = (await login(fx)).cookie!;
		const teamCookie = (await login(fx, "johnny")).cookie!;
		const owner = await openBrowser(fx, ownCookie);
		const team = await openBrowser(fx, teamCookie);
		const bridge = await openBridge(fx, KEY, { busy: false, modelPicker: true }, { ephemeral: true, cwd: "/tmp/fixture" });
		await team.waitFor((m) => agentsMsg(m) && agentOf(m, KEY)?.connected === true);
		const image = await fx.hub.store.saveImage(PNG, "image/png", "fixture.png", KEY);
		await fx.hub.store.appendMessage(KEY, { role: "user", text: "Message from the team period" });
		await fx.hub.store.appendMessage(KEY, { role: "image", text: "Fixture image", image });
		bridge.send({ type: "flag", requestId: "card", kind: "highlight", title: "Kept fixture card", to: ["arnab"] });
		await bridge.waitFor((m) => m.type === "flagResult" && m.ok);
		const getImage = (cookie: string) => fetch(`${fx.base}/api/image/${image.id}`, { headers: { cookie } });
		team.send({ type: "open", agentKey: KEY });
		assert.equal((await team.waitFor(history)).messages[0]?.text, "Message from the team period");
		assert.equal((await getImage(teamCookie)).status, 200);
		const pinned = team.next((m) => agentsMsg(m) && agentOf(m, KEY)?.pinned === true);
		team.send({ type: "pin", agentKey: KEY, on: true });
		await pinned;

		// Hold a request across revocation, after the bytes have been read but
		// before the hub makes its last access check.
		const readImage = fx.hub.store.readImage.bind(fx.hub.store);
		const gate = new Promise<void>((resolve) => { unblockRead = resolve; });
		let reading!: () => void;
		const reached = new Promise<void>((resolve) => { reading = resolve; });
		fx.hub.store.readImage = async (id) => {
			const contents = await readImage(id);
			reading();
			await gate;
			return contents;
		};
		const inFlight = getImage(teamCookie);
		await reached;
		fx.hub.store.readImage = readImage;

		const hidden = team.next(absent);
		fx.registry.agents = [{ ...entry(), status: "deleted" }];
		await fx.hub.syncRegistry();
		await hidden;
		unblockRead();
		assert.equal((await inFlight).status, 404);
		const listed = await owner.waitFor(session);
		assert.ok(agentsMsg(listed));
		const row = agentOf(listed, KEY)!;
		assert.deepEqual([row.name, row.registryId, row.cwd, row.teams, row.access], ["fixture", undefined, undefined, [], "chat"]);
		assert.equal(fx.hub.store.knownAgents()[KEY]?.registryId, undefined);
		team.send({ type: "open", agentKey: KEY });
		assert.equal((await team.waitFor(error)).message, "Unknown agent");
		team.send({ type: "modelCatalog", agentKey: KEY, requestId: "revoked" });
		const model = await team.waitFor((m) => m.type === "modelCatalogResult" && m.requestId === "revoked");
		assert.ok(model.type === "modelCatalogResult" && !model.ok && model.error === "Unknown agent");
		assert.equal((await getImage(teamCookie)).status, 404);
		assert.equal((await getImage(ownCookie)).status, 200);

		owner.send({ type: "open", agentKey: KEY });
		const kept = await owner.waitFor(history);
		assert.equal(kept.messages[0]?.text, "Message from the team period");
		assert.equal(kept.messages[1]?.image?.id, image.id);
		assert.ok(kept.marks.some((mark) => mark.title === "Kept fixture card"));
		const teamStart = team.messages.length;
		bridge.send({ type: "message", role: "assistant", text: "Message after leaving" });
		const sent = await owner.waitFor((m) => m.type === "message" && m.message.text === "Message after leaving");
		assert.ok(sent.type === "message");
		const revokedAgain = team.next(error);
		team.send({ type: "send", agentKey: KEY, text: "Must not reach the bridge" });
		assert.deepEqual(await revokedAgain, { type: "error", message: "Unknown agent" });
		assert.ok(!team.messages.slice(teamStart).some((m) => m.type === "message"));
		assert.ok(!bridge.messages.some((m) => m.type === "prompt"));

		const joined = team.next((m) => agentsMsg(m) && agentOf(m, KEY)?.registryId === "new-registration");
		fx.registry.agents.push({ ...entry(), registryId: "new-registration" });
		await fx.hub.syncRegistry();
		await joined;
		const reopened = team.next(history);
		team.send({ type: "open", agentKey: KEY });
		const restored = await reopened;
		assert.ok(history(restored));
		assert.equal(restored.messages[0]?.text, "Message from the team period");
		assert.equal(restored.messages.at(-1)?.text, "Message after leaving");
		assert.equal((await getImage(teamCookie)).status, 200);

		// If the new registration isn't in one snapshot, the previous
		// registration's archive is not evidence that the new one was deleted.
		fx.registry.agents = [{ ...entry(), status: "deleted" }];
		await fx.hub.syncRegistry();
		assert.equal(fx.hub.store.knownAgents()[KEY]?.registryId, "new-registration");
		assert.equal(fx.hub.store.knownAgents()[KEY]?.ephemeral, undefined);
	} finally {
		unblockRead();
		await fx.cleanup();
	}
});

test("archiving a live session does not fall back to team access with ephemeral disabled", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" }, ephemeral: { enabled: false } }, USERS);
	const fx = await fixture(undefined, { agents: [entry()] }, { access });
	try {
		const viewer = await openBrowser(fx, (await login(fx)).cookie!);
		const bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await viewer.waitFor((m) => agentsMsg(m) && agentOf(m, KEY)?.connected === true);
		const pinned = viewer.next((m) => agentsMsg(m) && agentOf(m, KEY)?.pinned === true);
		viewer.send({ type: "pin", agentKey: KEY, on: true });
		await pinned;
		const gone = viewer.next(absent);
		fx.registry.agents = [{ ...entry(), status: "deleted" }];
		await fx.hub.syncRegistry();
		await gone;
		viewer.send({ type: "open", agentKey: KEY });
		assert.equal((await viewer.waitFor(error)).message, "Unknown agent");
		bridge.send({ type: "message", role: "assistant", text: "Must not be recorded" });
		bridge.send({ type: "listUsers", requestId: "disabled" });
		const people = await bridge.waitFor((m) => m.type === "usersResult");
		assert.ok(people.type === "usersResult");
		assert.deepEqual(people.users, []);
		assert.deepEqual((await fx.hub.store.tail(KEY)).messages, []);
	} finally {
		await fx.cleanup();
	}
});

test("a demoted session can reconnect and later expire while its archived registration still exists", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" }, ephemeral: { graceSeconds: 0 } }, USERS);
	const fx = await fixture(undefined, { agents: [entry()] }, { access });
	try {
		const viewer = await openBrowser(fx, (await login(fx)).cookie!);
		let bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await viewer.waitFor((m) => agentsMsg(m) && agentOf(m, KEY)?.connected === true);
		await fx.hub.store.appendMessage(KEY, { role: "assistant", text: "Retained until expiry" });
		fx.registry.agents = [{ ...entry(), status: "deleted" }];
		await fx.hub.syncRegistry();
		await viewer.waitFor(session);
		let gone = viewer.next(absent);
		bridge.close();
		await gone;
		const back = viewer.next(session);
		bridge = await openBridge(fx, KEY, undefined, { ephemeral: true });
		await back;
		assert.equal((await fx.hub.store.tail(KEY)).messages[0]?.text, "Retained until expiry");
		assert.equal(fx.hub.store.knownAgents()[KEY]?.disconnectedAt, undefined);
		gone = viewer.next(absent);
		bridge.close();
		await gone;
		const at = fx.hub.store.knownAgents()[KEY]!.disconnectedAt!;
		assert.deepEqual(await fx.hub.pruneEphemeralAgents(at + DAY), [KEY]);
		assert.equal(fx.hub.store.knownAgents()[KEY], undefined);
		assert.deepEqual((await fx.hub.store.tail(KEY)).messages, []);
	} finally {
		await fx.cleanup();
	}
});
