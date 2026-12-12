// The browser terminal shows plain-text Pi screen snapshots, not a shell or terminal emulator.
const KEYS = new Set(["Up", "Down", "Left", "Right", "Enter", "Escape", "Tab", "Backspace"]);
const ARROWS = new Map([["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"]]);
const encoder = new TextEncoder();

export function validTerminalText(text) {
	return typeof text === "string" && text.length > 0 && text.length <= 256 &&
		!/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(text) && encoder.encode(text).length <= 256;
}

export function terminalKeyboardInput(event) {
	if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return null;
	const key = ARROWS.get(event.key) ?? event.key;
	// Both directions of Tab stay native so keyboard users can reach the keypad and text field.
	// Its keypad button sends the remote Tab key instead.
	if (KEYS.has(key)) return event.shiftKey || key === "Tab" ? null : { key };
	return typeof key === "string" && [...key].length === 1 && validTerminalText(key) ? { text: key } : null;
}

// getRandomValues also works on a console served over HTTP, unlike randomUUID.
function newRequestId() {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
}

export class TerminalState {
	eligibleKey = null;
	visible = false;
	attachment = null;
	notice = "";

	constructor(send, requestId = newRequestId) {
		this.send = send;
		this.requestId = requestId;
	}

	sync(agent, openedKey) {
		const key = agent?.terminal === true && agent.key === openedKey ? agent.key : null;
		if (this.eligibleKey === key) return;
		this.hide();
		this.eligibleKey = key;
	}

	show() {
		if (!this.eligibleKey) return;
		if (!this.visible) {
			this.visible = true;
			this.attach();
		}
	}

	attach() {
		if (!this.visible || !this.eligibleKey || this.attachment) return false;
		const session = { agentKey: this.eligibleKey, requestId: this.requestId() };
		this.attachment = { session, status: "opening", control: null, pending: null, wantsControl: false };
		this.notice = "";
		if (this.send({ type: "terminalOpen", ...session })) return true;
		this.attachment = null;
		this.notice = "Not connected. Try attaching again when the console reconnects.";
		return false;
	}

	detach(notice = "Terminal view detached.") {
		const previous = this.attachment;
		this.attachment = null;
		this.notice = notice;
		// Closing the attachment also releases its controller. This is not Close session.
		if (previous) this.send({ type: "terminalClose", ...previous.session });
	}

	hide() {
		this.visible = false;
		this.detach("");
	}

	get canTake() {
		const a = this.attachment;
		return a?.status === "open" && a.control === "available" && !a.pending;
	}

	get canInput() {
		const a = this.attachment;
		return a?.status === "open" && a.control === "yours" && a.wantsControl && !a.pending;
	}

	take() {
		if (!this.canTake) return false;
		const a = this.attachment;
		if (!this.send({ type: "terminalControl", ...a.session, on: true })) return false;
		a.wantsControl = true;
		a.pending = "take";
		this.notice = "";
		return true;
	}

	release() {
		const a = this.attachment;
		if (!a || (!a.wantsControl && a.control !== "yours") || a.pending === "release") return false;
		// Stop forwarding immediately, rather than waiting for the release acknowledgement.
		a.wantsControl = false;
		a.pending = "release";
		this.notice = "";
		if (this.send({ type: "terminalControl", ...a.session, on: false })) return true;
		this.detach("Connection lost. Attach again to view the terminal.");
		return false;
	}

	key(key) {
		return this.canInput && KEYS.has(key) && this.send({ type: "terminalKey", ...this.attachment.session, key });
	}

	text(text) {
		return this.canInput && validTerminalText(text) && this.send({ type: "terminalText", ...this.attachment.session, text });
	}

	receive(message) {
		const a = this.attachment;
		if (!a || message.agentKey !== a.session.agentKey || message.requestId !== a.session.requestId) return false;
		if (message.type === "terminalScreen") return typeof message.text === "string";
		if (message.type !== "terminalState") return false;
		if (message.status === "closed") {
			this.attachment = null;
			this.notice = message.error ? "Terminal view unavailable. Try attaching again." : "Terminal view closed.";
			return true;
		}
		if (message.status !== "open") return false;
		a.status = "open";
		const { control, error } = message;
		this.notice = error ? "Terminal request failed." : "";
		if (a.pending === "release" && error && control !== "available" && control !== "busy") {
			this.detach("Could not release the keyboard. Terminal view detached.");
			return true;
		}
		if (control === "available" || control === "busy") {
			a.control = control;
			a.wantsControl = false;
			a.pending = null;
		} else if (control === "yours") {
			a.control = control;
			// Never enable input for an unsolicited grant or for a grant overtaken by Release.
			if (a.wantsControl) a.pending = null;
			else if (a.pending !== "release") this.release();
		} else if (error && a.pending === "take") {
			a.wantsControl = false;
			a.pending = null;
		}
		return true;
	}
}

