/** Maximum accepted image size, enforced by both the bridge and the hub. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
	return signature.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
	return String.fromCharCode(...bytes.slice(start, end));
}

/**
 * Identifies an image strictly by its leading bytes; there is no filename or
 * caller-supplied fallback, so a non-image file cannot be smuggled through.
 * SVG is deliberately unsupported because it can carry script.
 */
export function sniffImage(bytes: Uint8Array): string | undefined {
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
	const head6 = ascii(bytes, 0, 6);
	if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
	if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
	return undefined;
}
