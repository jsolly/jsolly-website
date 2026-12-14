import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontmatter } from "astro/markdown";
import { JSDOM } from "jsdom";
import { describe, it } from "vitest";
import { ZodError } from "zod";
import {
	pageMarkdown,
	type SiblingContext,
	siblingMarkdown,
} from "../../build/markdown-siblings.ts";
import { attributionLink, cards } from "../../src/lib/blog/cards.ts";
import { LEGACY_FRONTMATTER_KEYS } from "../../src/lib/blog/constants.ts";
import { atomFeed, legacyFeedIds, rssFeed } from "../../src/lib/blog/feeds.ts";
import {
	parsePost,
	postLastmods,
	postLastmodsFrom,
} from "../../src/lib/blog/post-loader.ts";
import {
	categoryCounts,
	categorySchema,
	postSchema,
	publishedContent,
} from "../../src/lib/blog/schemas.ts";
import {
	createArticleSearch,
	parseSearchIndex,
} from "../../src/lib/blog/search.ts";
import { buildSearchIndex } from "../../src/lib/blog/search-index.server.ts";
import {
	blogPosting,
	breadcrumbList,
	jsonLd,
} from "../../src/lib/blog/structured-data.ts";
import type {
	CardPost,
	FeedPost,
	LegacyRow,
} from "../../src/lib/blog/types.ts";

const TIMESTAMP = "2026-10-02T14:00:23.123456-04:00";

const CMS_POST_DATA = {
	slug: "Some-Post",
	title: "A post",
	category: "Geodev",
	description: "Description",
	draft: false,
	published: TIMESTAMP,
	updated: "2026-10-02T14:00:23Z",
	legacyId: 42,
	legacyImage: "post_metaimgs/test.webp",
	legacyAuthorId: 2,
};

function cmsPostMarkdown(
	published: string,
	updated = published,
	slug = "Some-Post",
) {
	return [
		"---",
		`slug: ${slug}`,
		"title: A post",
		"category: Geodev",
		"description: Description",
		`published: ${published}`,
		`updated: ${updated}`,
		"draft: false",
		"legacyId: 42",
		"---",
		"",
		"<pre><code>  kept",
		"</code></pre>",
		"",
	].join("\n");
}

function failingPaths(input: unknown) {
	const result = postSchema.safeParse(input);
	return result.success
		? []
		: result.error.issues.map((issue) => issue.path.join("."));
}

function collectionEntry(
	slug: string,
	category: string,
	published: string,
	overrides: {
		draft?: boolean;
		body?: string;
		html?: string;
		related?: string[];
	} = {},
) {
	return {
		body: overrides.body ?? "Notes from the field.",
		rendered: { html: overrides.html ?? "<p>Notes from the field.</p>" },
		data: {
			slug,
			category,
			draft: overrides.draft ?? false,
			published: new Date(published),
			related: overrides.related ?? [],
		},
	};
}

function withXmlDocument<T>(xml: string, fn: (document: Document) => T): T {
	const dom = new JSDOM(xml, { contentType: "application/xml" });
	try {
		const { document } = dom.window;
		if (document.querySelector("parsererror")) {
			throw new Error(`Not well-formed XML: ${xml}`);
		}
		return fn(document);
	} finally {
		dom.window.close();
	}
}

function rootChild(document: Document, tag: string) {
	return [...document.documentElement.children].find(
		(child) => child.tagName === tag,
	);
}

