// Old blogthedata.com links still land: every 301 in url-map.json names a
// page this build wrote, exact case, and every fragment id an old page
// offered (fragment-ids.json) is still an id on the page it redirects to.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	JSOLLY_ORIGIN,
	LEGACY_PROJECT,
	parseUrlMap,
} from "../build/blogthedata-redirects.ts";
import { type BuiltSite, fileFor, ROOT } from "./built-site.ts";

const fragmentIds = z.strictObject({
	source_sha: z.string(),
	pages: z.record(z.string(), z.array(z.string()).min(1)),
});

const legacyFile = (name: string) =>
	readFile(join(ROOT, LEGACY_PROJECT, name), "utf8");

export async function legacyLinkProblems(site: BuiltSite): Promise<string[]> {
	const { rows } = parseUrlMap(await legacyFile("url-map.json"));
	const { pages } = fragmentIds.parse(
		JSON.parse(await legacyFile("fragment-ids.json")),
	);
	const redirects = new Map<string, URL>();
	const problems: string[] = [];
	for (const row of rows) {
		if (row.action !== "redirect-301") continue;
		const target = new URL(row.destination);
		redirects.set(row.source, target);
		if (target.origin !== JSOLLY_ORIGIN)
			problems.push(`${row.id} ${row.source} redirects off ${JSOLLY_ORIGIN}`);
		else if (!site.files.has(fileFor(target.pathname)))
			problems.push(
				`${row.id} ${row.source} redirects to ${target.pathname}, which the build did not write`,
			);
	}
	for (const [old, ids] of Object.entries(pages)) {
		const target = redirects.get(old);
		if (target === undefined) {
			problems.push(`${old} has fragment ids but no 301 in url-map.json`);
			continue;
		}
		const page = site.pages.get(fileFor(target.pathname));
		if (page === undefined) continue; // reported above
		for (const id of ids)
			if (!page.ids.has(id))
				problems.push(
					`${old}#${id} lands on ${target.pathname}, which has no id ${id}`,
				);
	}
	return problems;
}
