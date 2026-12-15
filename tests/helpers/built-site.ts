import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { fieldsOf } from "../../src/lib/guards.ts";
import { isReleaseId, type ReleaseId } from "../../src/lib/release-id.ts";

// Readers for the built dist/.

/** The repository checkout these suites run in. */
export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** The repository's built site, as `npm run build` writes it. */
export const DIST = join(ROOT, "dist");

/**
 * Reads the built page at `path` (a directory such as "blog/all-posts" or
 * "/blog/<slug>/", served as its index.html) with `read`, which
 * gets a live DOM document. The window closes once `read` returns, so `read`
 * returns plain values, never nodes or promises.
 */
export async function readBuilt<T>(
	path: string,
	read: (document: Document) => T,
): Promise<T> {
	const dom = new JSDOM(await readFile(join(DIST, path, "index.html"), "utf8"));
	try {
		return read(dom.window.document);
	} finally {
		dom.window.close();
	}
}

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
