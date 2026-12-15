import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fieldsOf } from "../../src/lib/guards.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";

// Readers for the built dist/.

/** The repository checkout these suites run in. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The repository's built site, as `npm run build` writes it. */
export const DIST = join(ROOT, "dist");

/** The release the build in `dist` records in its release.json. */
export async function builtRelease(dist = DIST): Promise<ReleaseId> {
	const { sha } = fieldsOf(
		JSON.parse(await readFile(join(dist, "release.json"), "utf8")),
	);
	if (!isReleaseId(sha))
		throw new Error(
			`${dist}/release.json names no release: ${JSON.stringify(sha)}`,
		);
	return sha;
}
