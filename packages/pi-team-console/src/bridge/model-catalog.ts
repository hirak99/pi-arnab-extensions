import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type ModelCatalog = Partial<Pick<ExtensionContext["modelRegistry"], "refresh">>;
const REFRESH_TIMEOUT_MS = 8000;

/** Coalesce overlapping web requests per catalog and bound the wait even if a provider ignores cancellation. */
export function createModelCatalogRefresher(makeSignal = () => AbortSignal.timeout(REFRESH_TIMEOUT_MS)) {
	const pending = new WeakMap<ModelCatalog, Promise<boolean>>();
	return (catalog: ModelCatalog): Promise<boolean> => {
		const active = pending.get(catalog);
		if (active) return active;
		const refreshCatalog = catalog.refresh;
		if (typeof refreshCatalog !== "function") return Promise.resolve(false);

		const signal = makeSignal();
		if (signal.aborted) return Promise.resolve(false);
		let onAbort: () => void;
		const timedOut = new Promise<false>((resolve) => {
			onAbort = () => resolve(false);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		const refresh = Promise.resolve().then(async () => {
			if (signal.aborted) return false;
			const result = await refreshCatalog.call(catalog, { force: true, signal });
			return !signal.aborted && !result.aborted && result.errors.size === 0;
		}).catch(() => false); // Provider diagnostics can contain sensitive data; never send them to the browser.
		const operation = Promise.race([refresh, timedOut]).finally(() => {
			signal.removeEventListener("abort", onAbort);
			pending.delete(catalog);
		});
		pending.set(catalog, operation);
		return operation;
	};
}
