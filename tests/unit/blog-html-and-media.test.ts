import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "astro/markdown";
import { JSDOM } from "jsdom";
import sharp from "sharp";
import ts from "typescript";
import { describe, it, type TestContext } from "vitest";
import { parseDocument } from "yaml";
import { z } from "zod";
import { checkBlogMedia } from "../../build/check-blog-media.mjs";
import {
	CATEGORIES_DIR,
	DEFAULT_IMAGE,
	LEGACY_FRONTMATTER_KEYS,
	POSTS_DIR,
} from "../../src/lib/blog/constants.ts";
import { articleHtml, headingId, plainText } from "../../src/lib/blog/html.ts";
import imageVariantsManifest from "../../src/lib/blog/image-variants.json" with {
	type: "json",
};
import { imageUrl, responsiveImage } from "../../src/lib/blog/images.ts";
import { parsePost } from "../../src/lib/blog/post-loader.ts";
import {
	categorySchema,
	postSchema,
	SLUG,
} from "../../src/lib/blog/schemas.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const POSTS = join(ROOT, POSTS_DIR);
const PUBLIC = join(ROOT, "public");
const COVER_WEBP = join(PUBLIC, "blog/media/default.webp");
const UNMANAGED_KEYS = new Set<string>(LEGACY_FRONTMATTER_KEYS);

const MD_IMG_RE = /!\[[^\]]*\]\((?<url>[^\s)]+)/gu;

const TYPE_SAMPLES: Record<string, unknown> = {
	string: "Geodev",
	text: "Some text",
	boolean: true,
	number: 640,
	reference: "Geodev",
	code: "<p>Body</p>",
};
const PATTERN_SAMPLES = [
	"2026-10-02T14:00:23.123456-04:00",
	DEFAULT_IMAGE,
	"Geodev",
];

const fieldSchema = z.object({
	name: z.string(),
	type: z.string(),
	required: z.boolean().optional(),
	default: z.unknown().optional(),
	description: z.string().optional(),
	pattern: z.string().optional(),
	options: z
		.object({
			collection: z.string().optional(),
			value: z.string().optional(),
			multiple: z.boolean().optional(),
			format: z.string().optional(),
		})
		.optional(),
});

const pagesSchema = z.object({
	media: z.object({
		input: z.string(),
		output: z.string(),
		extensions: z.array(z.string()),
		categories: z.array(z.string()).optional(),
	}),
	settings: z.object({ content: z.object({ merge: z.boolean() }) }),
	content: z.array(
		z.object({
			name: z.string(),
			path: z.string(),
			format: z.string(),
			filename: z.string(),
			fields: z.array(fieldSchema),
		}),
	),
});

const biomeConfigSchema = z.object({
	overrides: z
		.array(
			z.object({
				includes: z.array(z.string()).optional(),
				formatter: z.object({ enabled: z.boolean().optional() }).optional(),
			}),
		)
		.optional(),
});

async function loadPagesConfig() {
	const document = parseDocument(
		await readFile(join(ROOT, ".pages.yml"), "utf8"),
	);
	const [error] = document.errors;
	if (error) throw error;
	const config = pagesSchema.parse(document.toJS());
	const collection = (name: string) => {
		const found = config.content.find((entry) => entry.name === name);
		if (!found) throw new Error(`Missing CMS collection ${name}`);
		const field = (fieldName: string) => {
			const match = found.fields.find((entry) => entry.name === fieldName);
			if (!match) throw new Error(`Missing CMS field ${name}.${fieldName}`);
			return match;
		};
		return { ...found, field };
	};
	return { ...config, collection };
}

function fieldPattern(field: z.infer<typeof fieldSchema>) {
	if (!field.pattern) throw new Error(`Missing CMS pattern on ${field.name}`);
	// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Test compiles the reviewed PagesCMS field pattern from repository configuration.
	return new RegExp(field.pattern, "u");
}

function pagesCmsSlug(value: string) {
	return value
		.replaceAll("-", " ")
		.replace(/[^A-Za-z0-9\s]/gu, "")
		.trim()
		.replace(/\s+/gu, "-")
		.toLowerCase();
}

