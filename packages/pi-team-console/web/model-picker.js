import { modelLabel } from "./model-label.js";
import { favoriteUnavailable, matchesModel, MAX_FAVORITES, ModelPickerState, presetKey } from "./model-picker-state.js";

const $ = (id) => document.getElementById(id);
const NO_LEVELS = [];

function element(tag, className, text) {
	const el = document.createElement(tag);
	if (className) el.className = className;
	if (text) el.textContent = text;
	if (tag === "button") el.type = "button";
	return el;
}

export function createModelPicker(send, onCurrent, toast) {
	const state = new ModelPickerState(send);
	const chip = $("model-chip");
	const readonly = $("model-readonly");
	const panel = $("model-picker");
	const search = $("model-search");
	const closeButton = $("model-close");
	const feedback = $("model-feedback");
	const list = $("model-list");
	const choice = $("model-choice");
	const thinking = $("model-thinking");
	const favorite = $("model-favorite");
	const apply = $("model-apply");
	const refresh = $("model-refresh");
	let renderedList = [];
	let renderedLevels = [];
	let renderedSelection = [];
	let rows = [];
	let tabRow = null;

	function position() {
		if (panel.hidden) return;
		if (!chip.getClientRects().length) return close();
		const rect = chip.getBoundingClientRect();
		const vv = window.visualViewport;
		const x = vv?.offsetLeft ?? 0;
		const y = vv?.offsetTop ?? 0;
		const w = vv?.width ?? document.documentElement.clientWidth;
		const h = vv?.height ?? document.documentElement.clientHeight;
		const margin = 8;
		const gap = 6;
		const width = Math.min(372, Math.max(w - 2 * margin, 0));
		const left = Math.max(x + margin, Math.min(rect.left, x + w - width - margin));
		const below = y + h - rect.bottom - gap - margin;
		const above = rect.top - gap - y - margin;
		const placeAbove = below < Math.min(360, h - 2 * margin) && above > below && above >= 240;
		const fallback = Math.max(above, below) < 240;
		const available = Math.max(0, fallback ? h - 2 * margin : placeAbove ? above : below);
		panel.style.left = `${left}px`;
		panel.style.width = `${width}px`;
		panel.style.maxHeight = `${Math.min(available, 560)}px`;
		panel.style.top = placeAbove ? "auto" : `${fallback ? y + margin : rect.bottom + gap}px`;
		panel.style.bottom = placeAbove ? `${document.documentElement.clientHeight - rect.top + gap}px` : "auto";
	}

	function renderChip(agent) {
		const model = agent?.model;
		const level = agent?.thinking;
		const label = model ? `${modelLabel(model) || model}${level ? ` · ${level}` : ""}` : "Model";
		const title = model ? `${model}${level ? ` · thinking: ${level}` : ""}` : "Choose model";
		$("model-label").textContent = label;
		chip.title = title;
		chip.hidden = !state.enabled;
		chip.setAttribute("aria-expanded", String(Boolean(state.panel)));
		readonly.textContent = label;
		readonly.title = title;
		readonly.hidden = !model || state.enabled;
	}

	function setTabRow(row) {
		if (tabRow) {
			tabRow.button.tabIndex = -1;
			if (tabRow.remove) tabRow.remove.tabIndex = -1;
		}
		tabRow = row;
		if (row) {
			row.button.tabIndex = 0;
			if (row.remove) row.remove.tabIndex = 0;
		}
	}

	function listGroup(label) {
		const group = element("div", "mp-group");
		group.setAttribute("role", "group");
		group.setAttribute("aria-label", label);
		const heading = element("div", "mp-group-label", label);
		heading.setAttribute("aria-hidden", "true");
		group.append(heading);
		return group;
	}

	function addRow(group, model, preset) {
		const key = preset ? `favorite:${presetKey(preset)}` : `model:${model.ref}`;
		const name = model?.name || model?.id || preset.ref;
		const title = element("span", "mp-row-name", name);
		const ref = preset?.ref ?? model.ref;
		const reason = preset ? favoriteUnavailable(preset, state.catalog) : "";
		const button = element("button", "mp-row-button");
		button.tabIndex = -1;
		button.title = ref;
		button.append(title);
		if (preset || (model.name && model.id !== name)) {
			const detail = preset ? `${model ? `${model.provider} · ` : ""}${preset.thinking ?? "Pi behavior"}` : model.id;
			button.append(element("span", "mp-row-detail", detail));
		}
		if (reason) button.append(element("span", "mp-row-detail", reason));
		const currentBadge = element("span", "mp-current", "Current");
		button.append(currentBadge);
		button.addEventListener("click", () => {
			if (preset ? state.stageFavorite(preset) : state.stage(model.ref)) renderPanel();
		});
		const wrapper = element("div", "mp-row");
		wrapper.append(button);
		let remove;
		if (preset) {
			remove = element("button", "mp-icon mp-remove", "×");
			remove.tabIndex = -1;
			remove.title = "Remove favorite";
			remove.setAttribute("aria-label", `Remove favorite ${ref} · ${preset.thinking ?? "Pi behavior"}`);
			remove.addEventListener("click", () => state.favorite(preset, false));
			wrapper.append(remove);
		}
		rows.push({ key, ref, button, remove, currentBadge, presetKey: preset ? presetKey(preset) : null, unavailable: Boolean(reason) });
		group.append(wrapper);
	}

	function renderList() {
		const catalog = state.catalog;
		const query = search.value;
		if (renderedList[0] === catalog && renderedList[1] === state.favorites && renderedList[2] === query) return;
		renderedList = [catalog, state.favorites, query];
		const active = document.activeElement;
		const focused = rows.find((row) => row.button === active || row.remove === active);
		const focusedRemove = focused && focused.remove === active;
		const previousKey = tabRow?.key;
		const position = list.scrollTop;
		const content = document.createDocumentFragment();
		rows = [];
		const favorites = listGroup("Favorites");
		for (const preset of state.favorites) {
			const model = catalog?.get(preset.ref);
			if (matchesModel(query, preset.ref, preset.thinking ?? "Pi behavior", model?.name, model?.id)) addRow(favorites, model, preset);
		}
		if (rows.length) content.append(favorites);
		const groups = new Map();
		for (const model of catalog?.values() ?? []) {
			if (!matchesModel(query, model.ref, model.name, model.provider, model.id)) continue;
			if (!groups.has(model.provider)) groups.set(model.provider, listGroup(model.provider));
			addRow(groups.get(model.provider), model, null);
		}
		for (const group of groups.values()) content.append(group);
		if (!rows.length) {
			const text = query.trim() ? "No matches." : catalog ? "No models available." : "No catalog loaded.";
			content.append(element("p", "mp-empty", text));
		}
		list.replaceChildren(content);
		const replacement = rows.find((row) => row.key === focused?.key);
		setTabRow(replacement ?? rows.find((row) => row.key === previousKey) ?? rows.find((row) => !row.presetKey && row.ref === state.current?.ref) ?? rows[0]);
		if (focused) ((focusedRemove ? replacement?.remove : replacement?.button) ?? tabRow?.button ?? search).focus({ preventScroll: true });
		list.scrollTop = position;
		return true;
	}

	function renderPanel() {
		const p = state.panel;
		panel.hidden = !p;
		chip.setAttribute("aria-expanded", String(Boolean(p)));
		if (!p) {
			if (renderedList.length) {
				renderedList = [];
				renderedLevels = [];
				rows = [];
				tabRow = null;
				list.replaceChildren();
				thinking.replaceChildren();
				search.value = choice.textContent = choice.title = feedback.textContent = "";
			}
			return;
		}
		const rebuilt = renderList();
		const draft = state.draft;
		const draftKey = draft ? presetKey(draft) : null;
		const current = state.current;
		const currentKey = current ? presetKey(current) : null;
		const pending = Boolean(state.pendingApply);
		if (rebuilt || renderedSelection[0] !== draftKey || renderedSelection[1] !== currentKey || renderedSelection[2] !== pending) {
			renderedSelection = [draftKey, currentKey, pending];
			for (const { presetKey: key, ref, currentBadge, button, unavailable } of rows) {
				currentBadge.hidden = key ? key !== currentKey : ref !== current?.ref;
				button.setAttribute("aria-pressed", String(key ? key === draftKey : ref === draft?.ref));
				button.setAttribute("aria-disabled", String(unavailable || pending));
			}
		}
		const model = state.catalog?.get(draft?.ref);
		const levels = model?.thinkingLevels ?? NO_LEVELS;
		const levelUnavailable = Boolean(draft?.thinking && model && !levels.includes(draft.thinking));
		const notices = [];
		if (state.busy) notices.push("Agent busy. You can browse; apply when it’s idle.");
		if (p.request) notices.push(state.catalog ? "Refreshing catalog · showing cached models." : "Loading model catalog…");
		else if (p.catalogError) notices.push(state.catalog ? "Couldn’t refresh the catalog. Showing cached models." : "Couldn’t load the catalog. Try refreshing.");
		else if (p.stale && p.verified) notices.push("Couldn’t fully refresh the catalog. Some models may be out of date.");
		else if (state.catalog && !p.verified && !state.pendingApply) notices.push("Showing cached models. Refresh to apply changes.");
		if (state.pendingApply) notices.push("Applying model settings…");
		if (p.notice) notices.push(p.notice);
		if (draft && !model) notices.push("The staged model is unavailable. Choose another model.");
		else if (levelUnavailable) notices.push("The staged thinking level is unavailable. Choose another level.");
		const saved = state.isFavorite(draft);
		const full = !saved && state.favorites.length >= MAX_FAVORITES;
		const fullNotice = `${MAX_FAVORITES} favorites saved. Remove one to add another.`;
		if (full && draft) notices.push(fullNotice);
		const status = notices.join(" ");
		if (feedback.textContent !== status) feedback.textContent = status;
		choice.textContent = draft ? model?.name || model?.id || draft.ref : "No model selected";
		choice.title = draft?.ref ?? "";
		if (renderedLevels[0] !== levels || renderedLevels[1] !== levelUnavailable) {
			renderedLevels = [levels, levelUnavailable];
			const options = [element("option", "", "Pi behavior")];
			options[0].value = "";
			for (const level of levels) {
				const option = element("option", "", level);
				option.value = level;
				options.push(option);
			}
			if (levelUnavailable) {
				const option = element("option", "", "Unavailable level");
				option.disabled = true;
				options.push(option);
			}
			thinking.replaceChildren(...options);
		}
		if (levelUnavailable) thinking.selectedIndex = thinking.options.length - 1;
		else if (thinking.value !== (draft?.thinking ?? "")) thinking.value = draft?.thinking ?? "";
		thinking.disabled = !model || (!levels.length && !levelUnavailable) || pending;
		favorite.textContent = saved ? "★ Saved" : "☆ Save favorite";
		favorite.setAttribute("aria-label", saved ? "Remove staged preset from favorites" : "Save staged preset as a favorite");
		favorite.title = full ? fullNotice : "";
		favorite.setAttribute("aria-disabled", String(full || !draft || (!saved && (!model || levelUnavailable))));
		apply.setAttribute("aria-disabled", String(!state.canApply));
		refresh.setAttribute("aria-disabled", String(Boolean(state.pendingApply || p.request)));
		position();
	}

	function close(restore = false) {
		state.close();
		renderPanel();
		if (restore && !chip.hidden) chip.focus({ preventScroll: true });
	}

	chip.addEventListener("click", (event) => {
		if (state.panel) return close(true);
		if (!state.open()) return;
		renderPanel();
		list.scrollTop = 0;
		// Avoid immediately summoning a phone keyboard for a tap; keyboard activation goes to search.
		const target = event.detail && window.matchMedia("(pointer: coarse)").matches ? closeButton : search;
		target.focus({ preventScroll: true });
	});
	closeButton.addEventListener("click", () => close(true));
	refresh.addEventListener("click", () => {
		if (state.panel?.request) return;
		state.refresh();
		renderPanel();
	});
	search.addEventListener("input", () => {
		list.scrollTop = 0;
		renderPanel();
	});
	thinking.addEventListener("change", () => {
		state.think(thinking.value);
		renderPanel();
	});
	favorite.addEventListener("click", () => state.favorite(state.draft, !state.isFavorite(state.draft)));
	apply.addEventListener("click", () => {
		state.apply();
		renderPanel();
	});
	list.addEventListener("focusin", (event) => {
		const row = rows.find((r) => event.target === r.button || event.target === r.remove);
		if (row) setTabRow(row);
	});
	list.addEventListener("keydown", (event) => {
		const index = rows.findIndex((r) => event.target === r.button || event.target === r.remove);
		if (index < 0) return;
		const target = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1 }[event.key];
		if (typeof target !== "number") return;
		event.preventDefault();
		rows[Math.max(0, Math.min(target, rows.length - 1))].button.focus();
	});
	function outside(event) {
		if (state.panel && !panel.contains(event.target) && !chip.contains(event.target)) close();
	}
	document.addEventListener("pointerdown", outside);
	document.addEventListener("focusin", outside);
	document.addEventListener("keydown", (event) => {
		if (!state.panel || event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		close(true);
	}, true);
	$("status").addEventListener("scroll", position, { passive: true });
	window.addEventListener("resize", position);
	window.visualViewport?.addEventListener("resize", position);
	window.visualViewport?.addEventListener("scroll", position);
	if (typeof ResizeObserver !== "undefined") new ResizeObserver(position).observe($("agentbar"));

	return {
		sync(agent, ready) {
			const focused = panel.contains(document.activeElement) || document.activeElement === chip;
			const wasOpen = Boolean(state.panel);
			state.sync(agent, ready);
			renderChip(agent);
			renderPanel();
			if (focused && (!state.enabled || (wasOpen && !state.panel))) {
				(chip.hidden ? readonly : chip).focus({ preventScroll: true });
			}
		},
		reset() {
			state.reset();
			renderChip(null);
			renderPanel();
		},
		pruneCache: (agents) => state.pruneCache(agents),
		favorites(values) {
			state.setFavorites(values);
			renderPanel();
		},
		receive(message) {
			const outcome = state.receive(message);
			if (!outcome) return;
			if (outcome.current) onCurrent(message.agentKey, outcome.current);
			if (outcome.notice && outcome.background) toast(outcome.notice);
			renderPanel();
		},
	};
}
