// Browser model-picker state. Browsing changes a draft; only Apply sends it to the session.
export const MAX_FAVORITES = 24;

function presetOf(value) {
	if (typeof value?.ref !== "string") return null;
	const slash = value.ref.indexOf("/");
	if (slash <= 0 || slash === value.ref.length - 1) return null;
	return typeof value.thinking === "string" && value.thinking
		? { ref: value.ref, thinking: value.thinking }
		: { ref: value.ref };
}

export function presetKey(preset) {
	return JSON.stringify([preset.ref, preset.thinking ?? null]);
}

const samePreset = (a, b) => a?.ref === b?.ref && a?.thinking === b?.thinking;
const currentOf = (agent) => presetOf({ ref: agent?.model, thinking: agent?.thinking });

export function canPickModel(agent, ready) {
	return Boolean(ready && agent?.connected === true && agent.state !== "offline" && agent.access === "chat" && agent.modelPicker === true);
}

export function catalogOf(models) {
	const byRef = new Map();
	for (const model of Array.isArray(models) ? models : []) {
		const preset = presetOf(model);
		if (!preset || typeof model.provider !== "string" || typeof model.id !== "string" || byRef.has(preset.ref)) continue;
		const levels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels.filter((level) => typeof level === "string" && level) : [];
		byRef.set(preset.ref, {
			ref: preset.ref, provider: model.provider, id: model.id,
			name: typeof model.name === "string" ? model.name : "",
			thinkingLevels: [...new Set(levels)],
		});
	}
	return byRef;
}

