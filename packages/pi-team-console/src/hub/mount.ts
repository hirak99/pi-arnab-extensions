interface MountedTarget {
	/** Path inside the hub, with a leading slash. */
	path: string;
	redirect?: string;
}

/** Resolve only canonical origin-form targets. Never let URL normalization move a request across the mount boundary. */
export function browserTarget(raw: string | undefined, mountRoot: string): MountedTarget | undefined {
	if (!raw?.startsWith("/") || /[\x00-\x20\x7f\\#]/.test(raw)) return undefined;
	const pathname = raw.split("?", 1)[0]!;
	if (pathname.includes("//") || /%(?:00|2f|5c)/i.test(pathname)) return undefined;
	try {
		decodeURIComponent(pathname); // Malformed escapes are not routable.
		const parsed = new URL(raw, "http://hub");
		if (parsed.pathname !== pathname) return undefined;
		if (mountRoot === "/") return { path: pathname };
		if (pathname === mountRoot.slice(0, -1)) return { path: "/", redirect: `${mountRoot}${parsed.search}` };
		if (pathname.startsWith(mountRoot)) return { path: pathname.slice(mountRoot.length - 1) };
	} catch {
		// An invalid request-target never maps to an internal route.
	}
	return undefined;
}
