import { parseModelPreset } from "./model-picker.ts";

export const MAX_SUBAGENT_MODELS = 6;
const MODEL_LABEL_MAX = 120;

export function isSubagentTool(name: unknown): boolean {
	return name === "Agent" || name === "SubagentWorkflow";
}

/** `subagents:usage` supplies the effective provider/model-id, not the spawn argument. */
export function reportedModelRef(value: unknown): string | undefined {
	return parseModelPreset({ ref: value })?.ref;
}

/** The Agent tool's own renderer also reports a short model name, once it starts doing work. */
export function subagentModelText(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 256 || /\p{Cc}/u.test(value)) return undefined;
	return value.trim().replace(/\s+/g, " ").slice(0, MODEL_LABEL_MAX) || undefined;
}
