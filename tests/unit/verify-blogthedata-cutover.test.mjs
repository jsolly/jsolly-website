import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import {
	compileRoutes,
	JSOLLY_ORIGIN,
	LEGACY_DIR,
	readLegacyJson,
	routePath,
	SERVICE_WORKER_HEADERS,
} from "../../build/blogthedata-redirects.mjs";
import {
	DAY_MS,
	fieldLines,
	securityTxtExpires,
} from "../../build/site-files.mjs";
import {
	fetchTransport,
	fullPlan,
	GROUP,
	modeRun,
	parseCli,
	samplePlan,
	sampleRows,
	servedIndexForms,
	verifyCutover,
} from "../../monitoring/verify-blogthedata-cutover.mjs";
import { FEEDS } from "../../src/lib/blog/constants.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PUBLIC_DIR = join(LEGACY_DIR, "public");
const JSOLLY_SECURITY_TXT = join(ROOT, "public", ".well-known", "security.txt");
const STATIC_TYPES = {
	".html": "text/html; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
};
const FEED_TYPES = Object.fromEntries(
	Object.values(FEEDS).map((feed) => [
		feed.path,
		`${feed.type}; charset=utf-8`,
	]),
);
const SW_HEADERS = Object.fromEntries(
	SERVICE_WORKER_HEADERS.map(({ key, value }) => [key.toLowerCase(), value]),
);
const EXPIRES_LINE = /^Expires: .*$/mu;