async function readDir(dir: string, extension: string) {
	const names = (await readdir(join(ROOT, dir))).filter((name) =>
		name.endsWith(extension),
	);
	return Promise.all(
		names.map(async (name) => ({
			name,
			source: await readFile(join(ROOT, dir, name), "utf8"),
		})),
	);
}

async function nestedUpload(t: TestContext) {
	const media = await mkdtemp(join(tmpdir(), "blog-media-"));
	t.onTestFinished(() => rm(media, { recursive: true, force: true }));
	const album = join(media, "album");
	await mkdir(album);
	return { media, album };
}

describe("Article HTML sanitization, heading anchors, and embeds", () => {
	it("generates legacy heading IDs, accessible anchor labels, deduplicated non-heading IDs, and rewritten TOC fragments", () => {
		assert.equal(
			plainText("<p>A &amp; B &#x27;quoted&#x27;</p>"),
			"A & B 'quoted'",
		);
		assert.equal(
			headingId(plainText("<h2>A &amp; B: Example</h2>")),
			"a--b-example",
		);

		const simple = JSDOM.fragment(articleHtml("<h2>A &amp; B: Example</h2>"));
		assert.equal(simple.querySelector("h2")?.id, "a--b-example");

		const quoted = JSDOM.fragment(articleHtml('<h2>A &amp; "B"</h2>'));
		assert.equal(
			quoted.querySelector("a.heading-link")?.getAttribute("aria-label"),
			'Link to "A & "B""',
		);

		const imageOnly = JSDOM.fragment(
			articleHtml('<h2><img src="/blog/media/x.webp" alt=""></h2>'),
		);
		assert.equal(
			imageOnly.querySelector("a.heading-link")?.getAttribute("aria-label"),
			"Link to this heading",
		);

		const authoredIds = JSDOM.fragment(
			articleHtml(
				// biome-ignore lint/security/noSecrets: an HTML fixture, not credential material.
				'<p id="terms">Intro paragraph</p><p id="kept">Independent anchor</p><h2 id="Intro">Introduction</h2><h2 id="terms">Intro</h2><h2 id="terms">Terms</h2>',
			),
		);
		const paragraphs = [...authoredIds.querySelectorAll("p")];
		assert.equal(paragraphs[0]?.getAttribute("id"), null);
		assert.equal(paragraphs[1]?.id, "kept");
		assert.deepEqual(
			[...authoredIds.querySelectorAll("h2")].map((h) => h.id),
			["introduction", "intro", "terms"],
		);
		assert.equal(authoredIds.querySelectorAll("a.heading-link").length, 3);

		const toc = JSDOM.fragment(
			articleHtml(
				'<ol><li><a href="#on-chain/off-chain">On-chain</a></li><li><a href="#kept">Kept</a></li></ol><h3 id="on-chain/off-chain">On-chain/off-chain</h3><p id="kept">Kept</p>',
			),
		);
		const tocLinks = [...toc.querySelectorAll("ol a")];
		assert.equal(tocLinks[0]?.getAttribute("href"), "#on-chainoff-chain");
		assert.equal(tocLinks[1]?.getAttribute("href"), "#kept");
		assert.equal(toc.querySelector("h3")?.id, "on-chainoff-chain");
	});

	it("strips executable HTML, restricts inline styles, adds rel=noopener noreferrer, and hardens embeds and images", () => {
		const rendered = JSDOM.fragment(
			articleHtml(
				// biome-ignore lint/security/noSecrets: an HTML fixture, not credential material.
				'<script>alert(1)</script><img src="/blog/media/test.webp" onerror="alert(2)"><a href="javascript:alert(3)">bad</a><a href="https://example.com/" rel="opener">Example</a><iframe src="https://evil.example/test"></iframe><iframe src="https://www.youtube-nocookie.com/embed/example"></iframe><iframe src="/notebooks/stac_landsat.html"></iframe><table><tr><td>kept</td></tr></table>',
			),
		);
		assert.equal(rendered.querySelector("script"), null);
		assert.equal(rendered.querySelector("table td")?.textContent, "kept");
		const img = rendered.querySelector("img");
		assert.equal(img?.getAttribute("onerror"), null);
		const links = [...rendered.querySelectorAll("a")];
		assert.equal(links[0]?.getAttribute("href"), null);
		assert.equal(links[1]?.getAttribute("href"), "https://example.com/");
		assert.equal(links[1]?.getAttribute("rel"), "noopener noreferrer");

		const iframes = [...rendered.querySelectorAll("iframe")];
		assert.deepEqual(
			iframes.map((frame) => ({
				src: frame.getAttribute("src"),
				title: frame.getAttribute("title"),
				loading: frame.getAttribute("loading"),
			})),
			[
				{ src: null, title: "Embedded article content", loading: "lazy" },
				{
					src: "https://www.youtube-nocookie.com/embed/example",
					title: "Embedded article content",
					loading: "lazy",
				},
				{
					src: "/notebooks/stac_landsat.html",
					title: "Embedded article content",
					loading: "lazy",
				},
			],
		);

		const imageFragment = JSDOM.fragment(
			articleHtml(
				[
					'<img src="/blog/media/upload.webp">',
					'<img src="">',
					'<img src="default.webp">',
					'<img src="http://example.com/x.jpg">',
					'<img src="/images/x.jpg">',
					'<img src="/blog/media/test.webp">',
				].join(""),
			),
		);
		assert.deepEqual(
			[...imageFragment.querySelectorAll("img")].map((node) =>
				node.getAttribute("src"),
			),
			[
				"/blog/media/upload.webp",
				"/blog/media/default.webp",
				"/blog/media/default.webp",
				"http://example.com/x.jpg",
				"/images/x.jpg",
				"/blog/media/test.webp",
			],
		);

		const styled = JSDOM.fragment(
			articleHtml(
				[
					'<h2 style="margin-left:0px;">Twitter</h2>',
					'<ul style="list-style-type:disc;"><li style="list-style-type:disc;">Item</li></ul>',
					// biome-ignore lint/security/noSecrets: an HTML fixture, not credential material.
					'<p style="position:fixed;background-image:url(https://evil.example/x.png)">Overlay</p>',
				].join(""),
			),
		);
		assert.equal(
			styled.querySelector("h2")?.getAttribute("style"),
			"margin-left:0px",
		);
		assert.equal(styled.querySelector("h2")?.id, "twitter");
		assert.equal(
			styled.querySelector("li")?.getAttribute("style"),
			"list-style-type:disc",
		);
		assert.equal(styled.querySelector("p")?.getAttribute("style"), null);
		assert.equal(styled.querySelector("p")?.textContent, "Overlay");
	});

	it("preserves allowed heading attributes containing > safely after sanitization", () => {
		const rendered = JSDOM.fragment(
			articleHtml('<h2 class="a > b">Heading</h2>'),
		);
		const heading = rendered.querySelector("h2");
		assert.ok(heading);
		assert.equal(heading.getAttribute("class"), "a > b");
		assert.equal(heading.id, "heading");
	});

	it("renders every checked-in blog post with unique IDs, no executable markup, privacy-enhanced embeds, and all h2/h3 headings", () => {
		const files = readdirSync(POSTS).filter((name) => name.endsWith(".md"));
		assert.ok(files.length > 0);
		for (const name of files) {
			const source = readFileSync(join(POSTS, name), "utf8");
			postSchema.parse(parsePost(source));
			const body = parseFrontmatter(source).content.trim();
			const sourceFragment = JSDOM.fragment(body);
			for (const frame of sourceFragment.querySelectorAll("iframe")) {
				const src = frame.getAttribute("src") ?? "";
				assert.equal(
					src.startsWith("https://www.youtube.com/embed/"),
					false,
					`${name}: uses the approved privacy-enhanced player`,
				);
			}

			const renderedFragment = JSDOM.fragment(articleHtml(body));
			const ids = [...renderedFragment.querySelectorAll("[id]")].map(
				(element) => element.id,
			);
			assert.equal(new Set(ids).size, ids.length, `${name}: duplicate ids`);
			assert.equal(renderedFragment.querySelectorAll("script").length, 0, name);
			for (const element of renderedFragment.querySelectorAll("*")) {
				for (const attribute of element.attributes) {
					assert.equal(
						/^on[a-z]+$/iu.test(attribute.name),
						false,
						`${name}: event handler ${attribute.name}`,
					);
					assert.equal(
						(attribute.name === "href" || attribute.name === "src") &&
							/^\s*javascript:/iu.test(attribute.value),
						false,
						`${name}: javascript URL`,
					);
				}
			}
			assert.equal(
				renderedFragment.querySelectorAll("h2, h3").length,
				sourceFragment.querySelectorAll("h2, h3").length,
				`${name}: headings`,
			);
		}
	});
});

