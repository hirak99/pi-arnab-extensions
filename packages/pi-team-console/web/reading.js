// On phones, fold the top bars away while reading the chat so messages get the space:
// scrolling down hides them (a slim line with the agent's state stays), and scrolling
// up, reaching the top, tapping the slim line or switching agent brings them back. They also
// fold while the message box has focus (the on-screen keyboard leaves little room), and then
// stay folded until it loses focus.
import { on } from "./store.js";

const HIDE_AFTER = 40; // px scrolled down before hiding, so a small wobble does nothing
const SHOW_AFTER = 14; // px scrolled up before showing again
const NEAR_TOP = 24;
// Changing the bars resizes the feed, which can nudge its scroll position; ignore those
// scroll events or the bars would flicker.
const SETTLE_MS = 350;
// Only the person's own scrolling folds the bars. Loading history or following a new
// message scrolls the feed too, and that must not hide them; a fling keeps scrolling for
// a while after the finger lifts.
const INPUT_WINDOW_MS = 1500;

export function initReading() {
	const feed = document.getElementById("feed");
	const chead = document.getElementById("chead");
	const phone = window.matchMedia("(max-width: 780px)");
	let last = feed.scrollTop;
	let down = 0;
	let up = 0;
	let settleUntil = 0;
	let lastInput = -Infinity;
	let typing = false;
	const touched = () => {
		lastInput = performance.now();
	};
	for (const type of ["touchstart", "touchmove", "touchend", "wheel", "pointerdown", "keydown"]) feed.addEventListener(type, touched, { passive: true });

	const set = (folded) => {
		if (document.body.classList.contains("reading") === folded) return;
		document.body.classList.toggle("reading", folded);
		settleUntil = performance.now() + SETTLE_MS;
		down = up = 0;
	};

	feed.addEventListener("scroll", () => {
		const top = feed.scrollTop;
		const delta = top - last;
		last = top;
		const now = performance.now();
		if (!phone.matches || typing || now < settleUntil || now - lastInput > INPUT_WINDOW_MS) return;
		if (top < NEAR_TOP) return set(false);
		if (delta > 0) {
			up = 0;
			down += delta;
			if (down > HIDE_AFTER) set(true);
		} else if (delta < 0) {
			down = 0;
			up -= delta;
			if (up > SHOW_AFTER) set(false);
		}
	}, { passive: true });

	const input = document.getElementById("input");
	input.addEventListener("focus", () => {
		if (!phone.matches) return;
		typing = true;
		set(true);
	});
	input.addEventListener("blur", () => {
		if (!typing) return;
		typing = false;
		set(false);
	});

	chead.addEventListener("click", () => {
		if (document.body.classList.contains("reading")) set(false);
	});
	phone.addEventListener("change", (e) => {
		if (!e.matches) set(false);
	});
	on("select", () => set(false));
}
