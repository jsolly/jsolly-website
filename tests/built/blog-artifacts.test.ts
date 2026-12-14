import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { it } from "vitest";
import { z } from "zod";
import { markdownRoutes } from "../../src/generated/route-manifest.js";
import retiredCategories from "../../src/lib/blog/retired-categories.json" with {
	type: "json",
};
import {
	createArticleSearch,
	parseSearchIndex,
} from "../../src/lib/blog/search.ts";
import { categoryHref, postHref } from "../../src/lib/blog/urls.ts";
import { isRecord } from "../../src/lib/guards.ts";
import { siteRouter } from "../../src/lib/site-router.ts";
import { PRODUCTION, sentHeaders } from "../support/routing.ts";
import { suiteFacts } from "../support/suite-facts.ts";
import {
	allPosts,
	categorySlugs,
	DIST,
	exists,
	type Post,
	readBuilt,
	routeManifest,
} from "./pages.ts";

const SITE = "https://www.jsolly.com";
// The production deployment of this build, independent of the test runner's
// environment.
const router = siteRouter(new Map(markdownRoutes), PRODUCTION);
const LEGACY = "https://www.blogthedata.com";
const URL_MAP = new URL(
	"../../legacy/blogthedata/url-map.json",
	import.meta.url,
);
const LOC = /<loc>(?<url>[^<]+)<\/loc>/gu;
const FEED_SIZE = 20;
// The recipe post, which moved to /recipes/ (J7).
const RECIPE_POST = "15-minute-dump-and-go-instant-pot-recipes";
const FEEDS = [
	{ kind: "rss", type: "application/rss+xml" },
	{ kind: "atom", type: "application/atom+xml" },
] as const;
const SHARE_TARGETS = [
	{ host: "twitter.com", pathname: "/intent/tweet/" },
	{ host: "www.reddit.com", pathname: "/submit" },
	{ host: "www.linkedin.com", pathname: "/sharing/share-offsite/" },
] as const;

const urlMapRow = z.object({
	id: z.string(),
	class: z.string(),
	action: z.string(),
	source: z.string(),
	// stays-404 rows have no destination.
	destination: z.string().nullable(),
});
type UrlMapRow = z.infer<typeof urlMapRow>;

interface BuiltPostPage {
	slug: string;
	text: string;
	media: boolean;
	related: (string | null)[];
	jsonLd: Record<string, unknown>[];
	share: { host: string; pathname: string; url: string | null }[];
	breadcrumb: (string | null)[];
}

function prop(record: Record<string, unknown>, key: string): unknown {
	return record[key];
}

function parseRecord(raw: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error("Expected JSON object");
	}
	return parsed;
}

async function readFeed<T>(
	kind: "rss" | "atom",
	read: (document: Document) => T,
): Promise<T> {
	const raw = await readFile(join(DIST, "blog", `${kind}.xml`), "utf8");
	const dom = new JSDOM(raw, { contentType: "application/xml" });
	try {
		const { document } = dom.window;
		if (document.querySelector("parsererror")) {
			throw new Error(`dist/blog/${kind}.xml is not well-formed XML`);
		}
		return read(document);
	} finally {
		dom.window.close();
	}
}

function rootChild(document: Document, tag: string): Element | undefined {
	return [...document.documentElement.children].find(
		(child) => child.tagName === tag,
	);
}

function articleFacts(document: Document) {
	const body = document.querySelector(".article-body");
	return {
		text: body?.textContent.trim() ?? "",
		media: Boolean(body?.querySelector("iframe, img")),
	};
}

function redirectRows(rows: readonly UrlMapRow[], kind: "post" | "category") {
	return rows
		.filter((row) => row.class === kind && row.action === "redirect-301")
		.map((row) => {
			if (row.destination === null) {
				throw new Error(
					`url-map row ${row.id} redirects without a destination`,
				);
			}
			const { origin, pathname } = new URL(row.destination);
			return { id: row.id, origin, path: pathname, source: row.source };
		});
}

