import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { sourceToRegex } from "@vercel/routing-utils";
import { globby } from "globby";
import { describe, it } from "vitest";
import {
	compileRoutes,
	isPageRow,
	JSOLLY_ORIGIN,
	LEGACY_DIR,
	lowercaseNegatives,
	probePaths,
	readLegacyJson,
	redirectForms,
	routePath,
	SERVICE_WORKER_HEADERS,
	vercelConfig,
	vercelJsonDrift,
} from "../../build/blogthedata-redirects.mjs";
import {
	DAY_MS,
	fieldLines,
	fieldValues,
	headCommitDate,
	securityTxtExpires,
	securityTxtProblems,
} from "../../build/site-files.mjs";
import {
	deploymentAssetPin,
	pinStylesheets,
} from "../../build/vercel-static-assets.mjs";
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
import { FEEDS } from "../../src/lib/blog/constants.ts";
import { buildReleaseSha } from "../../src/lib/build-release.ts";
import { GET as getReleaseJson } from "../../src/pages/release.json.ts";
import { withQuarantinedEnv } from "../support/quarantine.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LEGACY_PUBLIC_DIR = join(LEGACY_DIR, "public");
const LEGACY_PUBLIC_TRACKED = "legacy/blogthedata/public";
const JSOLLY_SECURITY_TXT = join(ROOT, "public", ".well-known", "security.txt");
const LEGACY_SECURITY_TXT = join(
	LEGACY_PUBLIC_DIR,
	".well-known",
	"security.txt",
);

const VERCEL_REDIRECT_LIMIT = 2048;
const SERVICE_WORKERS = [
	"recipe-service-worker.js",
	"post/15-minute-dump-and-go-instant-pot-recipes/service-worker.js",
];
const NEAR_MISSES = [
	"/post/conventional-commitsindex.html",
	"/post/conventional-commits/index.htm",
	"/post/conventional-commits/service-worker.js",
	"/post/conventional-commits/index.html/x",
	"/media/recipes/does-not-exist.webp",
	"/recipes-pwa/does-not-exist.png",
];
const ASTRO_ROW = "HSH-001";
const ASTRO_DROPPED = 55;
const OTHER_DROPPED = ["/release.json", "/search-index.json"];

interface LegacyUrlRow {
	id: string;
	class: string;
	action: string;
	match?: string;
	source: string;
	destination: string | null;
	has?: unknown[];
}

interface LegacyUrlMap {
	rows: LegacyUrlRow[];
}

interface LegacyUnionElement {
	kind: string;
	row_id: string;
	probe: string;
	path: string;
	served_today?: boolean;
}

interface LegacyUnion {
	elements: LegacyUnionElement[];
}

interface LegacyVercelConfig {
	redirects: { source: string; destination: string; statusCode: number }[];
	headers: unknown[];
	trailingSlash?: boolean;
	outputDirectory?: string;
	framework?: string | null;
	ignoreCommand: string;
}

function readLegacyTyped() {
	const map: LegacyUrlMap = readLegacyJson("url-map.json");
	const union: LegacyUnion = readLegacyJson("url-union.json");
	const config: LegacyVercelConfig = readLegacyJson("vercel.json");
	return { map, union, config };
}

function trackedLegacyPublicFiles(): string[] {
	const listed = spawnSync(
		"git",
		["ls-files", "-z", "--", LEGACY_PUBLIC_TRACKED],
		{ cwd: ROOT, encoding: "utf8" },
	);
	if (listed.status !== 0) {
		throw new Error(`git ls-files failed: ${listed.stderr}`);
	}
	return listed.stdout
		.split("\0")
		.filter((path) => path !== "")
		.map((path) => path.slice(LEGACY_PUBLIC_TRACKED.length));
}

function makeSecurityTxt({
	contact = "Contact: https://www.jsolly.com/contact/",
	expires = "Expires: 2027-09-01T00:00:00.000Z",
	canonical = "Canonical: https://www.jsolly.com/.well-known/security.txt",
	extra = [],
}: {
	contact?: string | null;
	expires?: string | null;
	canonical?: string | null;
	extra?: string[];
} = {}) {
	return [
		"# Report security issues through the contact form.",
		contact,
		expires,
		"Preferred-Languages: en",
		canonical,
		...extra,
		"",
	]
		.filter((line): line is string => line !== null)
		.join("\n");
}

