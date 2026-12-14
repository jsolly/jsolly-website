import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { globby } from "globby";
import { JSDOM } from "jsdom";
import { it } from "vitest";
import { fieldLines, fieldValues } from "../../build/site-files.ts";
import recipeData from "../../src/components/recipes/recipes.json" with {
	type: "json",
};
import retiredRecipes from "../../src/components/recipes/retired-recipes.json" with {
	type: "json",
};
import { postHref } from "../../src/lib/blog/urls.ts";
import { isRecord } from "../../src/lib/guards.ts";
import { suiteFacts } from "../support/suite-facts.ts";
import {
	categorySlugs,
	DIST,
	exists,
	publishedPosts,
	readBuilt,
	robotsMeta,
	routeManifest,
} from "./pages.ts";

const SITE = "https://www.jsolly.com";
const RESUME = `${SITE}/John-Solly-Resume.pdf`;
const FULL_SHA = /^[a-f0-9]{40}$/u;
const INDEX_SUFFIX = /index\.html$/u;
const ERROR_PAGES = new Set(["/404/", "/500/"]);
const NOINDEX = /\bnoindex\b/u;
// biome-ignore lint/security/noSecrets: static CSS selector, not credential material.
const ROBOTS_SELECTOR = 'meta[name="robots"]';
const SELF_URLS = {
	// biome-ignore lint/security/noSecrets: static CSS selector, not credential material.
	canonical: 'link[rel="canonical"]',
	"og:url": 'meta[property="og:url"]',
	"twitter:url": 'meta[name="twitter:url"]',
	// biome-ignore lint/security/noSecrets: static CSS selector, not credential material.
	"Markdown alternate": 'link[rel="alternate"][type="text/markdown"]',
} as const;

// Published fragments predate explicit source ids. Keep these addresses stable
// when heading copy changes; do not derive expectations from that copy.
const PORTFOLIO_FRAGMENTS: Record<string, readonly string[]> = {
	"index.html": [
		"hero-heading",
		"about-this-site-heading",
		"pages-on-this-site-heading",
		"for-agents-heading",
		"testimonials-heading",
	],
	"about/index.html": ["contact-me-heading"],
	"contact/index.html": ["contact-me-heading"],
	"privacy/index.html": [
		"contact-form",
		"hosting-&-logs",
		"performance-measurements",
		"error-reports",
		"blog-images",
		"embedded-media",
		"recipe-settings-&-offline-use",
		"scripts-&-styles",
		"links-to-other-sites",
		"cookies",
		"children",
		"questions",
	],
	"terms/index.html": [
		"use-and-reuse",
		"no-signup-no-fees",
		"as-is",
		"contact",
	],
	"404.html": [],
	"500.html": [],
};

const PORTFOLIO_PAGES = Object.keys(PORTFOLIO_FRAGMENTS);
const FOOTER = /© \d{4} John Solly\. Privacy · Terms/u;
const WHITESPACE = /\s+/gu;
// Decorative aria-hidden spans (testimonial quote marks, the hero arrow) sit
// against text on purpose.
const INLINE = "a, code, strong, em, cite, span:not([aria-hidden])";
const ENDS_WORD = /[\p{L}\p{N}.?!,:;—]$/u;
const STARTS_AFTER = /^[\p{L}\p{N}(—]/u;
const ENDS_ELEMENT = /[\p{L}\p{N})]$/u;

interface SitemapData {
	chunks: string[];
	entries: Map<string, string | null>;
	listed: number;
}

interface BuiltIndexPages {
	indexable: string[];
	noindex: string[];
}

function prop(record: Record<string, unknown>, key: string): unknown {
	return record[key];
}

function readJsonRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

async function readXml<T>(
	relativePath: string,
	read: (document: Document) => T,
): Promise<T> {
	const raw = await readFile(join(DIST, relativePath), "utf8");
	const dom = new JSDOM(raw, { contentType: "application/xml" });
	try {
		const { document } = dom.window;
		if (document.querySelector("parsererror")) {
			throw new Error(`dist/${relativePath} is not well-formed XML`);
		}
		return read(document);
	} finally {
		dom.window.close();
	}
}

async function readBuiltIndexPages(): Promise<BuiltIndexPages> {
	const files = await globby("**/index.html", { cwd: DIST });
	const pages = await Promise.all(
		files.map(async (file) => {
			const dir = dirname(file);
			const robots: string = (await robotsMeta(dir)) ?? "";
			return {
				url: `${SITE}${dir === "." ? "/" : `/${dir}/`}`,
				noindex: robots
					.split(",")
					.some((token) => token.trim().toLowerCase() === "noindex"),
			};
		}),
	);
	return {
		indexable: pages.filter((page) => !page.noindex).map((page) => page.url),
		noindex: pages.filter((page) => page.noindex).map((page) => page.url),
	};
}

