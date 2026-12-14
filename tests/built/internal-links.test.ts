import assert from "node:assert/strict";
import { extname } from "node:path";
import { it } from "vitest";
import { suiteFacts } from "../support/suite-facts.ts";
import { categorySlugs, DIST, publishedPosts } from "./pages.ts";
import {
	brokenReferences,
	legacyHostLinks,
	legacyHosts,
	legacyRoots,
	miscasedLinks,
	mixedCaseRoutes,
	readSite,
	sourceValues,
} from "./site-links.ts";

// Link checks over the whole build. dist/ is read and parsed once into a site
// model (site-links.ts readSite) that all four tests share.
const suite = suiteFacts(async () => {
	const site = await readSite(DIST);
	if (!site.files.has("index.html")) {
		throw new Error("dist/ is required: run `npm run build` first");
	}
	return { site };
});

it("(a) every same-origin link, image, script, manifest and icon in the build resolves, and every #fragment names an id on its page", () => {
	const { site } = suite();
	assert.deepEqual(brokenReferences(site), [], "broken same-origin references");
});

it("(b) the build links nothing on the old blog host; prose may name it and the feeds keep their legacy ids", async () => {
	const { site } = suite();
	assert.deepEqual(
		legacyHostLinks(site, await legacyHosts()),
		[],
		"links to the old blog host",
	);
});

it("(c) every link to a mixed-case post or category uses the slug's exact case", async () => {
	const { site } = suite();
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
	assert.deepEqual(miscasedLinks(site, routes), [], "links in the wrong case");
});

it("(d) no legacy root path is built in src/ code or in the build's JS, JSON, XML and manifests", async () => {
	const { site } = suite();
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
