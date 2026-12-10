import { MAX_SUBAGENT_MODELS, reportedModelRef, subagentModelText } from "../subagent-model.ts";

const MAX_RECENT = 256;

function idOf(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 120 ? value : undefined;
}

function remember<T>(map: Map<string, T>, id: string, value: T): void {
	map.delete(id);
	map.set(id, value);
	if (map.size > MAX_RECENT) map.delete(map.keys().next().value!);
}

function toolDetails(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object") return undefined;
	return (value as { details?: Record<string, unknown> }).details;
}

function usedModel(details: Record<string, unknown>): string | undefined {
	// A foreground Agent streams its requested label while starting or queued. Work
	// counters are only populated after it has a real session and a resolved model.
	if (!(typeof details.tokens === "string" && details.tokens.trim()) && !(typeof details.toolUses === "number" && details.toolUses > 0)) return undefined;
	return subagentModelText(details.modelName);
}

/** Correlation is by exact tool call / record / workflow IDs, never by description or event ordering between spawns. */
export class SubagentToolModels {
	private runs = new Map<string, { model?: string; ended?: true }>();
	private agentCalls = new Map<string, string>();
	private workflows = new Map<string, { callId: string; models: string[] }>();
	private sent = new Map<string, string[]>();
	private readonly publish: (callId: string, models: string[]) => void;

	constructor(publish: (callId: string, models: string[]) => void) {
		this.publish = publish;
	}

	startAgent(id: unknown): void {
		const key = idOf(id);
		if (key) remember(this.runs, key, {});
		// A queued Agent tool can already have returned its ID; keep that link.
	}

	endAgent(id: unknown): void {
		const key = idOf(id);
		if (!key) return;
		// Resumes reuse the record ID, so retire this invocation's chip. Keep the
		// last observation for a tool result that arrives just after completion.
		this.agentCalls.delete(key);
		remember(this.runs, key, { ...this.runs.get(key), ended: true });
	}

	startWorkflow(id: unknown, toolCallId: unknown): void {
		const key = idOf(id);
		const callId = idOf(toolCallId);
		if (key && callId) remember(this.workflows, key, { callId, models: [] });
	}

	endWorkflow(id: unknown): void {
		if (typeof id === "string") this.workflows.delete(id);
	}

	observe(id: unknown, model: unknown, workflowId: unknown): string | undefined {
		const key = idOf(id);
		const ref = reportedModelRef(model);
		if (!key || !ref) return undefined;
		remember(this.runs, key, { model: ref });
		const callId = this.agentCalls.get(key);
		if (callId) this.send(callId, [ref]);
		const workflow = typeof workflowId === "string" ? this.workflows.get(workflowId) : undefined;
		if (workflow && !workflow.models.includes(ref) && workflow.models.length < MAX_SUBAGENT_MODELS) {
			workflow.models.push(ref);
			this.send(workflow.callId, [...workflow.models]);
		}
		return ref;
	}

	progress(toolCallId: unknown, result: unknown): void {
		const callId = idOf(toolCallId);
		const details = toolDetails(result);
		if (!callId || details?.status !== "running") return;
		const model = usedModel(details);
		if (model) this.send(callId, [model]);
	}

	result(toolCallId: unknown, result: unknown): void {
		const callId = idOf(toolCallId);
		const details = toolDetails(result);
		const id = idOf(details?.agentId);
		if (!callId || !id || !details) return;
		// A background launch returns its record ID before usage normally arrives;
		// a foreground call returns it at completion, where it upgrades the short label.
		const run = this.runs.get(id);
		if (details.status === "background" && !run?.ended) remember(this.agentCalls, id, callId);
		const model = run?.model ?? (details.status !== "background" ? usedModel(details) : undefined);
		if (model) this.send(callId, [model]);
	}

	clear(): void {
		this.runs.clear();
		this.agentCalls.clear();
		this.workflows.clear();
		this.sent.clear();
	}

	private send(callId: string, models: string[]): void {
		const previous = this.sent.get(callId);
		if (previous?.length === models.length && previous.every((model, i) => model === models[i])) return;
		remember(this.sent, callId, models);
		this.publish(callId, models);
	}
}