describe("Legacy blogthedata redirect map, Vercel config, and ignoreCommand", () => {
	const { map, union, config } = readLegacyTyped();
	const routes = compileRoutes(config);
	const rowsById = new Map(map.rows.map((row) => [row.id, row]));
	const rowsByAction = (action: string) =>
		map.rows.filter((row) => row.action === action);
	const patternRegex = new Map(
		map.rows
			.filter((row) => row.match === "pattern")
			.map((row) => [
				row.id,
				// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Unit fixture compiles reviewed static redirect patterns, not user input.
				new RegExp(sourceToRegex(row.source).src, "u"),
			]),
	);

	function rowMatches(row: LegacyUrlRow, path: string): boolean {
		if (row.match === "pattern") {
			return patternRegex.get(row.id)?.test(path) ?? false;
		}
		return probePaths(row).includes(path);
	}

	function unredirected(paths: string[]): string[] {
		return paths.filter((path) => routePath(routes, path).redirectHits > 0);
	}

	function editedMap(
		edit: (row: LegacyUrlRow, rows: LegacyUrlRow[]) => void,
	): LegacyUrlMap {
		const edited = structuredClone(map);
		const row = edited.rows.find(
			(candidate) =>
				candidate.action === "redirect-301" && isPageRow(candidate),
		);
		if (!row) {
			throw new Error("Expected at least one page redirect row");
		}
		edit(row, edited.rows);
		return edited;
	}

	function headerMap(rawHeaders: object): Record<string, string | undefined> {
		const mapped: Record<string, string | undefined> = {};
		for (const [key, value] of Object.entries(rawHeaders)) {
			if (typeof value === "string") {
				mapped[key] = value;
			}
		}
		return mapped;
	}

	it("compiles within Vercel's redirect limit and routes every form of every old URL to one 301 on jsolly.com", () => {
		const redirects = rowsByAction("redirect-301");
		assert.ok(redirects.length > 0);
		assert.ok(config.redirects.length <= VERCEL_REDIRECT_LIMIT);
		assert.equal(config.redirects.length, redirects.length);
		assert.equal(
			routes.length,
			config.redirects.length + config.headers.length,
		);
		assert.equal(config.trailingSlash, undefined);
		assert.equal(config.outputDirectory, "public");
		assert.equal(config.framework, null);
		for (const redirect of config.redirects) {
			assert.deepEqual(
				Object.keys(redirect).toSorted((left, right) =>
					left < right ? -1 : left > right ? 1 : 0,
				),
				["destination", "source", "statusCode"],
			);
			assert.equal(redirect.statusCode, 301);
		}

		const failures: string[] = [];
		let forms = 0;
		for (const row of redirects) {
			for (const path of redirectForms(row)) {
				forms += 1;
				const { redirect, redirectHits } = routePath(routes, path);
				if (
					redirectHits !== 1 ||
					redirect?.status !== 301 ||
					redirect.location !== row.destination
				) {
					failures.push(
						`${path}: ${redirectHits} hit(s), got ${redirect?.location}`,
					);
				}
			}
		}
		for (const element of union.elements) {
			const row = rowsById.get(element.row_id);
			if (row?.action !== "redirect-301") continue;
			const { redirect } = routePath(routes, element.probe);
			if (redirect?.location !== row.destination) {
				failures.push(`known path ${element.probe}: got ${redirect?.location}`);
			}
		}
		assert.deepEqual(failures, []);
		assert.ok(forms > redirects.length);
		assert.equal(map.rows.filter((row) => Object.hasOwn(row, "has")).length, 0);
		assert.ok(
			redirects.every((row) =>
				row.destination?.startsWith(`${JSOLLY_ORIGIN}/`),
			),
		);
	});

	it("serves exactly the tracked public files with hardening and worker no-cache headers, and returns 404 for retired, near-miss, and lowercased slugs", () => {
		const served = rowsByAction("serve-200");
		assert.deepEqual(unredirected(served.map((row) => row.source)), []);
		for (const row of served) {
			assert.equal(row.destination, `legacy/blogthedata/public${row.source}`);
			assert.ok(existsSync(join(ROOT, row.destination)), row.destination);
		}
		const lexSort = (values: string[]) =>
			values.toSorted((left, right) =>
				left < right ? -1 : left > right ? 1 : 0,
			);
		assert.deepEqual(
			lexSort(trackedLegacyPublicFiles()),
			lexSort(served.map((row) => row.source)),
		);

		const expectedSwHeaders = Object.fromEntries(
			SERVICE_WORKER_HEADERS.map(
				({ key, value }: { key: string; value: string }) => [key, value],
			),
		);
		const workers = map.rows.filter((row) => row.class === "service-worker");
		assert.deepEqual(
			lexSort(workers.map((row) => row.source.slice(1))),
			lexSort(SERVICE_WORKERS),
		);
		for (const row of workers) {
			const headers = headerMap(routePath(routes, row.source).headers);
			assert.equal(headers["Content-Type"], expectedSwHeaders["Content-Type"]);
			assert.equal(
				headers["Cache-Control"],
				expectedSwHeaders["Cache-Control"],
			);
		}
		for (const row of served) {
			const headers = headerMap(routePath(routes, row.source).headers);
			assert.equal(headers["X-Content-Type-Options"], "nosniff", row.source);
			assert.equal(headers["X-Frame-Options"], "DENY", row.source);
			assert.equal(
				headers["Referrer-Policy"],
				"strict-origin-when-cross-origin",
				row.source,
			);
			assert.equal(
				headers["Content-Security-Policy"],
				"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
				row.source,
			);
		}

		const stays404Paths = rowsByAction("stays-404").flatMap((row) =>
			probePaths(row),
		);
		assert.deepEqual(unredirected([...stays404Paths, ...NEAR_MISSES]), []);

		const knownUnredirected = union.elements
			.filter(
				(element) =>
					element.kind !== "host-rule" &&
					rowsById.get(element.row_id)?.action !== "redirect-301",
			)
			.map((element) => element.probe);
		assert.ok(knownUnredirected.length > 0);
		assert.deepEqual(unredirected(knownUnredirected), []);

		const lowercase = lowercaseNegatives(map.rows);
		assert.ok(lowercase.length > 0);
		assert.deepEqual(unredirected(lowercase), []);
	});

	it("maps every known old URL to exactly one row, pins the dropped ledger, verifies committed vercel.json, and rejects broken edits", () => {
		const hostRules = union.elements.filter(
			(element) => element.kind === "host-rule",
		);
		assert.equal(hostRules.length, 1);
		assert.equal(
			config.redirects.filter((redirect) => "has" in redirect).length,
			0,
		);

		const problems: string[] = [];
		const matchedRows = new Set<string>();
		for (const element of union.elements) {
			if (element.kind === "host-rule") continue;
			const hits = map.rows.filter((row) => rowMatches(row, element.probe));
			if (hits.length !== 1 || hits[0]?.id !== element.row_id) {
				problems.push(
					`${element.probe}: rows ${hits.map((row) => row.id).join(", ") || "none"}, recorded ${element.row_id}`,
				);
			}
			matchedRows.add(element.row_id);
		}
		assert.deepEqual(problems, []);
		assert.deepEqual(
			map.rows.filter((row) => !matchedRows.has(row.id)).map((row) => row.id),
			[],
		);

		const dropped = union.elements.filter(
			(element) =>
				element.served_today &&
				rowsById.get(element.row_id)?.action === "stays-404",
		);
		const astro = dropped.filter((element) => element.row_id === ASTRO_ROW);
		assert.equal(astro.length, ASTRO_DROPPED);
		assert.ok(astro.every((element) => element.path.startsWith("/_astro/")));
		assert.deepEqual(
			dropped
				.filter((element) => element.row_id !== ASTRO_ROW)
				.map((element) => element.path)
				.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
			OTHER_DROPPED,
		);

		const check = spawnSync(
			process.execPath,
			["build/blogthedata-redirects.mjs", "--check"],
			{ cwd: ROOT, encoding: "utf8" },
		);
		assert.equal(check.status, 0, check.stderr);
		assert.deepEqual(vercelConfig(map), config);

		const driftDir = mkdtempSync(join(tmpdir(), "blogthedata-redirects-"));
		try {
			cpSync(join(LEGACY_DIR, "vercel.json"), join(driftDir, "vercel.json"));
			const edited = editedMap((row) => {
				row.destination = `${JSOLLY_ORIGIN}/blog/elsewhere/`;
			});
			writeFileSync(join(driftDir, "url-map.json"), JSON.stringify(edited));
			assert.match(
				vercelJsonDrift(driftDir) ?? "",
				/differs .* in: redirects$/u,
			);
		} finally {
			rmSync(driftDir, { recursive: true, force: true });
		}

		const brokenEdits: {
			name: string;
			edit: (row: LegacyUrlRow, rows: LegacyUrlRow[]) => void;
			error: RegExp;
		}[] = [
			{
				name: "unknown action",
				edit: (row) => {
					row.action = "redirect-308";
				},
				error: /unknown action redirect-308/u,
			},
			{
				name: "duplicate source",
				edit: (row, rows) => {
					rows.push({ ...row, id: "PST-999" });
				},
				error: /has two rows for/u,
			},
			{
				name: "`:slug` in an exact source",
				edit: (row) => {
					row.source = "/post/:slug/";
				},
				error: /is exact but its source \/post\/:slug\/ has pattern syntax/u,
			},
			{
				name: "off-origin destination",
				edit: (row) => {
					row.destination = "https://www.jsolly.com.evil.example/x";
				},
				error: /outside https:\/\/www\.jsolly\.com/u,
			},
			{
				name: "`$1` destination",
				edit: (row) => {
					row.destination = `${JSOLLY_ORIGIN}/blog/$1/`;
				},
				error: /has a parameter Vercel would interpolate/u,
			},
			{
				name: "`has` host condition",
				edit: (row) => {
					row.has = [{ type: "host", value: "blogthedata.com" }];
				},
				error: /carries a host condition/u,
			},
			{
				name: "pattern row without samples",
				edit: (row) => {
					row.action = "stays-404";
					row.match = "pattern";
					row.source = "/post/:slug/";
					row.destination = null;
				},
				error: /pattern row PST-\d+ has no samples/u,
			},
			{
				name: "pattern redirect",
				edit: (row) => {
					row.match = "pattern";
					row.source = "/post/:slug/";
				},
				error: /is a pattern redirect; redirects must be exact/u,
			},
		];
		assert.doesNotThrow(() => vercelConfig(map));
		for (const { name, edit, error } of brokenEdits) {
			assert.throws(() => vercelConfig(editedMap(edit)), error, name);
		}
	});

	it("skips a blogthedata Vercel build via ignoreCommand only when the legacy folder is unchanged and history exists", () => {
		const root = mkdtempSync(join(tmpdir(), "blogthedata-ignore-"));
		const dir = join(root, "repo");
		const gitConfig = join(root, "gitconfig");
		writeFileSync(gitConfig, "[maintenance]\n\tauto = false\n");
		const env = {
			...Object.fromEntries(
				Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
			),
			GIT_CONFIG_GLOBAL: gitConfig,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		};
		const git = (...args: string[]) => {
			const result = spawnSync("git", args, {
				cwd: dir,
				encoding: "utf8",
				env,
			});
			assert.equal(result.status, 0, result.stderr);
			return result.stdout.trim();
		};
		const skipCheck = (previous: string) =>
			spawnSync("sh", ["-c", config.ignoreCommand], {
				cwd: join(dir, "legacy"),
				encoding: "utf8",
				env: { ...env, VERCEL_GIT_PREVIOUS_SHA: previous },
			}).status;

		try {
			mkdirSync(dir);
			git("init", "-q");
			writeFileSync(join(dir, "site.txt"), "site");
			mkdirSync(join(dir, "legacy"));
			cpSync(
				join(LEGACY_DIR, "vercel.json"),
				join(dir, "legacy", "vercel.json"),
			);
			git("add", ".");
			git("commit", "-qm", "deployed");
			const deployed = git("rev-parse", "HEAD");
			writeFileSync(join(dir, "site.txt"), "site edit");
			git("commit", "-qam", "website only");
			assert.equal(skipCheck(deployed), 0, "unchanged legacy folder skips");
			assert.equal(skipCheck("1".repeat(40)), 1, "missing history builds");
			assert.equal(skipCheck(""), 1, "no previous deployment builds");
			writeFileSync(join(dir, "legacy", "note.txt"), "legacy edit");
			git("add", ".");
			git("commit", "-qm", "legacy edit");
			assert.equal(skipCheck(deployed), 1, "a legacy change builds");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Site plain-text files (robots.txt and RFC 9116 security.txt)", () => {
	const committed = "2026-10-05T20:31:00-04:00";
	const expectedJsolly = {
		contact: "https://www.jsolly.com/contact/",
		"preferred-languages": "en",
		canonical: "https://www.jsolly.com/.well-known/security.txt",
	};

	it("validates security.txt expiry bounds, RFC 3339 dates, fields, and commit date inputs", () => {
		assert.deepEqual(
			securityTxtProblems(makeSecurityTxt(), expectedJsolly, { committed }),
			[],
		);

		const invalidCases = [
			{
				name: "expired before the commit",
				text: makeSecurityTxt({
					expires: "Expires: 2026-09-01T00:00:00.000Z",
				}),
				problem:
					"Expires 2026-09-01T00:00:00.000Z is not after 2026-10-05T20:31:00-04:00",
			},
			{
				name: "a year or more out",
				text: makeSecurityTxt({ expires: "Expires: 2027-10-06T00:31:00Z" }),
				problem:
					"Expires 2027-10-06T00:31:00Z is 365 days or more after 2026-10-05T20:31:00-04:00",
			},
			{
				name: "month 13",
				text: makeSecurityTxt({ expires: "Expires: 2027-13-01T00:00:00Z" }),
				problem: "Expires 2027-13-01T00:00:00Z is not a valid time",
			},
			{
				name: "hour 25",
				text: makeSecurityTxt({ expires: "Expires: 2027-09-01T25:00:00Z" }),
				problem: "Expires 2027-09-01T25:00:00Z is not a valid time",
			},
			{
				name: "February 30",
				text: makeSecurityTxt({ expires: "Expires: 2027-02-30T00:00:00Z" }),
				problem: "Expires 2027-02-30T00:00:00Z is not a valid time",
			},
			{
				name: "date without time or offset",
				text: makeSecurityTxt({ expires: "Expires: 2027-09-01" }),
				problem: 'Expires is ["2027-09-01"], not one RFC 3339 time',
			},
			{
				name: "duplicate Expires",
				text: makeSecurityTxt({
					extra: ["Expires: 2027-08-01T00:00:00.000Z"],
				}),
				problem:
					'Expires is ["2027-09-01T00:00:00.000Z","2027-08-01T00:00:00.000Z"], not one RFC 3339 time',
			},
			{
				name: "missing Contact",
				text: makeSecurityTxt({ contact: null }),
				problem: 'contact is [], not ["https://www.jsolly.com/contact/"]',
			},
			{
				name: "wrong Contact",
				text: makeSecurityTxt({
					contact: "Contact: mailto:john@blogthedata.com",
				}),
				problem:
					'contact is ["mailto:john@blogthedata.com"], not ["https://www.jsolly.com/contact/"]',
			},
			{
				name: "wrong Canonical",
				text: makeSecurityTxt({
					canonical:
						"Canonical: https://www.blogthedata.com/.well-known/security.txt",
				}),
				problem:
					'canonical is ["https://www.blogthedata.com/.well-known/security.txt"], not ["https://www.jsolly.com/.well-known/security.txt"]',
			},
			{
				name: "unexpected Encryption field",
				text: makeSecurityTxt({
					extra: ["Encryption: https://www.jsolly.com/pgp-key.txt"],
				}),
				problem:
					"unexpected field encryption: https://www.jsolly.com/pgp-key.txt",
			},
			{
				name: "unparseable line",
				text: makeSecurityTxt({
					extra: ["Contact https://www.jsolly.com/contact/"],
				}),
				problem:
					'line "Contact https://www.jsolly.com/contact/" is not a field',
			},
		];
		for (const { name, text, problem } of invalidCases) {
			assert.deepEqual(
				securityTxtProblems(text, expectedJsolly, { committed }),
				[problem],
				name,
			);
		}
		assert.throws(
			() =>
				securityTxtProblems(makeSecurityTxt(), expectedJsolly, {
					committed: "",
				}),
			/committed "" is not a time/u,
		);
	});

	it.fails("QUARANTINE(bug): security.txt parser accepts RFC 9116 CRLF line endings", () => {
		const crlfText = makeSecurityTxt().replaceAll("\n", "\r\n");
		assert.deepEqual(
			securityTxtProblems(crlfText, expectedJsolly, { committed }),
			[],
		);
	});

	it("verifies shipped robots.txt and both hosts' security.txt files stay valid and share one Expires", () => {
		const legacyRobots = fieldLines(
			readFileSync(join(LEGACY_PUBLIC_DIR, "robots.txt"), "utf8"),
		);
		assert.deepEqual(legacyRobots.unparsed, []);
		assert.deepEqual(fieldValues(legacyRobots.fields, "user-agent"), ["*"]);
		assert.deepEqual(fieldValues(legacyRobots.fields, "allow"), ["/"]);
		assert.deepEqual(fieldValues(legacyRobots.fields, "disallow"), []);

		const headDate = headCommitDate();
		const jsollyText = readFileSync(JSOLLY_SECURITY_TXT, "utf8");
		const legacyText = readFileSync(LEGACY_SECURITY_TXT, "utf8");

		assert.deepEqual(
			securityTxtProblems(jsollyText, expectedJsolly, { committed: headDate }),
			[],
		);
		assert.deepEqual(
			securityTxtProblems(
				legacyText,
				{
					contact: `${JSOLLY_ORIGIN}/contact/`,
					"preferred-languages": "en",
					canonical: [
						"https://www.blogthedata.com/.well-known/security.txt",
						"https://blogthedata.com/.well-known/security.txt",
					],
				},
				{ committed: headDate },
			),
			[],
		);
		assert.deepEqual(
			fieldValues(fieldLines(jsollyText).fields, "expires"),
			fieldValues(fieldLines(legacyText).fields, "expires"),
		);
	});
});

describe("Legacy blogthedata cutover verifier", () => {
	const { map, union, config } = readLegacyTyped();
	const routes = compileRoutes(config);
	const staticTypes: Record<string, string> = {
		".html": "text/html; charset=utf-8",
		".txt": "text/plain; charset=utf-8",
	};
	const feedTypes = Object.fromEntries(
		Object.values(FEEDS).map((feed) => [
			feed.path,
			`${feed.type}; charset=utf-8`,
		]),
	);
	const swHeaders = Object.fromEntries(
		SERVICE_WORKER_HEADERS.map(
			({ key, value }: { key: string; value: string }) => [
				key.toLowerCase(),
				value,
			],
		),
	);
	const legacyFiles = new Map<string, Buffer>(
		[
			"/404.html",
			"/robots.txt",
			"/.well-known/security.txt",
			"/recipe-service-worker.js",
			"/post/15-minute-dump-and-go-instant-pot-recipes/service-worker.js",
		].map((rel) => [rel, readFileSync(join(LEGACY_PUBLIC_DIR, rel))]),
	);
	const jsollySecurityBytes = readFileSync(JSOLLY_SECURITY_TXT);
	const shippedExpires = securityTxtExpires(
		fieldLines(jsollySecurityBytes.toString("utf8")).fields,
	);
	if (!shippedExpires) {
		throw new Error("Expected valid Expires in shipped security.txt");
	}
	const fixedNow = shippedExpires.time - 60 * DAY_MS;

	interface StubResponse {
		status: number;
		location: string | null;
		contentType: string | null;
		cacheControl: string | null;
		mitigated: string | null;
		body?: Buffer | undefined;
	}

	function readHeader(headers: object, name: string): string | null {
		const entry = Object.entries(headers).find(([key]) => key === name);
		return typeof entry?.[1] === "string" ? entry[1] : null;
	}

	function createInMemoryRequest(
		overrides: Record<
			string,
			(url: URL, wantBody: boolean) => StubResponse
		> = {},
	) {
		return (rawUrl: string, { body: wantBody }: { body: boolean }) => {
			const url = new URL(rawUrl);
			if (url.origin === "http://legacy.test") {
				return Promise.resolve<StubResponse>({
					status: 308,
					location: `https://legacy.test${url.pathname}${url.search}`,
					contentType: null,
					cacheControl: null,
					mitigated: null,
				});
			}
			const override = overrides[`${url.origin}${url.pathname}`];
			if (override) {
				return Promise.resolve(override(url, wantBody));
			}
			if (url.origin === "https://dest.test") {
				if (url.pathname === "/.well-known/security.txt") {
					return Promise.resolve<StubResponse>({
						status: 200,
						location: null,
						contentType: "text/plain; charset=utf-8",
						cacheControl: null,
						mitigated: null,
						...(wantBody ? { body: jsollySecurityBytes } : {}),
					});
				}
				return Promise.resolve<StubResponse>({
					status: 200,
					location: null,
					contentType: feedTypes[url.pathname] ?? "text/html; charset=utf-8",
					cacheControl: null,
					mitigated: null,
					...(wantBody ? { body: Buffer.from("ok") } : {}),
				});
			}
			const { redirect, headers } = routePath(routes, url.pathname);
			if (redirect) {
				return Promise.resolve<StubResponse>({
					status: redirect.status,
					location: `${redirect.location}${url.search}`,
					contentType: null,
					cacheControl: readHeader(headers, "Cache-Control"),
					mitigated: null,
				});
			}
			const file = legacyFiles.get(url.pathname);
			if (file) {
				const ext = extname(url.pathname);
				return Promise.resolve<StubResponse>({
					status: 200,
					location: null,
					contentType:
						ext === ".js"
							? (swHeaders["content-type"] ?? null)
							: (staticTypes[ext] ?? "application/octet-stream"),
					cacheControl: readHeader(headers, "Cache-Control"),
					mitigated: null,
					...(wantBody ? { body: file } : {}),
				});
			}
			return Promise.resolve<StubResponse>({
				status: 404,
				location: null,
				contentType: "text/html; charset=utf-8",
				cacheControl: null,
				mitigated: null,
				...(wantBody ? { body: legacyFiles.get("/404.html") } : {}),
			});
		};
	}

	it("parses CLI flags, rejects invalid flag combinations, and builds non-empty full and sample plans", () => {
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

		assert.ok(servedIndexForms(union).length > 0);
		assert.ok(sampleRows(map).length > 0);
		assert.equal(
			modeRun({ mode: "production-sample" }, { map, union }).destinationOrigin,
			JSOLLY_ORIGIN,
		);
	});

	it("passes full and sample cutover plans and surfaces status, header, feed-type, and near-expiry failures deterministically", async () => {
		const request = createInMemoryRequest();
		const full = await verifyCutover({
			plan: fullPlan(map, union),
			targets: [
				{ origin: "https://legacy.test", upgradeOrigin: "http://legacy.test" },
			],
			request,
			destinationOrigin: "https://dest.test",
			destinationRequest: request,
			now: fixedNow,
		});
		assert.deepEqual(
			full.results.filter((entry: { problem: string | null }) => entry.problem),
			[],
		);

		const plan = samplePlan(map);
		const sample = await verifyCutover({
			plan,
			targets: [
				{ origin: "https://legacy.test", upgradeOrigin: "http://legacy.test" },
			],
			request,
			destinationOrigin: "https://dest.test",
			destinationRequest: request,
			now: fixedNow,
		});
		assert.deepEqual(
			sample.results.filter(
				(entry: { problem: string | null }) => entry.problem,
			),
			[],
		);

		const redirectProbe = plan.legacy.find(
			(probe: { group: string; path: string }) =>
				probe.group === GROUP.redirect,
		);
		assert.ok(redirectProbe);
		const soon = new Date(fixedNow + 10 * DAY_MS).toISOString();
		const expiring = jsollySecurityBytes
			.toString("utf8")
			.replace(/^Expires: .*$/mu, `Expires: ${soon}`);
		assert.ok(securityTxtExpires(fieldLines(expiring).fields));

		const brokenRequest = createInMemoryRequest({
			[`https://legacy.test${redirectProbe.path}`]: () => ({
				status: 200,
				location: null,
				contentType: "text/html",
				cacheControl: null,
				mitigated: null,
			}),
			"https://legacy.test/recipe-service-worker.js": (_url, wantBody) => ({
				status: 200,
				location: null,
				contentType: "application/javascript; charset=utf-8",
				cacheControl: "max-age=3600",
				mitigated: null,
				...(wantBody
					? { body: legacyFiles.get("/recipe-service-worker.js") }
					: {}),
			}),
			[`https://dest.test${FEEDS.rss.path}`]: () => ({
				status: 200,
				location: null,
				contentType: "text/xml",
				cacheControl: null,
				mitigated: null,
			}),
			"https://dest.test/.well-known/security.txt": (_url, wantBody) => ({
				status: 200,
				location: null,
				contentType: "text/plain",
				cacheControl: null,
				mitigated: null,
				...(wantBody ? { body: Buffer.from(expiring, "utf8") } : {}),
			}),
		});

		const { results } = await verifyCutover({
			plan,
			targets: [{ origin: "https://legacy.test", upgradeOrigin: null }],
			request: brokenRequest,
			destinationOrigin: "https://dest.test",
			destinationRequest: brokenRequest,
			now: fixedNow,
		});
		const failed: { group: string; url: string; problem: string }[] =
			results.filter((entry: { problem: string | null }) => entry.problem);
		assert.ok(
			failed.some(
				(entry) =>
					entry.group === GROUP.redirect &&
					entry.url.endsWith(redirectProbe.path) &&
					entry.problem.includes("status 200, not 301"),
			),
		);
		assert.ok(
			failed.some(
				(entry) =>
					entry.group === GROUP.served &&
					entry.url.endsWith("/recipe-service-worker.js") &&
					entry.problem.includes("cache-control"),
			),
		);
		assert.ok(
			failed.some(
				(entry) =>
					entry.group === GROUP.destination &&
					entry.url.endsWith(FEEDS.rss.path) &&
					entry.problem.includes("application/rss+xml"),
			),
		);
		assert.ok(
			failed.some(
				(entry) =>
					entry.group === GROUP.securityTxt &&
					entry.problem.includes("within 30 days"),
			),
		);
	});

	it("exercises fetchTransport over loopback HTTP without auto-following redirects and reads bodies on demand", async () => {
		const server = createServer((req, res) => {
			if (req.url === "/redirect") {
				res.writeHead(301, {
					Location: "https://www.jsolly.com/blog/",
					"Cache-Control": "no-store",
				});
				res.end();
				return;
			}
			res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("hello-cutover");
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const origin = `http://127.0.0.1:${address.port}`;
		try {
			const transport = fetchTransport();
			const redirectRes = await transport(`${origin}/redirect`, {
				body: false,
			});
			assert.equal(redirectRes.status, 301);
			assert.equal(redirectRes.location, "https://www.jsolly.com/blog/");
			assert.equal(redirectRes.cacheControl, "no-store");
			assert.equal("body" in redirectRes, false);

			const textRes = await transport(`${origin}/ok`, { body: true });
			assert.equal(textRes.status, 200);
			assert.equal(textRes.contentType, "text/plain; charset=utf-8");
			const textBody = "body" in textRes ? textRes.body : undefined;
			assert.ok(Buffer.isBuffer(textBody));
			assert.equal(textBody.toString("utf8"), "hello-cutover");
		} finally {
			await new Promise<void>((done) => server.close(() => done()));
		}
	});
});

describe("Release identity (/release.json and buildReleaseSha)", () => {
	const invalidBuildSha = /Build requires a full git release SHA/u;

	it("prefers VERCEL_GIT_COMMIT_SHA over GITHUB_SHA, falls back to git HEAD, and rejects malformed SHAs", async () => {
		const fromVercel = await withQuarantinedEnv(
			{ VERCEL_GIT_COMMIT_SHA: "a".repeat(40), GITHUB_SHA: "b".repeat(40) },
			() => getReleaseJson(),
		);
		assert.equal(fromVercel.headers.get("content-type"), "application/json");
		assert.deepEqual(await fromVercel.json(), { sha: "a".repeat(40) });

		const fromGithub = await withQuarantinedEnv(
			{ VERCEL_GIT_COMMIT_SHA: undefined, GITHUB_SHA: "b".repeat(40) },
			() => getReleaseJson(),
		);
		assert.deepEqual(await fromGithub.json(), { sha: "b".repeat(40) });

		const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim();
		const fromGit = await withQuarantinedEnv(
			{ VERCEL_GIT_COMMIT_SHA: undefined, GITHUB_SHA: undefined },
			() => getReleaseJson(),
		);
		assert.deepEqual(await fromGit.json(), { sha: headSha });

		for (const [vercel, github] of [
			["short", "b".repeat(40)],
			[undefined, "short"],
			["A".repeat(40), "b".repeat(40)],
			["a".repeat(41), "b".repeat(40)],
		] as const) {
			// biome-ignore lint/performance/noAwaitInLoops: each env override must be isolated sequentially
			await withQuarantinedEnv(
				{ VERCEL_GIT_COMMIT_SHA: vercel, GITHUB_SHA: github },
				() => {
					assert.throws(() => getReleaseJson(), invalidBuildSha);
				},
			);
		}
	});

	it.fails("QUARANTINE(bug): buildReleaseSha rejects explicit empty VERCEL_GIT_COMMIT_SHA instead of silently falling through", async () => {
		await withQuarantinedEnv(
			{ VERCEL_GIT_COMMIT_SHA: "", GITHUB_SHA: "b".repeat(40) },
			() => {
				assert.throws(() => buildReleaseSha(), invalidBuildSha);
			},
		);
	});
});

describe("Vercel static asset pinning and Tailwind source boundaries", () => {
	it("enforces Vercel skew protection prerequisites and pins stylesheets while preserving scripts, hydration comments, and existing query params", () => {
		assert.equal(deploymentAssetPin({}), undefined);
		assert.throws(
			() => deploymentAssetPin({ VERCEL: "1" }),
			/Skew Protection/u,
		);
		assert.throws(
			() =>
				deploymentAssetPin({
					VERCEL: "1",
					VERCEL_SKEW_PROTECTION_ENABLED: "1",
				}),
			/VERCEL_DEPLOYMENT_ID/u,
		);
		assert.equal(
			deploymentAssetPin({
				VERCEL: "1",
				VERCEL_SKEW_PROTECTION_ENABLED: "1",
				VERCEL_DEPLOYMENT_ID: "dpl_fixture_A",
			}),
			"dpl_fixture_A",
		);

		const script =
			'<script>const text = "<link rel=stylesheet href=/_astro/not-real.css>";</script>';
		const html = `<!doctype html><html><head>${script}<link rel="stylesheet" href="/_astro/main.css"><link rel="stylesheet" href="/_astro/theme.css?v=1"></head><body><!--[--><noscript><link rel="STYLESHEET" href='/_astro/fallback.css'></noscript><!--]--><link rel="stylesheet" href="https://other.invalid/remote.css"><a href="/_astro/main.css">Download</a></body></html>`;
		assert.equal(pinStylesheets(html), html);

		const pinned = pinStylesheets(html, "dpl_fixture_A");
		// nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag -- Assertion checks preservation of a fixed script fixture in generated HTML.
		assert.ok(pinned.includes(script));
		assert.ok(pinned.includes('href="/_astro/main.css?dpl=dpl_fixture_A"'));
		assert.ok(
			pinned.includes('href="/_astro/theme.css?v=1&amp;dpl=dpl_fixture_A"'),
		);
		assert.ok(pinned.includes('href="/_astro/fallback.css?dpl=dpl_fixture_A"'));
		assert.ok(pinned.includes('href="https://other.invalid/remote.css"'));
		assert.ok(pinned.includes('<a href="/_astro/main.css">Download</a>'));
		assert.ok(pinned.includes("<!--[-->"));
		assert.ok(pinned.includes("<!--]-->"));
		assert.equal(pinStylesheets(pinned, "dpl_fixture_A"), pinned);
	});

	it("scans only the four UI source roots in main.css with source(none), excluding prose/recipe modules and including all shared UI parts", async () => {
		const sourceRoots = [
			"src/components/",
			"src/layouts/",
			"src/pages/",
			"src/lib/",
		];
		const excluded = [
			"src/lib/blog/",
			"src/components/recipes/",
			"src/pages/recipes/",
		];
		const uiDir = "src/lib/components/ui/";

		const compiler = await compile(
			await readFile(resolve(ROOT, "src/styles/main.css"), "utf8"),
			{
				base: resolve(ROOT, "src/styles"),
				onDependency: () => undefined,
			},
		);
		const scanner = new Scanner({ sources: compiler.sources });
		scanner.scan();
		const files = scanner.files.map((file) => relative(ROOT, file));

		assert.equal(compiler.root, "none");
		assert.deepEqual(
			files.filter(
				(file) => !sourceRoots.some((root) => file.startsWith(root)),
			),
			[],
		);
		assert.deepEqual(
			files.filter((file) => excluded.some((path) => file.startsWith(path))),
			[],
		);
		const uiFiles = await globby(`${uiDir}**/*.svelte`, { cwd: ROOT });
		assert.deepEqual(
			files
				.filter((file) => file.startsWith(uiDir))
				.toSorted((left, right) => left.localeCompare(right)),
			uiFiles.toSorted((left, right) => left.localeCompare(right)),
		);
		assert.deepEqual(
			sourceRoots.filter(
				(root) => !files.some((file) => file.startsWith(root)),
			),
			[],
		);
	});
});