async function startStub(handler) {
	const server = createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	return {
		origin: `http://127.0.0.1:${port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

function legacyHandler(routes, overrides = {}) {
	const files = new Map();
	for (const rel of [
		"/404.html",
		"/robots.txt",
		"/.well-known/security.txt",
		"/recipe-service-worker.js",
		"/post/15-minute-dump-and-go-instant-pot-recipes/service-worker.js",
	]) {
		files.set(rel, readFileSync(join(PUBLIC_DIR, rel)));
	}
	return (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const override = overrides[url.pathname];
		if (override) {
			override(req, res, url);
			return;
		}
		const { redirect, headers } = routePath(routes, url.pathname);
		if (redirect) {
			const query = url.search || "";
			res.writeHead(redirect.status, {
				...headers,
				Location: `${redirect.location}${query}`,
			});
			res.end();
			return;
		}
		if (files.has(url.pathname)) {
			const ext = extname(url.pathname);
			res.writeHead(200, {
				"Content-Type":
					ext === ".js"
						? SW_HEADERS["content-type"]
						: (STATIC_TYPES[ext] ?? "application/octet-stream"),
				...headers,
			});
			res.end(files.get(url.pathname));
			return;
		}
		res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
		res.end(files.get("/404.html"));
	};
}

function destinationHandler(overrides = {}) {
	const securityTxt = readFileSync(JSOLLY_SECURITY_TXT);
	return (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		if (overrides[url.pathname]) {
			overrides[url.pathname](req, res);
			return;
		}
		if (url.pathname === "/.well-known/security.txt") {
			res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
			res.end(securityTxt);
			return;
		}
		res.writeHead(200, {
			"Content-Type": FEED_TYPES[url.pathname] ?? "text/html; charset=utf-8",
		});
		res.end("ok");
	};
}

it("CLI parses --production, --production --sample and --base-url and rejects invalid combinations", () => {
	assert.deepEqual(parseCli(["--production"]), { mode: "production" });
	assert.deepEqual(parseCli(["--production", "--sample"]), {
		mode: "production-sample",
	});
	assert.deepEqual(parseCli(["--base-url", "https://blogthedata.example"]), {
		mode: "base-url",
		origin: "https://blogthedata.example",
	});
	for (const bad of [
		[],
		["--production", "--base-url", "https://stub.invalid"],
		["--base-url", "https://stub.invalid", "--sample"],
		["--base-url", "http://blogthedata.example"],
		["--base-url", "https://stub.invalid/path"],
	]) {
		assert.throws(() => parseCli(bad));
	}
	const map = readLegacyJson("url-map.json");
	const union = readLegacyJson("url-union.json");
	assert.equal(servedIndexForms(union).length, 140);
	assert.equal(sampleRows(map).length, 8);
	assert.equal(
		modeRun({ mode: "production-sample" }, { map, union }).destinationOrigin,
		JSOLLY_ORIGIN,
	);
});

it("passes full and sample verification against conforming legacy, upgrade and destination stubs", async () => {
	const map = readLegacyJson("url-map.json");
	const union = readLegacyJson("url-union.json");
	const routes = compileRoutes(readLegacyJson("vercel.json"));
	const legacy = await startStub(legacyHandler(routes));
	const upgrade = await startStub((req, res) => {
		res.writeHead(308, { Location: `${legacy.origin}${req.url}` });
		res.end();
	});
	const dest = await startStub(destinationHandler());
	try {
		const transport = fetchTransport();
		const full = await verifyCutover({
			plan: fullPlan(map, union),
			targets: [{ origin: legacy.origin, upgradeOrigin: upgrade.origin }],
			request: transport,
			destinationOrigin: dest.origin,
			destinationRequest: transport,
		});
		assert.deepEqual(
			full.results.filter((r) => r.problem),
			[],
		);

		const sample = await verifyCutover({
			plan: samplePlan(map),
			targets: [{ origin: legacy.origin, upgradeOrigin: upgrade.origin }],
			request: transport,
			destinationOrigin: dest.origin,
			destinationRequest: transport,
		});
		assert.deepEqual(
			sample.results.filter((r) => r.problem),
			[],
		);
	} finally {
		await Promise.all([legacy.close(), upgrade.close(), dest.close()]);
	}
});

it("reports wrong status, missing SW no-cache headers, bad feed type and near-expiry security.txt", async () => {
	const map = readLegacyJson("url-map.json");
	const routes = compileRoutes(readLegacyJson("vercel.json"));
	const plan = samplePlan(map);
	const redirectPath = plan.legacy.find((p) => p.group === GROUP.redirect).path;
	const legacy = await startStub(
		legacyHandler(routes, {
			[redirectPath]: (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/html" });
				res.end("wrong status");
			},
			"/recipe-service-worker.js": (_req, res) => {
				res.writeHead(200, {
					"Content-Type": "application/javascript; charset=utf-8",
					"Cache-Control": "max-age=3600",
				});
				res.end(readFileSync(join(PUBLIC_DIR, "recipe-service-worker.js")));
			},
		}),
	);
	const soon = new Date(Date.now() + 10 * DAY_MS).toISOString();
	const expiring = readFileSync(JSOLLY_SECURITY_TXT, "utf8").replace(
		EXPIRES_LINE,
		`Expires: ${soon}`,
	);
	assert.ok(securityTxtExpires(fieldLines(expiring).fields));
	const dest = await startStub(
		destinationHandler({
			[FEEDS.rss.path]: (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/xml" });
				res.end("<rss/>");
			},
			"/.well-known/security.txt": (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/plain" });
				res.end(expiring);
			},
		}),
	);
	try {
		const transport = fetchTransport();
		const { results } = await verifyCutover({
			plan,
			targets: [{ origin: legacy.origin, upgradeOrigin: null }],
			request: transport,
			destinationOrigin: dest.origin,
			destinationRequest: transport,
		});
		const failed = results.filter((r) => r.problem);
		assert.ok(
			failed.some(
				(r) =>
					r.group === GROUP.redirect &&
					r.url.endsWith(redirectPath) &&
					r.problem.includes("status 200, not 301"),
			),
		);
		assert.ok(
			failed.some(
				(r) =>
					r.group === GROUP.served &&
					r.url.endsWith("/recipe-service-worker.js") &&
					r.problem.includes("cache-control"),
			),
		);
		assert.ok(
			failed.some(
				(r) =>
					r.group === GROUP.destination &&
					r.url.endsWith(FEEDS.rss.path) &&
					r.problem.includes("application/rss+xml"),
			),
		);
		assert.ok(
			failed.some(
				(r) =>
					r.group === GROUP.securityTxt && r.problem.includes("within 30 days"),
			),
		);
	} finally {
		await Promise.all([legacy.close(), dest.close()]);
	}
});
