// Crawlers find every indexable page: the sitemap lists exactly the built
// pages without a noindex robots meta (plus files such as the resume PDF),
// and each post with its updated time.
import { JSDOM } from "jsdom";
import { type BuiltSite, fileFor, urlFor } from "./built-site.ts";
import type { PostFacts } from "./posts.ts";

const SITEMAP_INDEX = "sitemap-index.xml";
const PAGE = /(?:^|\/)index\.html$/u;

const xml = (text: string) =>
	new JSDOM(text, { contentType: "application/xml" }).window.document;

export async function sitemapProblems(
	site: BuiltSite,
	posts: readonly PostFacts[],
): Promise<string[]> {
	const listed = new Map<string, string | null>();
	const index = xml(await site.text(SITEMAP_INDEX));
	const sitemaps = await Promise.all(
		[...index.querySelectorAll("sitemap > loc")].map(async (loc) =>
			xml(await site.text(fileFor(new URL(loc.textContent ?? "").pathname))),
		),
	);
	for (const sitemap of sitemaps) {
		for (const url of sitemap.querySelectorAll("url"))
			listed.set(
				url.querySelector("loc")?.textContent ?? "",
				url.querySelector("lastmod")?.textContent ?? null,
			);
	}
	const indexable = [...site.pages]
		.filter(
			([file, page]) =>
				PAGE.test(file) &&
				!(page.meta.get("robots") ?? "")
					.toLowerCase()
					.split(",")
					.some((d) => d.trim() === "noindex"),
		)
		.map(([file]) => urlFor(file).href);
	const problems = [
		...indexable
			.filter((url) => !listed.has(url))
			.map((url) => `the sitemap leaves out indexable ${url}`),
		// A listed file that is not a page, such as the resume PDF, only has to exist.
		...[...listed.keys()]
			.filter((url) => {
				const file = fileFor(new URL(url).pathname);
				return site.pages.has(file)
					? !indexable.includes(url)
					: !site.files.has(file);
			})
			.map(
				(url) =>
					`the sitemap lists ${url}, which is not a built indexable page or file`,
			),
	];
	for (const post of posts) {
		if (post.draft) continue;
		const url = urlFor(`blog/${post.slug}/index.html`).href;
		const lastmod = listed.get(url);
		if (lastmod !== post.updated.toISOString())
			problems.push(
				`the sitemap gives ${url} lastmod ${lastmod}; the post was updated ${post.updated.toISOString()}`,
			);
	}
	return problems;
}
