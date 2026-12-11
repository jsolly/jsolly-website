// Verifies live legacy blogthedata hosts against legacy/blogthedata/url-map.json
// and url-union.json (redirects, HTTP->HTTPS upgrades, served files, 404s,
// destinations and security.txt expiry). Run `npm ci` first.
//
// Modes:
//   --production [--sample]   Check meta.hosts over https & http and destinations on jsolly.com.
//   --base-url <url>          Check every url-map row on one https (or loopback) deployment.
import { readFileSync, realpathSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
	destinationPaths,
	isMixedCase,
	JSOLLY_ORIGIN,
	LEGACY_DIR,
	lowercaseNegatives,
	probePaths,
	readLegacyJson,
	SERVICE_WORKER_HEADERS,
} from "../build/blogthedata-redirects.mjs";
import {
	DAY_MS,
	fieldLines,
	securityTxtExpires,
} from "../build/site-files.mjs";
import { FEEDS } from "../src/lib/blog/constants.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LEGACY_PUBLIC = join(LEGACY_DIR, "public");
const JSOLLY_SECURITY_TXT = "/.well-known/security.txt";
const CONCURRENCY = 8;
const TIMEOUT_MS = 30_000;
const EXPIRY_MARGIN_DAYS = 30;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const FEED_TYPES = Object.fromEntries(
	Object.values(FEEDS).map((feed) => [feed.path, feed.type]),
);
const SERVED_TYPES = {
	".html": "text/html",
	".js": "application/javascript",
	".txt": "text/plain",
};
const SW_HEADERS = Object.fromEntries(
	SERVICE_WORKER_HEADERS.map(({ key, value }) => [key.toLowerCase(), value]),
);
const HEADER_FIELDS = {
	"content-type": "contentType",
	"cache-control": "cacheControl",
};

export const GROUP = Object.freeze({
	redirect: "301 redirect",
	upgrade: "http upgrade",
	query: "query kept",
	served: "served 200",
	stays404: "stays 404",
	lowercase404: "lowercase 404",
	destination: "destination 200",
	securityTxt: "security.txt",
});

const USAGE = `usage: node monitoring/verify-blogthedata-cutover.mjs
  --production [--sample]
  --base-url <url>`;

const mediaType = (contentType) =>
	(contentType ?? "").split(";")[0].trim().toLowerCase();
const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");
const withQuery = (url, query) => (query ? `${url}?${query}` : url);

