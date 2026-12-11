import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { createTerminal, TerminalState, terminalKeyboardInput, validTerminalText } from "../web/terminal.js";

type Packet = { type: string; agentKey: string; requestId: string; on?: boolean; key?: string; text?: string };
const agent = { key: "a", terminal: true };
const other = { key: "b", terminal: true };
const missing = { key: "a" };

function setup() {
	const sent: Packet[] = [];
	const state = new TerminalState((packet: Packet) => (sent.push(packet), true));
	const open = () => {
		state.sync(agent, agent.key);
		state.show();
		return sent.at(-1)!;
	};
	const update = (attach: Packet, extra = {}) => ({ ...attach, type: "terminalState", status: "open", control: "available", ...extra });
	return { state, sent, open, update };
}

test("the selected agent must explicitly advertise terminal on an already-open chat; opening is read-only", () => {
	const { state, sent, open, update } = setup();
	for (const [row, openKey] of [[missing, "a"], [{ ...agent, terminal: "true" }, "a"], [agent, null], [agent, "b"]] as const) {
		state.sync(row, openKey);
		state.show();
		assert.equal(state.eligibleKey, null);
		assert.equal(state.visible, false);
	}
	assert.deepEqual(sent, []);
	const attach = open();
	assert.deepEqual(attach, { type: "terminalOpen", agentKey: "a", requestId: attach.requestId });
	assert.equal(typeof attach.requestId, "string");
	assert.ok(attach.requestId);
	assert.equal(state.key("Enter"), false);
	state.receive(update(attach));
	assert.equal(state.canTake, true);
	assert.equal(state.text("x"), false);
	state.show();
	assert.equal(sent.length, 1, "clicking the active tab does not reattach or take control");
});

test("a controller must explicitly request and receive control; busy or revoked controllers cannot send input", () => {
	const { state, sent, open, update } = setup();
	const attach = open();
	state.receive(update(attach, { control: "busy" }));
	assert.equal(state.take(), false);
	assert.equal(state.key("Enter"), false);
	state.receive(update(attach));
	assert.equal(state.take(), true);
	assert.deepEqual(sent.at(-1), { ...attach, type: "terminalControl", on: true });
	assert.equal(state.take(), false);
	assert.equal(state.text(" "), false);
	state.receive(update(attach, { control: "yours" }));
	for (const key of ["Enter", "Tab"]) {
		assert.equal(state.key(key), true);
		assert.deepEqual(sent.at(-1), { ...attach, type: "terminalKey", key });
	}
	assert.equal(state.text(" é "), true);
	assert.deepEqual(sent.at(-1), { ...attach, type: "terminalText", text: " é " });
	assert.equal(state.key("Ctrl-C"), false);
	assert.equal(state.text("\n"), false);
	state.receive(update(attach, { control: "busy" }));
	assert.equal(state.canInput, false);
	assert.equal(state.key("Enter"), false);
});

test("Release takes effect locally before the hub reply, even if a pending grant arrives late", () => {
	const { state, sent, open, update } = setup();
	const attach = open();
	state.receive(update(attach));
	state.take();
	assert.equal(state.release(), true, "a pending Take can also be canceled");
	assert.deepEqual(sent.at(-1), { ...attach, type: "terminalControl", on: false });
	state.receive(update(attach, { control: "yours" }));
	assert.equal(state.canInput, false);
	assert.equal(state.key("Enter"), false);
	state.receive(update(attach));
	assert.equal(state.take(), true);
	state.receive(update(attach, { control: "yours" }));
	assert.equal(state.canInput, true);
	assert.equal(state.release(), true);
	assert.equal(state.text("x"), false);
	state.receive(update(attach, { control: undefined, error: "server-private details" }));
	assert.equal(state.attachment, null, "a rejected release falls back to detach");
	assert.deepEqual(sent.at(-1), { ...attach, type: "terminalClose" });
	assert.doesNotMatch(state.notice, /server-private/);
});

test("detach leaves an eligible tab visible; leaving the view closes it and never restores control", () => {
	const { state, sent, open, update } = setup();
	const first = open();
	state.receive(update(first));
	state.take();
	state.detach();
	assert.deepEqual(sent.at(-1), { ...first, type: "terminalClose" });
	assert.equal(state.visible, true);
	assert.equal(state.receive(update(first, { control: "yours" })), false);
	assert.equal(state.attach(), true);
	const second = sent.at(-1)!;
	assert.notEqual(second.requestId, first.requestId);
	assert.equal(state.receive({ ...first, type: "terminalScreen", text: "stale" }), false);
	assert.equal(state.receive(update({ ...second, agentKey: "b" })), false);
	assert.equal(state.receive(update(second)), true);
	state.take();
	state.hide();
	assert.deepEqual(sent.at(-1), { ...second, type: "terminalClose" });
	assert.equal(state.visible, false);
	assert.equal(state.receive(update(second, { control: "yours" })), false);
});

