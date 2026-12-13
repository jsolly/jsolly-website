import { readdir } from "node:fs/promises";
import { sep } from "node:path";

// The pages the axe audit scans. `npm run check:a11y` audits every built HTML
// document (the post-merge and daily `a11y` workflow); `npm run check:a11y:sample`
// audits SAMPLE (PR CI).

const INDEX_HTML = /index\.html$/u;
// Vercel's build output, which is not a page.
const VERCEL_OUTPUT = "_vercel";

/**
 * Every built HTML document under root as a served route: `/blog/` for
 * dist/blog/index.html, `/404.html` for dist/404.html.
 */
export async function builtPages(root: string): Promise<string[]> {
	const files = await readdir(root, { recursive: true });
	return files
		.filter(
			(file) =>
				file.endsWith(".html") && !file.split(sep).includes(VERCEL_OUTPUT),
		)
		.map((file) => `/${file.split(sep).join("/").replace(INDEX_HTML, "")}`);
}
