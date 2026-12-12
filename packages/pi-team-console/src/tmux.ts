import { isAbsolute } from "node:path";

export interface TmuxHint {
	socket: string;
	serverPid: number;
	paneId: string;
}

export function parseTmuxHint(value: unknown): TmuxHint | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { socket, serverPid, paneId } = value as Partial<TmuxHint>;
	if (typeof socket !== "string" || !isAbsolute(socket) || Buffer.byteLength(socket) > 107 || /[\x00-\x1f\x7f]/.test(socket) ||
		typeof serverPid !== "number" || !Number.isSafeInteger(serverPid) || serverPid <= 1 || serverPid > 2 ** 31 - 1 ||
		typeof paneId !== "string" || !/^%[0-9]{1,10}(?![\s\S])/.test(paneId)) return undefined;
	return { socket, serverPid, paneId };
}

/** A hint from a root TUI only. The hub must verify the socket, pane and process. */
export function tmuxHint(env: NodeJS.ProcessEnv): TmuxHint | undefined {
	const value = env.TMUX;
	if (!value || value.length > 160) return undefined;
	const match = /^(.+),([0-9]{1,10}),[0-9]{1,10}(?![\s\S])/.exec(value);
	return match ? parseTmuxHint({ socket: match[1], serverPid: Number(match[2]), paneId: env.TMUX_PANE }) : undefined;
}
