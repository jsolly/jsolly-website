import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { articleHtml } from "./html.js";
import manifest from "./image-variants.json" with { type: "json" };
import { imageUrl, responsiveImage } from "./images.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const POSTS = join(ROOT, "src/content/blog/posts");
const PUBLIC = join(ROOT, "public");
const HERO_RE = /^image:\s*(?<url>.+)$/mu;
const IMG_SRC_RE = /<img\b[^>]*?\bsrc=(?<quote>["'])(?<url>[^"']+)\k<quote>/giu;
const MD_IMG_RE = /!\[[^\]]*\]\((?<url>[^\s)]+)/gu;

it("every authored post image and responsive variant points to a local file under public/blog/media", () => {
	const missing: string[] = [];
	let checkedPosts = 0;
	for (const file of readdirSync(POSTS).filter((name) =>
		name.endsWith(".md"),
	)) {
		checkedPosts += 1;
		const text = readFileSync(join(POSTS, file), "utf8");
		const urls = [
			...(HERO_RE.exec(text)?.groups?.url
				? [HERO_RE.exec(text).groups.url.trim()]
				: []),
			...[...text.matchAll(IMG_SRC_RE)].map((m) => m.groups.url),
			...[...text.matchAll(MD_IMG_RE)].map((m) => m.groups.url),
		];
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
	for (const [key, entry] of Object.entries(manifest)) {
		for (const candidate of [
			key,
			entry.src,
			...entry.srcset.split(",").map((part) => part.trim().split(" ")[0]),
		]) {
			if (!existsSync(join(PUBLIC, candidate))) {
				missing.push(`image-variants.json: ${candidate}`);
			}
		}
	}
	assert.deepEqual(missing, []);
});

it("article images use measured local candidates rather than authored or legacy responsive sources", () => {
	for (const [path, responsive] of Object.entries(manifest)) {
		assert.deepEqual(responsiveImage(path), responsive);
		const html = articleHtml(
			`<img src="${path}" srcset="https://example.invalid/old.png 960w" alt="Original image">`,
		);
		assert.ok(html.includes(`srcset="${responsive.srcset}"`), path);
		assert.ok(html.includes(`width="${responsive.width}"`), path);
		assert.ok(html.includes(`height="${responsive.height}"`), path);
		assert.match(html, /sizes="\(max-width: 960px\)/u);
		assert.doesNotMatch(html, /example\.invalid|cloudfront\.net/u);
	}
});

it("CMS uploads and the local default retain their authored URLs; bare legacy upload paths fail", () => {
	assert.equal(
		imageUrl("/blog/media/new-upload.webp"),
		"/blog/media/new-upload.webp",
	);
	assert.equal(imageUrl(""), "/blog/media/default.webp");
	assert.equal(responsiveImage("/blog/media/new-upload.webp"), undefined);
	assert.throws(() => imageUrl("post_imgs/not-migrated.png"), /root-relative/u);
	assert.throws(
		() => imageUrl("mediafiles/not-migrated.png"),
		/root-relative/u,
	);
});
