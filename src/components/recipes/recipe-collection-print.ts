// Print all's loading, imported only when it is chosen and importing only
// types, so the library's startup bundle stays within its budget.
import type { RecipeIndexEntry, RecipeType } from "./types.js";

const COLLECTION_NOUNS: Readonly<Record<RecipeType, string>> = {
	meal: "meals",
	smoothie: "smoothies",
};

/** How a collection load reports progress and when it stops. */
export interface CollectionLoadOptions {
	/** Receives each loading message for the reader. */
	readonly onMessage?: (text: string) => void;
	readonly signal?: AbortSignal | undefined;
	/** The most downloads open at once; six unless given. */
	readonly concurrency?: number | undefined;
}

/**
 * Every recipe in `collection`, in the canonical order of `recipes`, whatever
 * the search and filters show. `onMessage` receives the loading progress; an
 * already-aborted `signal` rejects before any message or download.
 */
export async function loadCollection<Loaded>(
	recipes: readonly RecipeIndexEntry[],
	collection: RecipeType,
	load: (id: string) => Promise<Loaded>,
	{ onMessage, signal, concurrency }: CollectionLoadOptions = {},
): Promise<Loaded[]> {
	signal?.throwIfAborted();
	const ids = recipes
		.filter((recipe) => recipe.type === collection)
		.map((recipe) => recipe.id);
	const noun = COLLECTION_NOUNS[collection];
	onMessage?.(`Loading ${ids.length} ${noun} for printing…`);
	return await loadRecipePacks(ids, load, {
		concurrency,
		signal,
		onProgress: (loaded, total) =>
			onMessage?.(`Loading ${noun} for printing: ${loaded} of ${total}…`),
	});
}

/** How a pack load reports progress and when it stops. */
export interface PackLoadOptions {
	/** The most downloads open at once; six unless given. */
	readonly concurrency?: number | undefined;
	/** Follows each completed download until the load fails or aborts. */
	readonly onProgress?: (loaded: number, total: number) => void;
	readonly signal?: AbortSignal | undefined;
}

/**
 * `load(id)` for every one of `ids`, resolving in that order, with at most
 * `concurrency` downloads open. The first failure, or an aborted `signal`,
 * rejects and starts no more. `onProgress(loaded, total)` follows each
 * completed download until then, never after.
 */
export async function loadRecipePacks<Loaded>(
	ids: readonly string[],
	load: (id: string) => Promise<Loaded>,
	{ concurrency = 6, onProgress, signal }: PackLoadOptions = {},
): Promise<Loaded[]> {
	if (!Number.isInteger(concurrency) || concurrency < 1)
		throw new RangeError(
			`Pack concurrency must be a whole number from 1, got ${concurrency}`,
		);
	const results: Loaded[] = [];
	// Every worker draws the next id from this one queue.
	const queue = ids.entries();
	let loaded = 0;
	let failed = false;
	async function worker() {
		for (const [index, id] of queue) {
			if (failed) return;
			signal?.throwIfAborted();
			try {
				// biome-ignore lint/performance/noAwaitInLoops: each worker downloads one pack at a time to bound concurrency.
				results[index] = await load(id);
			} catch (error) {
				failed = true;
				throw error;
			}
			if (failed) return;
			signal?.throwIfAborted();
			loaded += 1;
			onProgress?.(loaded, ids.length);
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(concurrency, ids.length) }, worker),
	);
	return results;
}
