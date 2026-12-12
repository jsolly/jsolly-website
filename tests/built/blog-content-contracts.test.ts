import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	copyFile,
	readdir,
	readFile,
	realpath,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterAll, beforeAll, it } from "vitest";
import { stringify } from "yaml";
import {
	CATEGORIES_DIR,
	DEFAULT_IMAGE,
	POSTS_DIR,
} from "../../src/lib/blog/constants.ts";
import { exists, readBuilt, routeManifest } from "./pages.mjs";
import { createTempCopy, requireSuccess } from "./temp-copy.mjs";

// Blog content contracts over an isolated temp copy of the working tree:
// verifies PagesCMS frontmatter compatibility, CMS media uploads under
// /blog/media/, empty active category rendering, and zero-byte draft exclusion
// across both `astro build` and `build/markdown-build.mjs`.
const SITE = "https://www.jsolly.com";

interface PostDraftInput {
	body: string;
	[key: string]: unknown;
}

type TempCopy = Awaited<ReturnType<typeof createTempCopy>>;

function serializePost(post: PostDraftInput): string {
	const { body, ...metadata } = post;
	return `---\n${stringify(metadata, { lineWidth: 0, compat: "yaml-1.1" })}---\n\n${body.trim()}\n`;
}

// A post file as hosted PagesCMS writes it: plain unquoted values (timestamps
// included), a list as `- item` lines, and no key for an empty optional field.
function cmsSource({ body, ...fields }: PostDraftInput): string {
	const lines = Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.flatMap(([key, value]) =>
			Array.isArray(value)
				? [`${key}:`, ...value.map((item) => `  - ${String(item)}`)]
				: [`${key}: ${String(value)}`],
		);
	return `---\n${lines.join("\n")}\n---\n${body}`;
}

const CMS_POST = {
	slug: "cms-contract",
	title: "CMS source compatibility",
	category: "Geodev",
	description: "Test the actual authoring format.",
	draft: false,
	published: "2026-10-02T14:00:23.123456-04:00",
	updated: "2026-10-02T14:00:23.123456-04:00",
	body: "<p>Retain this source.</p>\n\n<pre><code>  keep indentation\n</code></pre>\n",
};

const UPLOAD = "/blog/media/cms-upload.webp";
const EMPTY_CATEGORY = "empty-category-contract";

// A draft whose slug, text and update time appear nowhere else. Its update
// time is later than every real post's, so a leak into a feed, sitemap
// lastmod, or Markdown sibling would expose it.
const DRAFT_SLUG = `draft-contract-${randomUUID()}`;
const DRAFT_SECRET = "draft-contract-private-sentinel-20261002";
const DRAFT_UPDATED = "2030-01-02T03:04:05";
const DRAFT = serializePost({
	slug: DRAFT_SLUG,
	title: DRAFT_SECRET,
	body: `<p>${DRAFT_SECRET}</p>`,
	description: DRAFT_SECRET,
	category: "Geodev",
	draft: true,
	published: "2026-10-02T00:00:00Z",
	updated: `${DRAFT_UPDATED}Z`,
});

// Published, with the upload as its image and in its body, and relating the
// draft: a related draft must stay hidden from the rendered related cards.
const IMAGE_POST = {
	slug: "cms-image-contract",
	title: "CMS image upload",
	category: "Geodev",
	description: "A post whose images are CMS uploads.",
	draft: false,
	image: UPLOAD,
	imageAlt: "An upload",
	published: "2026-10-03T09:00:00Z",
	updated: "2026-10-03T09:00:00Z",
	related: [DRAFT_SLUG],
	body: `<p>Uploaded through the CMS.</p>\n\n<p><img src="${UPLOAD}" alt="An upload"></p>\n`,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function prop(record: Record<string, unknown>, key: string): unknown {
	return record[key];
}

function structuredData(document: Document): Record<string, unknown> {
	const found = [
		...document.querySelectorAll('script[type="application/ld+json"]'),
	]
		.map((script): unknown => JSON.parse(script.textContent))
		.filter(isRecord)
		.find((value) => value["@type"] === "BlogPosting");
	if (!found) {
		throw new Error("Expected BlogPosting JSON-LD");
	}
	return found;
}

async function filesContaining(
	dir: string,
	markers: Buffer[],
): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true });
	const leaks = await Promise.all(
		entries
			.filter((entry) => entry.isFile())
			.map(async (entry) => {
				const file = join(entry.parentPath, entry.name);
				const bytes = await readFile(file);
				return markers.some((marker) => bytes.includes(marker))
					? [file.slice(dir.length + 1)]
					: [];
			}),
	);
	return leaks.flat();
}

