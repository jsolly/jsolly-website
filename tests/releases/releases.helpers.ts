import { readFile } from "node:fs/promises";
import { releaseFile } from "../../monitoring/production-sanity-scenario.ts";

/**
 * The built home page of `dist` with the release sha its `release.json`
 * records replaced by `sha`: the page a deployment of the next release serves.
 */
export async function nextReleaseIndexHtml(
	dist: string,
	sha: string,
): Promise<string> {
	const originalSha = releaseFile.parse(
		JSON.parse(await readFile(`${dist}/release.json`, "utf8")),
	).sha;
	return (await readFile(`${dist}/index.html`, "utf8")).replaceAll(
		originalSha,
		sha,
	);
}
