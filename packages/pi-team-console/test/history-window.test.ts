import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { latestLabel, liveAction, needsMoreNewer, showLatest, wantsNewer } from "../web/history-window.js";

test("a live message is shown only when it follows the last loaded one", () => {
	assert.equal(liveAction({ hasNewer: false, lastSeq: 10 }, { seq: 11 }), "append");
	assert.equal(liveAction({ hasNewer: false, lastSeq: undefined }, { seq: 1 }), "append", "an empty feed takes the first message");
	assert.equal(liveAction({ hasNewer: false, lastSeq: 10 }, { seq: 13 }), "fetch", "a missed message is fetched, not skipped");
	assert.equal(liveAction({ hasNewer: true, lastSeq: 10 }, { seq: 11 }), "count", "a window in the middle never grows by live messages");
});

test("after a page of newer messages, anything that arrived meanwhile is asked for again", () => {
	assert.equal(needsMoreNewer({ hasNewer: true, lastSeq: 10, latestSeqSeen: 10 }), true);
	assert.equal(needsMoreNewer({ hasNewer: false, lastSeq: 10, latestSeqSeen: 10 }), false, "caught up");
	assert.equal(needsMoreNewer({ hasNewer: false, lastSeq: 10, latestSeqSeen: 12 }), true, "live messages 11 and 12 were not shown");
});

test("the Latest button shows in a window and when well above the bottom, not near it", () => {
	assert.equal(showLatest({ hasNewer: true, distanceFromBottom: 0, clientHeight: 600 }), true);
	assert.equal(showLatest({ hasNewer: false, distanceFromBottom: 50, clientHeight: 600 }), false);
	assert.equal(showLatest({ hasNewer: false, distanceFromBottom: 700, clientHeight: 600 }), true);
	assert.equal(showLatest({ hasNewer: false, distanceFromBottom: 150, clientHeight: 100 }), false, "a tiny feed still needs real distance");
});

test("the label counts what arrived while away", () => {
	assert.equal(latestLabel(0), "↓ Latest");
	assert.equal(latestLabel(3), "↓ 3 new");
	assert.equal(latestLabel(250), "↓ 99+ new");
});

test("newer messages are requested near the bottom of a window, once at a time", () => {
	assert.equal(wantsNewer({ hasNewer: true, loading: false, distanceFromBottom: 100, clientHeight: 600 }), true);
	assert.equal(wantsNewer({ hasNewer: true, loading: true, distanceFromBottom: 100, clientHeight: 600 }), false);
	assert.equal(wantsNewer({ hasNewer: false, loading: false, distanceFromBottom: 0, clientHeight: 600 }), false);
	assert.equal(wantsNewer({ hasNewer: true, loading: false, distanceFromBottom: 5000, clientHeight: 600 }), false, "far from the bottom, wait");
});