const suite = suiteFacts(async () => {
	const [posts, urlMapRaw] = await Promise.all([
		allPosts(),
		readFile(URL_MAP, "utf8"),
	]);
	const published = posts.filter((post) => post.published);
	const urlMapRows: readonly UrlMapRow[] = z
		.object({ rows: z.array(urlMapRow) })
		.parse(JSON.parse(urlMapRaw)).rows;
	const postPages: readonly BuiltPostPage[] = await Promise.all(
		published.map((post) =>
			readBuilt(postHref(post.slug), (document: Document) => ({
				slug: post.slug,
				...articleFacts(document),
				related: [
					...document.querySelectorAll(".related-posts h3 > a.post-card-link"),
				].map((link) => link.getAttribute("href")),
				jsonLd: [
					...document.querySelectorAll('script[type="application/ld+json"]'),
				].map((script) => parseRecord(script.textContent)),
				share: [...document.querySelectorAll(".share-actions a")].map(
					(link) => {
						const href = link.getAttribute("href") ?? "";
						const target = new URL(href);
						return {
							host: target.host,
							pathname: target.pathname,
							url: target.searchParams.get("url"),
						};
					},
				),
				breadcrumb: [...document.querySelectorAll(".breadcrumbs a")].map(
					(link) => link.getAttribute("href"),
				),
			})),
		),
	);
	return { posts, published, urlMapRows, postPages };
});

it("every legacy post and category redirect maps to a live blog destination, and each post is built, archived, searchable, in the sitemap and in the route manifest exactly when published", async () => {
	const { posts, published, urlMapRows, postPages } = suite();
	const descriptions = await Promise.all(
		["blog", "blog/all-posts"].map((path) =>
			readBuilt(path, (document: Document) => ({
				description: document
					// biome-ignore lint/security/noSecrets: a static CSS selector, not a credential.
					.querySelector("meta[name=description]")
					?.getAttribute("content"),
				social: document
					.querySelector('meta[property="og:description"]')
					?.getAttribute("content"),
			})),
		),
	);
	assert.ok(
		descriptions.every(
			({ description, social }) => description && social === description,
		),
		"blog landing and archive expose matching search and social descriptions",
	);
	assert.notEqual(
		descriptions[0]?.description,
		descriptions[1]?.description,
		"latest posts and the full archive have distinct descriptions",
	);
	assert.ok(published.length > 0, "the snapshot publishes posts");

	const postRows = redirectRows(urlMapRows, "post");
	const categoryRows = redirectRows(urlMapRows, "category");
	assert.deepEqual(
		[...postRows, ...categoryRows].filter((row) => row.origin !== SITE),
		[],
		`post and category rows redirect onto ${SITE}`,
	);

	// Legacy redirects must be a subset of current published posts and
	// active-or-retired categories so adding new jsolly.com-native content never
	// breaks legacy redirect verification.
	const knownCategories = new Set([
		...(await categorySlugs()).map(categoryHref),
		...retiredCategories.map(({ slug }) => categoryHref(slug)),
	]);
	assert.deepEqual(
		categoryRows
			.map((row) => row.path)
			.filter((path) => !knownCategories.has(path)),
		[],
		"every url-map.json category row redirects to an active category or retirement notice, slug case kept",
	);
	const publishedPaths = new Set(published.map((post) => postHref(post.slug)));
	assert.deepEqual(
		postRows.map((row) => row.path).filter((path) => !publishedPaths.has(path)),
		[],
		"every url-map.json post row redirects to a published post",
	);

	const unbuiltCategories = await Promise.all(
		[...knownCategories].map(async (path) =>
			(await exists(join(DIST, path, "index.html"))) ? [] : [path],
		),
	);
	assert.deepEqual(
		unbuiltCategories.flat(),
		[],
		"category destinations are built",
	);

	const sitemap = new Set(
		Array.from(
			(await readFile(join(DIST, "sitemap-0.xml"), "utf8")).matchAll(LOC),
			(match) => {
				const { url = "" } = match.groups ?? {};
				return new URL(url).pathname;
			},
		),
	);
	const archive = new Set(
		await readBuilt("blog/all-posts", (document: Document) =>
			[...document.querySelectorAll(".post-card-link")].map((link) =>
				link.getAttribute("href"),
			),
		),
	);
	const rawIndex: unknown = JSON.parse(
		await readFile(join(DIST, "blog/search-index.json"), "utf8"),
	);
	const parsedIndex = parseSearchIndex(rawIndex);
	const indexed = new Map(
		parsedIndex.documents.map((entry) => [entry.slug, entry]),
	);
	assert.equal(
		indexed.size,
		parsedIndex.documents.length,
		"one search entry per slug",
	);
	const manifest = new Set((await routeManifest()).routes);

	const presence = await Promise.all(
		posts.map(async (post) => {
			const path = postHref(post.slug);
			return {
				path,
				built: await exists(join(DIST, path, "index.html")),
				sitemap: sitemap.has(path),
				archive: archive.has(path),
				search: indexed.has(post.slug),
				manifest: manifest.has(path),
			};
		}),
	);
	assert.deepEqual(
		presence,
		posts.map((post) => ({
			path: postHref(post.slug),
			built: post.published,
			sitemap: post.published,
			archive: post.published,
			search: post.published,
			manifest: post.published,
		})),
	);
	assert.equal(
		parsedIndex.documents.length,
		published.length,
		"search entries",
	);

	const search = createArticleSearch(parsedIndex);
	const unreadable = published.map((post) => {
		const page = postPages.find((candidate) => candidate.slug === post.slug);
		assert.ok(page, `built post page exists for ${post.slug}`);
		const words = page.text.match(/[\p{L}\p{N}]{4,}/gu) ?? [];
		const findable = words.some((word) =>
			search(word).some((entry) => entry.slug === post.slug),
		);
		return (page.text || page.media) && (findable || page.media)
			? []
			: [postHref(post.slug)];
	});
	assert.deepEqual(
		unreadable.flat(),
		[],
		"posts without readable content on their page or in the search index",
	);
});

