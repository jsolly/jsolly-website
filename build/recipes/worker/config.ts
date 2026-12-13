// What the build tells one recipe worker, and the integrity manifests that
// worker downloads at runtime. The build serializes a `RecipeWorkerConfig` into
// the worker bundle's entry; the worker revives it with `parseWorkerConfig`
// before it handles any event, so a malformed build fails on the first start
// instead of caching unverified bytes.
import {
	fieldsOf,
	isArrayOf,
	isInteger,
	isRecordOf,
	isString,
} from "../../../src/components/recipes/guards.ts";
import { isReleaseId, type ReleaseId } from "../../../src/lib/release-id.ts";
import { isShellCache } from "./snapshots.ts";

/** The SHA-256 digest (lowercase hex) and byte count one downloaded file must match. */
export interface AssetDigest {
	readonly sha256: string;
	readonly size: number;
}

/** A per-recipe or saved-view manifest's path and the digest it must match. */
interface ManifestDescriptor extends AssetDigest {
	readonly path: string;
}

/** Path → expected digest for every file one snapshot holds. */
export type AssetDigests = ReadonlyMap<string, AssetDigest>;

export interface RecipeWorkerConfig {
	/** This release's app-shell cache: the shell prefix and a hash of the worker and everything it caches. */
	readonly cache: string;
	readonly release: ReleaseId;
	/** The app shell, downloaded at installation. */
	readonly assets: AssetDigests;
	/** Recipe id → the integrity manifest an offline save downloads. */
	readonly recipeManifests: Readonly<Record<string, ManifestDescriptor>>;
	/** The deferred saved-library tools an update verifies once recipes are saved. */
	readonly savedView: ManifestDescriptor;
}

const SHA256_HEX = /^[a-f0-9]{64}$/u;

const isAssetDigest = (value: unknown): value is AssetDigest => {
	const { sha256, size } = fieldsOf(value);
	return (
		isString(sha256) && SHA256_HEX.test(sha256) && isInteger(size) && size >= 0
	);
};

const isManifestDescriptor = (value: unknown): value is ManifestDescriptor => {
	const { path } = fieldsOf(value);
	return isString(path) && path.startsWith("/") && isAssetDigest(value);
};

const isDigestEntry = (value: unknown): value is readonly [string, unknown] =>
	Array.isArray(value) && value.length === 2 && isString(value[0]);

/** A `[path, digest][]` list as a map; throws naming `source` for any malformed or repeated entry. */
function parseDigests(value: unknown, source: string): AssetDigests {
	if (!isArrayOf(value, isDigestEntry))
		throw new TypeError(`${source} lists no [path, digest] pairs.`);
	const digests = new Map<string, AssetDigest>();
	for (const [path, digest] of value) {
		if (!path.startsWith("/") || !isAssetDigest(digest) || digests.has(path))
			throw new TypeError(
				`${source} has a malformed digest for ${JSON.stringify(path)}.`,
			);
		digests.set(path, digest);
	}
	return digests;
}

/** The build's configuration for one worker; throws on any value the build cannot have written. */
export function parseWorkerConfig(value: unknown): RecipeWorkerConfig {
	const { cache, release, assets, recipeManifests, savedView } =
		fieldsOf(value);
	if (!isString(cache) || !isShellCache(cache))
		throw new TypeError(
			`Recipe worker config names no shell cache: ${JSON.stringify(cache)}.`,
		);
	if (!isReleaseId(release))
		throw new TypeError(
			`Recipe worker config names no release: ${JSON.stringify(release)}.`,
		);
	if (!isRecordOf(recipeManifests, isManifestDescriptor))
		throw new TypeError(
			"Recipe worker config has a malformed recipe manifest.",
		);
	if (!isManifestDescriptor(savedView))
		throw new TypeError("Recipe worker config has no saved-view manifest.");
	return {
		cache,
		release,
		assets: parseDigests(assets, "Recipe worker config"),
		recipeManifests,
		savedView,
	};
}

/** One recipe's offline bundle: what a save downloads and verifies. */
export interface RecipeManifest {
	readonly id: string;
	readonly release: string;
	/** The illustration a saved recipe shows for every responsive image request. */
	readonly image?: string;
	/** Every illustration path the recipe page names. */
	readonly imagePaths: readonly string[];
	readonly assets: AssetDigests;
}

/** A downloaded `/recipes/data/offline/<id>.json`; throws when it is not a version 1 manifest. */
export function parseRecipeManifest(value: unknown): RecipeManifest {
	const { schemaVersion, id, release, image, imagePaths, assets } =
		fieldsOf(value);
	if (
		schemaVersion !== 1 ||
		!isString(id) ||
		!isString(release) ||
		!(image === undefined || isString(image)) ||
		!isArrayOf(imagePaths, isString)
	)
		throw new TypeError("Recipe manifest is not a version 1 recipe manifest.");
	const digests = parseDigests(assets, "Recipe manifest");
	return image === undefined
		? { id, release, imagePaths, assets: digests }
		: { id, release, image, imagePaths, assets: digests };
}

/** The saved-library tools one release verifies for its saved recipes. */
export interface SavedViewManifest {
	readonly release: string;
	readonly assets: AssetDigests;
}

/** A downloaded saved-view manifest; throws when it is not a version 1 manifest. */
export function parseSavedViewManifest(value: unknown): SavedViewManifest {
	const { schemaVersion, release, assets } = fieldsOf(value);
	if (schemaVersion !== 1 || !isString(release))
		throw new TypeError("Saved view manifest is not a version 1 manifest.");
	return { release, assets: parseDigests(assets, "Saved view manifest") };
}
