// Service worker: shows a notification when the hub pushes one, and brings the console forward when it is tapped.
// It caches nothing and intercepts no requests, so it cannot affect how the console loads or talks to the hub.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : "");

self.addEventListener("push", (event) => {
	event.waitUntil(
		(async () => {
			let data = null;
			try {
				data = event.data ? event.data.json() : null;
			} catch {
				data = null;
			}
			// Only the payload this version of the hub sends; anything else is ignored.
			if (!data || data.v !== 1 || typeof data.title !== "string") return;
			// Someone already looking at the console does not need a notification on top of it.
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			if (windows.some((w) => w.visibilityState === "visible")) return;
			await self.registration.showNotification(text(data.title, 80), {
				body: text(data.body, 120),
				tag: text(data.tag, 80) || undefined,
				icon: "/icon-192.png",
				silent: data.silent === true,
				data: { agentKey: text(data.agentKey, 64) },
			});
		})(),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const agentKey = event.notification.data?.agentKey || "";
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const open = windows[0];
			if (open) {
				await open.focus();
				if (agentKey) open.postMessage({ type: "open-agent", agentKey });
				return;
			}
			await self.clients.openWindow(agentKey ? `/?agent=${encodeURIComponent(agentKey)}` : "/");
		})(),
	);
});
