// A draft post ships nothing: no page, no Markdown sibling and no mention of its
// path in any built page, feed, sitemap or search index. agent-discovery.ts
// holds the route manifest to the built pages.
import type { BuiltSite } from "./built-site.ts";
import type { PostFacts } from "./posts.ts";

const TEXT = /\.(?:html|md|xml|json|js|txt|webmanifest)$/u;

export async function draftProblems(
	site: BuiltSite,
	posts: readonly PostFacts[],
): Promise<string[]> {
	const drafts = posts.filter((post) => post.draft).map((post) => post.slug);
	if (drafts.length === 0) return [];
	const paths = drafts.map((slug) => `/blog/${slug}/`);
	const problems: string[] = [];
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