export function createTerminal(send) {
	const state = new TerminalState(send);
	const $ = (id) => document.getElementById(id);
	const tab = $("terminal-tab");
	const panel = $("terminal-panel");
	const status = $("terminal-status");
	const attach = $("terminal-attach");
	const detach = $("terminal-detach");
	const control = $("terminal-control");
	const screen = $("terminal-screen");
	const keys = $("terminal-keys");
	const form = $("terminal-form");
	const field = $("terminal-text");
	const feedback = $("terminal-feedback");

	function render() {
		const a = state.attachment;
		const open = a?.status === "open";
		tab.hidden = !state.eligibleKey;
		panel.hidden = !state.visible;
		document.body.classList.toggle("show-terminal", state.visible);
		attach.hidden = !!a;
		detach.hidden = !a;
		control.hidden = !open;
		control.textContent = state.canInput || a?.pending === "take" ? "Release keyboard" : "Take keyboard";
		control.setAttribute("aria-disabled", String(!state.canTake && !state.canInput && a?.pending !== "take"));
		const statusText = !a ? "No terminal view attached." : !open ? "Attaching terminal view…" :
			a.pending === "take" ? "Waiting for keyboard control…" : a.pending === "release" ? "Releasing keyboard…" :
				state.canInput ? "You control the keyboard." : a.control === "busy" ? "Read-only: someone else controls the keyboard." : "Read-only screen snapshot.";
		const label = state.notice && open ? `${state.notice} ${statusText}` : state.notice || statusText;
		if (status.textContent !== label) status.textContent = label;
		screen.hidden = !open;
		keys.hidden = form.hidden = !state.canInput;
		if (!a) screen.textContent = "";
		if (!state.canInput) {
			field.value = "";
			feedback.textContent = "";
		}
	}

	attach.addEventListener("click", () => {
		state.attach();
		render();
		if (state.attachment) detach.focus();
	});
	detach.addEventListener("click", () => {
		state.detach();
		render();
		attach.focus();
	});
	control.addEventListener("click", () => {
		if (state.canInput || state.attachment?.pending === "take") state.release();
		else state.take();
		render();
	});
	keys.addEventListener("click", (event) => {
		const key = event.target.closest("[data-terminal-key]")?.dataset.terminalKey;
		state.key(key);
	});
	screen.addEventListener("keydown", (event) => {
		if (!state.canInput) return;
		const input = terminalKeyboardInput(event);
		if (input && ("key" in input ? state.key(input.key) : state.text(input.text))) {
			event.preventDefault();
			event.stopPropagation();
		}
	});
	field.addEventListener("input", () => { feedback.textContent = ""; });
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (!state.canInput) return;
		if (!validTerminalText(field.value)) {
			feedback.textContent = "Enter 1–256 UTF-8 bytes of text, without line breaks or control characters.";
			return;
		}
		if (state.text(field.value)) {
			field.value = "";
			feedback.textContent = "";
		} else feedback.textContent = "Not connected; text was not sent.";
	});

	return {
		sync(agent, openedKey) { state.sync(agent, openedKey); render(); },
		show() { state.show(); render(); },
		hide() { state.hide(); render(); },
		receive(message) {
			const hadControl = state.canInput;
			const focused = document.activeElement;
			if (!state.receive(message)) return;
			if (message.type === "terminalScreen") {
				// Never interpret a screen as markup. No terminal content enters storage or chat history.
				screen.textContent = message.text;
				return;
			}
			render();
			if (!hadControl && state.canInput && focused === control) screen.focus({ preventScroll: true });
			else if (!state.attachment && panel.contains(focused)) attach.focus();
			else if (hadControl && !state.canInput && (keys.contains(focused) || form.contains(focused))) control.focus();
		},
	};
}
