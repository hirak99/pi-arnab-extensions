import { THINKING_LEVELS } from "pi-discord-remote/extensions/control-commands.ts";

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export interface ModelPreset { ref: string; thinking?: ThinkingLevel }
export interface ModelOption {
	ref: string;
	provider: string;
	id: string;
	name?: string;
	thinkingLevels: ThinkingLevel[];
}

export const MAX_MODEL_FAVORITES = 24;
export const MAX_MODEL_OPTIONS = 4000;

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return THINKING_LEVELS.some((level) => level === value);
}

export function parseModelPreset(value: unknown): ModelPreset | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const { ref, thinking } = value as Record<string, unknown>;
	// Model IDs can include slashes (e.g. provider/vendor/model).
	if (typeof ref !== "string" || ref.length > 256 || !/^[^\s\p{Cc}/]+\/[^\s\p{Cc}]+$/u.test(ref)) return;
	if (thinking !== undefined && !isThinkingLevel(thinking)) return;
	return { ref, ...(thinking !== undefined ? { thinking } : {}) };
}