it("related cards render the selected published associations", () => {
	const { published, postPages } = suite();
	const slugs = new Set(published.map((post) => post.slug));
	const expected = published.map((post) => ({
		slug: post.slug,
		related: post.related.filter((slug) => slugs.has(slug)).map(postHref),
	}));
	assert.ok(
		expected.some((post) => post.related.length > 0),
		"at least one post has published related posts",
	);
	const actual = postPages.map(({ slug, related }) => ({ slug, related }));
	assert.deepEqual(actual, expected, "related cards per post");
});

it("every post page names its jsolly.com URL in its JSON-LD and share links and links its built category", async () => {
	const { published, postPages } = suite();
	assert.deepEqual(
		postPages.map(({ slug, jsonLd, share, breadcrumb }) => ({
			slug,
			types: jsonLd
				.filter((data) => typeof data["@type"] === "string")
				.map((data) => data["@type"]),
			mainEntityOfPage: jsonLd
				.filter((data) => data["@type"] === "BlogPosting")
				.map((data) => prop(data, "mainEntityOfPage")),
			share,
			breadcrumb,
		})),
		published.map((post) => {
			const url = `${SITE}${postHref(post.slug)}`;
			return {
				slug: post.slug,
				types: ["BlogPosting", "BreadcrumbList"],
				mainEntityOfPage: [{ "@type": "WebPage", "@id": url }],
				share: SHARE_TARGETS.map((target) => ({ ...target, url })),
				breadcrumb: ["/", "/blog/", categoryHref(post.category)],
			};
		}),
	);
	const categories = [...new Set(published.map((post) => post.category))];
	const unbuilt = await Promise.all(
		categories.map(async (category) =>
			(await exists(join(DIST, categoryHref(category), "index.html")))
				? []
				: [categoryHref(category)],
		),
	);
	assert.deepEqual(unbuilt.flat(), [], "breadcrumb categories are built");
});

