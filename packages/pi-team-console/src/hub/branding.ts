// The console's name, as configured in `server.name`, put into the pages the hub serves.

export const DEFAULT_NAME = "Pi Team";
/** Phones truncate home-screen labels, so the short name is cut to this. */
export const SHORT_NAME_MAX = 12;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);

export function shortName(name: string): string {
	const tidy = name.replace(/\s+/g, " ");
	return tidy.length <= SHORT_NAME_MAX ? tidy : tidy.slice(0, SHORT_NAME_MAX).trim();
}

/** The logo markup: every word plain except the last, which takes the accent colour. */
export function logoHtml(name: string): string {
	const words = name.split(/\s+/).filter(Boolean);
	const last = words.pop() ?? name;
	return `${words.length ? `${escapeHtml(words.join(" "))} ` : ""}<span>${escapeHtml(last)}</span>`;
}

/** Fills the index template in one pass; inserted text must not become another placeholder. */
export function renderIndex(html: string, name: string, mount = "/"): string {
	return html.replace(/\{\{(name|logo|mount)\}\}/g, (_token, field: string) => {
		if (field === "logo") return logoHtml(name);
		return escapeHtml(field === "name" ? name : mount);
	});
}

/** The web app manifest with this console's name. Returns undefined when the template is not valid JSON. */
export function renderManifest(template: string, name: string): string | undefined {
	try {
		const manifest = JSON.parse(template) as Record<string, unknown>;
		return JSON.stringify({ ...manifest, name, short_name: shortName(name) }, null, 2);
	} catch {
		return undefined;
	}
}
