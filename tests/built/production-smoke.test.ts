import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	Browser,
	BrowserContext,
	BrowserContextOptions,
} from "playwright";
import { afterAll, beforeAll, it } from "vitest";
import {
	rootVercelRoutes,
	routePath,
} from "../../build/blogthedata-redirects.mjs";
import middleware from "../../middleware.ts";
import { runSmoke } from "../../monitoring/production-smoke.mjs";
import {
	productionUrl,
	smoke,
} from "../../monitoring/production-smoke-scenario.mjs";
import { launchTestBrowser } from "../browser.mjs";
import { withQuarantinedCwd } from "../support/quarantine.ts";
import { serveStatic, stubOffOrigin } from "./pages.mjs";

// Runs the production smoke scenario through monitoring/production-smoke.mjs
// against dist/ + middleware + vercel.ts headers without reaching the network.
// QUARANTINE(phase-2): `serviceWorker` and `verifyRecipeWorker` are omitted
// here because built-site smoke verification of the second worker-enabled
// context requires a shared Vercel/middleware local server seam in Phase 2.
const POST_PATH = /^\/blog\/[^/]+\/$/u;
const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const routes = rootVercelRoutes();
const EXPECTED_STATIC_SMOKE_PATHS = new Set([
	"/",
	"/release.json",
	"/about/",
	"/contact/",
	"/blog/search/",
	"/blog/rss.xml",
	"/blog/atom.xml",
	"/recipes/",
]);

interface ServedSite {
	origin: string;
	close: () => Promise<void>;
}

interface SmokeObservation {
	url: string;
	status?: number;
	source?: string;
}

const methods = new Set<string>();
let site: ServedSite;
let browser: Browser;

beforeAll(async () => {
	site = await serveStatic(DIST);
	browser = await launchTestBrowser();
});

afterAll(async () => {
	await browser.close();
	await site.close();
});

function lowerCaseKeys(headers: object): Record<string, string> {
	return Object.fromEntries(
		Object.entries(headers)
			.filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			)
			.map(([key, value]) => [key.toLowerCase(), value]),
	);
}

async function vercel(
	url: string,
	{
		method = "GET",
		accept = "*/*",
	}: { method?: string | undefined; accept?: string | undefined } = {},
): Promise<Response> {
	methods.add(method);
	const { pathname } = new URL(url);
	if (pathname === "/_vercel/speed-insights/script.js") {
		return new Response("/* Vercel Speed Insights stand-in */", {
			headers: { "content-type": "application/javascript" },
		});
	}
	const { redirect, headers: configured } = routePath(routes, pathname);
	if (redirect) {
		throw new Error(`${pathname} redirects to ${redirect.location}`);
	}
	const routed = middleware(new Request(url, { method, headers: { accept } }));
	const {
		"x-middleware-next": passThrough,
		"x-middleware-rewrite": rewrite,
		...fromMiddleware
	} = Object.fromEntries(routed.headers);
	if (!passThrough && !rewrite) {
		return new Response(await routed.arrayBuffer(), {
			status: routed.status,
			headers: { ...lowerCaseKeys(configured), ...fromMiddleware },
		});
	}
	const destination = rewrite ? new URL(rewrite) : new URL(url);
	if (destination.origin !== new URL(url).origin) {
		throw new Error("middleware rewrites must stay same-origin");
	}
	const file = await fetch(
		`${site.origin}${destination.pathname}${destination.search}`,
		{ method, headers: { accept } },
	);
	return new Response(await file.arrayBuffer(), {
		status: file.status,
		headers: {
			...Object.fromEntries(file.headers),
			...lowerCaseKeys(configured),
			...fromMiddleware,
		},
	});
}

async function fetcher(input: string | URL | Request): Promise<Response> {
	const url =
		typeof input === "string"
			? input
			: input instanceof URL
				? input.href
				: input.url;
	const response = await vercel(url);
	Object.defineProperty(response, "url", { value: url });
	return response;
}