it("retired categories keep noindex HTML and Markdown notices outside navigation and the sitemap", async () => {
	const active = new Set<string>(await categorySlugs());
	const sitemap = await readFile(join(DIST, "sitemap-0.xml"), "utf8");
	assert.ok(retiredCategories.length > 0, "retirement coverage has a real URL");
	await Promise.all(
		retiredCategories.map(async ({ slug, name }) => {
			const path = categoryHref(slug);
			assert.ok(
				!active.has(slug),
				`${slug} is outside the active category collection`,
			);
			const facts = await readBuilt(path, (document: Document) => ({
				title: document.querySelector("h1")?.textContent,
				robots: document
					// biome-ignore lint/security/noSecrets: a static CSS selector, not a credential.
					.querySelector('meta[name="robots"]')
					?.getAttribute("content"),
				canonical: document
					// biome-ignore lint/security/noSecrets: a static CSS selector, not a credential.
					.querySelector('link[rel="canonical"]')
					?.getAttribute("href"),
				text: document.querySelector("main")?.textContent ?? "",
				browse: document.querySelector('main a[href="/blog/"]')?.textContent,
				cards: document.querySelectorAll(".post-card").length,
				selfLinks: document.querySelectorAll(`a[href="${path}"]`).length,
			}));
			assert.equal(facts.title, name);
			assert.equal(facts.robots, "noindex, follow");
			assert.equal(facts.canonical, `${SITE}${path}`);
			assert.ok(facts.text.includes("This category is no longer used."));
			assert.equal(facts.browse, "Browse the blog");
			assert.equal(facts.cards, 0);
			assert.equal(facts.selfLinks, 0, "no category navigation link");
			assert.ok(!sitemap.includes(`${SITE}${path}`));
			const markdown = await readFile(
				join(DIST, `blog/category/${slug}.md`),
				"utf8",
			);
			assert.ok(markdown.includes("This category is no longer used."));
			assert.ok(
				markdown.includes("[Browse the blog](https://www.jsolly.com/blog/)"),
			);
			for (const method of ["GET", "HEAD"]) {
				for (const [url, accept] of [
					[path, "text/html"],
					[path, "text/markdown"],
					[`/blog/category/${slug}.md`, "*/*"],
				] as const) {
					const routing = router(
						new Request(`${SITE}${url}`, { method, headers: { accept } }),
					);
					assert.equal(
						sentHeaders(routing).get("x-robots-tag"),
						"noindex",
						`${method} ${url} ${accept}`,
					);
				}
			}
		}),
	);
	const activeRouting = router(new Request(`${SITE}/blog/category/Geodev/`));
	assert.equal(
		sentHeaders(activeRouting).get("x-robots-tag"),
		null,
		"active categories stay indexable",
	);
});

function expectedFeedEntries(feedList: readonly Post[]) {
	const { urlMapRows } = suite();
	const legacy = new Map(
		redirectRows(urlMapRows, "post").map((row) => [
			row.path,
			`${LEGACY}${row.source}`,
		]),
	);
	return feedList.map((post) => {
		const link = `${SITE}/blog/${post.slug}/`;
		const legacyId = legacy.get(`/blog/${post.slug}/`);
		return { link, id: legacyId ?? link, legacy: legacyId !== undefined };
	});
}

function topFeedPosts(): readonly Post[] {
	return suite()
		.published.toSorted(
			(a, b) =>
				b.updatedAt.getTime() - a.updatedAt.getTime() ||
				b.publishedAt.getTime() - a.publishedAt.getTime(),
		)
		.slice(0, FEED_SIZE);
}

