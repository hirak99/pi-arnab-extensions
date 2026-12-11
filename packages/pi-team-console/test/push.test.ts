import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as webpush from "web-push";

import { MAX_SUBSCRIPTIONS_PER_USER, PushInputError, PushService, parseSubscription } from "../src/hub/push.ts";
import type { PushSender } from "../src/hub/push.ts";
import { fakeSubscription } from "./helpers.ts";

test("a subscription must be a plain https URL on a known push service, with real key material", () => {
	const ok = fakeSubscription();
	assert.deepEqual(parseSubscription(ok), ok);
	for (const endpoint of [
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://web.push.apple.com/QGxyz",
		"https://wns2-par02p.notify.windows.com/w/?token=abc",
	]) assert.equal(parseSubscription({ ...ok, endpoint }).endpoint, endpoint);

	const rejected = (value: unknown, pattern: RegExp) => assert.throws(() => parseSubscription(value), (error: Error) => error instanceof PushInputError && pattern.test(error.message));
	for (const endpoint of [
		"http://updates.push.services.mozilla.com/x", // not https
		"https://169.254.169.254/latest/meta-data", // cloud metadata
		"https://127.0.0.1/x",
		"https://localhost/x",
		"https://evil.example/x",
		"https://push.services.mozilla.com.evil.example/x", // suffix trick
		"https://evilfcm.googleapis.com/x", // not the exact host
		"https://user:pw@updates.push.services.mozilla.com/x",
		"https://updates.push.services.mozilla.com:8443/x",
		"not a url",
	]) rejected({ ...ok, endpoint }, /endpoint/);
	rejected({ ...ok, endpoint: `https://updates.push.services.mozilla.com/${"a".repeat(1100)}` }, /1024/);
	rejected({ ...ok, endpoint: 5 }, /endpoint/);
	rejected(null, /object/);
	rejected({ endpoint: ok.endpoint }, /keys/);
	rejected({ ...ok, keys: { ...ok.keys, p256dh: "AAAA" } }, /p256dh/);
	rejected({ ...ok, keys: { ...ok.keys, p256dh: Buffer.alloc(65, 7).toString("base64url") } }, /p256dh/); // wrong leading byte
	rejected({ ...ok, keys: { ...ok.keys, auth: "short" } }, /auth/);
	rejected({ ...ok, keys: { ...ok.keys, auth: "not base64url!!!!!!!!!!!" } }, /auth/);
});