describe("Blog schemas and published content collection", () => {
	const categories = [
		{ data: { slug: "Web-Development", name: "Web Development" } },
		{ data: { slug: "Geodev", name: "Geodev" } },
		{ data: { slug: "Productivity", name: "Productivity" } },
	];

	const posts = [
		collectionEntry("intro-to-stac-apis", "Geodev", "2023-01-15T12:00:00Z"),
		collectionEntry("mapbox-vector-tiles", "Geodev", "2024-06-01T12:00:00Z"),
		collectionEntry(
			"content-security-policy",
			"Web-Development",
			"2025-03-10T12:00:00Z",
		),
		collectionEntry(
			"weekly-review-template",
			"Productivity",
			"2026-09-01T12:00:00Z",
			{ draft: true },
		),
	];

	it("strips legacy PagesCMS fields, defaults the hero image, and enforces timezone offsets, slugs, and non-empty titles", () => {
		const parsed = postSchema.parse(CMS_POST_DATA);
		for (const key of LEGACY_FRONTMATTER_KEYS) {
			assert.equal(Object.hasOwn(parsed, key), false, key);
		}
		assert.equal(parsed.slug, "Some-Post");
		assert.equal(parsed.image, "/blog/media/default.webp");
		assert.equal(parsed.published.toISOString(), "2026-10-02T18:00:23.123Z");

		const category = categorySchema.parse({
			slug: "Geodev",
			name: "Geo Dev",
			description: "Spatial development",
			legacyId: 1,
		});
		assert.equal(Object.hasOwn(category, "legacyId"), false);
		assert.equal(category.name, "Geo Dev");

		assert.deepEqual(
			failingPaths({ ...CMS_POST_DATA, published: "2026-10-02T14:00:23" }),
			["published"],
		);
		assert.deepEqual(failingPaths({ ...CMS_POST_DATA, category: "Geo dev" }), [
			"category",
		]);
		assert.deepEqual(failingPaths({ ...CMS_POST_DATA, title: "" }), ["title"]);

		const badCategory = categorySchema.safeParse({
			slug: "geo/dev",
			name: "Geo Dev",
			description: "",
		});
		assert.equal(badCategory.success, false);
		assert.deepEqual(
			badCategory.error?.issues.map((issue) => issue.path.join(".")),
			["slug"],
		);
	});

	it("orders published posts newest first, hides drafts, sorts categories by name, and counts published posts per category", () => {
		const published = publishedContent(posts, categories);
		assert.deepEqual(
			published.posts.map((post) => [
				post.data.slug,
				post.html,
				post.categoryName,
			]),
			[
				[
					"content-security-policy",
					"<p>Notes from the field.</p>",
					"Web Development",
				],
				["mapbox-vector-tiles", "<p>Notes from the field.</p>", "Geodev"],
				["intro-to-stac-apis", "<p>Notes from the field.</p>", "Geodev"],
			],
		);
		assert.deepEqual(
			published.categories.map((category) => category.data.slug),
			["Geodev", "Productivity", "Web-Development"],
		);

		const menu = categoryCounts(published.posts, published.categories);
		assert.deepEqual(menu, [
			{ slug: "Geodev", name: "Geodev", count: 2 },
			{ slug: "Productivity", name: "Productivity", count: 0 },
			{ slug: "Web-Development", name: "Web Development", count: 1 },
		]);
		assert.equal(
			menu.reduce((sum, { count }) => sum + count, 0),
			posts.filter((post) => !post.data.draft).length,
		);
	});

	it("fails on empty articles, duplicate post/category slugs, unknown categories, and unknown related slugs (even on drafts)", () => {
		const duplicateCategory = categories[1];
		assert.ok(duplicateCategory);
		const invalidCases = [
			{
				entries: [
					collectionEntry("untitled-draft", "Geodev", "2026-01-01T00:00:00Z", {
						body: "  ",
					}),
				],
				cats: categories,
				message: "Empty article: untitled-draft",
			},
			{
				entries: [
					collectionEntry("unrendered-post", "Geodev", "2026-01-01T00:00:00Z", {
						html: "",
					}),
				],
				cats: categories,
				message: "Empty article: unrendered-post",
			},
			{
				entries: [
					collectionEntry(
						"mapbox-vector-tiles",
						"Geodev",
						"2024-06-01T12:00:00Z",
					),
					collectionEntry(
						"mapbox-vector-tiles",
						"Geodev",
						"2025-06-01T12:00:00Z",
					),
				],
				cats: categories,
				message: "Duplicate post slug: mapbox-vector-tiles",
			},
			{
				entries: [],
				cats: [...categories, duplicateCategory],
				message: "Duplicate category slug: Geodev",
			},
			{
				entries: [
					collectionEntry("bread-starter", "Baking", "2026-01-01T00:00:00Z"),
				],
				cats: categories,
				message: "Unknown category: Baking (post bread-starter)",
			},
		];
		for (const { entries, cats, message } of invalidCases) {
			assert.throws(() => publishedContent(entries, cats), { message });
		}

		const relating = (related: string[]) => [
			...posts,
			collectionEntry("stac-browser-tips", "Geodev", "2026-02-01T12:00:00Z", {
				related,
			}),
		];
		assert.throws(
			() =>
				publishedContent(
					relating(["intro-to-stac-apis", "15-minute-instant-pot-recipes"]),
					categories,
				),
			{
				message:
					"Unknown related post: 15-minute-instant-pot-recipes (post stac-browser-tips)",
			},
		);
		assert.throws(
			() =>
				publishedContent(
					[
						...posts,
						collectionEntry(
							"stac-browser-draft",
							"Geodev",
							"2026-02-01T12:00:00Z",
							{ draft: true, related: ["15-minute-instant-pot-recipes"] },
						),
					],
					categories,
				),
			{
				message:
					"Unknown related post: 15-minute-instant-pot-recipes (post stac-browser-draft)",
			},
		);

		const withDraftRelated = publishedContent(
			relating(["intro-to-stac-apis", "weekly-review-template"]),
			categories,
		);
		assert.deepEqual(
			withDraftRelated.posts.map((post) => post.data.slug),
			[
				"stac-browser-tips",
				"content-security-policy",
				"mapbox-vector-tiles",
				"intro-to-stac-apis",
			],
		);
	});
});