it("feeds follow current published metadata and advertise alternates on blog pages", async () => {
	const feedList = topFeedPosts();
	assert.equal(feedList.length, FEED_SIZE);
	const newestPost = feedList[0];
	assert.ok(newestPost, "at least one post in feed");
	const ids = expectedFeedEntries(feedList);

	const rss = await readFeed("rss", (document) => {
		const selfLinks = document.getElementsByTagNameNS(
			"http://www.w3.org/2005/Atom",
			"link",
		);
		return {
			title: document.querySelector("channel > title")?.textContent,
			link: document.querySelector("channel > link")?.textContent,
			language: document.querySelector("channel > language")?.textContent,
			lastBuildDate: document.querySelector("channel > lastBuildDate")
				?.textContent,
			selfCount: selfLinks.length,
			selfHref: selfLinks[0]?.getAttribute("href"),
			selfRel: selfLinks[0]?.getAttribute("rel"),
			selfType: selfLinks[0]?.getAttribute("type"),
			items: [...document.querySelectorAll("item")].map((item) => ({
				title: item.querySelector("title")?.textContent,
				link: item.querySelector("link")?.textContent,
				guid: item.querySelector("guid")?.textContent,
				description: JSDOM.fragment(
					item.querySelector("description")?.textContent ?? "",
				).textContent,
				pubDate: item.querySelector("pubDate")?.textContent,
			})),
		};
	});

	const atom = await readFeed("atom", (document) => ({
		title: rootChild(document, "title")?.textContent,
		linkHref: rootChild(document, "link")?.getAttribute("href"),
		updated: rootChild(document, "updated")?.textContent,
		entries: [...document.querySelectorAll("entry")].map((entry) => ({
			title: entry.querySelector("title")?.textContent,
			link: entry.querySelector("link")?.getAttribute("href"),
			id: entry.querySelector("id")?.textContent,
			published: entry.querySelector("published")?.textContent,
			updated: entry.querySelector("updated")?.textContent,
			author: entry.querySelector("author name")?.textContent,
		})),
	}));

	assert.equal(rss.title, "John Solly | Blog");
	assert.equal(atom.title, "John Solly | Blog");
	assert.deepEqual(
		rss.items,
		feedList.map((post, index) => ({
			title: post.title,
			link: ids[index]?.link,
			guid: ids[index]?.id,
			description: post.description,
			pubDate: post.publishedAt.toUTCString(),
		})),
	);
	assert.equal(rss.link, `${SITE}/blog/rss.xml`);
	assert.equal(rss.language, "en-us");
	assert.equal(rss.lastBuildDate, newestPost.updatedAt.toUTCString());
	assert.equal(rss.selfCount, 1);
	assert.equal(rss.selfHref, `${SITE}/blog/rss.xml`);
	assert.equal(rss.selfRel, "self");
	assert.equal(rss.selfType, "application/rss+xml");

	assert.deepEqual(
		atom.entries,
		feedList.map((post, index) => ({
			title: post.title,
			link: ids[index]?.link,
			id: ids[index]?.id,
			published: post.publishedAt.toISOString(),
			updated: post.updatedAt.toISOString(),
			author: post.feedAuthor,
		})),
	);
	assert.equal(atom.linkHref, `${SITE}/blog/atom.xml`);
	assert.equal(atom.updated, newestPost.updatedAt.toISOString());

	const pages = ["blog", `blog/${newestPost.slug}`, "blog/category/Geodev"];
	const alternates = await Promise.all(
		pages.map((page) =>
			readBuilt(page, (document: Document) =>
				[...document.querySelectorAll('head link[rel="alternate"]')].map(
					(link) => ({
						type: link.getAttribute("type"),
						href: link.getAttribute("href"),
					}),
				),
			),
		),
	);
	assert.deepEqual(
		alternates,
		pages.map((page) => [
			{ type: "text/markdown", href: `/${page}.md` },
			...FEEDS.map(({ kind, type }) => ({ type, href: `/blog/${kind}.xml` })),
		]),
	);
});

it("pre-merge posts keep their blogthedata feed ids exactly, and no feed item points at the recipe post", async () => {
	const feedList = topFeedPosts();
	const ids = expectedFeedEntries(feedList);
	assert.ok(
		ids.some((id) => id.legacy),
		"at least one feed item predates the merge, so the legacy-id rule is reached",
	);

	const rssItems = await readFeed("rss", (document) =>
		[...document.querySelectorAll("item")].map((item) => {
			const guid = item.querySelector("guid");
			return {
				link: item.querySelector("link")?.textContent ?? "",
				guid: guid?.textContent ?? "",
				attributes: guid?.getAttributeNames() ?? [],
				isPermaLink: guid?.getAttribute("isPermaLink") ?? null,
			};
		}),
	);
	assert.deepEqual(
		rssItems,
		ids.map(({ link, id, legacy }) => ({
			link,
			guid: id,
			attributes: ["isPermaLink"],
			isPermaLink: legacy ? "false" : "true",
		})),
	);

	const atomData = await readFeed("atom", (document) => ({
		feedId: rootChild(document, "id")?.textContent,
		entries: [...document.querySelectorAll("entry")].map((entry) => ({
			link: entry.querySelector("link")?.getAttribute("href") ?? "",
			id: entry.querySelector("id")?.textContent ?? "",
		})),
	}));
	assert.equal(
		atomData.feedId,
		"https://www.blogthedata.com/atom/",
		"the Atom feed id is unchanged",
	);
	assert.deepEqual(
		atomData.entries,
		ids.map(({ link, id }) => ({ link, id })),
	);

	const pointers = [
		...rssItems.flatMap((item) => [item.link, item.guid]),
		...atomData.entries.flatMap((entry) => [entry.link, entry.id]),
	];
	assert.equal(pointers.length, 4 * feedList.length);
	for (const pointer of pointers) {
		assert.ok(
			!(pointer.includes(RECIPE_POST) || pointer.includes("/recipes/")),
			`${pointer} points at the recipe post`,
		);
	}
});
