// Notifications: registers the service worker and lets a person turn push notifications on or off for this device.
import { toast } from "./store.js";

const $ = (id) => document.getElementById(id);

const supported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext;

function keyBytes(base64url) {
	const padded = base64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64url.length / 4) * 4, "=");
	return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

const sameBytes = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((v, i) => v === new Uint8Array(b)[i]);

async function post(path, body) {
	const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
}

async function currentSubscription() {
	const reg = await navigator.serviceWorker.ready;
	return { reg, sub: await reg.pushManager.getSubscription() };
}

/** Subscribes this device (permission must already be granted) and tells the hub. Replaces a subscription made with an older hub key. */
async function subscribe() {
	const { reg, sub: existing } = await currentSubscription();
	const { publicKey } = await (await fetch("/api/push/key")).json();
	const wanted = keyBytes(publicKey);
	let sub = existing;
	if (sub && !sameBytes(sub.options.applicationServerKey, wanted.buffer)) {
		await sub.unsubscribe();
		sub = null;
	}
	sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
	await post("/api/push/subscribe", { subscription: sub.toJSON() });
}

/** Shows this person's four notification switches; they follow the person, not the device. */
export async function renderPushPrefs() {
	const box = $("pushprefs");
	if (!supported()) {
		box.hidden = true;
		return;
	}
	try {
		const { prefs } = await (await fetch("/api/push/prefs")).json();
		for (const input of box.querySelectorAll("input[data-cat]")) input.checked = prefs[input.dataset.cat] !== false;
		box.hidden = false;
	} catch {
		box.hidden = true;
	}
}

async function savePref(input) {
	try {
		await post("/api/push/prefs", { [input.dataset.cat]: input.checked });
	} catch (err) {
		input.checked = !input.checked;
		toast(`Could not save: ${err.message}`);
	}
}

export async function renderPushButton() {
	const button = $("pushbtn");
	if (!supported()) {
		button.hidden = true;
		return;
	}
	button.hidden = false;
	if (Notification.permission === "denied") {
		button.textContent = "Notifications blocked in browser settings";
		button.disabled = true;
		return;
	}
	button.disabled = false;
	const { sub } = await currentSubscription().catch(() => ({ sub: null }));
	button.textContent = sub && Notification.permission === "granted" ? "Turn off notifications" : "Turn on notifications";
}

async function toggle() {
	const button = $("pushbtn");
	button.disabled = true;
	try {
		const { sub } = await currentSubscription();
		if (sub && Notification.permission === "granted") {
			await post("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
			await sub.unsubscribe();
			toast("Notifications off on this device");
		} else {
			// The permission prompt must come from a tap, which this is.
			if ((await Notification.requestPermission()) !== "granted") {
				toast("Notifications were not allowed");
			} else {
				await subscribe();
				toast("You will be notified when a review needs you");
			}
		}
	} catch (err) {
		toast(`Notifications failed: ${err.message}`);
	} finally {
		await renderPushButton();
	}
}

/**
 * After sign-in: a device that already has a subscription tells the hub about it again, so a hub that lost it, or a
 * hub key that changed, heals itself. A device without one is never subscribed here: that takes a tap on the button.
 */
export async function syncPush() {
	if (!supported()) return;
	const { sub } = await currentSubscription().catch(() => ({ sub: null }));
	if (sub && Notification.permission === "granted") await subscribe().catch((err) => console.warn("push sync failed", err));
	await renderPushButton();
	await renderPushPrefs();
}

/** Before sign-out: this device stops getting the signed-in person's notifications. */
export async function pushOffForSignOut() {
	if (!supported()) return;
	try {
		const { sub } = await currentSubscription();
		if (!sub) return;
		await post("/api/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
		await sub.unsubscribe();
	} catch {}
}

export function initPush(openAgent) {
	if (!supported()) {
		$("pushbtn").hidden = true;
		$("pushprefs").hidden = true;
		return;
	}
	navigator.serviceWorker.register("/sw.js").catch((err) => console.warn("service worker failed", err));
	navigator.serviceWorker.addEventListener("message", (e) => {
		if (e.data?.type === "open-agent" && typeof e.data.agentKey === "string") openAgent(e.data.agentKey);
	});
	$("pushbtn").addEventListener("click", toggle);
	$("pushprefs").addEventListener("change", (e) => {
		if (e.target.matches("input[data-cat]")) savePref(e.target);
	});
}
