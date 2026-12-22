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

/** The release the build records in dist/release.json. */
export async function builtRelease(): Promise<ReleaseId> {
	const { sha } = fieldsOf(
		JSON.parse(await readFile(join(DIST, "release.json"), "utf8")),
	);
	if (!isReleaseId(sha))
		throw new Error(
			`${DIST}/release.json names no release: ${JSON.stringify(sha)}`,
		);
	return sha;
}
