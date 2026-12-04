import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus } from "node:os";

/** What a stats reader returns: meters in the same loose shape a command prints, cleaned by the runner. */
export interface RawStats {
	meters: Array<Record<string, unknown>>;
	note?: string;
}

export interface BuiltinDeps {
	readFile: (path: string) => Promise<string>;
	exec: (file: string, args: string[]) => Promise<string>;
	sleep: (ms: number) => Promise<void>;
	cores: () => number;
}

export const realDeps: BuiltinDeps = {
	readFile: (path) => readFile(path, "utf8"),
	exec: (file, args) =>
		new Promise((resolve, reject) => {
			execFile(file, args, { timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
		}),
	sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
	cores: () => Math.max(1, cpus().length),
};

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Idle and total jiffies from the aggregate "cpu" line of /proc/stat. */
export function parseProcStat(text: string): { idle: number; total: number } | undefined {
	const line = text.split("\n").find((l) => /^cpu\s/.test(l));
	if (!line) return undefined;
	const fields = line.trim().split(/\s+/).slice(1).map(Number);
	if (fields.length < 5 || fields.some((n) => !Number.isFinite(n))) return undefined;
	// idle + iowait count as idle; guest time is already inside user/nice, so it is not added again.
	return { idle: (fields[3] ?? 0) + (fields[4] ?? 0), total: fields.slice(0, 8).reduce((sum, n) => sum + n, 0) };
}

/** Busy share, in percent, between two /proc/stat readings. */
export function cpuUtilisation(a: { idle: number; total: number }, b: { idle: number; total: number }): number | undefined {
	const total = b.total - a.total;
	if (total <= 0) return undefined;
	return Math.min(100, Math.max(0, (100 * (total - (b.idle - a.idle))) / total));
}

export async function cpuStats(deps: BuiltinDeps = realDeps): Promise<RawStats> {
	const first = parseProcStat(await deps.readFile("/proc/stat"));
	await deps.sleep(500);
	const second = parseProcStat(await deps.readFile("/proc/stat"));
	const util = first && second ? cpuUtilisation(first, second) : undefined;
	if (util === undefined) throw new Error("cannot read /proc/stat");
	const cores = deps.cores();
	const meters: RawStats["meters"] = [{ id: "util", label: "CPU", value: round1(util), unit: "%", max: 100, warnAt: 80, critAt: 95, primary: true }];
	const load = Number.parseFloat((await deps.readFile("/proc/loadavg")).split(/\s+/)[0] ?? "");
	if (Number.isFinite(load)) meters.push({ id: "load", label: "Load 1m", value: round1(load), max: cores, warnAt: 0.8 * cores, critAt: 1.2 * cores });
	return { meters, note: `${cores} cores` };
}

export function parseMeminfo(text: string): { totalKb: number; availableKb: number } | undefined {
	const read = (name: string): number | undefined => {
		const match = text.match(new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m"));
		return match ? Number(match[1]) : undefined;
	};
	const totalKb = read("MemTotal");
	const availableKb = read("MemAvailable");
	return totalKb && availableKb !== undefined ? { totalKb, availableKb } : undefined;
}

export async function memoryStats(deps: BuiltinDeps = realDeps): Promise<RawStats> {
	const info = parseMeminfo(await deps.readFile("/proc/meminfo"));
	if (!info) throw new Error("cannot read /proc/meminfo");
	const usedKb = info.totalKb - info.availableKb;
	const gb = (kb: number): string => (kb / 1024 / 1024).toFixed(0);
	return {
		meters: [{ id: "used", label: "Memory", value: round1((100 * usedKb) / info.totalKb), unit: "%", max: 100, warnAt: 85, critAt: 95, primary: true }],
		note: `${gb(usedKb)} of ${gb(info.totalKb)} GB used`,
	};
}

/** Rows of `nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(text: string): Array<{ name: string; util: number | undefined; temp: number | undefined; memUsed: number | undefined; memTotal: number | undefined }> {
	const number = (value: string | undefined): number | undefined => {
		const n = Number(value);
		return value !== undefined && value.trim() !== "" && Number.isFinite(n) ? n : undefined; // "[N/A]" and "N/A" give undefined
	};
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [name = "GPU", util, temp, memUsed, memTotal] = line.split(",").map((part) => part.trim());
			return { name, util: number(util), temp: number(temp), memUsed: number(memUsed), memTotal: number(memTotal) };
		});
}

export async function gpuStats(deps: BuiltinDeps = realDeps): Promise<RawStats> {
	const out = await deps.exec("nvidia-smi", ["--query-gpu=name,utilization.gpu,temperature.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]);
	const gpus = parseNvidiaSmi(out);
	if (gpus.length === 0) throw new Error("nvidia-smi reported no GPU");
	const meters: RawStats["meters"] = [];
	for (const [index, gpu] of gpus.slice(0, 2).entries()) {
		const tag = gpus.length > 1 ? ` ${index}` : "";
		if (gpu.util !== undefined) meters.push({ id: `gpu${index}-util`, label: `GPU${tag}`, value: gpu.util, unit: "%", max: 100, warnAt: 90, critAt: 98, primary: index === 0 });
		if (gpu.temp !== undefined) meters.push({ id: `gpu${index}-temp`, label: `GPU${tag} temp`, value: gpu.temp, unit: "°C", max: 100, warnAt: 80, critAt: 90 });
		// Unified-memory GPUs report no dedicated memory ("[N/A]"); the Memory source covers those.
		if (gpu.memUsed !== undefined && gpu.memTotal) meters.push({ id: `gpu${index}-mem`, label: `GPU${tag} mem`, value: round1((100 * gpu.memUsed) / gpu.memTotal), unit: "%", max: 100, warnAt: 90, critAt: 98 });
	}
	return { meters: meters.slice(0, 4), note: gpus.map((g) => g.name).join(", ").slice(0, 100) };
}

export const BUILTINS: Record<"cpu" | "memory" | "gpu", (deps?: BuiltinDeps) => Promise<RawStats>> = { cpu: cpuStats, memory: memoryStats, gpu: gpuStats };
