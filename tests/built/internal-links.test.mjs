import assert from "node:assert/strict";
import { extname } from "node:path";
import { it } from "vitest";
import { categorySlugs, DIST, publishedPosts } from "./pages.mjs";
import {
	brokenReferences,
	legacyHostLinks,
	legacyRoots,
	miscasedLinks,
	mixedCaseRoutes,
	readSite,
	sourceValues,
} from "./site-links.mjs";

// Link checks over the whole build. dist/ is read and parsed once into a site
// model (site-links.mjs readSite) that all four tests share.
let distSite;
function dist() {
	distSite ??= readSite(DIST).then((site) => {
		if (!site.files.has("index.html")) {
			throw new Error("dist/ is required: run `npm run build` first");
		}
		return site;
	});
	return distSite;
}

it("(a) every same-origin link, image, script, manifest and icon in the build resolves, and every #fragment names an id on its page", async () => {
	const site = await dist();
	assert.deepEqual(brokenReferences(site), [], "broken same-origin references");
});

it("(b) the build links nothing on the old blog host; prose may name it and the feeds keep their legacy ids", async () => {
	assert.deepEqual(
		legacyHostLinks(await dist()),
		[],
		"links to the old blog host",
	);
});

it("(c) every link to a mixed-case post or category uses the slug's exact case", async () => {
	const posts = (await publishedPosts())
		.map((post) => post.slug)
		.filter((slug) => slug !== slug.toLowerCase());
	const categories = (await categorySlugs()).filter(
		(slug) => slug !== slug.toLowerCase(),
	);
	const routes = mixedCaseRoutes(posts, categories);
	assert.equal(
		routes.size,
		posts.length + categories.length,
		"no two routes differ only in case",
	);
	assert.deepEqual(
		miscasedLinks(await dist(), routes),
		[],
		"links in the wrong case",
	);
});

it("(d) no legacy root path is built in src/ code or in the build's JS, JSON, XML and manifests", async () => {
	const site = await dist();
	const built = [...site.values]
		.filter(([file]) =>
			[".js", ".json", ".xml", ".webmanifest"].includes(extname(file)),
		)
		.flatMap(([file, values]) => legacyRoots(file, values));
	const source = (await sourceValues()).flatMap(([file, values]) =>
		legacyRoots(file, values),
	);
	assert.deepEqual([...source, ...built], [], "legacy root paths");
});
