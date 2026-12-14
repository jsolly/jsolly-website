import { readFile } from "node:fs/promises";
import { z } from "zod";

/**
 * The built home page of `dist` with the release sha its `release.json`
 * records replaced by `sha`: the page a deployment of the next release serves.
 */
export async function nextReleaseIndexHtml(
	dist: string,
	sha: string,
): Promise<string> {
	const originalSha = z
		.object({ sha: z.string() })
		.parse(JSON.parse(await readFile(`${dist}/release.json`, "utf8"))).sha;
	return (await readFile(`${dist}/index.html`, "utf8")).replaceAll(
		originalSha,
		sha,
	);
}