async function runMarkdownBuild(dir: string) {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of ["DEV", "PROD", "MODE", "MAINTENANCE_MODE"]) {
		Reflect.deleteProperty(env, key);
	}
	// Resolve symlinks (e.g. macOS /var -> /private/var) so argv[1] matches
	// fileURLToPath(import.meta.url) inside build/markdown-build.mjs.
	const script = await realpath(join(dir, "build/markdown-build.mjs"));
	const result = spawnSync(process.execPath, [script], {
		cwd: dir,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		env: {
			...env,
			NODE_ENV: "production",
			NO_COLOR: "1",
			FORCE_COLOR: "0",
		},
	});
	if (result.error) {
		throw result.error;
	}
	return {
		command: `node build/markdown-build.mjs in ${dir}`,
		status: result.status,
		output: stripVTControlCharacters(`${result.stdout}${result.stderr}`),
	};
}

let copy: TempCopy | undefined;
let built: {
	cms: {
		heading: string;
		code: string | null;
		time: string | null;
		author: unknown;
		image: string | null;
	};
	draft: {
		leaks: string[];
		routeBuilt: boolean;
		markdownBuilt: boolean;
		publishedMarkdownBuilt: boolean;
		manifestListsPublished: boolean;
		manifestDraftRoutes: string[];
		markdownManifestListsPublished: boolean;
		markdownManifestDraftRoutes: [string, string][];
		relatedSection: boolean;
	};
	image: {
		page: {
			hero: string | null;
			body: (string | null)[];
			social: string | null;
			structured: unknown;
		};
		card: string | null;
		uploadBuilt: boolean;
	};
	emptyCategory: {
		title: string | null;
		cards: number;
		notice: boolean;
	};
};

