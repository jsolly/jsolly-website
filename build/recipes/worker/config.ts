// What the build tells one recipe worker, and the integrity manifests that
// worker downloads at runtime. The build serializes a `SerializedWorkerConfig`
// into the worker bundle's entry, typed on both sides; the worker revives it
// with `reviveWorkerConfig`.
import {
	fieldsOf,
	isArrayOf,
	isInteger,
	isString,
} from "../../../src/lib/guards.ts";
import type { ReleaseId } from "../../../src/lib/release-id.ts";

/** The SHA-256 digest (lowercase hex) and byte count one downloaded file must match. */
export interface AssetDigest {
	readonly sha256: string;
	readonly size: number;
}

/** A per-recipe or saved-view manifest's path and the digest it must match. */
export interface ManifestDescriptor extends AssetDigest {
	readonly path: string;
}

/** Path → expected digest for every file one snapshot holds. */
export type AssetDigests = ReadonlyMap<string, AssetDigest>;

/** One file of a snapshot, as a serialized config or manifest lists it. */
export type DigestEntry = readonly [path: string, digest: AssetDigest];

interface RecipeWorkerConfig {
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

/** A `RecipeWorkerConfig` as JSON in the worker's entry: its asset digests as `[path, digest]` pairs. */
export interface SerializedWorkerConfig
	extends Omit<RecipeWorkerConfig, "assets"> {
	readonly assets: readonly DigestEntry[];
}

/** The configuration the build serialized for this worker. */
export const reviveWorkerConfig = (
	serialized: SerializedWorkerConfig,
): RecipeWorkerConfig => ({
	...serialized,
	assets: new Map(serialized.assets),
});

const SHA256_HEX = /^[a-f0-9]{64}$/u;

const isAssetDigest = (value: unknown): value is AssetDigest => {
	const { sha256, size } = fieldsOf(value);
	return (
		isString(sha256) && SHA256_HEX.test(sha256) && isInteger(size) && size >= 0
	);
};

const isDigestEntry = (value: unknown): value is readonly [string, unknown] =>
	Array.isArray(value) && value.length === 2 && isString(value[0]);

/** A downloaded `[path, digest][]` list as a map; throws naming `source` for any malformed or repeated entry. */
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

/** One recipe's offline bundle: what a save downloads and verifies. */
interface RecipeManifest {
	/** The illustration a saved recipe shows for every responsive image request. */
	readonly image?: string;
	/** Every illustration path the recipe page names. */
	readonly imagePaths: readonly string[];
	readonly assets: AssetDigests;
}

/** A downloaded `/recipes/data/offline/<id>.json`; throws when it is not a version 1 manifest. */
export function parseRecipeManifest(value: unknown): RecipeManifest {
	const { schemaVersion, image, imagePaths, assets } = fieldsOf(value);
	if (
		schemaVersion !== 1 ||
		!(image === undefined || isString(image)) ||
		!isArrayOf(imagePaths, isString)
	)
		throw new TypeError("Recipe manifest is not a version 1 recipe manifest.");
	const digests = parseDigests(assets, "Recipe manifest");
	return image === undefined
		? { imagePaths, assets: digests }
		: { image, imagePaths, assets: digests };
}

/** The saved-library tools one release verifies for its saved recipes. */
interface SavedViewManifest {
	readonly assets: AssetDigests;
}

/** A downloaded saved-view manifest; throws when it is not a version 1 manifest. */
export function parseSavedViewManifest(value: unknown): SavedViewManifest {
	const { schemaVersion, assets } = fieldsOf(value);
	if (schemaVersion !== 1)
		throw new TypeError("Saved view manifest is not a version 1 manifest.");
	return { assets: parseDigests(assets, "Saved view manifest") };
}