describe("Blog images, responsive manifest, and media validator", () => {
	it("verifies every post hero/body image and responsive variant exists under public/blog/media", () => {
		const missing: string[] = [];
		let checkedPosts = 0;
		for (const file of readdirSync(POSTS).filter((name) =>
			name.endsWith(".md"),
		)) {
			checkedPosts += 1;
			const source = readFileSync(join(POSTS, file), "utf8");
			const frontmatter = parsePost(source);
			const body = parseFrontmatter(source).content;
			const bodyFragment = JSDOM.fragment(body);

			const urls: string[] = [];
			const { image: heroImage } = frontmatter;
			if (typeof heroImage === "string" && heroImage.trim()) {
				urls.push(heroImage.trim());
			}
			for (const img of bodyFragment.querySelectorAll("img")) {
				const src = img.getAttribute("src");
				if (src) urls.push(src);
			}
			for (const match of body.matchAll(MD_IMG_RE)) {
				const { url } = match.groups ?? {};
				if (url) urls.push(url);
			}

			for (const raw of urls) {
				const resolved = imageUrl(raw);
				assert.ok(
					resolved.startsWith("/blog/media/"),
					`${file}: expected local /blog/media/ image, got ${resolved}`,
				);
				if (!existsSync(join(PUBLIC, resolved))) {
					missing.push(`${file}: ${resolved}`);
				}
			}
		}
		assert.ok(checkedPosts > 0);

		for (const [key, entry] of Object.entries(imageVariantsManifest)) {
			const candidates = [
				key,
				entry.src,
				...entry.srcset
					.split(",")
					.map((part) => part.trim().split(" ")[0] ?? ""),
			];
			for (const candidate of candidates) {
				if (!existsSync(join(PUBLIC, candidate))) {
					missing.push(`image-variants.json: ${candidate}`);
				}
			}
		}
		assert.deepEqual(missing, []);
	});

	it("applies measured local responsive variants in articleHtml and enforces root-relative imageUrl rules", () => {
		for (const [path, responsive] of Object.entries(imageVariantsManifest)) {
			assert.deepEqual(responsiveImage(path), responsive);
			const fragment = JSDOM.fragment(
				articleHtml(
					`<img src="${path}" srcset="https://example.invalid/old.png 960w" alt="Original image">`,
				),
			);
			const img = fragment.querySelector("img");
			assert.ok(img, path);
			assert.equal(img.getAttribute("srcset"), responsive.srcset, path);
			assert.equal(img.getAttribute("width"), String(responsive.width), path);
			assert.equal(img.getAttribute("height"), String(responsive.height), path);
			assert.match(img.getAttribute("sizes") ?? "", /^\(max-width: 960px\)/u);
			assert.equal(
				(img.getAttribute("srcset") ?? "").includes("example.invalid"),
				false,
			);
		}

		assert.equal(
			imageUrl("/blog/media/new-upload.webp"),
			"/blog/media/new-upload.webp",
		);
		assert.equal(imageUrl(""), "/blog/media/default.webp");
		assert.equal(responsiveImage("/blog/media/new-upload.webp"), undefined);
		assert.throws(
			() => imageUrl("post_imgs/not-migrated.png"),
			/root-relative/u,
		);
		assert.throws(
			() => imageUrl("mediafiles/not-migrated.png"),
			/root-relative/u,
		);
	});

	it("accepts genuine nested WebP uploads and rejects truncated WebP payloads or disallowed extensions", async (t) => {
		const validUpload = await nestedUpload(t);
		await copyFile(COVER_WEBP, join(validUpload.album, "cover.webp"));
		await assert.doesNotReject(checkBlogMedia(validUpload.media));

		const truncatedUpload = await nestedUpload(t);
		const valid = await sharp(await readFile(COVER_WEBP))
			.resize(48, 48)
			.removeAlpha()
			.webp()
			.toBuffer();
		assert.equal(valid.toString("latin1", 12, 16), "VP8 ");
		const truncated = valid.subarray(0, 2 * Math.floor(valid.length / 4));
		truncated.writeUInt32LE(truncated.length - 8, 4);
		truncated.writeUInt32LE(truncated.length - 20, 16);
		assert.equal((await sharp(truncated).metadata()).width, 48);
		const truncatedPath = join(truncatedUpload.album, "truncated.webp");
		await writeFile(truncatedPath, truncated);
		await assert.rejects(checkBlogMedia(truncatedUpload.media), {
			message: `Cannot decode WebP: ${truncatedPath}`,
		});

		const wrongExtUpload = await nestedUpload(t);
		const svgPath = join(wrongExtUpload.album, "cover.svg");
		await copyFile(COVER_WEBP, svgPath);
		await assert.rejects(checkBlogMedia(wrongExtUpload.media), {
			message: `Expected a regular .webp file: ${svgPath}`,
		});
	});
});

