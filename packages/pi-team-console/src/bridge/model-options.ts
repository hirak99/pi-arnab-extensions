import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isThinkingLevel, parseModelPreset, type ModelOption, type ModelPreset } from "../model-picker.ts";

type CatalogContext = Pick<ExtensionContext, "modelRegistry" | "scopedModels">;

export function modelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function currentPreset(model: ExtensionContext["model"], thinking: unknown): ModelPreset | undefined {
	return model && parseModelPreset({ ref: modelRef(model), ...(isThinkingLevel(thinking) ? { thinking } : {}) });
}

export function pickerModels(ctx: CatalogContext) {
	const scoped = ctx.scopedModels ?? [];
	const allowed = scoped.length ? new Set(scoped.map(({ model }) => modelRef(model))) : undefined;
	return ctx.modelRegistry.getAvailable().filter((model) => !allowed || allowed.has(modelRef(model)));
}

export function thinkingLevels(model: NonNullable<ExtensionContext["model"]>): ModelOption["thinkingLevels"] {
	return getSupportedThinkingLevels(model).filter(isThinkingLevel);
}

export function modelOption(model: NonNullable<ExtensionContext["model"]>): ModelOption | undefined {
	const ref = modelRef(model);
	if (!parseModelPreset({ ref })) return;
	return { ref, provider: model.provider, id: model.id, ...(model.name ? { name: model.name.slice(0, 120) } : {}), thinkingLevels: thinkingLevels(model) };
}
