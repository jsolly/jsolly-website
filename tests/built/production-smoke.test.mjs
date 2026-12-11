import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, beforeAll as before, it } from "vitest";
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
import { serveStatic, stubOffOrigin } from "./pages.mjs";

// Runs the production smoke scenario through monitoring/production-smoke.mjs
// against dist/ + middleware + vercel.ts headers without reaching the network.
const POST_PATH = /^\/blog\/[^/]+\/$/u;
const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const routes = rootVercelRoutes();

const methods = new Set();
let site;
let browser;

before(async () => {
	site = await serveStatic(DIST);
	browser = await launchTestBrowser();
});

after(async () => {
	await browser?.close();
	await site?.close();
});

const lowerCaseKeys = (headers) =>
	Object.fromEntries(
		Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
	);

async function vercel(url, { method = "GET", accept = "*/*" } = {}) {
	methods.add(method);
	const { pathname } = new URL(url);
	if (pathname === "/_vercel/speed-insights/script.js") {
		return new Response("/* Vercel Speed Insights stand-in */", {
			headers: { "content-type": "application/javascript" },
		});
	}
	const { redirect, headers: configured } = routePath(routes, pathname);
	if (redirect)
		throw new Error(`${pathname} redirects to ${redirect.location}`);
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
	if (destination.origin !== new URL(url).origin)
		throw new Error("middleware rewrites must stay same-origin");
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

async function fetcher(url) {
	const response = await vercel(url);
	Object.defineProperty(response, "url", { value: url });
	return response;
}

const request = {
	async get(url, { headers }) {
		const response = await vercel(url, {
			method: "GET",
			accept: headers.accept,
		});
		const body = await response.text();
		return {
			status: () => response.status,
			headers: () => Object.fromEntries(response.headers),
			text: () => Promise.resolve(body),
		};
	},
};

function launch() {
	const opened = [];
	return {
		opened,
		async newContext(options) {
			opened.push(options);
			const context = await browser.newContext(options);
			await stubOffOrigin(context, productionUrl);
			await context.route(
				(url) => url.origin === productionUrl,
				async (route) => {
					const browserRequest = route.request();
					const response = await vercel(browserRequest.url(), {
						method: browserRequest.method(),
						accept: browserRequest.headers().accept,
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
		close: () => Promise.resolve(),
	};
}

it("The production smoke passes on the built site under the runner's failure rules", {
	timeout: 120_000,
}, async () => {
	const workDir = await mkdtemp(join(tmpdir(), "production-smoke-built-"));
	const cwd = process.cwd();
	const browserStub = launch();
	process.chdir(workDir);
	try {
		const releaseSha = JSON.parse(
			await readFile(
				new URL("../../dist/release.json", import.meta.url),
				"utf8",
			),
		).sha;
		const receipt = await runSmoke({
			scenario: {
				productionUrl,
				smoke: (args) => smoke({ ...args, releaseSha, context: { request } }),
			},
			env: {
				PRODUCTION_SMOKE_REQUEST_ID: "built-site",
				PRODUCTION_SMOKE_RELEASE_SHA: releaseSha,
			},
			fetcher,
			launch: () => Promise.resolve(browserStub),
			readinessMs: 0,
		});
		assert.deepEqual(receipt.errors, []);
		assert.equal(receipt.success, true);
		assert.deepEqual([...methods], ["GET"], "the smoke only reads");
		assert.deepEqual(browserStub.opened, [{ serviceWorkers: "block" }]);
		const checked = receipt.observations.filter(({ source }) => !source);
		const paths = checked.map(({ url }) => new URL(url).pathname);
		assert.match(paths[4], POST_PATH, "the fifth check is the post read");
		assert.deepEqual(paths.toSpliced(4, 1), [
			"/",
			"/release.json",
			"/about/",
			"/contact/",
			"/blog/search/",
			"/blog/rss.xml",
			"/blog/atom.xml",
			"/recipes/",
		]);
		assert.ok(
			checked.every(({ status }) => status === 200),
			"every check answers 200",
		);
	} finally {
		process.chdir(cwd);
		await rm(workDir, { recursive: true, force: true });
	}
});