beforeAll(async () => {
	const activeCopy = await createTempCopy("content-contracts");
	copy = activeCopy;
	const dist = join(activeCopy.dir, "dist");
	const readCopy = <T>(path: string, read: (document: Document) => T) =>
		readBuilt(path, read, dist);
	const writePost = (slug: string, source: string) =>
		writeFile(join(activeCopy.dir, POSTS_DIR, `${slug}.md`), source, {
			flag: "wx",
		});

	await writeFile(
		join(activeCopy.dir, CATEGORIES_DIR, `${EMPTY_CATEGORY}.json`),
		JSON.stringify({
			slug: EMPTY_CATEGORY,
			name: "Empty category fixture",
			description: "No published posts.",
		}),
		{ flag: "wx" },
	);
	await writePost(CMS_POST.slug, cmsSource(CMS_POST));
	await writePost(IMAGE_POST.slug, cmsSource(IMAGE_POST));
	await writePost(DRAFT_SLUG, DRAFT);
	await copyFile(
		join(activeCopy.dir, "public", DEFAULT_IMAGE),
		join(activeCopy.dir, "public", UPLOAD),
	);
	requireSuccess(activeCopy.astroBuild());
	requireSuccess(await runMarkdownBuild(activeCopy.dir));

	const [cms, draft, image, emptyCategory] = await Promise.all([
		readCopy(`blog/${CMS_POST.slug}`, (document) => {
			const h1 = document.querySelector("h1");
			if (!h1) throw new Error("CMS post has no h1");
			const heading = h1.cloneNode(true);
			const ElementCtor = document.defaultView?.Element;
			if (ElementCtor && heading instanceof ElementCtor) {
				heading.querySelector(".heading-link")?.remove();
			}
			const ld = structuredData(document);
			const author = prop(ld, "author");
			return {
				heading: heading.textContent ?? "",
				code:
					document.querySelector(".article-body pre code")?.textContent ?? null,
				time: document.querySelector("time")?.getAttribute("datetime") ?? null,
				author: isRecord(author) ? author["@id"] : null,
				image:
					document.querySelector("img.article-hero")?.getAttribute("src") ??
					null,
			};
		}),
		(async () => {
			const routes: string[] = await routeManifest(activeCopy.dir);
			const manifestModule: { markdownRoutes: [string, string][] } =
				await import(
					pathToFileURL(join(activeCopy.dir, "src/generated/route-manifest.js"))
						.href
				);
			const { markdownRoutes } = manifestModule;
			return {
				leaks: await filesContaining(
					dist,
					[DRAFT_SLUG, DRAFT_SECRET, DRAFT_UPDATED].map((marker) =>
						Buffer.from(marker),
					),
				),
				routeBuilt: await exists(join(dist, "blog", DRAFT_SLUG)),
				markdownBuilt: await exists(join(dist, "blog", `${DRAFT_SLUG}.md`)),
				publishedMarkdownBuilt: await exists(
					join(dist, "blog", `${IMAGE_POST.slug}.md`),
				),
				manifestListsPublished: routes.includes(`/blog/${IMAGE_POST.slug}/`),
				manifestDraftRoutes: routes.filter((route) =>
					route.includes(DRAFT_SLUG),
				),
				markdownManifestListsPublished: markdownRoutes.some(
					([key, file]) =>
						key === `/blog/${IMAGE_POST.slug}` &&
						file === `/blog/${IMAGE_POST.slug}.md`,
				),
				markdownManifestDraftRoutes: markdownRoutes.filter(
					([key, file]) =>
						key.includes(DRAFT_SLUG) || file.includes(DRAFT_SLUG),
				),
				relatedSection: await readCopy(
					`blog/${IMAGE_POST.slug}`,
					(document) => document.querySelector(".related-posts") !== null,
				),
			};
		})(),
		(async () => {
			const page = await readCopy(`blog/${IMAGE_POST.slug}`, (document) => {
				const ld = structuredData(document);
				const imageField = prop(ld, "image");
				return {
					hero:
						document.querySelector("img.article-hero")?.getAttribute("src") ??
						null,
					body: [...document.querySelectorAll(".article-body img")].map((img) =>
						img.getAttribute("src"),
					),
					social:
						document
							.querySelector('meta[property="og:image"]')
							?.getAttribute("content") ?? null,
					structured: isRecord(imageField) ? prop(imageField, "url") : null,
				};
			});
			const card: string | null = await readCopy(
				"blog/all-posts",
				(document) =>
					document
						.querySelector(`a.post-card-link[href="/blog/${IMAGE_POST.slug}/"]`)
						?.closest("article")
						?.querySelector("img")
						?.getAttribute("src") ?? null,
			);
			const [builtUpload, upload] = await Promise.all([
				readFile(join(dist, UPLOAD)),
				readFile(join(activeCopy.dir, "public", UPLOAD)),
			]);
			return { page, card, uploadBuilt: builtUpload.equals(upload) };
		})(),
		readCopy(`blog/category/${EMPTY_CATEGORY}`, (document) => ({
			title: document.querySelector("h1")?.textContent ?? null,
			cards: document.querySelectorAll(".post-card").length,
			notice:
				document
					.querySelector("main")
					?.textContent.includes("No posts in this category yet.") ?? false,
		})),
	]);
	built = { cms, draft, image, emptyCategory };
});

afterAll(async () => {
	await copy?.remove();
});

it("a post saved by PagesCMS builds with its title, preformatted indentation, exact timestamps and the default author intact", () => {
	assert.deepEqual(built.cms, {
		heading: "CMS source compatibility",
		code: "  keep indentation\n",
		time: "2026-10-02T18:00:23.123Z",
		author: `${SITE}/#person`,
		image: DEFAULT_IMAGE,
	});
});

it("a draft leaves zero bytes across dist/ (HTML and Markdown siblings), is excluded from routes and markdownRoutes, and renders no related card", () => {
	assert.deepEqual(built.draft, {
		leaks: [],
		routeBuilt: false,
		markdownBuilt: false,
		publishedMarkdownBuilt: true,
		manifestListsPublished: true,
		manifestDraftRoutes: [],
		markdownManifestListsPublished: true,
		markdownManifestDraftRoutes: [],
		relatedSection: false,
	});
});

it("a CMS image under /blog/media/ is served from jsolly.com as the post image and in the post body", () => {
	assert.deepEqual(built.image, {
		page: {
			hero: UPLOAD,
			body: [UPLOAD],
			social: `${SITE}${UPLOAD}`,
			structured: `${SITE}${UPLOAD}`,
		},
		card: UPLOAD,
		uploadBuilt: true,
	});
});

it("an active category with no published posts renders its empty state in an isolated fixture", () => {
	assert.deepEqual(built.emptyCategory, {
		title: "Empty category fixture",
		cards: 0,
		notice: true,
	});
});