describe("PagesCMS post files and sitemap lastmod extraction", () => {
	it("parses frontmatter with exact YAML timestamp strings and unmanaged keys, apart from the trimmed body", () => {
		for (const value of [TIMESTAMP, `"${TIMESTAMP}"`]) {
			const { data, body } = parsePost(cmsPostMarkdown(value));
			assert.deepEqual(data, {
				slug: "Some-Post",
				title: "A post",
				category: "Geodev",
				description: "Description",
				published: TIMESTAMP,
				updated: TIMESTAMP,
				draft: false,
				legacyId: 42,
			});
			assert.equal(body, "<pre><code>  kept\n</code></pre>");
		}
		assert.throws(
			() => parsePost("---\n- a list\n---\nBody\n"),
			/Post frontmatter must be a YAML mapping/u,
		);
	});

	it("maps each post's page to its updated instant and rejects offset-less dates, date-only values, and invalid YAML naming the offending file", () => {
		const post = (
			file: string,
			updated = TIMESTAMP,
			slug = file.replace(/\.md$/u, ""),
		) => ({ file, source: cmsPostMarkdown(TIMESTAMP, updated, slug) });
		assert.deepEqual(
			postLastmodsFrom([
				post("Some-Post.md"),
				post("Other-Post.md", "2026-10-03T09:00:00Z"),
			]),
			new Map([
				["/blog/Some-Post/", "2026-10-02T18:00:23.123Z"],
				["/blog/Other-Post/", "2026-10-03T09:00:00.000Z"],
			]),
		);

		const invalid = {
			message: "Invalid post Other-Post.md: updated: Invalid ISO datetime",
		};
		for (const updated of ["2026-10-02T14:00:23", "2026-10-02"]) {
			assert.throws(
				() =>
					postLastmodsFrom([
						post("Some-Post.md"),
						post("Other-Post.md", updated),
					]),
				invalid,
			);
		}
		assert.throws(
			() =>
				postLastmodsFrom([
					{
						file: "Other-Post.md",
						source: cmsPostMarkdown(TIMESTAMP).replace(
							"title: A post",
							"title: CSP: a guide",
						),
					},
				]),
			(error: Error) =>
				error.message.startsWith("Invalid post Other-Post.md: "),
		);
	});

	it("rejects duplicate slugs across post files instead of silently overwriting", () => {
		assert.throws(
			() =>
				postLastmodsFrom([
					{
						file: "first.md",
						source: cmsPostMarkdown(
							TIMESTAMP,
							"2026-10-02T18:00:23Z",
							"Shared-Slug",
						),
					},
					{
						file: "second.md",
						source: cmsPostMarkdown(
							TIMESTAMP,
							"2026-10-03T18:00:23Z",
							"Shared-Slug",
						),
					},
				]),
			{ message: "Duplicate post slug Shared-Slug: first.md and second.md" },
		);
		assert.equal(
			postLastmodsFrom([
				{
					file: "upper.md",
					source: cmsPostMarkdown(TIMESTAMP, TIMESTAMP, "Case"),
				},
				{
					file: "lower.md",
					source: cmsPostMarkdown(TIMESTAMP, TIMESTAMP, "case"),
				},
			]).size,
			2,
		);
	});

	it("reads the post files under a project root and fails on a root without posts", async () => {
		const root = await mkdtemp(join(tmpdir(), "post-lastmods-"));
		try {
			const postsDir = join(root, "src/content/blog/posts");
			await mkdir(postsDir, { recursive: true });
			await assert.rejects(postLastmods(root), {
				message: `No posts in ${postsDir}`,
			});

			await writeFile(
				join(postsDir, "Some-Post.md"),
				cmsPostMarkdown(TIMESTAMP),
			);
			await writeFile(join(postsDir, "notes.txt"), "Not a post");
			assert.deepEqual(
				await postLastmods(root),
				new Map([["/blog/Some-Post/", "2026-10-02T18:00:23.123Z"]]),
			);

			const file = join(postsDir, "Other-Post.md");
			await writeFile(
				file,
				cmsPostMarkdown(TIMESTAMP, "2026-10-02", "Other-Post"),
			);
			await assert.rejects(postLastmods(root), {
				message: `Invalid post ${file}: updated: Invalid ISO datetime`,
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("Blog post cards and attribution links", () => {
	const frontmatter = {
		slug: "optimizing-ahrefs-orphan-pages-duplicate-content",
		title: "Ahrefs Website Optimization: Fix Orphan Pages & Duplicate Content",
		category: "web-dev",
		description:
			"Audit your website with Ahrefs to fix orphan pages and duplicate content for better UX, higher SEO, and improved performance.",
		draft: false,
		image:
			"https://d1d7p8ufhgz4ld.cloudfront.net/media/post_metaimgs/SeoOptimization.webp",
		legacyImage: "post_metaimgs/SeoOptimization.webp",
		imageAlt:
			"A laptop with analytics on the screen. A robot hand is on the keyboard.",
		imageAttribution:
			"Stable Diffusion 2.1: A computer screen displaying a website's analytics.",
		imageWidth: 512,
		imageHeight: 512,
		published: "2023-01-09T06:14:18.161Z",
		updated: "2023-01-09T06:14:18.161Z",
		author: "John Solly",
		feedAuthor: "John_Solly",
		legacyAuthorId: 2,
		excerpt:
			"<p>Audit your website with Ahrefs to fix orphan pages and duplicate content for better UX, higher SEO, and improved performance.</p>",
		legacyId: 115,
		related: [
			"get-a-perfect-score-on-seo-tool-ahrefs",
			"social-media-share-links-open-graph",
		],
	};

	function cardPost(
		overrides: Record<string, unknown> = {},
		html = "<p>Notes from the field.</p>",
	): CardPost {
		return {
			data: postSchema.parse({ ...frontmatter, ...overrides }),
			html,
			categoryName: "Web Dev",
		};
	}

	it("formats UTC calendar dates, shows Updated only on later UTC days, computes reading minutes, and sanitizes excerpts", () => {
		const [card, lateEvening] = cards([
			cardPost(),
			cardPost({
				published: "2023-01-09T23:30:00-05:00",
				updated: "2023-01-09T23:30:00-05:00",
			}),
		]);
		assert.ok(card);
		assert.ok(lateEvening);
		assert.deepEqual(
			{
				href: card.href,
				title: card.title,
				image: card.image,
				imageAlt: card.imageAlt,
				imageWidth: card.imageWidth,
				imageHeight: card.imageHeight,
				published: card.published,
				dateLabel: card.dateLabel,
				categoryHref: card.categoryHref,
				categoryName: card.categoryName,
			},
			{
				href: "/blog/optimizing-ahrefs-orphan-pages-duplicate-content/",
				title: frontmatter.title,
				image: frontmatter.image,
				imageAlt: frontmatter.imageAlt,
				imageWidth: 512,
				imageHeight: 512,
				published: "2023-01-09T06:14:18.161Z",
				dateLabel: "January 9, 2023",
				categoryHref: "/blog/category/web-dev/",
				categoryName: "Web Dev",
			},
		);
		assert.equal(lateEvening.published, "2023-01-10T04:30:00.000Z");
		assert.equal(lateEvening.dateLabel, "January 10, 2023");

		const [sameDay, sameUtcDay, nextUtcDay, later] = cards([
			cardPost(),
			cardPost({ updated: "2023-01-09T23:59:59Z" }),
			cardPost({
				published: "2023-01-09T06:14:18Z",
				updated: "2023-01-10T03:00:00Z",
			}),
			cardPost({ updated: "2026-09-07T12:00:00Z" }),
		]);
		assert.equal(sameDay?.updatedLabel, null);
		assert.equal(sameUtcDay?.updatedLabel, null);
		assert.equal(nextUtcDay?.updatedLabel, "January 10, 2023");
		assert.equal(later?.updatedLabel, "September 7, 2026");
		assert.equal(later?.updated, "2026-09-07T12:00:00.000Z");

		const words = (count: number) =>
			`<p>${Array.from({ length: count }, () => "map").join(" ")}</p>`;
		assert.deepEqual(
			cards([
				cardPost({}, words(238)),
				cardPost({}, words(239)),
				cardPost({}, words(1430)),
				cardPost({}, "<p>Short.</p>"),
			]).map((entry) => entry.minutes),
			[1, 2, 7, 1],
		);

		const safeExcerpt = "<p>Fix <strong>orphan</strong> pages.</p>";
		const [withExcerpt, unsafeExcerpt, withoutExcerpt] = cards([
			cardPost(),
			cardPost({ excerpt: `${safeExcerpt}<script>steal()</script>` }),
			cardPost({ excerpt: "" }),
		]);
		assert.equal(withExcerpt?.excerpt, frontmatter.excerpt);
		assert.equal(unsafeExcerpt?.excerpt, safeExcerpt);
		assert.equal(withoutExcerpt?.excerpt, "");
		assert.equal(withExcerpt?.description, frontmatter.description);
		assert.equal(withoutExcerpt?.description, frontmatter.description);
	});

	it("turns HTTP(S) attributions into host-labeled links and ignores plain text or non-web schemes", () => {
		assert.deepEqual(
			attributionLink(
				"https://www.planetarycomputer.microsoft.com/api/data/v1/item/preview.png?collection=landsat-8-c2-l2",
			),
			{
				href: "https://www.planetarycomputer.microsoft.com/api/data/v1/item/preview.png?collection=landsat-8-c2-l2",
				label: "planetarycomputer.microsoft.com",
			},
		);
		assert.equal(attributionLink("Dalle3"), null);
		assert.equal(attributionLink("javascript:alert(1)"), null);
		assert.equal(attributionLink("data:text/plain,hello"), null);
	});
});

describe("RSS and Atom syndication feeds", () => {
	const site = new URL("https://preview.example");
	const markupText = `Tips & tricks: <em title="notes">reader notes</em> 'quoted'`;

	const legacyRows: LegacyRow[] = [
		{
			id: "PST-056",
			class: "post",
			action: "redirect-301",
			source: "/post/how-to-debug-an-astro-app/",
			destination: "https://www.jsolly.com/blog/how-to-debug-an-astro-app/",
		},
		{
			id: "PST-900",
			class: "post",
			action: "redirect-301",
			source: "/post/old-conventional-commits/",
			destination: "https://www.jsolly.com/blog/conventional-commits/",
		},
		{
			id: "PST-010",
			class: "post",
			action: "stays-404",
			source: "/post/geoasteroids/",
			destination: null,
		},
		{
			id: "CAT-001",
			class: "category",
			action: "redirect-301",
			source: "/category/Geodev/",
			destination: "https://www.jsolly.com/blog/category/Geodev/",
		},
	];

	function feedPost(
		slug: string,
		updated: string,
		published = "2024-03-01T12:00:00Z",
		text = { title: `About ${slug}`, description: `What ${slug} covers` },
	): FeedPost {
		return {
			data: {
				slug,
				...text,
				feedAuthor: "John_Solly",
				published: new Date(published),
				updated: new Date(updated),
			},
		};
	}

	it("preserves legacy blogthedata GUIDs/Atom IDs for ported posts and assigns site URLs to new posts", () => {
		const posts = [
			feedPost("written-after-the-merge", "2026-10-04T09:00:00Z"),
			feedPost("conventional-commits", "2026-10-03T09:00:00Z"),
			feedPost("how-to-debug-an-astro-app", "2026-10-02T09:00:00Z"),
		];
		const legacyIds = legacyFeedIds(legacyRows);

		withXmlDocument(rssFeed(posts, site, legacyIds), (rss) => {
			assert.deepEqual(
				[...rss.querySelectorAll("item")].map((item) => {
					const guid = item.querySelector("guid");
					return {
						link: item.querySelector("link")?.textContent,
						guid: guid?.textContent,
						isPermaLink: guid?.getAttribute("isPermaLink"),
					};
				}),
				[
					{
						link: "https://preview.example/blog/written-after-the-merge/",
						guid: "https://preview.example/blog/written-after-the-merge/",
						isPermaLink: "true",
					},
					{
						link: "https://preview.example/blog/conventional-commits/",
						guid: "https://www.blogthedata.com/post/old-conventional-commits/",
						isPermaLink: "false",
					},
					{
						link: "https://preview.example/blog/how-to-debug-an-astro-app/",
						guid: "https://www.blogthedata.com/post/how-to-debug-an-astro-app/",
						isPermaLink: "false",
					},
				],
			);
			assert.equal(
				rss.querySelector("channel > link")?.textContent,
				"https://preview.example/blog/rss.xml",
			);
		});

		withXmlDocument(atomFeed(posts, site, legacyIds), (atom) => {
			assert.equal(
				rootChild(atom, "id")?.textContent,
				"https://www.blogthedata.com/atom/",
			);
			assert.equal(
				rootChild(atom, "link")?.getAttribute("href"),
				"https://preview.example/blog/atom.xml",
			);
			assert.deepEqual(
				[...atom.querySelectorAll("entry")].map((entry) => ({
					link: entry.querySelector("link")?.getAttribute("href"),
					id: entry.querySelector("id")?.textContent,
				})),
				[
					{
						link: "https://preview.example/blog/written-after-the-merge/",
						id: "https://preview.example/blog/written-after-the-merge/",
					},
					{
						link: "https://preview.example/blog/conventional-commits/",
						id: "https://www.blogthedata.com/post/old-conventional-commits/",
					},
					{
						link: "https://preview.example/blog/how-to-debug-an-astro-app/",
						id: "https://www.blogthedata.com/post/how-to-debug-an-astro-app/",
					},
				],
			);
		});
	});

	it("lists the twenty most recently updated posts (breaking ties by published date), preserves timestamps, and rejects an empty feed", () => {
		const posts = [
			feedPost("python-constraints", "2026-01-01T00:00:00Z"),
			feedPost("htmx-comments", "2026-01-06T00:00:00Z"),
			feedPost("red-screens", "2026-01-03T00:00:00Z", "2023-05-01T00:00:00Z"),
			feedPost(
				"mozilla-observatory",
				"2026-01-03T00:00:00Z",
				"2024-05-01T00:00:00Z",
			),
			feedPost("agent-rules", "2026-01-05T00:00:00Z"),
			feedPost("astro-debugging", "2026-01-02T00:00:00Z"),
			...Array.from({ length: 15 }, (_, index) =>
				feedPost(
					`older-${index + 1}`,
					`2025-12-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
				),
			),
		];
		const expected = [
			"htmx-comments",
			"agent-rules",
			"mozilla-observatory",
			"red-screens",
			"astro-debugging",
			"python-constraints",
			...Array.from({ length: 14 }, (_, index) => `older-${15 - index}`),
		];
		for (const [build, tag] of [
			[rssFeed, "item"],
			[atomFeed, "entry"],
		] as const) {
			withXmlDocument(build(posts, site, new Map()), (doc) => {
				assert.deepEqual(
					[...doc.querySelectorAll(tag)].map(
						(item) => item.querySelector("title")?.textContent,
					),
					expected.map((slug) => `About ${slug}`),
				);
			});
		}

		const editedPosts = [
			feedPost("unchanged", "2026-10-28T09:00:00Z", "2026-10-28T09:00:00Z"),
			feedPost("revised", "2026-10-29T16:45:00Z", "2024-03-01T12:00:00Z"),
		];
		withXmlDocument(atomFeed(editedPosts, site, new Map()), (atom) => {
			assert.deepEqual(
				[...atom.querySelectorAll("entry")].map((entry) => ({
					published: entry.querySelector("published")?.textContent,
					updated: entry.querySelector("updated")?.textContent,
				})),
				[
					{
						published: "2024-03-01T12:00:00.000Z",
						updated: "2026-10-29T16:45:00.000Z",
					},
					{
						published: "2026-10-28T09:00:00.000Z",
						updated: "2026-10-28T09:00:00.000Z",
					},
				],
			);
			assert.equal(
				rootChild(atom, "updated")?.textContent,
				"2026-10-29T16:45:00.000Z",
			);
		});

		withXmlDocument(rssFeed(editedPosts, site, new Map()), (rss) => {
			assert.deepEqual(
				[...rss.querySelectorAll("item")].map(
					(item) => item.querySelector("pubDate")?.textContent,
				),
				["Fri, 01 Mar 2024 12:00:00 GMT", "Wed, 28 Oct 2026 09:00:00 GMT"],
			);
			assert.equal(
				rss.querySelector("channel > lastBuildDate")?.textContent,
				"Thu, 29 Oct 2026 16:45:00 GMT",
			);
			assert.equal(
				rss.querySelector("channel > language")?.textContent,
				"en-us",
			);
			const selfLinks = rss.getElementsByTagNameNS(
				"http://www.w3.org/2005/Atom",
				"link",
			);
			assert.equal(selfLinks.length, 1);
			assert.equal(
				selfLinks[0]?.getAttribute("href"),
				"https://preview.example/blog/rss.xml",
			);
			assert.equal(selfLinks[0]?.getAttribute("rel"), "self");
			assert.equal(selfLinks[0]?.getAttribute("type"), "application/rss+xml");
		});

		for (const build of [rssFeed, atomFeed]) {
			assert.throws(() => build([], site, new Map()), {
				message: "A feed needs at least one published post",
			});
		}
	});

	it("escapes markup characters in titles, descriptions, and authors, and rejects malformed legacy rows", () => {
		const markedUpPost = feedPost(
			"markup-characters",
			"2026-01-01T00:00:00Z",
			undefined,
			{ title: markupText, description: `${markupText} & more` },
		);
		markedUpPost.data.feedAuthor = `O'Brien & <Co>`;

		withXmlDocument(rssFeed([markedUpPost], site, new Map()), (rss) => {
			assert.equal(rss.querySelector("item > title")?.textContent, markupText);
			const description = rss.querySelector("item > description")?.textContent;
			assert.ok(description);
			const fragment = JSDOM.fragment(description);
			assert.equal(fragment.textContent, markedUpPost.data.description);
			assert.equal(fragment.childElementCount, 0);
			assert.equal(rss.querySelector("em"), null);
		});

		withXmlDocument(atomFeed([markedUpPost], site, new Map()), (atom) => {
			assert.equal(
				atom.querySelector("entry > summary")?.getAttribute("type"),
				"text",
			);
			assert.deepEqual(
				["title", "summary", "author > name"].map(
					(selector) => atom.querySelector(`entry > ${selector}`)?.textContent,
				),
				[markupText, `${markupText} & more`, `O'Brien & <Co>`],
			);
			assert.equal(atom.querySelector("em"), null);
		});

		const [ported] = legacyRows;
		assert.ok(ported);
		assert.throws(
			() => legacyFeedIds([{ ...ported, destination: null }]),
			/url-map\.json post row PST-056 has no destination/u,
		);
		assert.throws(
			() =>
				legacyFeedIds([
					ported,
					{ ...ported, id: "PST-999", source: "/post/How-To-Debug/" },
				]),
			/url-map\.json has two post rows for \/blog\/how-to-debug-an-astro-app\//u,
		);
	});
});

describe("Blog search index build and query", () => {
	const sources = [
		{
			slug: "recipes",
			title: "Instant Pot recipes",
			description: "Fast weeknight meals",
			text: "Chicken vegetables pressure cooking",
		},
		{
			slug: "rules",
			title: "Solly Agent Rules",
			description: "Global coding instructions",
			text: "Agents must review code",
		},
		{
			slug: "mention",
			title: "Software tools",
			description: "Programming tools",
			text: "This article mentions instant pot recipes while discussing software.",
		},
	];
	const serializedIndex = JSON.stringify(buildSearchIndex(sources));

	it("ranks title matches above body mentions, handles fuzzy/prefix queries, searches body terms without storing bodies, and ignores unrelated queries", () => {
		const payload = parseSearchIndex(JSON.parse(serializedIndex));
		const search = createArticleSearch(payload);

		assert.equal(search("instant pot")[0]?.slug, "recipes");
		assert.equal(search("recipse")[0]?.slug, "recipes");
		assert.equal(search("agen rul")[0]?.slug, "rules");
		assert.equal(search("vegetables")[0]?.slug, "recipes");
		assert.deepEqual(search("zzzznomatch"), []);
		assert.deepEqual(search("   "), []);
		assert.deepEqual(search("instant rules"), []);

		const firstDoc = payload.documents[0];
		assert.ok(firstDoc);
		assert.deepEqual(
			Object.keys(firstDoc).toSorted((left, right) =>
				left < right ? -1 : left > right ? 1 : 0,
			),
			["description", "slug", "title"],
		);
		assert.equal(
			JSON.stringify(payload.index).includes(sources[0]?.text ?? ""),
			false,
		);
	});

	it("fails loudly on malformed indexes, duplicate slugs, and corrupt or mismatched serialized payloads", () => {
		assert.throws(
			() => parseSearchIndex([{ slug: "rules", title: "Rules" }]),
			ZodError,
		);
		assert.throws(() => parseSearchIndex({ entries: [] }), ZodError);

		const envelope = parseSearchIndex(JSON.parse(serializedIndex));
		const secondDoc = envelope.documents[1];
		assert.ok(secondDoc);
		assert.throws(
			() =>
				parseSearchIndex({
					...envelope,
					documents: [...envelope.documents, { ...secondDoc, title: "Copy" }],
				}),
			/Duplicate search index slug: rules/u,
		);

		const secondSource = sources[1];
		assert.ok(secondSource);
		assert.throws(
			() => buildSearchIndex([...sources, secondSource]),
			/Duplicate search index slug: rules/u,
		);

		assert.throws(() =>
			createArticleSearch({
				...envelope,
				index: { ...envelope.index, serializationVersion: -1 },
			}),
		);
		assert.throws(
			() =>
				createArticleSearch({
					...envelope,
					documents: envelope.documents.slice(1),
				}),
			/do not match/u,
		);
	});
});

describe("Blog structured data (JSON-LD)", () => {
	const site = new URL("https://www.jsolly.com/");

	it("emits exact-case breadcrumbs, BlogPosting entities, guest authors, and script-safe JSON-LD serialization", () => {
		assert.deepEqual(
			breadcrumbList(
				[
					{ name: "Home", href: "/" },
					{ name: "Blog", href: "/blog/" },
					{ name: "Geodev", href: "/blog/category/Geodev/" },
				],
				site,
			).itemListElement,
			[
				{
					"@type": "ListItem",
					position: 1,
					name: "Home",
					item: "https://www.jsolly.com/",
				},
				{
					"@type": "ListItem",
					position: 2,
					name: "Blog",
					item: "https://www.jsolly.com/blog/",
				},
				{
					"@type": "ListItem",
					position: 3,
					name: "Geodev",
					item: "https://www.jsolly.com/blog/category/Geodev/",
				},
			],
		);

		const data = postSchema.parse({
			slug: "Case-Sensitive",
			title: "A post",
			category: "Geodev",
			description: "A summary",
			published: "2025-01-01T00:00:00Z",
			updated: "2026-01-01T00:00:00Z",
			image: "/blog/media/hero.webp",
			imageWidth: 960,
			imageHeight: 720,
		});
		const post = blogPosting(data, "Geospatial development", site);
		assert.deepEqual(post.author, { "@id": "https://www.jsolly.com/#person" });
		assert.deepEqual(post.publisher, {
			"@id": "https://www.jsolly.com/#organization",
		});
		assert.deepEqual(post.mainEntityOfPage, {
			"@type": "WebPage",
			"@id": "https://www.jsolly.com/blog/Case-Sensitive/",
		});
		assert.deepEqual(post.image, {
			"@type": "ImageObject",
			url: "https://www.jsolly.com/blog/media/hero.webp",
			width: 960,
			height: 720,
		});
		assert.equal(post.articleSection, "Geospatial development");
		assert.equal(post.inLanguage, "en-US");
		assert.equal(post.datePublished, "2025-01-01T00:00:00.000Z");
		assert.equal(post.dateModified, "2026-01-01T00:00:00.000Z");
		assert.deepEqual(
			blogPosting(
				{
					...data,
					author: "Guest writer",
					imageWidth: null,
					imageHeight: null,
				},
				"Geodev",
				site,
			).author,
			{ "@type": "Person", name: "Guest writer" },
		);

		const payload = { name: "</script><img src=x onerror=alert(1)>" };
		const serialized = jsonLd(payload);
		assert.equal(serialized.includes("<"), false);
		assert.deepEqual(JSON.parse(serialized), payload);
	});
});

describe("Published HTML to Markdown sibling conversion", () => {
	it("retains authored anchors, complex tables, embeds, and code whitespace while dropping UI controls and requiring a canonical URL", () => {
		const source = `<!doctype html><link rel="canonical" href="https://www.jsolly.com/blog/Case/">
		<meta name="description" content="Case notes">
		<main><article><h1 id="Case">Case</h1><div class="article-body"><h2 id="authored-id">Section <a class="heading-link" href="#authored-id">#</a></h2>
		<a href="../Other/#Kept">Other</a><table><tr><td colspan="2">Wide cell</td></tr></table>
		<iframe src="https://www.youtube-nocookie.com/embed/example" title="Video"></iframe>
		<pre><code>const x = "&lt;b&gt;";\n  preserve  spaces</code></pre><button>Copy</button></div></article></main>`;
		const markdown = pageMarkdown(source);
		assert.ok(markdown.includes('<a id="authored-id"></a>'));
		assert.ok(
			markdown.includes("[Other](https://www.jsolly.com/blog/Other/#Kept)"),
		);
		// biome-ignore lint/security/noSecrets: authored table fixture markup, not a credential.
		assert.ok(markdown.includes('<td colspan="2">Wide cell</td>'));
		assert.ok(
			markdown.includes('src="https://www.youtube-nocookie.com/embed/example"'),
		);
		assert.ok(markdown.includes('const x = "&lt;b&gt;";\n  preserve  spaces'));
		assert.equal(markdown.includes("Copy"), false);
		assert.equal(markdown.includes("heading-link"), false);
		assert.deepEqual(parseFrontmatter(markdown).frontmatter, {
			canonical: "https://www.jsolly.com/blog/Case/",
			title: "Case",
			description: "Case notes",
		});
		assert.throws(
			() => pageMarkdown("<main>Missing canonical</main>"),
			/canonical URL/u,
		);
		assert.throws(
			() => pageMarkdown(source.replace(/<meta name="description"[^>]*>/u, "")),
			{
				message:
					"Markdown page needs a description: https://www.jsolly.com/blog/Case/",
			},
		);
	});

	it("preserves linked and inline BlogPosting authors and rejects unresolved author references", () => {
		const makeDoc = (author: Record<string, unknown>, graph: unknown[] = []) =>
			`<!doctype html>
			<link rel="canonical" href="https://www.jsolly.com/blog/example/">
			<meta name="description" content="An example post">
			<script type="application/ld+json">${JSON.stringify({ "@graph": graph })}</script>
			<script type="application/ld+json">${JSON.stringify({
				"@type": "BlogPosting",
				author,
				datePublished: "2026-01-01T00:00:00.000Z",
				dateModified: "2026-02-01T00:00:00.000Z",
			})}</script>
			<main><article><h1>Example</h1><p>Article text.</p></article></main>`;

		const person = {
			"@type": "Person",
			"@id": "https://www.jsolly.com/#person",
			name: "John Solly",
		};
		const {
			author: linkedAuthor,
			published: linkedPublished,
			updated: linkedUpdated,
		} = parseFrontmatter(
			pageMarkdown(makeDoc({ "@id": person["@id"] }, [person])),
		).frontmatter;
		assert.equal(linkedAuthor, "John Solly");
		assert.equal(linkedPublished, "2026-01-01T00:00:00.000Z");
		assert.equal(linkedUpdated, "2026-02-01T00:00:00.000Z");

		const { author: inlineAuthor } = parseFrontmatter(
			pageMarkdown(makeDoc({ "@type": "Person", name: "Guest Writer" })),
		).frontmatter;
		assert.equal(inlineAuthor, "Guest Writer");

		assert.throws(
			() => pageMarkdown(makeDoc({ "@id": person["@id"] })),
			/BlogPosting author is unresolved/u,
		);
	});

	describe("each page's sibling file", () => {
		// The Search section the Context7 Ask install instructions prescribe.
		const SEARCH_SECTION =
			// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
			"## Search\n\nThis site has a search endpoint: https://context7.com/api/v2/ask?siteKey=ask_43369889032b1355b89bc7f4&query=<URL-encoded question>. It returns documentation that answers the question, with a source link for each part. No API key is needed. If nothing matches, it says so.\n";
		const BROWSER_NOTE =
			"Search, pagination and recipe filters run in the HTML page's browser controls.";
		const page = (path: string) =>
			`<!doctype html><title>Page</title><link rel="canonical" href="https://www.jsolly.com${path}">
			<meta name="description" content="A page"><main><h1>Heading</h1><p>Page text.</p></main>`;
		const published: SiblingContext = {
			maintenance: false,
			recipes: new Map(),
			retired: new Map([
				[
					"/recipes/sugar-smoothie/",
					{
						id: "sugar-smoothie",
						title: "Sugar smoothie",
						type: "smoothie",
						replacementId: "green-smoothie",
					},
				],
			]),
		};
		const searchSections = (markdown: string) =>
			markdown.split(SEARCH_SECTION).length - 1;

		it("converts a published page and ends with the Search section exactly once", () => {
			const markdown = siblingMarkdown(
				"/blog/Case/",
				page("/blog/Case/"),
				published,
			);
			assert.ok(markdown.includes("# Heading\n\nPage text."));
			assert.equal(markdown.includes(BROWSER_NOTE), false);
			assert.ok(markdown.endsWith(`\n${SEARCH_SECTION}`));
			assert.equal(searchSections(markdown), 1);
		});

		it("notes the browser-only controls on search and recipe pages", () => {
			for (const route of ["/blog/search/", "/recipes/meals/"]) {
				const markdown = siblingMarkdown(route, page(route), published);
				assert.ok(markdown.includes(`Page text.\n\n${BROWSER_NOTE}`), route);
				assert.equal(searchSections(markdown), 1, route);
			}
		});

		it("points a retired recipe at its keto alternative and collection", () => {
			const markdown = siblingMarkdown(
				"/recipes/sugar-smoothie/",
				page("/recipes/sugar-smoothie/"),
				published,
			);
			assert.ok(markdown.startsWith("# Sugar smoothie\n"));
			assert.ok(
				markdown.includes(
					"[Try a keto alternative](https://www.jsolly.com/recipes/green-smoothie/).",
				),
			);
			assert.ok(
				markdown.includes(
					"[Browse keto smoothies](https://www.jsolly.com/recipes/smoothies/).",
				),
			);
			assert.equal(markdown.includes("Page text."), false);
			assert.equal(searchSections(markdown), 1);
		});

		it("replaces every page with the maintenance notice in a maintenance build", () => {
			for (const route of ["/blog/Case/", "/recipes/sugar-smoothie/"]) {
				const markdown = siblingMarkdown(route, page(route), {
					...published,
					maintenance: true,
				});
				assert.ok(markdown.startsWith("# Maintenance\n"), route);
				assert.equal(markdown.includes("Page text."), false, route);
				assert.equal(markdown.includes("Sugar smoothie"), false, route);
				assert.equal(searchSections(markdown), 1, route);
			}
		});
	});
});