async function readSitemap(): Promise<SitemapData> {
	const [chunks, urlRecords] = await Promise.all([
		readXml("sitemap-index.xml", (document) =>
			[...document.querySelectorAll("sitemap > loc")].map(
				(loc) => loc.textContent,
			),
		),
		readXml("sitemap-0.xml", (document) =>
			[...document.querySelectorAll("url")].map((url) => ({
				loc: url.querySelector("loc")?.textContent ?? "",
				lastmod: url.querySelector("lastmod")?.textContent ?? null,
			})),
		),
	]);
	return {
		chunks,
		entries: new Map(urlRecords.map((entry) => [entry.loc, entry.lastmod])),
		listed: urlRecords.length,
	};
}

function jsonLdBlocks(document: Document): Record<string, unknown>[] {
	return [
		...document.querySelectorAll('script[type="application/ld+json"]'),
	].map((script) => readJsonRecord(script.textContent));
}

function adjacentText(
	node: Element,
	direction: "previousSibling" | "nextSibling",
): string {
	const sibling = node[direction];
	return sibling?.nodeType === node.TEXT_NODE
		? (sibling.textContent ?? "")
		: "";
}

function gluedPairs(body: HTMLElement): string[] {
	const pairs: string[] = [];
	for (const element of body.querySelectorAll(INLINE)) {
		const text = element.textContent.trim();
		if (!text) continue;
		const before = adjacentText(element, "previousSibling");
		const after = adjacentText(element, "nextSibling");
		if (ENDS_WORD.test(before)) {
			pairs.push(`${before.trim().split(WHITESPACE).at(-1)}<${text}`);
		}
		if (ENDS_ELEMENT.test(text) && STARTS_AFTER.test(after)) {
			pairs.push(`${text}>${after.trim().split(WHITESPACE)[0]}`);
		}
	}
	return pairs;
}

async function readHeadMetadata(file: string) {
	const dom = new JSDOM(await readFile(join(DIST, file), "utf8"));
	try {
		const { document } = dom.window;
		return {
			robots:
				document.querySelector(ROBOTS_SELECTOR)?.getAttribute("content") ??
				null,
			selfUrls: Object.entries(SELF_URLS)
				.filter(([, selector]) => document.querySelector(selector))
				.map(([name]) => name),
		};
	} finally {
		dom.window.close();
	}
}

const suite = suiteFacts(async () => {
	const [{ routes: manifestRoutes }, builtPages, sitemap, published] =
		await Promise.all([
			routeManifest(),
			readBuiltIndexPages(),
			readSitemap(),
			publishedPosts(),
		]);
	return { manifestRoutes, builtPages, sitemap, published };
});

it("the built release identity names the exact build commit", async () => {
	// The build's first release source: Vercel's, then GitHub Actions', then
	// the checkout (docs/development.md → Website updates).
	const { VERCEL_GIT_COMMIT_SHA, GITHUB_SHA } = process.env;
	const expected =
		VERCEL_GIT_COMMIT_SHA ??
		GITHUB_SHA ??
		execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	assert.match(expected, FULL_SHA);
	assert.deepEqual(
		readJsonRecord(await readFile("dist/release.json", "utf8")),
		{ sha: expected },
	);
});

it("the route manifest middleware ships lists exactly the pages the build wrote to dist/", async () => {
	const { manifestRoutes } = suite();
	const pages = (await globby("**/index.html", { cwd: DIST }))
		.map((file) => `/${file.replace(INDEX_SUFFIX, "")}`)
		.filter((route) => !ERROR_PAGES.has(route));
	assert.deepEqual(
		new Set(manifestRoutes),
		new Set(pages),
		"src/generated/route-manifest.js differs from the index.html pages in dist/",
	);
});

it("crawlers find every indexable page in the sitemap, each post with its updated time as lastmod", () => {
	const { builtPages, sitemap, published } = suite();
	assert.deepEqual(
		sitemap.chunks,
		[`${SITE}/sitemap-0.xml`],
		"the sitemap index names the one sitemap",
	);
	assert.equal(sitemap.entries.size, sitemap.listed, "each URL is listed once");
	const codePointOrder = (first: string, second: string) =>
		first < second ? -1 : first > second ? 1 : 0;
	assert.deepEqual(
		[...sitemap.entries.keys()].toSorted(codePointOrder),
		[...builtPages.indexable, RESUME].toSorted(codePointOrder),
		"the sitemap lists exactly the indexable built pages and the resume",
	);
	const lastmods = new Map(
		published.map((post) => [
			`${SITE}${postHref(post.slug)}`,
			post.updatedAt.toISOString(),
		]),
	);
	assert.ok(lastmods.size > 0, "the snapshot publishes posts");
	assert.deepEqual(
		[...sitemap.entries].filter(
			([loc, lastmod]) => lastmod !== (lastmods.get(loc) ?? null),
		),
		[],
		"each post's lastmod is its updated time, and no other URL has one",
	);
});

