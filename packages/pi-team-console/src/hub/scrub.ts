// Best-effort removal of secrets from text the console shows (tool commands). It catches the common shapes only:
// it is a convenience, not a guarantee, and the setting that turns tool details off is the real control.

const RULES: Array<[RegExp, string]> = [
	// Credentials inside a URL: scheme://user:password@host
	[/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1***@"],
	// Authorization headers and bare bearer tokens
	[/\b(Authorization\s*[:=]\s*)(?:Bearer|Basic|Token)\s+[^\s'"]+/gi, "$1***"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, "$1 ***"],
	// Headers that carry a key
	[/\b(X-[A-Za-z-]*(?:Key|Token|Secret)[A-Za-z-]*\s*:\s*)[^\s'"]+/gi, "$1***"],
	// name=value and name: value for secret-looking names, and --flag value / --flag=value
	[/\b((?:[A-Za-z0-9_]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_]*)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s'";&|]+)/gi, "$1***"],
	[/(--(?:[a-z-]*(?:password|passwd|secret|token|api-key|access-key|key)[a-z-]*)(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s'";&|]+)/gi, "$1***"],
	// Well-known token shapes
	[/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "***"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "***"],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "***"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "***"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "***"],
	[/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***"],
];

export function scrubSecrets(text: string): string {
	let out = text;
	for (const [pattern, replacement] of RULES) out = out.replace(pattern, replacement);
	return out;
}
