import assert from "node:assert/strict";
import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import {
	parseSanityRequest,
	runSanity,
} from "../../monitoring/production-sanity.ts";
import {
	productionScenario,
	releaseFile,
} from "../../monitoring/production-sanity-scenario.ts";
import { DIST } from "../helpers/built-site.ts";
import { it } from "../helpers/fixtures.ts";

// Where a failed run keeps its receipt, screenshots and traces.
const KEPT = fileURLToPath(
	new URL("../../test-results/production-sanity-built/", import.meta.url),
);
const POST_PATH = /^\/blog\/[^/]+\/$/u;
// Every page and file the scenario checks over HTTP, besides one blog post.
const CHECKED_PATHS = new Set([
	"/",
	"/release.json",
	"/about/",
	"/contact/",
	"/blog/search/",
	"/blog/rss.xml",
	"/blog/atom.xml",
	"/recipes/",
]);
const ARTIFACTS = [
	"receipt.json",
	"page.png",
	"trace.zip",
	"service-worker.png",
	"service-worker-trace.zip",
];

it("A visitor can browse the built site's pages, blog and recipes, and install the recipe app, as the production sanity check sees it", {
	// The whole production scenario in two browser contexts, recipe worker install included: 10-16 s locally.
	timeout: 60_000,
}, async ({ site }) => {
	const artifactsDir = KEPT;
	await rm(artifactsDir, { recursive: true, force: true });
	// The service worker scripts each browser context started, by context.
	const workersByContext: string[][] = [];
	try {
		const { sha } = releaseFile.parse(
			JSON.parse(await readFile(join(DIST, "release.json"), "utf8")),
		);
		const receipt = await runSanity({
			scenario: productionScenario(site.origin),
			request: parseSanityRequest({
				PRODUCTION_SANITY_REQUEST_ID: "built-site",
				PRODUCTION_SANITY_RELEASE_SHA: sha,
			}),
			artifactsDir,
			launch: async () => {
				const browser = await launchLoopbackBrowser();
				browser.on("context", (context) => {
					const workers: string[] = [];
					workersByContext.push(workers);
					context.on("serviceworker", (started) => workers.push(started.url()));
				});
				return browser;
			},
		});
		assert.deepEqual(receipt.errors, []);
		assert.equal(receipt.success, true);
		assert.deepEqual(
			new Set(site.requests.map(({ method }) => method)),
			new Set(["GET"]),
			"the sanity check only reads",
		);
		assert.deepEqual(
			workersByContext,
			[[], [`${site.origin}/recipes/service-worker.js`]],
			"the scenario's context runs no worker; the fresh context runs the recipe worker",
		);

		const checked = receipt.observations.flatMap((observation) =>
			observation.source === "http" ? [observation] : [],
		);
		const paths = checked.map(({ url }) => new URL(url).pathname);
		const posts = paths.filter((path) => !CHECKED_PATHS.has(path));
		assert.equal(posts.length, 1, `one blog post (got: ${posts.join(", ")})`);
		assert.match(posts[0] ?? "", POST_PATH);
		assert.deepEqual(
			new Set(paths.filter((path) => CHECKED_PATHS.has(path))),
			CHECKED_PATHS,
			"the sanity check verifies every expected site route",
		);
		assert.ok(
			checked.every(({ status }) => status === 200),
			"every check answers 200",
		);

		assert.partialDeepStrictEqual(
			receipt.observations.filter(({ source }) => source === "service-worker"),
			[
				{
					url: `${site.origin}/recipes/`,
					scope: `${site.origin}/recipes/`,
					script: `${site.origin}/recipes/service-worker.js`,
					state: "activated",
					controlled: true,
					savedCount: 1,
					reopenedOffline: true,
				},
			],
			"the worker activates, controls, saves the opened recipe and reopens it offline",
		);

		assert.deepEqual(
			JSON.parse(await readFile(join(artifactsDir, "receipt.json"), "utf8")),
			receipt,
			"receipt.json is the returned receipt",
		);
		await Promise.all(
			ARTIFACTS.map((file) => access(join(artifactsDir, file))),
		);
	} catch (error) {
		throw new Error(
			`The built-site sanity check failed; its receipt, screenshots and traces are kept in ${artifactsDir}`,
			{ cause: error },
		);
	}
	await rm(artifactsDir, { recursive: true, force: true });
});
