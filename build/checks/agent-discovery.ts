// What AI agents rely on to find and read the site:
// - every page carries the Context7 verification meta tag and opens its body
//   with the hidden Context7 search note;
// - the route list the middleware ships names exactly the pages the build
//   wrote;
// - every page has Markdown: a portfolio page from the middleware, any other
//   page from its static .md sibling, which ends with the Search section;
// - llms.txt repeats the site's own descriptions and the Search section, and
//   every page and Markdown file it names exists.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { markdownForPath } from "../../src/content/agent-pages.ts";
import {
	BLOG_DESCRIPTION,
	CONTEXT7_SITE_KEY,
	JOB_TITLE,
	RECIPES_DESCRIPTION,
	ROLE,
	SITE_SEARCH_MARKDOWN,
	SITE_SEARCH_NOTE,
} from "../../src/content/constants.ts";
import { JSOLLY_ORIGIN } from "../blogthedata-redirects.ts";
import { type BuiltSite, fileFor, ROOT, urlFor } from "./built-site.ts";

const ROUTE_MANIFEST = "src/generated/route-manifest.js";
// Astro renders these through the shared shell, but they are not routes.
const ERROR_PAGES = ["404.html", "500.html"] as const;
const LLMS_TXT = "llms.txt";
const MANIFEST_EXPORT =
	/^export const (?<name>routes|markdownRoutes) = (?<json>.*?);$/gmsu;
const ABSOLUTE_URL = /https:\/\/www\.jsolly\.com\/[^\s)>\]`"]*/gu;
// `/about.md`-style paths in code spans; `/blog/slug.md` and
// `/recipes/<recipe-id>.md` are patterns, not files.
const MARKDOWN_PATH = /`(?<path>\/[^`\s]*\.md)`/gu;
const PATTERN_PATH = /\/slug\.md$|</u;
const INDEX_HTML = /index\.html$/u;

const manifestSchema = z.object({
	routes: z.array(z.string()),
	markdownRoutes: z.array(z.tuple([z.string(), z.string()])),
});
type RouteManifest = z.infer<typeof manifestSchema>;

/** The route list astro build wrote for the middleware. */
async function readRouteManifest(): Promise<RouteManifest> {
	const source = await readFile(join(ROOT, ROUTE_MANIFEST), "utf8");
	const exports = Object.fromEntries(
		[...source.matchAll(MANIFEST_EXPORT)].map((match) => {
			const { name = "", json = "" } = match.groups ?? {};
			return [name, JSON.parse(json)];
		}),
	);
	return manifestSchema.parse(exports);
}

/** A route's page key: `/about/` is `/about`, and `/` stays `/`. */
const pageKey = (route: string) => (route === "/" ? "/" : route.slice(0, -1));

/** The portfolio Markdown the middleware answers for `/about.md` or `/index.md`. */
function middlewareMarkdown(pathname: string): boolean {
	if (!pathname.endsWith(".md")) return false;
	const key = pathname === "/index.md" ? "/" : pathname.slice(0, -".md".length);
	return markdownForPath(key, JSOLLY_ORIGIN) !== null;
}

function routeProblems(site: BuiltSite, { routes }: RouteManifest): string[] {
	const listed = new Set(routes);
	const built = new Set(
		[...site.pages.keys()]
			.filter((file) => INDEX_HTML.test(file))
			.map((file) => urlFor(file).pathname),
	);
	return [
		...[...listed]
			.filter((route) => !built.has(route))
			.map(
				(route) =>
					`${ROUTE_MANIFEST} lists ${route}, which the build never wrote`,
			),
		...[...built]
			.filter((page) => !listed.has(page))
			.map((page) => `${ROUTE_MANIFEST} is missing the built page ${page}`),
	];
}

function context7Problems(
	site: BuiltSite,
	{ routes }: RouteManifest,
): string[] {
	const problems: string[] = [];
	for (const file of [...routes.map(fileFor), ...ERROR_PAGES]) {
		const page = site.pages.get(file);
		if (page === undefined) {
			problems.push(`${file} was not built`);
			continue;
		}
		if (page.meta.get("context7-site-verification") !== CONTEXT7_SITE_KEY)
			problems.push(`${file}: no Context7 site verification meta tag`);
		const { opening } = page;
		if (
			opening === null ||
			!opening.attributes.has("data-context7-ask") ||
			!opening.text.includes(SITE_SEARCH_NOTE)
		)
			problems.push(
				`${file}: the body does not open with the Context7 search note`,
			);
	}
	return problems;
}

async function markdownProblems(
	site: BuiltSite,
	{ routes, markdownRoutes }: RouteManifest,
): Promise<string[]> {
	const siblings = new Map(markdownRoutes);
	const problems: string[] = [];
	for (const key of siblings.keys())
		if (!routes.some((route) => pageKey(route) === key))
			problems.push(
				`${ROUTE_MANIFEST} gives Markdown for ${key}, which is no route`,
			);
	await Promise.all(
		routes.map(async (route) => {
			const key = pageKey(route);
			const sibling = siblings.get(key);
			if (sibling === undefined) {
				if (markdownForPath(key, JSOLLY_ORIGIN) === null)
					problems.push(`${route} has no Markdown`);
				return;
			}
			const expected = key === "/" ? "/index.md" : `${key}.md`;
			if (sibling !== expected)
				problems.push(
					`${route}: Markdown sibling ${sibling}, expected ${expected}`,
				);
			const file = sibling.slice(1);
			if (!site.files.has(file)) {
				problems.push(`${route}: Markdown sibling ${file} was not built`);
				return;
			}
			if (!(await site.text(file)).endsWith(SITE_SEARCH_MARKDOWN))
				problems.push(`${file} does not end with the Search section`);
		}),
	);
	return problems;
}

async function llmsProblems(site: BuiltSite): Promise<string[]> {
	if (!site.files.has(LLMS_TXT)) return [`${LLMS_TXT} was not built`];
	const text = await site.text(LLMS_TXT);
	const problems: string[] = [];
	const statements = {
		"the Search section": SITE_SEARCH_MARKDOWN,
		"the role": ROLE,
		"the job title": JOB_TITLE,
		"the blog description": BLOG_DESCRIPTION,
		"the recipes description": RECIPES_DESCRIPTION,
	};
	for (const [what, statement] of Object.entries(statements))
		if (!text.includes(statement))
			problems.push(`${LLMS_TXT} no longer states ${what}: ${statement}`);
	const paths = [
		...[...text.matchAll(ABSOLUTE_URL)].map(([url]) => new URL(url).pathname),
		...[...text.matchAll(MARKDOWN_PATH)]
			.map((match) => {
				const { path = "" } = match.groups ?? {};
				return path;
			})
			.filter((path) => !PATTERN_PATH.test(path)),
	];
	for (const path of new Set(paths))
		if (!(middlewareMarkdown(path) || site.files.has(fileFor(path))))
			problems.push(`${LLMS_TXT} names ${path}, which the site does not serve`);
	return problems;
}

export async function agentDiscoveryProblems(
	site: BuiltSite,
): Promise<string[]> {
	const manifest = await readRouteManifest();
	const [markdown, llms] = await Promise.all([
		markdownProblems(site, manifest),
		llmsProblems(site),
	]);
	return [
		...routeProblems(site, manifest),
		...context7Problems(site, manifest),
		...markdown,
		...llms,
	];
}
