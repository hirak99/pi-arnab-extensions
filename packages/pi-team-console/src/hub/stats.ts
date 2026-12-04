import { execFile } from "node:child_process";

import type { StatSourceConfig } from "../config.ts";
import { STAT_LIMITS } from "../protocol.ts";
import type { StatLevel, StatMeter, StatSource } from "../protocol.ts";
import { BUILTINS } from "./stat-builtins.ts";
import type { RawStats } from "./stat-builtins.ts";

const MAX_OUTPUT_BYTES = 64 * 1024;
/** A person pressing refresh cannot make the sources run more often than this. */
export const MANUAL_REFRESH_MIN_MS = 10_000;

const METER_ID = /^[A-Za-z0-9._-]{1,32}$/;

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * Validates what a source printed and turns it into meters. Anything unusable is dropped; a source with no
 * usable meter fails as a whole. At most STAT_LIMITS.meters are kept, so a chatty command cannot grow the panel.
 */
export function cleanStats(raw: unknown): { meters: StatMeter[]; note?: string } {
	const list = (raw as { meters?: unknown } | null)?.meters;
	if (!Array.isArray(list)) throw new Error("output has no meters array");
	const meters: StatMeter[] = [];
	for (const entry of list) {
		if (meters.length >= STAT_LIMITS.meters) break;
		if (!entry || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		const value = finite(e.value);
		if (typeof e.id !== "string" || !METER_ID.test(e.id) || value === undefined || meters.some((m) => m.id === e.id)) continue;
		const label = typeof e.label === "string" ? e.label.replace(/\s+/g, " ").trim().slice(0, STAT_LIMITS.meterLabel) : "";
		const max = finite(e.max);
		const projected = finite(e.projected);
		const warnAt = finite(e.warnAt);
		const critAt = finite(e.critAt);
		const resets = typeof e.resetsAt === "string" ? new Date(e.resetsAt) : undefined;
		const level: StatLevel = critAt !== undefined && value >= critAt ? "crit" : warnAt !== undefined && value >= warnAt ? "warn" : "ok";
		meters.push({
			id: e.id,
			label: label || e.id,
			value: round2(value),
			...(typeof e.unit === "string" && e.unit ? { unit: e.unit.slice(0, 8) } : {}),
			...(max !== undefined && max > 0 ? { max: round2(max) } : {}),
			...(projected !== undefined && projected >= 0 ? { projected: round2(projected) } : {}),
			...(resets && !Number.isNaN(resets.getTime()) ? { resetsAt: resets.toISOString() } : {}),
			level,
			...(e.primary === true ? { primary: true } : {}),
		});
	}
	if (meters.length === 0) throw new Error("output has no usable meter");
	const note = typeof (raw as { note?: unknown }).note === "string" ? (raw as { note: string }).note.replace(/\s+/g, " ").trim().slice(0, 120) : "";
	return { meters, ...(note ? { note } : {}) };
}

export type RunSource = (source: StatSourceConfig) => Promise<RawStats | unknown>;

/** Runs a source: a built-in reader, or the configured program (absolute path, argument list, no shell, own timeout). */
export const runSource: RunSource = (source) => {
	if (source.builtin) return BUILTINS[source.builtin]();
	const [file, ...args] = source.command ?? [];
	return new Promise((resolve, reject) => {
		execFile(
			file as string,
			args,
			{
				timeout: source.timeoutSeconds * 1000,
				maxBuffer: MAX_OUTPUT_BYTES,
				// A minimal environment: the command is trusted, but it is not handed the hub's whole environment.
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", LANG: "C.UTF-8" },
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				if (error) {
					// The details (which can name paths or accounts) go to the log, not to every user's browser.
					console.error(`[pi-team-console] stats source "${source.id}" failed: ${error.message.slice(0, 300)} ${String(stderr).slice(0, 300)}`);
					const killed = (error as { killed?: boolean }).killed;
					const code = (error as { code?: unknown }).code;
					reject(new Error(killed ? `timed out after ${source.timeoutSeconds}s` : typeof code === "number" ? `exited with code ${code}` : "could not run"));
					return;
				}
				try {
					resolve(JSON.parse(stdout));
				} catch {
					reject(new Error("output is not valid JSON"));
				}
			},
		);
	});
};

interface SourceState {
	meters: StatMeter[];
	note?: string;
	updatedAt?: number;
	error?: string;
	timer?: unknown;
	running?: Promise<void> | undefined;
}

export interface StatsRunnerOptions {
	sources: StatSourceConfig[];
	onChange: () => void;
	run?: RunSource;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
}

/**
 * Keeps the latest reading of each configured source. Sources run only while someone is looking (at least one
 * browser connected), each on its own interval; a failure keeps the last good meters and marks them stale.
 */
export class StatsRunner {
	private readonly sources: StatSourceConfig[];
	private readonly states = new Map<string, SourceState>();
	private readonly onChange: () => void;
	private readonly run: RunSource;
	private readonly now: () => number;
	private readonly setTimer: (fn: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private active = false;
	private stopped = false;
	private lastManual = Number.NEGATIVE_INFINITY;
	private lastPublished = "";

	constructor(options: StatsRunnerOptions) {
		this.sources = options.sources;
		this.onChange = options.onChange;
		this.run = options.run ?? runSource;
		this.now = options.now ?? Date.now;
		this.setTimer =
			options.setTimer ??
			((fn, ms) => {
				const handle = setTimeout(fn, ms);
				handle.unref();
				return handle;
			});
		this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
		for (const source of this.sources) this.states.set(source.id, { meters: [] });
	}

	get configured(): boolean {
		return this.sources.length > 0;
	}

	snapshot(): StatSource[] {
		return this.sources.map((source): StatSource => {
			const state = this.states.get(source.id) as SourceState;
			return {
				id: source.id,
				label: source.label,
				pinned: source.pin,
				meters: state.meters,
				...(state.note ? { note: state.note } : {}),
				...(state.updatedAt !== undefined ? { updatedAt: new Date(state.updatedAt).toISOString() } : {}),
				stale: state.error !== undefined,
				...(state.error ? { error: state.error } : {}),
			};
		});
	}

	/** Tells the runner how many browsers are connected; sources run only while that is above zero. */
	setViewers(count: number): void {
		if (this.stopped) return;
		if (count > 0 && !this.active) {
			this.active = true;
			for (const source of this.sources) this.arm(source, true);
		} else if (count === 0 && this.active) {
			this.active = false;
			for (const state of this.states.values()) {
				if (state.timer !== undefined) this.clearTimer(state.timer);
				state.timer = undefined;
			}
		}
	}

	/** A person asked for fresh numbers. Rate limited; returns whether it started anything. */
	refresh(): boolean {
		const now = this.now();
		if (this.stopped || now - this.lastManual < MANUAL_REFRESH_MIN_MS) return false;
		this.lastManual = now;
		for (const source of this.sources) void this.runNow(source);
		return true;
	}

	stop(): void {
		this.stopped = true;
		this.active = false;
		for (const state of this.states.values()) {
			if (state.timer !== undefined) this.clearTimer(state.timer);
			state.timer = undefined;
		}
	}

	/** Schedules the next run; when `catchUp` is set, a reading older than its interval is taken at once. */
	private arm(source: StatSourceConfig, catchUp: boolean): void {
		const state = this.states.get(source.id) as SourceState;
		if (!this.active || state.timer !== undefined) return;
		const every = source.everySeconds * 1000;
		const age = state.updatedAt === undefined ? Number.POSITIVE_INFINITY : this.now() - state.updatedAt;
		if (catchUp && age >= every) {
			void this.runNow(source);
			return;
		}
		const wait = catchUp ? every - age : every;
		state.timer = this.setTimer(() => {
			state.timer = undefined;
			void this.runNow(source);
		}, wait);
	}

	private runNow(source: StatSourceConfig): Promise<void> {
		const state = this.states.get(source.id) as SourceState;
		if (state.running) return state.running;
		state.running = (async () => {
			try {
				const result = cleanStats(await this.run(source));
				state.meters = result.meters;
				if (result.note) state.note = result.note;
				else delete state.note;
				state.updatedAt = this.now();
				delete state.error;
			} catch (error) {
				state.error = (error instanceof Error ? error.message : String(error)).slice(0, 100);
			} finally {
				state.running = undefined;
			}
			this.publish();
			this.arm(source, false);
		})();
		return state.running;
	}

	private publish(): void {
		if (this.stopped) return;
		const text = JSON.stringify(this.snapshot());
		if (text === this.lastPublished) return;
		this.lastPublished = text;
		this.onChange();
	}
}