async function service(sender?: PushSender) {
	const dir = await mkdtemp(join(tmpdir(), "pwu-push-"));
	const file = join(dir, "state", "push.json");
	return { dir, file, svc: await PushService.open(file, sender ? { sender } : {}), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("the key pair is made once and kept, the file is owner-only, and subscriptions survive a restart", async () => {
	const { file, svc, cleanup } = await service();
	try {
		assert.match(svc.publicKey, /^[A-Za-z0-9_-]{80,100}$/);
		assert.equal((await stat(file)).mode & 0o777, 0o600);
		await svc.add("arnab", fakeSubscription("a1"));
		const again = await PushService.open(file);
		assert.equal(again.publicKey, svc.publicKey, "same keys after reopening, so existing subscriptions stay valid");
		assert.equal(again.count("arnab"), 1);
		await writeFile(file, "{ broken");
		const recovered = await PushService.open(file);
		assert.match(recovered.publicKey, /^[A-Za-z0-9_-]+$/, "a damaged file is replaced, not fatal");
	} finally {
		await cleanup();
	}
});

test("moving the browser mount stops delivery to the old worker without resetting preferences", async () => {
	const { file, svc, cleanup } = await service();
	try {
		await svc.add("sample", fakeSubscription("root-worker"));
		await svc.setPrefs("sample", { reviewMuted: false });
		const delivered: string[] = [];
		const sender: PushSender = async (sub) => { delivered.push(sub.endpoint); };
		const nested = await PushService.open(file, { scope: "/tools/agents/", sender });
		assert.equal(nested.count("sample"), 0);
		assert.equal(nested.prefs("sample").reviewMuted, false);
		assert.deepEqual(await nested.notify("sample", "{}", "mailto:sample@example.invalid"), { sent: 0, removed: 0 });
		const current = fakeSubscription("nested-worker");
		await nested.add("sample", current);
		const reopened = await PushService.open(file, { scope: "/tools/agents/", sender });
		assert.equal(reopened.count("sample"), 1);
		await reopened.notify("sample", "{}", "mailto:sample@example.invalid");
		assert.deepEqual(delivered, [current.endpoint]);
		const root = await PushService.open(file, { sender });
		assert.equal(root.count("sample"), 1);
		await root.notify("sample", "{}", "mailto:sample@example.invalid");
		assert.deepEqual(delivered, [current.endpoint, fakeSubscription("root-worker").endpoint]);
	} finally {
		await cleanup();
	}
});

test("add moves a repeated endpoint between users, caps each user at five, and remove only touches your own", async () => {
	const { svc, cleanup } = await service();
	try {
		await svc.add("arnab", fakeSubscription("phone"));
		await svc.add("arnab", fakeSubscription("phone")); // same endpoint again: one entry
		assert.equal(svc.count("arnab"), 1);
		await svc.add("johnny", fakeSubscription("phone")); // the browser now belongs to Johnny
		assert.deepEqual([svc.count("arnab"), svc.count("johnny")], [0, 1]);
		assert.equal(await svc.remove("arnab", fakeSubscription("phone").endpoint), false, "not Arnab's any more");
		assert.equal(svc.count("johnny"), 1);
		for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER + 2; i++) await svc.add("arnab", fakeSubscription(`d${i}`));
		assert.equal(svc.count("arnab"), MAX_SUBSCRIPTIONS_PER_USER);
		assert.equal(await svc.remove("johnny", fakeSubscription("phone").endpoint), true);
		assert.equal(await svc.remove("johnny", 5), false);
		await svc.removeUser("arnab");
		assert.equal(svc.count("arnab"), 0);
	} finally {
		await cleanup();
	}
});

test("a push the service reports gone is deleted; another failure keeps the subscription; the rest still get theirs", async () => {
	const seen: string[] = [];
	const { svc, cleanup } = await service(async (sub) => {
		seen.push(sub.endpoint.split("/").pop() as string);
		const code = { gone: 410, missing: 404, flaky: 503 }[sub.endpoint.split("/").pop() as string];
		if (code) throw Object.assign(new Error(`HTTP ${code}`), { statusCode: code });
	});
	try {
		for (const id of ["gone", "missing", "flaky", "good"]) await svc.add("arnab", fakeSubscription(id));
		const result = await svc.notify("arnab", "{}", "mailto:a@b.example");
		assert.deepEqual(seen, ["gone", "missing", "flaky", "good"], "one bad subscription does not stop the others");
		assert.deepEqual(result, { sent: 1, removed: 2 });
		assert.equal(svc.count("arnab"), 2, "flaky stays, good stays");
		assert.deepEqual(await svc.notify("nobody", "{}", "mailto:a@b.example"), { sent: 0, removed: 0 });
	} finally {
		await cleanup();
	}
});

test("the real sender builds an encrypted, VAPID-signed request for the browser's keys", async () => {
	const { svc, cleanup } = await service();
	try {
		const sub = fakeSubscription("real");
		const vapid = { publicKey: svc.publicKey, privateKey: JSON.parse(await readFile((svc as any).file, "utf8")).vapid.privateKey as string };
		const details = webpush.generateRequestDetails(sub, JSON.stringify({ title: "Review needed" }), {
			vapidDetails: { subject: "mailto:a@b.example", ...vapid },
			TTL: 60,
		});
		assert.equal(details.headers["Content-Encoding"], "aes128gcm");
		assert.match(details.headers.Authorization as string, /^vapid t=/);
		assert.ok(Buffer.isBuffer(details.body) && details.body.length > 0 && !details.body.toString("utf8").includes("Review needed"), "the body is ciphertext");
		assert.equal(details.endpoint, sub.endpoint);
	} finally {
		await cleanup();
	}
});

test("switches default to on, change one at a time, reject bad input whole, persist, and go with a removed user", async () => {
	const { file, svc, cleanup } = await service();
	try {
		assert.deepEqual(svc.prefs("arnab"), { review: true, reviewMuted: true, highlight: true, highlightMuted: true });
		assert.deepEqual(await svc.setPrefs("arnab", { highlight: false }), { review: true, reviewMuted: true, highlight: false, highlightMuted: true });
		assert.deepEqual(await svc.setPrefs("arnab", { reviewMuted: false }), { review: true, reviewMuted: false, highlight: false, highlightMuted: true }, "earlier changes stay");
		await assert.rejects(svc.setPrefs("arnab", { review: false, nope: true }), PushInputError);
		await assert.rejects(svc.setPrefs("arnab", { review: "false" }), PushInputError);
		await assert.rejects(svc.setPrefs("arnab", null), PushInputError);
		assert.equal(svc.prefs("arnab").review, true, "a refused change applied nothing, not even its valid part");
		assert.equal(svc.prefs("johnny").highlight, true);
		const again = await PushService.open(file);
		assert.deepEqual(again.prefs("arnab"), { review: true, reviewMuted: false, highlight: false, highlightMuted: true });
		await again.removeUser("arnab");
		assert.equal(again.prefs("arnab").highlight, true, "back to the defaults");
	} finally {
		await cleanup();
	}
});
