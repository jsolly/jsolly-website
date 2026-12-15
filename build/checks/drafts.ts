// A draft post ships nothing: no page, no Markdown sibling, no route, and no
// mention of its path in any built page, feed, sitemap or search index.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BuiltSite } from "./built-site.ts";
import { ROOT } from "./built-site.ts";
import type { PostFacts } from "./posts.ts";

const ROUTE_MANIFEST = "src/generated/route-manifest.js";
const TEXT = /\.(?:html|md|xml|json|js|txt|webmanifest)$/u;

export async function draftProblems(
	site: BuiltSite,
	posts: readonly PostFacts[],
): Promise<string[]> {
	const drafts = posts.filter((post) => post.draft).map((post) => post.slug);
	if (drafts.length === 0) return [];
	const paths = drafts.map((slug) => `/blog/${slug}/`);
	const problems: string[] = [];
	const manifest = await readFile(join(ROOT, ROUTE_MANIFEST), "utf8");
	for (const path of paths)
		if (manifest.includes(path))
			problems.push(`${ROUTE_MANIFEST} routes draft ${path}`);
	for (const slug of drafts)
		for (const file of [`blog/${slug}/index.html`, `blog/${slug}.md`])
			if (site.files.has(file))
				problems.push(`the build wrote draft file ${file}`);
	const texts = [...site.files].filter((file) => TEXT.test(file));
	await Promise.all(
		texts.map(async (file) => {
			const text = await site.text(file);
			for (const path of paths)
				if (text.includes(path)) problems.push(`${file} names draft ${path}`);
		}),
	);
	return problems;
}
