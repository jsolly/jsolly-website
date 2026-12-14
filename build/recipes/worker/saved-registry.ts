// Saved recipes outlive release shells. Each save writes one immutable,
// fully verified bundle into its own cache; one registry write then makes it
// visible, so an interrupted save never shows and never replaces a complete
// one. Installed workers read these names and record shapes across releases:
// never rename them.
//
// The registry also persists which saved bundle each open saved document
// loaded, so a restarted worker cannot splice a newer pack or stylesheet into
// an older offline recipe.
import {
	fieldsOf,
	isArrayOf,
	isInteger,
	isRecordOf,
	isString,
} from "../../../src/components/recipes/guards.ts";

/** The cache holding the saved-recipe registry. */
export const REGISTRY_CACHE = "recipe-saved-registry-v1";
/** The Web Lock serializing registry writes. */
export const REGISTRY_LOCK = "recipe-saved-registry-v1";
/** The registry record's request path. */
export const REGISTRY_PATH = "/recipes/__saved_recipes__";

/** The Web Lock serializing saves of recipe `id`. */
export const saveLock = (id: string): string => `${REGISTRY_LOCK}-${id}`;

/** A fresh cache name for one attempt to save `release`'s recipe `id`. */
export const bundleCache = (release: string, id: string, attempt: string) =>
	`recipe-saved-v1-${release}-${id}-${attempt}`;

/** The cache holding shell `shell`'s deferred saved-library tools. */
export const savedToolsCache = (shell: string): string =>
	`recipe-saved-tools-${shell}`;

/** One saved recipe: its verified bundle and the files it holds. */
export interface SavedEntry {
	readonly id: string;
	readonly release: string;
	readonly cache: string;
	/** When the save completed, in epoch milliseconds. */
	readonly savedAt: number;
	/** The illustration served for every image the saved page requests. */
	readonly image?: string;
	/** Every illustration path the saved page names; absent in early saves. */
	readonly imagePaths?: readonly string[];
	/** Every file in the bundle, manifest first. */
	readonly paths: readonly string[];
}

export interface SavedRegistry {
	/** Recipe id → its saved bundle. */
	readonly recipes: Readonly<Record<string, SavedEntry>>;
	/** Saved document's client id → the bundle it loaded. */
	readonly clients: Readonly<Record<string, SavedEntry>>;
}

export const EMPTY_REGISTRY: SavedRegistry = { recipes: {}, clients: {} };

const isSavedEntry = (value: unknown): value is SavedEntry => {
	const { id, release, cache, savedAt, image, imagePaths, paths } =
		fieldsOf(value);
	return (
		isString(id) &&
		isString(release) &&
		isString(cache) &&
		isInteger(savedAt) &&
		(image === undefined || isString(image)) &&
		(imagePaths === undefined || isArrayOf(imagePaths, isString)) &&
		isArrayOf(paths, isString)
	);
};

export function parseRegistry(value: unknown): SavedRegistry {
	const { recipes, clients } = fieldsOf(value);
	if (!isRecordOf(recipes, isSavedEntry) || !isRecordOf(clients, isSavedEntry))
		throw new TypeError("The saved recipe registry is malformed.");
	return { recipes, clients };
}

const RECIPE_PAGE = /^\/recipes\/(?<id>[^/.]+)(?:\/|\.md)$/u;
const RECIPE_PACK = /^\/recipes\/data\/packs\/(?<id>[^/.]+)\.json$/u;

/** The recipe a canonical page path (`/recipes/<id>/` or `/recipes/<id>.md`) shows. */
export function recipePageId(path: string): string | undefined {
	const { id } = RECIPE_PAGE.exec(path)?.groups ?? {};
	return id;
}

/** The recipe a detail pack path (`/recipes/data/packs/<id>.json`) holds. */
function recipePackId(path: string): string | undefined {
	const { id } = RECIPE_PACK.exec(path)?.groups ?? {};
	return id;
}

const entryOf = (
	entries: Readonly<Record<string, SavedEntry>>,
	key: string | undefined,
): SavedEntry | undefined =>
	key !== undefined && Object.hasOwn(entries, key) ? entries[key] : undefined;

/** The saved entry for recipe `id`, if one is saved. */
export const savedRecipe = (registry: SavedRegistry, id: string | undefined) =>
	entryOf(registry.recipes, id);

/**
 * The saved bundle a request for `key` belongs to. A navigation opens the
 * recipe it names. A subresource belongs to its document's bundle: the one
 * this worker served it (`served`), the one the registry persisted for it,
 * or the recipe its path names.
 */
export function bundleOwner({
	registry,
	key,
	navigation,
	client,
	served,
}: {
	readonly registry: SavedRegistry;
	readonly key: string;
	readonly navigation: boolean;
	readonly client: string;
	readonly served: SavedEntry | undefined;
}): SavedEntry | undefined {
	const id = recipePageId(key);
	if (navigation) return savedRecipe(registry, id);
	return (
		served ??
		entryOf(registry.clients, client) ??
		savedRecipe(registry, id ?? recipePackId(key))
	);
}

/** The registry with `entry` saved, replacing any earlier save of its recipe. */
export const withSavedRecipe = (
	registry: SavedRegistry,
	entry: SavedEntry,
): SavedRegistry => ({
	...registry,
	recipes: { ...registry.recipes, [entry.id]: entry },
});

/** The registry once document `client` loaded `entry`; closed documents (absent from `live`) drop out. */
export const withDocumentOwner = (
	registry: SavedRegistry,
	client: string,
	entry: SavedEntry,
	live: ReadonlySet<string>,
): SavedRegistry => ({
	...registry,
	clients: {
		...Object.fromEntries(
			Object.entries(registry.clients).filter(([id]) => live.has(id)),
		),
		[client]: entry,
	},
});

/**
 * Where a current shell's document finds `key` among saved bundles: bundles
 * of the document's release that hold it, or any bundle whose page names it
 * as an illustration, which then serves its one saved illustration.
 * Returns the bundle cache and the request path to read, in registry order.
 */
export function sharedBundleReads(
	registry: SavedRegistry,
	key: string,
	release: string,
): readonly { readonly cache: string; readonly path: string }[] {
	return Object.values(registry.recipes).flatMap((entry) => {
		const illustration = entry.imagePaths?.includes(key) === true;
		if (
			!illustration &&
			!(entry.release === release && entry.paths.includes(key))
		)
			return [];
		return [
			{ cache: entry.cache, path: illustration ? (entry.image ?? key) : key },
		];
	});
}