const request = {
	async get(url: string, { headers }: { headers: { accept?: string } }) {
		const response = await vercel(url, {
			method: "GET",
			accept: headers.accept ?? "*/*",
		});
		const body = await response.text();
		return {
			status: () => response.status,
			headers: () => Object.fromEntries(response.headers),
			text: () => Promise.resolve(body),
		};
	},
};

function createBrowserStub() {
	const opened: BrowserContextOptions[] = [];
	const contexts: BrowserContext[] = [];
	return {
		opened,
		async newContext(options: BrowserContextOptions) {
			opened.push(options);
			const context = await browser.newContext(options);
			contexts.push(context);
			await stubOffOrigin(context, productionUrl);
			await context.route(
				(url) => url.origin === productionUrl,
				async (route) => {
					const browserRequest = route.request();
					const { accept } = browserRequest.headers();
					const response = await vercel(browserRequest.url(), {
						method: browserRequest.method(),
						accept,
					});
					await route.fulfill({
						status: response.status,
						headers: Object.fromEntries(response.headers),
						body: Buffer.from(await response.arrayBuffer()),
					});
				},
			);
			return {
				route: () => Promise.resolve(),
				tracing: context.tracing,
				newPage: () => context.newPage(),
			};
		},
		async close() {
			await Promise.all(contexts.map((context) => context.close()));
			contexts.length = 0;
		},
	};
}

it("the production smoke passes on the built site under the runner's failure rules", {
	timeout: 120_000,
}, async () => {
	const workDir = await mkdtemp(join(tmpdir(), "production-smoke-built-"));
	const browserStub = createBrowserStub();
	try {
		const releaseJson: { sha: string } = JSON.parse(
			await readFile(
				new URL("../../dist/release.json", import.meta.url),
				"utf8",
			),
		);
		const releaseSha = releaseJson.sha;
		const receipt = await withQuarantinedCwd(workDir, () =>
			runSmoke({
				scenario: {
					productionUrl,
					smoke: ({
						page,
						verifyHttp,
					}: {
						page: unknown;
						verifyHttp: unknown;
					}) => smoke({ page, verifyHttp, releaseSha, context: { request } }),
				},
				env: {
					PRODUCTION_SMOKE_REQUEST_ID: "built-site",
					PRODUCTION_SMOKE_RELEASE_SHA: releaseSha,
				},
				fetcher,
				launch: () => Promise.resolve(browserStub),
				readinessMs: 0,
			}),
		);
		assert.deepEqual(receipt.errors, []);
		assert.equal(receipt.success, true);
		assert.deepEqual([...methods], ["GET"], "the smoke only reads");
		assert.deepEqual(browserStub.opened, [{ serviceWorkers: "block" }]);

		const checked: SmokeObservation[] = receipt.observations.filter(
			({ source }: SmokeObservation) => !source,
		);
		const paths = checked.map(({ url }) => new URL(url).pathname);
		const staticPaths = paths.filter((path) =>
			EXPECTED_STATIC_SMOKE_PATHS.has(path),
		);
		const dynamicPaths = paths.filter(
			(path) => !EXPECTED_STATIC_SMOKE_PATHS.has(path),
		);

		assert.equal(
			dynamicPaths.length,
			1,
			`smoke reads one published blog post (got: ${dynamicPaths.join(", ")})`,
		);
		assert.match(
			dynamicPaths[0] ?? "",
			POST_PATH,
			"dynamic smoke route is a blog post",
		);
		assert.deepEqual(
			new Set(staticPaths),
			EXPECTED_STATIC_SMOKE_PATHS,
			"smoke verifies every expected site route",
		);
		assert.ok(
			checked.every(({ status }) => status === 200),
			"every check answers 200",
		);
	} finally {
		await browserStub.close();
		await rm(workDir, { recursive: true, force: true });
	}
});
