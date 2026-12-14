// Runs the production scenario through the production smoke runner against
// dist/ deployed the way Vercel deploys it (tests/support/vercel-site.ts:
// vercel.ts's routes, the real middleware.ts default export behind its
// matcher, then the static files), in a Chromium that resolves nothing but
// this machine. Both of the runner's contexts run: the scenario with service
// workers blocked, then the recipe worker's install, control, saving and
// offline reopening. A failing run keeps its artifacts at KEPT, which CI
// uploads; a passing run leaves nothing there.
import assert from "node:assert/strict";
import { access, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, it } from "vitest";
import { z } from "zod";
import middleware, { config } from "../../middleware.ts";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import {
	parseSmokeRequest,
	runSmoke,
} from "../../monitoring/production-smoke.ts";
import { productionScenario } from "../../monitoring/production-smoke-scenario.ts";
import { JOURNAL_FILE } from "../../monitoring/smoke-journal.ts";
import {
	nodeClock,
	nodeDeadline,
	nodeTimers,
} from "../../src/lib/node-ports.ts";
import { rootVercelRoutes } from "../support/vercel-routes.ts";
import { serveVercelSite, type VercelSite } from "../support/vercel-site.ts";

const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
// Gitignored; .github/workflows/ci.yml uploads it when CI fails.
const KEPT = fileURLToPath(
	new URL("../../test-results/production-smoke-built/", import.meta.url),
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
	JOURNAL_FILE,
];
const releaseFile = z.object({ sha: z.string() });
const journalFile = z.object({
	contexts: z.array(
		z.object({
			context: z.number(),
			serviceWorkers: z.string(),
			pages: z.number(),
		}),
	),
	entries: z.array(
		z.object({ context: z.number(), source: z.string(), event: z.string() }),
	),
});

let site: VercelSite;

beforeAll(async () => {
	site = await serveVercelSite({
		root: DIST,
		routes: rootVercelRoutes(),
		middleware: { handler: middleware, matcher: config.matcher },
	});
});

afterAll(async () => {
	await site.close();
});

it("the production smoke passes on the built site in its worker-blocked and worker-enabled contexts", {
	timeout: 180_000,
}, async () => {
	const artifactsDir = KEPT;
	await rm(artifactsDir, { recursive: true, force: true });
	// The service worker scripts each browser context started, by context.
	const workersByContext: string[][] = [];
	try {
		const { sha } = releaseFile.parse(
			JSON.parse(await readFile(join(DIST, "release.json"), "utf8")),
		);
		const receipt = await runSmoke({
			scenario: productionScenario(site.origin),
			request: parseSmokeRequest({
				PRODUCTION_SMOKE_REQUEST_ID: "built-site",
				PRODUCTION_SMOKE_RELEASE_SHA: sha,
			}),
			artifactsDir,
			deps: {
				fetch,
				launch: async () => {
					const browser = await launchLoopbackBrowser();
					browser.on("context", (context) => {
						const workers: string[] = [];
						workersByContext.push(workers);
						context.on("serviceworker", (started) =>
							workers.push(started.url()),
						);
					});
					return browser;
				},
				clock: nodeClock,
				timers: nodeTimers,
				deadline: nodeDeadline,
			},
		});
		assert.deepEqual(receipt.errors, []);
		assert.equal(receipt.success, true);
		assert.deepEqual(
			new Set(site.requests.map(({ method }) => method)),
			new Set(["GET"]),
			"the smoke only reads",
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
			"smoke verifies every expected site route",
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

		const journal = journalFile.parse(
			JSON.parse(await readFile(join(artifactsDir, JOURNAL_FILE), "utf8")),
		);
		assert.deepEqual(
			journal.contexts,
			[
				{ context: 0, serviceWorkers: "block", pages: 1 },
				{ context: 1, serviceWorkers: "allow", pages: 1 },
			],
			"the journal names both contexts and their one page each",
		);
		const events = (context: number) =>
			new Set(
				journal.entries.flatMap((entry) =>
					entry.context === context ? [`${entry.source} ${entry.event}`] : [],
				),
			);
		for (const context of [0, 1]) {
			const seen = events(context);
			assert.ok(
				[
					"page request",
					"page response",
					"page requestfinished",
					"page framenavigated",
					"devtools Page.getFrameTree",
					"devtools Network.requestWillBeSent",
					"devtools Network.loadingFinished",
					"devtools Page.frameNavigated",
					"devtools Page.lifecycleEvent",
					"lifecycle initial",
					"lifecycle DOMContentLoaded",
					"lifecycle load",
					"lifecycle pageshow",
				].every((event) => seen.has(event)),
				`context ${context} journals Playwright, DevTools and lifecycle events: ${[...seen].join(", ")}`,
			);
			assert.ok(
				!seen.has("devtools capture-gap"),
				`context ${context} capture`,
			);
		}
	} catch (error) {
		throw new Error(
			`The built-site smoke failed; its receipt, screenshots, traces and ${JOURNAL_FILE} are kept in ${artifactsDir}`,
			{ cause: error },
		);
	}
	await rm(artifactsDir, { recursive: true, force: true });
});
