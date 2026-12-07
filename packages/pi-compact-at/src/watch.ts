import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";

export interface WatchOptions {
	/** Edits close together (an editor's save is several events) count as one. */
	debounceMs?: number;
	/** How often to look anyway when the directory cannot be watched (it is missing, or the watch failed). */
	pollMs?: number;
}

/**
 * Calls `onChange` soon after the file at `path` is created, edited, replaced or removed, so a running
 * session can notice a changed default without waiting for something to ask. Watches the directory, not
 * the file: the file is replaced by a rename on every write, which would end a watch on the file itself.
 * Returns a function that stops it. Never keeps the process alive.
 */
export function watchFile(path: string, onChange: () => void, options: WatchOptions = {}): () => void {
	const { debounceMs = 150, pollMs = 30_000 } = options;
	const name = basename(path);
	let closed = false;
	let timer: NodeJS.Timeout | undefined;
	let poll: NodeJS.Timeout | undefined;
	let watcher: FSWatcher | undefined;

	const fire = (): void => {
		timer = undefined;
		if (closed) return;
		try {
			onChange();
		} catch {
			// The callback reports its own problems; a watcher must never throw into the event loop.
		}
	};
	const schedule = (): void => {
		if (closed) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(fire, debounceMs);
		timer.unref();
	};
	const startPolling = (): void => {
		if (closed || poll) return;
		poll = setInterval(fire, pollMs);
		poll.unref();
	};

	try {
		watcher = watch(dirname(path), { persistent: false }, (_event, filename) => {
			// Some platforms give no file name: then any change in the directory counts.
			if (filename === null || filename === undefined || String(filename) === name) schedule();
		});
		watcher.on("error", () => {
			watcher?.close();
			watcher = undefined;
			startPolling();
		});
	} catch {
		startPolling();
	}

	return () => {
		closed = true;
		if (timer) clearTimeout(timer);
		if (poll) clearInterval(poll);
		watcher?.close();
		watcher = undefined;
	};
}
