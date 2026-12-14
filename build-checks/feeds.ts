// Feed readers keep the posts they have seen (J8). A post that predates the
// merge (a url-map.json "post" row) keeps its old blogthedata.com URL as its
// RSS guid and Atom id; a post written here uses its own link. The Atom feed
// keeps its old id. Expectations come from url-map.json, not the feed code.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { LEGACY_PROJECT, parseUrlMap } from "../build/blogthedata-redirects.ts";
import type { BuiltSite } from "./built-site.ts";
import { ROOT } from "./built-site.ts";

const LEGACY_SITE = "https://www.blogthedata.com";
const ATOM_FEED_ID = `${LEGACY_SITE}/atom/`;
const RSS = "blog/rss.xml";
const ATOM = "blog/atom.xml";

/** Each listed post's link mapped to the id a reader must see for it. */
async function expectedIds(): Promise<ReadonlyMap<string, string>> {
	const { rows } = parseUrlMap(
		await readFile(join(ROOT, LEGACY_PROJECT, "url-map.json"), "utf8"),
	);
	return new Map(
		rows.flatMap((row) =>
			row.class === "post" && row.action === "redirect-301"
				? [[row.destination, new URL(row.source, LEGACY_SITE).href] as const]
				: [],
		),
	);
}

const xml = (text: string) =>
	new JSDOM(text, { contentType: "application/xml" }).window.document;

export async function feedProblems(site: BuiltSite): Promise<string[]> {
	const legacy = await expectedIds();
	const problems: string[] = [];
	const idFor = (link: string) => legacy.get(link) ?? link;

	const rss = xml(await site.text(RSS));
	const items = [...rss.querySelectorAll("channel > item")];
	if (items.length === 0) problems.push(`${RSS} lists no post`);
	for (const item of items) {
		const link = item.querySelector("link")?.textContent ?? "";
		const guid = item.querySelector("guid");
		const permalink = legacy.has(link) ? "false" : "true";
		if (
			guid?.textContent !== idFor(link) ||
			guid.getAttribute("isPermaLink") !== permalink
		)
			problems.push(
				`${RSS} gives ${link} the guid ${guid?.textContent} (isPermaLink=${guid?.getAttribute("isPermaLink")}); readers know it as ${idFor(link)} (isPermaLink=${permalink})`,
			);
	}

	const atom = xml(await site.text(ATOM));
	const feedId = atom.querySelector("feed > id")?.textContent;
	if (feedId !== ATOM_FEED_ID)
		problems.push(
			`${ATOM} has the feed id ${feedId}; readers know it as ${ATOM_FEED_ID}`,
		);
	const entries = [...atom.querySelectorAll("feed > entry")];
	if (entries.length === 0) problems.push(`${ATOM} lists no post`);
	for (const entry of entries) {
		const link =
			entry.querySelector('link[rel="alternate"]')?.getAttribute("href") ?? "";
		const id = entry.querySelector("id")?.textContent;
		if (id !== idFor(link))
			problems.push(
				`${ATOM} gives ${link} the id ${id}; readers know it as ${idFor(link)}`,
			);
	}
	return problems;
}