it("crawlers are kept off only the noindex blog search, which the sitemap leaves out", async () => {
	const { builtPages, sitemap } = suite();
	const { fields, unparsed } = fieldLines(
		await readFile(join(DIST, "robots.txt"), "utf8"),
	);
	assert.deepEqual(unparsed, [], "every robots.txt line is a directive");
	assert.deepEqual(fieldValues(fields, "user-agent"), ["*"]);
	assert.deepEqual(fieldValues(fields, "allow"), ["/"]);
	assert.deepEqual(fieldValues(fields, "disallow"), ["/blog/search/"]);
	assert.deepEqual(fieldValues(fields, "sitemap"), [
		`${SITE}/sitemap-index.xml`,
	]);
	assert.ok(
		builtPages.noindex.includes(`${SITE}/blog/search/`),
		"the blog search page is noindex",
	);
	assert.deepEqual(
		[...sitemap.entries.keys()].filter((loc) =>
			new URL(loc).pathname.startsWith("/blog/search/"),
		),
		[],
		"no sitemap URL is disallowed",
	);
});

it("security researchers reach security.txt, the contact page and the kept /pgp-key.txt", async () => {
	const missing = await Promise.all(
		[
			`${SITE}/.well-known/security.txt`,
			`${SITE}/contact/`,
			`${SITE}/pgp-key.txt`,
		].map(async (url) => {
			const { pathname } = new URL(url);
			const file = pathname.endsWith("/")
				? join(DIST, pathname, "index.html")
				: join(DIST, pathname);
			return (await exists(file)) ? [] : [url];
		}),
	);
	assert.deepEqual(missing.flat(), [], "each URL is built");
});

it("error pages are noindex and name no URL of their own, while indexable pages keep their self URLs", async () => {
	const { published } = suite();
	const errorPages = ["404.html", "500.html"];
	const errorHeads = await Promise.all(
		errorPages.map(
			async (file) => [file, await readHeadMetadata(file)] as const,
		),
	);
	for (const [file, { robots, selfUrls }] of errorHeads) {
		assert.match(robots ?? "", NOINDEX, `${file} robots meta`);
		assert.deepEqual(selfUrls, [], `${file} self URLs`);
	}
	const [post] = published
		.map(({ slug }) => slug)
		.toSorted((a, b) => a.localeCompare(b, "en"));
	assert.ok(post, "at least one published post exists");
	const portfolio = [
		"canonical",
		"og:url",
		"twitter:url",
		"Markdown alternate",
	];
	const expected: Record<string, string[]> = {
		"index.html": portfolio,
		"about/index.html": portfolio,
		[`blog/${post}/index.html`]: ["canonical", "og:url", "Markdown alternate"],
	};
	const indexableHeads = await Promise.all(
		Object.keys(expected).map(
			async (file) => [file, await readHeadMetadata(file)] as const,
		),
	);
	for (const [file, page] of indexableHeads) {
		assert.equal(page.robots, null, `${file} is indexable`);
		assert.deepEqual(page.selfUrls, expected[file], `${file} self URLs`);
	}
});

it("every indexable site page carries one connected WebSite, Organization and Person graph", async () => {
	const { manifestRoutes } = suite();
	await Promise.all(
		manifestRoutes.map(async (path) => {
			const page = await readBuilt(path, (document: Document) => ({
				noindex:
					document
						.querySelector(ROBOTS_SELECTOR)
						?.getAttribute("content")
						?.includes("noindex") ?? false,
				graphs: jsonLdBlocks(document).filter((value) =>
					Array.isArray(value["@graph"]),
				),
			}));
			// The graph is harmless on noindex notices; only indexable pages are required.
			assert.ok(page.noindex || page.graphs.length === 1, path);
			for (const graph of page.graphs) {
				const nodes = Array.isArray(graph["@graph"]) ? graph["@graph"] : [];
				assert.deepEqual(
					nodes.map((node) =>
						isRecord(node) ? [node["@type"], node["@id"]] : [null, null],
					),
					[
						["WebSite", `${SITE}/#website`],
						["Organization", `${SITE}/#organization`],
						["Person", `${SITE}/#person`],
					],
				);
			}
		}),
	);
});