export function fetchTransport(headers = {}) {
	return async (url, { body }) => {
		try {
			const response = await fetch(url, {
				redirect: "manual",
				headers,
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			const answer = {
				status: response.status,
				location: response.headers.get("location"),
				contentType: response.headers.get("content-type"),
				cacheControl: response.headers.get("cache-control"),
				mitigated: response.headers.get("x-vercel-mitigated"),
			};
			if (body) {
				answer.body = Buffer.from(await response.arrayBuffer());
			} else {
				await response.body?.cancel();
			}
			return answer;
		} catch (error) {
			const cause = error.cause?.code ?? error.cause?.message;
			throw Object.assign(
				new Error(cause ? `${error.message} (${cause})` : error.message),
				{
					transient:
						error instanceof TypeError || error.name === "TimeoutError",
				},
			);
		}
	};
}

function locationProblem(actual, expected) {
	if (actual === expected) return null;
	const got = `Location ${actual ?? "(none)"}, not ${expected}`;
	const [base, query] = expected.split("?");
	if (!query || !actual) return got;
	let url;
	try {
		url = new URL(actual);
	} catch {
		return got;
	}
	const same =
		`${url.origin}${url.pathname}` === base &&
		url.hash === "" &&
		isDeepStrictEqual([...url.searchParams], [...new URLSearchParams(query)]);
	return same ? null : got;
}

function statusProblem(response, status) {
	if (response.status === status) return null;
	const location = response.location ? ` (Location ${response.location})` : "";
	return `status ${response.status}, not ${status}${location}`;
}

function headerProblem(response, name, expected) {
	const actual = response[HEADER_FIELDS[name]];
	const matches =
		name === "content-type" && !expected.includes(";")
			? mediaType(actual) === expected
			: actual === expected;
	return matches ? null : `${name} ${actual ?? "(none)"}, not ${expected}`;
}

function expiryProblem(response, { now }) {
	const text = response.body.toString("utf8");
	const expires = securityTxtExpires(fieldLines(text).fields);
	if (!expires || Number.isNaN(expires.time)) {
		return "Expires is not one valid RFC 3339 time";
	}
	return expires.time - now > EXPIRY_MARGIN_DAYS * DAY_MS
		? null
		: `Expires ${expires.text} is within ${EXPIRY_MARGIN_DAYS} days`;
}

function servedExpectation(file, { headers, extra }) {
	const bytes = readFileSync(file);
	return {
		body: true,
		check(response, context) {
			const problems = [
				statusProblem(response, 200),
				...Object.entries(headers).map(([name, expected]) =>
					headerProblem(response, name, expected),
				),
			];
			if (response.status === 200) {
				if (!bytes.equals(response.body)) {
					problems.push("body differs from the repo file");
				}
				problems.push(extra?.(response, context));
			}
			return problems.filter(Boolean).join("; ") || null;
		},
	};
}

const statusExpectation = (status) => ({
	body: false,
	check: (response) => statusProblem(response, status),
});

const absentExpectation = (source) => ({
	body: false,
	check(response) {
		if (
			source === "/wp-login.php" &&
			response.status === 403 &&
			response.mitigated === "deny" &&
			!response.location
		) {
			return null;
		}
		return statusProblem(response, 404);
	},
});

const redirectExpectation = (location) => ({
	body: false,
	check: (response) =>
		statusProblem(response, 301) ??
		locationProblem(response.location, location),
});

const destinationExpectation = (feedType) => ({
	body: false,
	check(response) {
		const problem = statusProblem(response, 200);
		if (problem || !feedType) return problem;
		return mediaType(response.contentType) === feedType
			? null
			: `content-type ${response.contentType}, not ${feedType}`;
	},
});

function servedHeaders(row) {
	if (row.class === "service-worker") return SW_HEADERS;
	const type = SERVED_TYPES[extname(row.source)];
	if (!type)
		throw new Error(`no expected Content-Type for served row ${row.id}`);
	return { "content-type": type };
}

function rowCheck(row, query = "") {
	switch (row.action) {
		case "redirect-301":
			return {
				group: query ? GROUP.query : GROUP.redirect,
				expectation: redirectExpectation(withQuery(row.destination, query)),
			};
		case "serve-200":
			return {
				group: GROUP.served,
				expectation: servedExpectation(join(LEGACY_PUBLIC, row.source), {
					headers: servedHeaders(row),
					extra: row.class === "security" ? expiryProblem : undefined,
				}),
			};
		case "stays-404":
			return {
				group: GROUP.stays404,
				expectation: absentExpectation(row.source),
			};
		default:
			throw new Error(`url-map row ${row.id} has unknown action ${row.action}`);
	}
}

function firstPostRow(map) {
	const row = map.rows.find(
		(candidate) =>
			candidate.class === "post" && candidate.action === "redirect-301",
	);
	if (!row) throw new Error("url-map has no post redirect row");
	return row;
}

export function servedIndexForms(union) {
	return union.elements.filter(
		(element) =>
			element.kind === "path" &&
			element.served_today &&
			element.path.endsWith("index.html"),
	);
}

export function sampleRows(map) {
	const rows = map.rows;
	const lowered = new Set(
		rows
			.filter((row) => row.action === "redirect-301")
			.map((row) => row.source.toLowerCase()),
	);
	const pick = (name, predicate) => {
		const row = rows.find(predicate);
		if (!row) throw new Error(`url-map has no row for the sample's ${name}`);
		return row;
	};
	return [
		pick(
			"mixed-case post",
			(row) =>
				row.class === "post" &&
				row.action === "redirect-301" &&
				isMixedCase(row),
		),
		pick(
			"category",
			(row) => row.class === "category" && row.action === "redirect-301",
		),
		pick(
			"old post to a recipe page",
			(row) =>
				row.class === "recipe-page" &&
				row.action === "redirect-301" &&
				row.source.startsWith("/post/"),
		),
		pick(
			"RSS feed",
			(row) =>
				row.class === "feed" &&
				row.destination === `${JSOLLY_ORIGIN}${FEEDS.rss.path}`,
		),
		...rows.filter((row) => row.class === "service-worker"),
		pick(
			"lowercase stays-404",
			(row) => row.action === "stays-404" && lowered.has(row.source),
		),
		pick(
			"security.txt",
			(row) => row.class === "security" && row.action === "serve-200",
		),
	];
}

function rowProbes(rows) {
	return rows.flatMap((row) => {
		const check = rowCheck(row);
		return probePaths(row).map((path) => ({ ...check, path }));
	});
}

function destinationProbes(rows) {
	return destinationPaths({ rows }).map((path) => ({
		group: GROUP.destination,
		path,
		expectation: destinationExpectation(FEED_TYPES[path]),
	}));
}

function uniqueByPath(probes) {
	const seen = new Set();
	return probes.filter(({ path }) => !seen.has(path) && seen.add(path));
}

export function fullPlan(map, union) {
	const rowsById = new Map(map.rows.map((row) => [row.id, row]));
	const post = firstPostRow(map);
	const indexForms = servedIndexForms(union);
	const queries = [
		// biome-ignore lint/security/noSecrets: recipe query probe, not credential material.
		["/recipes/meals/", "servings=6&starch=a:b"],
		["/search/", "searched=django"],
		[post.source, "utm_source=x"],
	];
	const legacy = uniqueByPath([
		...rowProbes(map.rows),
		...indexForms.map((element) => ({
			...rowCheck(rowsById.get(element.row_id)),
			path: element.probe,
		})),
		...lowercaseNegatives(map.rows).map((path) => ({
			group: GROUP.lowercase404,
			path,
			expectation: statusExpectation(404),
		})),
		...queries.map(([source, query]) => {
			const row = map.rows.find(
				(candidate) =>
					candidate.action === "redirect-301" && candidate.source === source,
			);
			if (!row) throw new Error(`url-map has no redirect row for ${source}`);
			return { ...rowCheck(row, query), path: `${source}?${query}` };
		}),
	]);
	return {
		legacy,
		destinations: destinationProbes(map.rows),
	};
}

export function samplePlan(map) {
	const rows = sampleRows(map);
	return {
		legacy: uniqueByPath(rowProbes(rows)),
		destinations: [
			...destinationProbes(rows),
			{
				group: GROUP.securityTxt,
				path: JSOLLY_SECURITY_TXT,
				expectation: servedExpectation(
					join(ROOT, "public", JSOLLY_SECURITY_TXT),
					{ headers: { "content-type": "text/plain" }, extra: expiryProblem },
				),
			},
		],
	};
}

async function pool(tasks, size) {
	const results = new Array(tasks.length);
	let next = 0;
	async function worker() {
		while (next < tasks.length) {
			const index = next++;
			// biome-ignore lint/performance/noAwaitInLoops: each worker takes the next task once its last one settles.
			results[index] = await tasks[index]();
		}
	}
	await Promise.all(Array.from({ length: size }, worker));
	return results;
}

async function ask(context, request, url, body) {
	try {
		return await request(url, { body });
	} catch (error) {
		if (!error.transient) return { error: `request failed: ${error.message}` };
		context.warn(`⚠ retrying ${url} after: ${error.message}`);
	}
	try {
		return await request(url, { body });
	} catch (error) {
		return { error: `request failed: ${error.message}` };
	}
}

function runCheck(context, request, { group, url, expectation }) {
	return async () => {
		const response = await ask(context, request, url, expectation.body);
		return {
			group,
			url,
			problem: response.error ?? expectation.check(response, context),
		};
	};
}

function runUpgrade(context, request, httpUrl, httpsUrl, expectation) {
	return async () => {
		const upgrade = await ask(context, request, httpUrl, false);
		const problem =
			upgrade.error ??
			statusProblem(upgrade, 308) ??
			locationProblem(upgrade.location, httpsUrl);
		if (problem) return { group: GROUP.upgrade, url: httpUrl, problem };
		const response = await ask(
			context,
			request,
			upgrade.location,
			expectation.body,
		);
		const then = response.error ?? expectation.check(response, context);
		return {
			group: GROUP.upgrade,
			url: httpUrl,
			problem: then && `after the 308, ${then}`,
		};
	};
}

export async function verifyCutover({
	plan,
	targets,
	request,
	destinationOrigin,
	destinationRequest,
	now = Date.now(),
	warn = console.warn,
}) {
	const context = { now, warn };
	const tasks = [];
	for (const { origin, upgradeOrigin } of targets) {
		for (const { group, path, expectation } of plan.legacy) {
			const [pathname, query] = path.split("?");
			const url = withQuery(`${origin}${encodePath(pathname)}`, query);
			tasks.push(runCheck(context, request, { group, url, expectation }));
			if (upgradeOrigin) {
				const httpUrl = withQuery(
					`${upgradeOrigin}${encodePath(pathname)}`,
					query,
				);
				tasks.push(runUpgrade(context, request, httpUrl, url, expectation));
			}
		}
	}
	for (const { group, path, expectation } of plan.destinations) {
		tasks.push(
			runCheck(context, destinationRequest, {
				group,
				url: `${destinationOrigin}${path}`,
				expectation,
			}),
		);
	}
	const results = await pool(tasks, CONCURRENCY);
	return { results };
}

function baseOrigin(text) {
	let url;
	try {
		url = new URL(text);
	} catch (error) {
		throw new Error(`--base-url ${text} must start with https://`, {
			cause: error,
		});
	}
	const loopback = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
	if (url.protocol !== "https:" && !loopback) {
		throw new Error(`--base-url ${text} must start with https://`);
	}
	if (
		url.pathname !== "/" ||
		url.search ||
		url.hash ||
		url.username ||
		url.password
	) {
		throw new Error(`--base-url ${text} must be an origin, with no path`);
	}
	return url.origin;
}

export function parseCli(argv) {
	const { values } = parseArgs({
		args: argv,
		options: {
			production: { type: "boolean", default: false },
			sample: { type: "boolean", default: false },
			"base-url": { type: "string" },
		},
		strict: true,
		allowPositionals: false,
	});
	const baseUrl = values["base-url"];
	if (values.production === (baseUrl !== undefined)) {
		throw new Error("pass exactly one of --production and --base-url");
	}
	if (values.production) {
		return { mode: values.sample ? "production-sample" : "production" };
	}
	if (values.sample) {
		throw new Error("--sample runs with --production only");
	}
	return { mode: "base-url", origin: baseOrigin(baseUrl) };
}

const hostTargets = (map) =>
	map.meta.hosts.map((host) => ({
		origin: `https://${host}`,
		upgradeOrigin: `http://${host}`,
	}));

const MODES = {
	production: (_options, { map, union }) => ({
		summary: `url-map.json on ${map.meta.hosts.join(", ")} (https and http); destinations on ${JSOLLY_ORIGIN}`,
		plan: fullPlan(map, union),
		targets: hostTargets(map),
		destinationOrigin: JSOLLY_ORIGIN,
	}),
	"production-sample": (_options, { map }) => ({
		summary: `the url-map.json sample on ${map.meta.hosts.join(", ")} (https and http); destinations on ${JSOLLY_ORIGIN}`,
		plan: samplePlan(map),
		targets: hostTargets(map),
		destinationOrigin: JSOLLY_ORIGIN,
	}),
	"base-url": (options, { map, union }) => ({
		summary: `url-map.json on ${options.origin}; destinations on ${JSOLLY_ORIGIN}`,
		plan: fullPlan(map, union),
		targets: [{ origin: options.origin, upgradeOrigin: null }],
		destinationOrigin: JSOLLY_ORIGIN,
	}),
};

export function modeRun(options, data) {
	return MODES[options.mode](options, data);
}

function report({ results }, out) {
	const failures = results.filter((result) => result.problem);
	for (const { group, url, problem } of failures) {
		out(`✗ ${group} ${url}: ${problem}`);
	}
	for (const group of Object.values(GROUP)) {
		const inGroup = results.filter((result) => result.group === group);
		if (inGroup.length === 0) continue;
		const failed = inGroup.filter((result) => result.problem).length;
		out(
			`${failed ? "✗" : "✓"} ${group}: ${inGroup.length - failed} of ${inGroup.length} passed`,
		);
	}
	out(
		failures.length
			? `✗ ${failures.length} of ${results.length} checks failed.`
			: `✓ all ${results.length} checks passed.`,
	);
	return failures.length ? 1 : 0;
}

async function main(argv) {
	let options;
	try {
		options = parseCli(argv);
	} catch (error) {
		console.error(`✗ ${error.message}\n${USAGE}`);
		return 2;
	}
	try {
		const run = modeRun(options, {
			map: readLegacyJson("url-map.json"),
			union: readLegacyJson("url-union.json"),
		});
		const transport = fetchTransport();
		console.log(`Checking ${run.summary}.`);
		const result = await verifyCutover({
			plan: run.plan,
			targets: run.targets,
			request: transport,
			destinationOrigin: run.destinationOrigin,
			destinationRequest: transport,
		});
		return report(result, console.log);
	} catch (error) {
		console.error(`✗ ${error.message}`);
		return 1;
	}
}

if (
	process.argv[1] &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	process.exitCode = await main(process.argv.slice(2));
}