describe("PagesCMS configuration and Biome category serialization contract", () => {
	it("aligns .pages.yml fields, defaults, patterns, references, and filenames with checked-in posts and categories", async () => {
		const cms = await loadPagesConfig();
		assert.equal(cms.settings.content.merge, true);
		assert.deepEqual(cms.media, {
			input: "public/blog/media",
			output: "/blog/media",
			extensions: ["webp"],
		});
		assert.ok(statSync(join(ROOT, cms.media.input)).isDirectory());

		const posts = cms.collection("posts");
		const categories = cms.collection("categories");
		assert.equal(posts.path, POSTS_DIR);
		assert.equal(categories.path, CATEGORIES_DIR);
		assert.equal(posts.format, "yaml-frontmatter");
		assert.equal(categories.format, "json");
		assert.equal(posts.field("body").type, "code");
		assert.equal(posts.field("body").options?.format, "markdown");
		assert.equal(posts.field("draft").default, true);
		assert.equal(posts.field("category").options?.collection, categories.name);
		assert.equal(posts.field("related").options?.collection, posts.name);

		const lexSort = (values: string[]) =>
			values.toSorted((left, right) =>
				left < right ? -1 : left > right ? 1 : 0,
			);
		assert.deepEqual(
			lexSort(posts.fields.map((field) => field.name)),
			lexSort([...Object.keys(postSchema.shape), "body"]),
		);
		assert.deepEqual(
			lexSort(categories.fields.map((field) => field.name)),
			lexSort(Object.keys(categorySchema.shape)),
		);

		const postFieldSet = new Set(posts.fields.map((field) => field.name));
		const postFiles = await readDir(POSTS_DIR, ".md");
		assert.ok(postFiles.length > 0);
		for (const { name, source } of postFiles) {
			const managedKeys = Object.keys(parsePost(source)).filter(
				(key) => !UNMANAGED_KEYS.has(key),
			);
			for (const key of managedKeys) {
				assert.ok(postFieldSet.has(key), `Missing CMS field ${key} (${name})`);
			}
		}

		const schemas: [typeof posts, Record<string, z.ZodType>][] = [
			[posts, postSchema.shape],
			[categories, categorySchema.shape],
		];
		for (const [collection, shape] of schemas) {
			const requiredKeys = Object.keys(shape).filter(
				(key) => !shape[key]?.safeParse(undefined).success,
			);
			for (const key of requiredKeys) {
				assert.equal(collection.field(key).required, true, key);
			}
			const defaultedFields = collection.fields.filter(
				(field) => field.default !== undefined,
			);
			for (const field of defaultedFields) {
				assert.deepEqual(
					field.default,
					shape[field.name]?.parse(undefined),
					field.name,
				);
			}
			for (const field of collection.fields.filter((f) => f.name in shape)) {
				const pattern = field.pattern ? fieldPattern(field) : undefined;
				const sample = pattern
					? PATTERN_SAMPLES.find((candidate) => pattern.test(candidate))
					: TYPE_SAMPLES[field.type];
				assert.notEqual(sample, undefined, field.name);
				const value = field.options?.multiple ? [sample] : sample;
				assert.equal(
					shape[field.name]?.safeParse(value).success,
					true,
					`${field.name}: ${field.type}`,
				);
			}
		}

		for (const name of ["category", "related"]) {
			assert.equal(posts.field(name).type, "reference", name);
			assert.equal(posts.field(name).options?.value, "{fields.slug}", name);
		}
		assert.equal(posts.field("category").options?.multiple, undefined);
		assert.equal(posts.field("related").options?.multiple, true);

		const postSlug = fieldPattern(posts.field("slug"));
		const categorySlug = fieldPattern(categories.field("slug"));
		for (const pattern of [postSlug, categorySlug]) {
			assert.equal(pattern.source, SLUG.source);
			assert.match("Some_Post-2", pattern);
			for (const rejected of ["My New Post!", "web dev", ""]) {
				assert.doesNotMatch(rejected, pattern);
			}
		}

		assert.ok(existsSync(join(ROOT, "public", DEFAULT_IMAGE)));
		assert.ok(DEFAULT_IMAGE.startsWith(`${cms.media.output}/`));
		const imagePattern = fieldPattern(posts.field("image"));
		assert.match(DEFAULT_IMAGE, imagePattern);
		assert.match("/blog/media/migrated/image-example-960.webp", imagePattern);
		for (const rejected of [
			"/media/default.webp",
			"http://x/a.webp",
			"https://example.com/a.webp",
			"",
		]) {
			assert.doesNotMatch(rejected, imagePattern);
		}

		const timestamps = ["published", "updated"].map((name) => ({
			name,
			pattern: fieldPattern(posts.field(name)),
		}));
		for (const { pattern } of timestamps) {
			assert.match("2026-10-02T14:00:23.123456-04:00", pattern);
			for (const rejected of [
				"2026-10-02",
				"2026-10-02T14:00:00",
				"2026-13-02T14:00:00Z",
				"2026-10-32T14:00:00Z",
				"2026-10-02T24:00:00Z",
				"2026-10-02T14:60:00Z",
				"2026-10-02T14:00:60Z",
				"2026-10-02T14:00:00+24:00",
			]) {
				assert.equal(
					postSchema.shape.published.safeParse(rejected).success,
					false,
				);
				assert.doesNotMatch(rejected, pattern);
			}
		}

		assert.equal(pagesCmsSlug("Some_Post--Title-2"), "somepost-title-2");
		const acceptsFilename = (template: string, slug: string, name: string) =>
			[slug, pagesCmsSlug(slug)].some(
				(value) => template.replace("{fields.slug}", value) === name,
			);
		assert.equal(posts.filename, "{fields.slug}.md");
		for (const { name, source } of postFiles) {
			const raw = parsePost(source);
			const post = postSchema.parse(raw);
			assert.ok(acceptsFilename(posts.filename, post.slug, name), name);
			assert.match(post.slug, postSlug, name);
			assert.match(post.image, imagePattern, name);
			for (const { name: key, pattern } of timestamps) {
				assert.match(String(raw[key]), pattern, `${name} ${key}`);
			}
		}

		assert.equal(categories.filename, "{fields.slug}.json");
		const categoryFiles = await readDir(CATEGORIES_DIR, ".json");
		assert.ok(categoryFiles.length > 0);
		for (const { name, source } of categoryFiles) {
			const category = categorySchema.parse(JSON.parse(source));
			assert.ok(
				acceptsFilename(categories.filename, category.slug, name),
				name,
			);
			assert.match(category.slug, categorySlug, name);
		}
	});

	it("preserves PagesCMS JSON serialization on category files and configures a Biome formatter-off override structurally", async () => {
		const categoryFiles = await readDir(CATEGORIES_DIR, ".json");
		assert.ok(categoryFiles.length > 0);
		for (const { name, source } of categoryFiles) {
			assert.equal(source, JSON.stringify(JSON.parse(source), null, 2), name);
			assert.equal(source.endsWith("\n"), false, name);
		}

		const rawBiome = await readFile(join(ROOT, "biome.jsonc"), "utf8");
		const parsed = ts.parseConfigFileTextToJson("biome.jsonc", rawBiome);
		assert.equal(parsed.error, undefined);
		const config = biomeConfigSchema.parse(parsed.config);
		const categoriesOverride = config.overrides?.find((override) =>
			override.includes?.includes(`${CATEGORIES_DIR}/**`),
		);
		assert.ok(
			categoriesOverride,
			`biome.jsonc has an override for ${CATEGORIES_DIR}/**`,
		);
		assert.equal(categoriesOverride.formatter?.enabled, false);
	});
});
