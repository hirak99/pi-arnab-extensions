import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { TASK_ITEMS_MAX } from "../protocol.ts";
import type { TaskItem, TaskState } from "../protocol.ts";

/**
 * The agent's task list comes from the @tintinweb/pi-tasks plugin, which has no event or API for it but writes
 * each session's tasks to a JSON file, atomically (write, then rename), so a read never sees half a file.
 * Only the default layouts are followed: the session file in the workspace, the one under the agent directory,
 * and the PI_TASKS override. The project-wide and in-memory scopes are not shown.
 */
export interface TaskSummary {
	open: number;
	done: number;
	items: TaskItem[];
}

const MAX_FILE_BYTES = 2_000_000;
const STATES: readonly string[] = ["pending", "in_progress", "completed"];

/** Where this session's task file may be, most likely first. */
export function taskFileCandidates(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	const override = env.PI_TASKS;
	if (override === "off") return [];
	if (override) {
		if (isAbsolute(override)) return [override];
		if (override.startsWith(".")) return [resolve(cwd, override)];
		return [join(home, ".pi", "tasks", `${override}.json`)];
	}
	const key = `--${resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const agentDir = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
	return [join(cwd, ".pi", "tasks", `tasks-${sessionId}.json`), join(agentDir, "tasks", "sessions", key, `tasks-${sessionId}.json`)];
}

const idOrder = (a: string, b: string): number => (Number(a) - Number(b) || a.localeCompare(b));

/** Turns the file's content into the summary; anything unusable gives undefined. */
export function summariseTasks(data: unknown, max: number = TASK_ITEMS_MAX): TaskSummary | undefined {
	const list = (data as { tasks?: unknown } | null)?.tasks;
	if (!Array.isArray(list)) return undefined;
	const tasks = list.filter(
		(t): t is Record<string, unknown> => Boolean(t) && typeof t === "object" && typeof (t as Record<string, unknown>).id === "string" && STATES.includes((t as Record<string, unknown>).status as string),
	);
	const openIds = new Set(tasks.filter((t) => t.status !== "completed").map((t) => t.id as string));
	const rank: Record<string, number> = { in_progress: 0, pending: 1, completed: 2 };
	const sorted = [...tasks].sort((a, b) => rank[a.status as string]! - rank[b.status as string]! || (a.status === "completed" ? idOrder(b.id as string, a.id as string) : idOrder(a.id as string, b.id as string)));
	const clip = (value: unknown, n: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, n) : "");
	const items = sorted.slice(0, max).map((t): TaskItem => {
		const blockedBy = Array.isArray(t.blockedBy) ? t.blockedBy.filter((id): id is string => typeof id === "string" && openIds.has(id)) : [];
		const owner = clip(t.owner, 60);
		return {
			id: t.id as string,
			subject: clip(t.subject, 120) || "(untitled task)",
			state: t.status as TaskState,
			...(t.status !== "completed" && blockedBy.length ? { blockedBy } : {}),
			...(owner ? { owner } : {}),
		};
	});
	return { open: openIds.size, done: tasks.length - openIds.size, items };
}

/** Remembers the last file stamp, so an unchanged file is not read again. */
export class TaskReader {
	private stamp = "";

	/** The summary when the file changed since the last call, `null` when nothing is on disk, undefined when unchanged or unreadable. */
	read(files: string[]): TaskSummary | null | undefined {
		const file = files.find((f) => existsSync(f));
		if (!file) {
			const changed = this.stamp !== "none";
			this.stamp = "none";
			return changed ? null : undefined;
		}
		try {
			const info = statSync(file);
			const stamp = `${file}:${info.mtimeMs}:${info.size}`;
			if (stamp === this.stamp || info.size > MAX_FILE_BYTES) return undefined;
			const summary = summariseTasks(JSON.parse(readFileSync(file, "utf8")));
			if (!summary) return undefined;
			this.stamp = stamp;
			return summary;
		} catch {
			return undefined; // being replaced or unreadable: try again at the next trigger
		}
	}

	forget(): void {
		this.stamp = "";
	}
}
