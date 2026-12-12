import assert from "node:assert/strict";
import { extname } from "node:path";
import { beforeAll, it } from "vitest";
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

type BuiltSite = Awaited<ReturnType<typeof readSite>>;

// Link checks over the whole build. dist/ is read and parsed once into a site
// model (site-links.mjs readSite) that all four tests share.
let site: BuiltSite;

beforeAll(async () => {
	site = await readSite(DIST);
	if (!site.files.has("index.html")) {
		throw new Error("dist/ is required: run `npm run build` first");
	}
});

it("(a) every same-origin link, image, script, manifest and icon in the build resolves, and every #fragment names an id on its page", () => {
	assert.deepEqual(brokenReferences(site), [], "broken same-origin references");
});

it("(b) the build links nothing on the old blog host; prose may name it and the feeds keep their legacy ids", () => {
	assert.deepEqual(legacyHostLinks(site), [], "links to the old blog host");
});

it("(c) every link to a mixed-case post or category uses the slug's exact case", async () => {
	const posts: string[] = (await publishedPosts())
		.map((post: { slug: string }) => post.slug)
		.filter((slug: string) => slug !== slug.toLowerCase());
	const categories: string[] = (await categorySlugs()).filter(
		(slug: string) => slug !== slug.toLowerCase(),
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
	const built = [...site.values]
		.filter(([file]: [string, string[]]) =>
			[".js", ".json", ".xml", ".webmanifest"].includes(extname(file)),
		)
		.flatMap(([file, values]: [string, string[]]) => legacyRoots(file, values));
	const sourceEntries = await sourceValues();
	const source = sourceEntries.flatMap((entry) => {
		const [file, values] = entry;
		if (typeof file !== "string" || !Array.isArray(values)) return [];
		return legacyRoots(file, values);
	});
	assert.deepEqual([...source, ...built], [], "legacy root paths");
});
