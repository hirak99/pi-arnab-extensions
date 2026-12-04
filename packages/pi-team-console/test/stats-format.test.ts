import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { ago, fillPercent, formatValue, primaryMeter, projectedPercent, sourceLevel, until, firstPinned } from "../web/stats-format.js";

const meter = (extra: Record<string, unknown> = {}) => ({ id: "m", label: "M", value: 50, level: "ok", ...extra });
const source = (id: string, meters: unknown[], pinned = true) => ({ id, label: id, pinned, meters, stale: false });

test("a source's level is its worst meter, and its chip shows the primary meter", () => {
	assert.equal(sourceLevel(source("a", [])), "ok");
	assert.equal(sourceLevel(source("a", [meter(), meter({ level: "warn" }), meter({ level: "ok" })])), "warn");
	assert.equal(sourceLevel(source("a", [meter({ level: "crit" }), meter({ level: "warn" })])), "crit");
	const [first, second] = [meter({ id: "1" }), meter({ id: "2", primary: true })];
	assert.equal(primaryMeter(source("a", [first, second])), second);
	assert.equal(primaryMeter(source("a", [first, meter({ id: "3" })])), first);
	assert.equal(primaryMeter(source("a", [])), undefined);
});

test("bars: a percent meter fills out of 100, others need a max, values are clamped", () => {
	assert.equal(fillPercent(meter({ unit: "%", value: 93 })), 93);
	assert.equal(fillPercent(meter({ unit: "%", value: 140 })), 100);
	assert.equal(fillPercent(meter({ unit: "%", value: -4 })), 0);
	assert.equal(fillPercent(meter({ value: 5, max: 20 })), 25);
	assert.equal(fillPercent(meter({ value: 5 })), undefined);
	assert.equal(projectedPercent(meter({ unit: "%", projected: 99.9 })), 99.9);
	assert.equal(projectedPercent(meter({ unit: "%" })), undefined);
	assert.equal(projectedPercent(meter({ projected: 5 })), undefined);
});

test("values print with their unit and at most one decimal", () => {
	assert.equal(formatValue(meter({ unit: "%", value: 93 })), "93%");
	assert.equal(formatValue(meter({ unit: "%", value: 93.46 })), "93.5%");
	assert.equal(formatValue(meter({ unit: "°C", value: 57 })), "57°C");
	assert.equal(formatValue(meter({ unit: "GB", value: 30 })), "30 GB");
	assert.equal(formatValue(meter({ value: 1.4 })), "1.4");
});

test("on a phone the chip kept is the first pinned source in configured order, whatever the levels", () => {
	const calm = source("calm", [meter({ unit: "%", value: 10 })]);
	const crit = source("crit", [meter({ unit: "%", value: 99, level: "crit" })]);
	const unpinned = source("unpinned", [meter({ level: "crit", unit: "%", value: 99 })], false);
	assert.equal(firstPinned([calm, crit]), 0, "a critical source later in the list does not take over");
	assert.equal(firstPinned([crit, calm]), 0);
	assert.equal(firstPinned([unpinned, calm, crit]), 1, "unpinned sources are skipped");
	assert.equal(firstPinned([unpinned]), -1);
	assert.equal(firstPinned([]), -1);
	assert.equal(firstPinned([source("empty", [])]), 0, "a pinned source with no reading yet is still shown");
});

test("relative times", () => {
	const now = Date.parse("2026-12-04T12:00:00Z");
	assert.equal(until("2026-12-04T12:01:00Z", now), "soon");
	assert.equal(until("2026-12-04T12:30:00Z", now), "in 30m");
	assert.equal(until("2026-12-05T01:00:00Z", now), "in 13h");
	assert.equal(until("2026-12-09T14:00:00Z", now), "in 5d 2h");
	assert.equal(until("2026-12-04T11:00:00Z", now), "");
	assert.equal(until("junk", now), "");
	assert.equal(ago("2026-12-04T11:59:30Z", now), "just now");
	assert.equal(ago("2026-12-04T11:55:00Z", now), "5m ago");
	assert.equal(ago("2026-12-04T09:00:00Z", now), "3h ago");
	assert.equal(ago("2026-12-02T09:00:00Z", now), "2d ago");
	assert.equal(ago("junk", now), "");
});
