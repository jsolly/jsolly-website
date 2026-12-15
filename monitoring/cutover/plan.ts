// What the cutover verifier asks the legacy hosts and jsolly.com, and what each
// answer must be, derived from url-map.json and url-union.json. A served path
// must match its committed repository file. A map that lacks a row the plan
// needs throws a `ContractError`.
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ContractError,
	destinationPaths,
	isMixedCase,
	JSOLLY_ORIGIN,
	lowercaseNegatives,
	probePaths,
	SERVICE_WORKER_HEADERS,
	type UrlMap,
	type UrlRow,
	type UrlUnion,
} from "../../build/blogthedata-redirects.ts";
import {
	DAY_MS,
	fieldLines,
	securityTxtExpires,
} from "../../build/site-files.ts";
import { FEEDS } from "../../src/lib/blog/constants.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const JSOLLY_SECURITY_TXT = "/.well-known/security.txt";
const EXPIRY_MARGIN_DAYS = 30;
const FEED_TYPES: ReadonlyMap<string, string> = new Map(
	Object.values(FEEDS).map((feed) => [feed.path, feed.type]),
);
const SERVED_TYPES: ReadonlyMap<string, string> = new Map([
	[".html", "text/html"],
	[".js", "application/javascript"],
	[".txt", "text/plain"],
]);
const SW_HEADERS: ReadonlyMap<HeaderName, string> = new Map(
	SERVICE_WORKER_HEADERS.map(({ key, value }) => [headerName(key), value]),
);
// A recipe query, a search query and a tracking query on a post: each must
// survive its redirect unchanged.
const QUERY_PROBES = [
	// biome-ignore lint/security/noSecrets: recipe query probe, not credential material.
	{ source: "/recipes/meals/", query: "servings=6&starch=a:b" },
	{ source: "/search/", query: "searched=django" },
] as const;
const POST_QUERY = "utm_source=x";

/** The parts of one HTTP response the cutover checks read. */
export interface CutoverResponse {
	readonly status: number;
	readonly location: string | null;
	readonly contentType: string | null;
	readonly cacheControl: string | null;
	/** Vercel's `x-vercel-mitigated` verdict: `deny` when its firewall refused the request. */
	readonly mitigated: string | null;
	/** The body, when the request asked for it; null otherwise. */
	readonly body: Uint8Array | null;
}

/** The report groups, in report order. */
export const GROUP = {
	redirect: "301 redirect",
	upgrade: "http upgrade",
	query: "query kept",
	served: "served 200",
	stays404: "stays 404",
	lowercase404: "lowercase 404",
	destination: "destination 200",
	securityTxt: "security.txt",
} as const;

export type Group = (typeof GROUP)[keyof typeof GROUP];

type HeaderName = "content-type" | "cache-control";

/**
 * What one answer must be. `check` returns the problem, or null when the
 * answer is right; `at` is the epoch-millisecond instant an expiry is measured
 * from.
 */
export interface Expectation {
	readonly readBody: boolean;
	readonly check: (response: CutoverResponse, at: number) => string | null;
}

/** One path to ask for, with the group it reports under and what it must answer. */
interface Probe {
	readonly group: Group;
	/** The path, with any query, relative to the origin it is asked of. */
	readonly path: string;
	readonly expectation: Expectation;
}

/** The probes for the legacy hosts and for the jsolly.com destinations. */
export interface Plan {
	readonly legacy: readonly Probe[];
	readonly destinations: readonly Probe[];
}

/**
 * A committed file's bytes, by path from the repository root. Only committed
 * paths reach it: the two data files, jsolly.com's security.txt, and the
 * served rows' files, which url-map.json's contract keeps under
 * legacy/blogthedata/public.
 */
export const repoFile = (path: string): Uint8Array =>
	readFileSync(join(REPO_ROOT, path));

function headerName(key: string): HeaderName {
	const name = key.toLowerCase();
	if (name !== "content-type" && name !== "cache-control") {
		throw new Error(`the verifier cannot read the ${key} header`);
	}
	return name;
}