it("post, category and published recipe breadcrumb JSON-LD matches the visible navigation", async () => {
	const { published } = suite();
	const slugs = await categorySlugs();
	const paths = [
		...published.map((post) => `/blog/${post.slug}/`),
		...slugs.map((slug) => `/blog/category/${slug}/`),
		...recipeData.recipes.map((recipe) => `/recipes/${recipe.id}/`),
	];
	await Promise.all(
		paths.map(async (path) => {
			const page = await readBuilt(path, (document: Document) => ({
				crumbs: [
					...document.querySelectorAll(
						'.breadcrumbs a, .breadcrumbs [aria-current="page"]',
					),
				].map((node) => {
					const href = node.getAttribute("href");
					return {
						name: node.textContent,
						item: href ? new URL(href, SITE).href : `${SITE}${path}`,
					};
				}),
				lists: jsonLdBlocks(document).filter(
					(value) => value["@type"] === "BreadcrumbList",
				),
			}));
			assert.equal(page.lists.length, 1, path);
			const list = page.lists[0];
			assert.ok(list, path);
			const rawItems = prop(list, "itemListElement");
			const items = Array.isArray(rawItems) ? rawItems : [];
			assert.deepEqual(
				items.map((entry) =>
					isRecord(entry)
						? { name: prop(entry, "name"), item: prop(entry, "item") }
						: { name: null, item: null },
				),
				page.crumbs,
				path,
			);
			assert.equal(page.crumbs[0]?.name, "Home");
			assert.equal(page.crumbs[0]?.item, `${SITE}/`);
		}),
	);
});

it("all published recipes emit Recipe JSON-LD and retired notices emit none", async () => {
	await Promise.all(
		recipeData.recipes.map(async (recipe) => {
			const values: Record<string, unknown>[] = await readBuilt(
				`/recipes/${recipe.id}/`,
				jsonLdBlocks,
			);
			const recipes = values.filter((value) => value["@type"] === "Recipe");
			assert.equal(recipes.length, 1, recipe.id);
			const recipeLd = recipes[0];
			assert.ok(recipeLd, recipe.id);
			assert.equal(prop(recipeLd, "name"), recipe.title);
			const image = prop(recipeLd, "image");
			assert.ok(isRecord(image), `${recipe.id} image object`);
			assert.equal(prop(image, "url"), `${SITE}${recipe.image.src}`);
			const mainEntity = prop(recipeLd, "mainEntityOfPage");
			assert.ok(isRecord(mainEntity), `${recipe.id} mainEntityOfPage object`);
			assert.equal(mainEntity["@id"], `${SITE}/recipes/${recipe.id}/`);
		}),
	);
	await Promise.all(
		retiredRecipes.map(async (recipe) => {
			const values: Record<string, unknown>[] = await readBuilt(
				`/recipes/${recipe.id}/`,
				jsonLdBlocks,
			);
			assert.equal(
				values.filter((value) => value["@type"] === "Recipe").length,
				0,
				recipe.id,
			);
		}),
	);
});

it("portfolio headings retain their published fragment addresses", async () => {
	await Promise.all(
		Object.entries(PORTFOLIO_FRAGMENTS).map(async ([file, expected]) => {
			const dom = new JSDOM(await readFile(join(DIST, file), "utf8"));
			try {
				const headings = [
					...dom.window.document.querySelectorAll("h1,h2,h3,h4,h5,h6"),
				];
				assert.deepEqual(
					headings.map((heading) => heading.id).filter(Boolean),
					expected,
					file,
				);
				assert.equal(
					new Set(expected).size,
					expected.length,
					`${file}: fragments are unique`,
				);
			} finally {
				dom.window.close();
			}
		}),
	);
});

it("a visitor reading any portfolio page sees a space between the copy and each link or code span", async () => {
	const results = await Promise.all(
		PORTFOLIO_PAGES.map(async (page) => {
			const dom = new JSDOM(await readFile(join(DIST, page), "utf8"));
			try {
				const { body } = dom.window.document;
				for (const element of body.querySelectorAll(
					"script, style, template",
				)) {
					element.remove();
				}
				const text = body.textContent.replace(WHITESPACE, " ");
				return {
					page,
					hasFooter: FOOTER.test(text),
					glued: gluedPairs(body),
				};
			} finally {
				dom.window.close();
			}
		}),
	);
	const problems: string[] = [];
	for (const { page, hasFooter, glued } of results) {
		if (!hasFooter) problems.push(`${page}: footer`);
		for (const pair of glued) problems.push(`${page}: ${pair}`);
	}
	assert.deepEqual(problems, [], "portfolio pages run text together");
});