test("selection, eligibility loss and reconnect invalidate pending frames and require a fresh explicit attach", () => {
	const { state, sent, open, update } = setup();
	const first = open();
	const sendScreen = (packet: Packet) => state.receive({ ...packet, type: "terminalScreen", text: "old frame" });
	state.sync(other, "b");
	assert.deepEqual(sent.at(-1), { ...first, type: "terminalClose" });
	assert.equal(sendScreen(first), false);
	state.show();
	const second = sent.at(-1)!;
	assert.equal(second.agentKey, "b");
	state.sync({ ...other, terminal: false }, "b");
	assert.deepEqual(sent.at(-1), { ...second, type: "terminalClose" });
	assert.equal(state.eligibleKey, null);
	assert.equal(state.receive(update(second)), false);
	const third = open();
	state.receive(update(third));
	state.take();
	state.receive(update(third, { control: "yours" }));
	state.sync(null, null); // disconnect or authentication loss
	assert.equal(state.canInput, false);
	assert.equal(sendScreen(third), false);
	state.sync(agent, "a");
	assert.equal(state.visible, false);
	assert.equal(state.attachment, null);
	state.show();
	const fourth = sent.at(-1)!;
	assert.notEqual(fourth.requestId, third.requestId);
	assert.equal(state.receive(update(third, { status: "closed" })), false);
	assert.equal(state.receive(update(fourth, { status: "closed" })), true);
	assert.equal(sendScreen(fourth), false);
});

test("focused keyboard normalizes supported keys, leaves Tab navigation native, and does not send shortcuts or IME events", () => {
	for (const [browser, key] of [["ArrowUp", "Up"], ["ArrowDown", "Down"], ["ArrowLeft", "Left"], ["ArrowRight", "Right"],
		["Enter", "Enter"], ["Escape", "Escape"], ["Backspace", "Backspace"]]) {
		assert.deepEqual(terminalKeyboardInput({ key: browser }), { key });
	}
	for (const event of [{ key: "Tab" }, { key: "Tab", shiftKey: true }, { key: "ArrowUp", shiftKey: true }, { key: "a", ctrlKey: true },
		{ key: "a", altKey: true }, { key: "a", metaKey: true }, { key: "あ", isComposing: true }, { key: "a", keyCode: 229 },
		{ key: "a", defaultPrevented: true }, { key: "F1" }, { key: "Delete" }, { key: "Dead" }, { key: "Unidentified" }]) {
		assert.equal(terminalKeyboardInput(event), null);
	}
	assert.deepEqual(terminalKeyboardInput({ key: "A", shiftKey: true }), { text: "A" });
	assert.deepEqual(terminalKeyboardInput({ key: " " }), { text: " " });
	assert.deepEqual(terminalKeyboardInput({ key: "𐐷" }), { text: "𐐷" });
});

test("literal input preserves whitespace and composed Unicode, and enforces UTF-8 bytes and no controls", () => {
	for (const text of [" ", "　", "e\u0301", "a".repeat(256), "é".repeat(128), "𐐷".repeat(64)]) assert.equal(validTerminalText(text), true);
	for (const text of ["", "a".repeat(257), "é".repeat(129), "𐐷".repeat(65), "x\t", "\0", "x\n", "\r", "\x1b", "\x7f", "\x85", "\u2028", "\u2029", "\ud800"]) {
		assert.equal(validTerminalText(text), false);
	}
});

test("terminal DOM displays a screen only as text and clears both the screen and draft on hide", (t) => {
	class Element {
		hidden = false;
		textContent = "";
		value = "";
		listeners = new Map<string, () => void>();
		addEventListener(type: string, action: () => void) { this.listeners.set(type, action); }
		setAttribute() {}
		focus() {}
		contains() { return false; }
		set innerHTML(_value: string) { assert.fail("terminal content must not be interpreted as markup"); }
	}
	const els = new Map<string, Element>();
	function el(id: string) {
		if (!els.has(id)) els.set(id, new Element());
		return els.get(id)!;
	}
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { getElementById: el, body: { classList: { toggle() {} } }, activeElement: null },
	});
	t.after(() => { Reflect.deleteProperty(globalThis, "document"); });
	const sent: Packet[] = [];
	const terminal = createTerminal((packet: Packet) => (sent.push(packet), true));
	terminal.sync(agent, "a");
	terminal.show();
	const attach = sent[0]!;
	const frame = { ...attach, type: "terminalScreen", text: "<b>literal</b>\n  plain text" };
	const screen = el("terminal-screen");
	terminal.receive(frame);
	assert.equal(screen.hidden, true, "an early correlated frame is not visible before open confirmation");
	terminal.receive({ ...attach, type: "terminalState", status: "open", control: "available" });
	assert.equal(screen.hidden, false);
	assert.equal(screen.textContent, frame.text);
	el("terminal-control").listeners.get("click")!();
	terminal.receive({ ...attach, type: "terminalState", status: "open", control: "yours" });
	el("terminal-text").value = "draft";
	terminal.hide();
	terminal.receive(frame);
	assert.equal(el("terminal-panel").hidden, true);
	assert.equal(screen.textContent, "");
	assert.equal(el("terminal-text").value, "");
});