const mediaType = (contentType: string | null): string =>
	(contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

/** What is wrong with a Location that should name `expected`; an equal query may be encoded differently. */
export function locationProblem(
	actual: string | null,
	expected: string,
): string | null {
	if (actual === expected) return null;
	const got = `Location ${actual ?? "(none)"}, not ${expected}`;
	const expectedUrl = new URL(expected);
	if (actual === null || expectedUrl.search === "" || !URL.canParse(actual)) {
		return got;
	}
	const url = new URL(actual);
	const same =
		`${url.origin}${url.pathname}` ===
			`${expectedUrl.origin}${expectedUrl.pathname}` &&
		url.hash === "" &&
		url.searchParams.toString() === expectedUrl.searchParams.toString();
	return same ? null : got;
}

export function statusProblem(
	response: CutoverResponse,
	status: number,
): string | null {
	if (response.status === status) return null;
	const location =
		response.location === null ? "" : ` (Location ${response.location})`;
	return `status ${response.status}, not ${status}${location}`;
}

function headerProblem(
	response: CutoverResponse,
	name: HeaderName,
	expected: string,
): string | null {
	const actual =
		name === "content-type" ? response.contentType : response.cacheControl;
	const matches =
		name === "content-type" && !expected.includes(";")
			? mediaType(actual) === expected
			: actual === expected;
	return matches ? null : `${name} ${actual ?? "(none)"}, not ${expected}`;
}

function expiryProblem(body: Uint8Array, at: number): string | null {
	const expires = securityTxtExpires(
		fieldLines(new TextDecoder().decode(body)).fields,
	);
	if (!expires.valid) return expires.problem;
	return expires.time - at > EXPIRY_MARGIN_DAYS * DAY_MS
		? null
		: `Expires ${expires.text} is within ${EXPIRY_MARGIN_DAYS} days`;
}

function servedExpectation(
	bytes: Uint8Array,
	headers: ReadonlyMap<HeaderName, string>,
	{ securityTxt }: { readonly securityTxt: boolean },
): Expectation {
	return {
		readBody: true,
		check(response, at) {
			const problems = [
				statusProblem(response, 200),
				...[...headers].map(([name, expected]) =>
					headerProblem(response, name, expected),
				),
			];
			if (response.status === 200) {
				if (response.body === null) {
					problems.push("no body");
				} else {
					if (Buffer.compare(bytes, response.body) !== 0) {
						problems.push("body differs from the repo file");
					}
					if (securityTxt) problems.push(expiryProblem(response.body, at));
				}
			}
			return problems.filter((problem) => problem !== null).join("; ") || null;
		},
	};
}

const statusExpectation = (status: number): Expectation => ({
	readBody: false,
	check: (response) => statusProblem(response, status),
});

// A stays-404 path answers 404, except that Vercel's firewall may deny a
// WordPress login probe outright.
const absentExpectation = (source: string): Expectation => ({
	readBody: false,
	check(response) {
		const denied =
			source === "/wp-login.php" &&
			response.status === 403 &&
			response.mitigated === "deny" &&
			response.location === null;
		return denied ? null : statusProblem(response, 404);
	},
});

const redirectExpectation = (location: string): Expectation => ({
	readBody: false,
	check: (response) =>
		statusProblem(response, 301) ??
		locationProblem(response.location, location),
});

const destinationExpectation = (feedType: string | undefined): Expectation => ({
	readBody: false,
	check(response) {
		const problem = statusProblem(response, 200);
		if (problem !== null || feedType === undefined) return problem;
		return mediaType(response.contentType) === feedType
			? null
			: `content-type ${response.contentType}, not ${feedType}`;
	},
});

function servedHeaders(row: UrlRow): ReadonlyMap<HeaderName, string> {
	if (row.class === "service-worker") return SW_HEADERS;
	const type = SERVED_TYPES.get(extname(row.source));
	if (type === undefined) {
		throw new ContractError(
			`no expected Content-Type for served row ${row.id}`,
		);
	}
	return new Map([["content-type", type]]);
}

function rowProbe(row: UrlRow, path: string, query = ""): Probe {
	switch (row.action) {
		case "redirect-301":
			return {
				group: query === "" ? GROUP.redirect : GROUP.query,
				path: query === "" ? path : `${path}?${query}`,
				expectation: redirectExpectation(
					query === "" ? row.destination : `${row.destination}?${query}`,
				),
			};
		case "serve-200":
			return {
				group: GROUP.served,
				path,
				expectation: servedExpectation(
					repoFile(row.destination),
					servedHeaders(row),
					{ securityTxt: row.class === "security" },
				),
			};
		case "stays-404":
			return {
				group: GROUP.stays404,
				path,
				expectation: absentExpectation(row.source),
			};
		default:
			return unknownAction(row);
	}
}
/** Compile-time proof that every url-map action has a probe above. */
function unknownAction({ action }: { readonly action: never }): never {
	throw new Error(`No probe for the url-map action ${String(action)}.`);
}

function rowProbes(rows: readonly UrlRow[]): Probe[] {
	return rows.flatMap((row) =>
		probePaths(row).map((path) => rowProbe(row, path)),
	);
}

function destinationProbes(rows: readonly UrlRow[]): Probe[] {
	return destinationPaths(rows).map((path) => ({
		group: GROUP.destination,
		path,
		expectation: destinationExpectation(FEED_TYPES.get(path)),
	}));
}

function uniqueByPath(probes: readonly Probe[]): Probe[] {
	const seen = new Set<string>();
	return probes.filter(({ path }) => {
		if (seen.has(path)) return false;
		seen.add(path);
		return true;
	});
}

function redirectRow(map: UrlMap, source: string): UrlRow {
	const row = map.rows.find(
		(candidate) =>
			candidate.action === "redirect-301" && candidate.source === source,
	);
	if (row === undefined) {
		throw new ContractError(`url-map has no redirect row for ${source}`);
	}
	return row;
}

/**
 * Every known path: each row's probes, the /index.html forms the old site
 * served, the lowercase variants of mixed-case redirects, and queries that
 * must survive their redirect; plus every redirect destination on jsolly.com.
 */
export function fullPlan(map: UrlMap, union: UrlUnion): Plan {
	const rowsById = new Map(map.rows.map((row) => [row.id, row]));
	const post = map.rows.find(
		(row) => row.class === "post" && row.action === "redirect-301",
	);
	if (post === undefined)
		throw new ContractError("url-map has no post redirect row");
	const indexForms = union.elements.flatMap((element) => {
		if (
			element.kind !== "path" ||
			!element.served_today ||
			!element.path.endsWith("index.html")
		) {
			return [];
		}
		const row = rowsById.get(element.row_id);
		if (row === undefined) {
			throw new ContractError(
				`url-union path ${element.path} names unknown row ${element.row_id}`,
			);
		}
		return [rowProbe(row, element.probe)];
	});
	const queries = [...QUERY_PROBES, { source: post.source, query: POST_QUERY }];
	return {
		legacy: uniqueByPath([
			...rowProbes(map.rows),
			...indexForms,
			...lowercaseNegatives(map.rows).map((path) => ({
				group: GROUP.lowercase404,
				path,
				expectation: statusExpectation(404),
			})),
			...queries.map(({ source, query }) =>
				rowProbe(redirectRow(map, source), source, query),
			),
		]),
		destinations: destinationProbes(map.rows),
	};
}

// One row of each kind the daily check samples: a mixed-case post, a
// category, an old post that became a recipe page, the RSS feed, both
// kill-switch workers, a lowercase stays-404 and security.txt.
function sampleRows(map: UrlMap): UrlRow[] {
	const { rows } = map;
	const lowered = new Set(
		rows
			.filter((row) => row.action === "redirect-301")
			.map((row) => row.source.toLowerCase()),
	);
	const pick = (name: string, predicate: (row: UrlRow) => boolean): UrlRow => {
		const row = rows.find(predicate);
		if (row === undefined) {
			throw new ContractError(`url-map has no row for the sample's ${name}`);
		}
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

/** The daily sample's probes, plus jsolly.com's own security.txt and its expiry. */
export function samplePlan(map: UrlMap): Plan {
	const rows = sampleRows(map);
	return {
		legacy: uniqueByPath(rowProbes(rows)),
		destinations: [
			...destinationProbes(rows),
			{
				group: GROUP.securityTxt,
				path: JSOLLY_SECURITY_TXT,
				expectation: servedExpectation(
					repoFile(`public${JSOLLY_SECURITY_TXT}`),
					new Map([["content-type", "text/plain"]]),
					{ securityTxt: true },
				),
			},
		],
	};
}
