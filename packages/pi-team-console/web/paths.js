// Resolve against the served module, not the page's query, hash, or index.html URL.
const appBase = new URL("./", import.meta.url);

export function appUrl(path) {
	return new URL(path, appBase);
}

export function websocketUrl() {
	const url = appUrl("ws");
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.href;
}

export function imagePath(id) {
	return appUrl(`api/image/${encodeURIComponent(id)}`).pathname;
}
