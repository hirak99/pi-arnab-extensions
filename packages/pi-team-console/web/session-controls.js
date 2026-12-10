// Start and close affordances come exclusively from the current socket's agent snapshot.
import { esc } from "./render.js";
import { agentLabel, selectedAgent, send, toast } from "./store.js";

const $ = (id) => document.getElementById(id);

export function createSessionControls(onStarted) {
	const start = $("session-start");
	const toggle = $("session-new");
	const chooser = $("session-chooser");
	const profile = $("session-profile");
	const submit = $("session-submit");
	const close = $("session-close");
	let ready = false;
	let profiles = [];
	let optionMarkup = "";
	let nextId = 0;
	let pending = null;

	function showChooser(open, focus = false) {
		chooser.hidden = !open;
		toggle.setAttribute("aria-expanded", String(open));
		if (focus) (open && !profile.disabled ? profile : toggle).focus({ preventScroll: true });
	}

	function render() {
		start.hidden = profiles.length === 0;
		if (start.hidden) showChooser(false);
		const options = profiles.map(({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`).join("");
		if (options !== optionMarkup) {
			const selected = profile.selectedIndex < 0 ? null : profile.value;
			profile.innerHTML = options;
			optionMarkup = options;
			if (profiles.some(({ id }) => id === selected)) profile.value = selected;
		}
		profile.disabled = submit.disabled = close.disabled = pending !== null;
		submit.textContent = pending?.action === "start" ? "Starting…" : "Start";
		const agent = selectedAgent();
		close.hidden = !ready || agent?.canCloseSession !== true;
		close.textContent = pending?.action === "close" && pending.agentKey === agent?.key ? "Closing…" : "Close session";
	}

	function request(action, target) {
		const requestId = `sc-${++nextId}`;
		if (!send({ type: action === "start" ? "startSession" : "closeSession", requestId, ...target })) {
			toast("Not connected. Try again after reconnecting.");
			return;
		}
		pending = { action, requestId, ...target };
		render();
	}

	toggle.addEventListener("click", () => showChooser(chooser.hidden, true));
	start.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || chooser.hidden || e.defaultPrevented) return;
		e.preventDefault();
		showChooser(false, true);
	});
	chooser.addEventListener("submit", (e) => {
		e.preventDefault();
		if (pending || !profiles.some(({ id }) => id === profile.value)) return;
		request("start", { profileId: profile.value });
	});
	close.addEventListener("click", () => {
		const agent = selectedAgent();
		if (!ready || pending || agent?.canCloseSession !== true) return;
		if (window.confirm(`Close the session for “${agentLabel(agent)}”?`)) request("close", { agentKey: agent.key });
	});

	return {
		setSnapshot(controls) {
			ready = true;
			profiles = controls?.profiles ?? [];
		},
		render,
		receive(message) {
			if (!pending || message.requestId !== pending.requestId || message.action !== pending.action) return;
			const { action } = pending;
			pending = null;
			if (message.ok && action === "start") showChooser(false, chooser.contains(document.activeElement));
			render();
			if (!message.ok) {
				toast(message.error || (action === "start" ? "Could not start the session." : "Could not close the session."));
				return;
			}
			if (action === "start") {
				if (typeof message.agentKey === "string") onStarted(message.agentKey);
				toast("Session started.");
			} else {
				toast("Close requested.");
			}
		},
		reset() {
			ready = false;
			profiles = [];
			pending = null;
			render();
		},
	};
}