export function matchesModel(query, ...parts) {
	const text = parts.join(" ").toLowerCase();
	return query.trim().toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

export function favoriteUnavailable(preset, catalog) {
	if (!catalog) return "Availability not checked yet.";
	const model = catalog.get(preset.ref);
	if (!model) return "Model not available on this agent.";
	if (preset.thinking !== undefined && !model.thinkingLevels.includes(preset.thinking)) return "Thinking level not available for this model.";
	return "";
}

export class ModelPickerState {
	constructor(send) {
		this.send = send;
		this.nextId = 0;
		this.cache = new Map();
		this.favorites = [];
		this.agent = null;
		this.ready = false;
		this.pendingByAgent = new Map();
		this.panel = null;
	}

	get enabled() { return canPickModel(this.agent, this.ready); }
	get current() { return currentOf(this.agent); }
	get busy() { return this.agent?.state === "busy"; }
	get catalog() { return this.panel ? this.cache.get(this.panel.agentKey) : undefined; }
	get pendingApply() { return this.pendingByAgent.get(this.agent?.key); }

	sync(agent, ready) {
		if (this.agent?.key !== agent?.key || !canPickModel(agent, ready)) this.close();
		if (!ready) this.pendingByAgent.clear();
		this.agent = agent;
		this.ready = ready;
	}

	pruneCache(agents) {
		const allowed = new Set(agents.filter((a) => a.access === "chat" && (!a.connected || a.modelPicker === true)).map((a) => a.key));
		for (const key of this.cache.keys()) if (!allowed.has(key)) this.cache.delete(key);
	}

	reset() {
		this.sync(null, false);
		this.cache.clear();
		this.favorites = [];
	}

	open() {
		if (!this.enabled || this.panel) return false;
		this.panel = { agentKey: this.agent.key, draft: null, verified: false, stale: false, request: null, catalogError: false, notice: "" };
		if (!this.pendingApply) this.refresh();
		return true;
	}

	close() { this.panel = null; }

	refresh() {
		const p = this.panel;
		if (!p || !this.enabled || this.pendingApply) return false;
		const requestId = `mp-${++this.nextId}`;
		p.verified = false;
		p.stale = false;
		p.notice = "";
		p.catalogError = !this.send({ type: "modelCatalog", agentKey: p.agentKey, requestId });
		p.request = p.catalogError ? null : { requestId, current: this.current };
		return !p.catalogError;
	}

	get draft() {
		if (!this.panel) return null;
		if (this.panel.draft) return this.panel.draft;
		const current = this.current;
		if (!current || !this.catalog?.has(current.ref)) return null;
		return favoriteUnavailable(current, this.catalog) ? { ref: current.ref } : current;
	}

	stage(ref) {
		if (!this.panel || !this.catalog?.has(ref) || this.pendingApply) return false;
		// Choosing the current model keeps its level; a different model starts with Pi's behavior.
		if (this.draft?.ref !== ref) this.panel.draft = this.current?.ref === ref && !favoriteUnavailable(this.current, this.catalog) ? this.current : { ref };
		this.panel.notice = "";
		return true;
	}

	stageFavorite(preset) {
		if (!this.panel || this.pendingApply || favoriteUnavailable(preset, this.catalog)) return false;
		this.panel.draft = preset;
		this.panel.notice = "";
		return true;
	}

	think(level) {
		const draft = this.draft;
		if (!draft || this.pendingApply) return false;
		const next = level ? { ref: draft.ref, thinking: level } : { ref: draft.ref };
		if (favoriteUnavailable(next, this.catalog)) return false;
		this.panel.draft = next;
		this.panel.notice = "";
		return true;
	}

	get canApply() {
		const draft = this.draft;
		if (!this.enabled || !this.panel?.verified || this.busy || this.pendingApply || !draft || favoriteUnavailable(draft, this.catalog)) return false;
		const current = this.current;
		// Omitting thinking doesn't request a level change. Selecting the same model alone is a no-op.
		return draft.ref !== current?.ref || (draft.thinking !== undefined && draft.thinking !== current?.thinking);
	}

	apply() {
		if (!this.canApply) return false;
		const { agentKey } = this.panel;
		const requestId = `mp-${++this.nextId}`;
		this.panel.notice = "";
		if (!this.send({ type: "modelApply", agentKey, requestId, preset: this.draft })) {
			this.panel.notice = "Not connected. No change was sent.";
			return false;
		}
		this.pendingByAgent.set(agentKey, { requestId });
		return true;
	}

	setFavorites(values) {
		const favorites = new Map();
		for (const value of Array.isArray(values) ? values : []) {
			const preset = presetOf(value);
			if (preset) favorites.set(presetKey(preset), preset);
			if (favorites.size === MAX_FAVORITES) break;
		}
		this.favorites = [...favorites.values()];
	}

	isFavorite(preset) {
		return Boolean(preset && this.favorites.some((f) => samePreset(f, preset)));
	}

	favorite(preset, on) {
		if (!preset || !this.panel || !this.enabled || this.isFavorite(preset) === on) return false;
		if (on && (this.favorites.length >= MAX_FAVORITES || favoriteUnavailable(preset, this.catalog))) return false;
		return this.send({ type: "modelFavorite", preset, on });
	}

	receive(message) {
		const selected = this.enabled && this.agent.key === message.agentKey;
		const p = selected ? this.panel : null;
		if (message.type === "modelCatalogResult") {
			if (!p?.request || p.request.requestId !== message.requestId) return null;
			const priorCurrent = p.request.current;
			p.request = null;
			p.catalogError = message.ok !== true;
			p.verified = message.ok === true;
			p.stale = p.verified && message.stale === true;
			if (p.verified) this.cache.set(p.agentKey, catalogOf(message.models));
			// The server validates every apply against its own catalog, even when a provider refresh failed.
			return { current: p.verified && samePreset(priorCurrent, this.current) ? presetOf(message.current) : null };
		}
		const pending = this.pendingByAgent.get(message.agentKey);
		if (message.type !== "modelApplyResult" || !pending || message.requestId !== pending.requestId) return null;
		this.pendingByAgent.delete(message.agentKey);
		const current = message.ok === true ? presetOf(message.current) : null;
		// Never show raw backend errors. A failed apply can also have changed some settings.
		const notice = current ? "Model settings applied." : "Couldn’t finish applying. Check the current settings and refresh before retrying.";
		if (p) {
			if (current) {
				p.draft = null;
				// Reopening during an in-flight apply did not start a competing catalog refresh.
				if (!p.verified) this.refresh();
			} else p.verified = false;
			p.notice = notice;
		}
		return { current: selected ? current : null, notice, background: !p };
	}
}
