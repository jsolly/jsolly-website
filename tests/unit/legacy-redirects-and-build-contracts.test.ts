import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { sourceToRegex } from "@vercel/routing-utils";
import { globby } from "globby";
import { describe, it, type TestContext } from "vitest";
import {
	parseUrlMap,
	parseUrlUnion,
	main as redirects,
	type UrlRow,
	vercelConfig,
} from "../../build/blogthedata-redirects.ts";
import {
	fieldLines,
	fieldValues,
	securityTxtProblems,
} from "../../build/site-files.ts";
import {
	type CutoverRequest,
	type CutoverResponse,
	cutoverFetch,
	type FailureCode,
	OversizedBody,
	RequestFailure,
} from "../../monitoring/cutover/transport.ts";
import { main as verifyCutover } from "../../monitoring/verify-blogthedata-cutover.ts";
import { messagesAt, recordingLog } from "../support/fake-ports.ts";
import { git } from "../support/git.ts";
import { legacyVercelRoutes, routePath } from "../support/vercel-routes.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LEGACY = "legacy/blogthedata";
const LEGACY_PUBLIC = `${LEGACY}/public`;
const URL_MAP = `${LEGACY}/url-map.json`;
const VERCEL_JSON = `${LEGACY}/vercel.json`;
const JSOLLY = "https://www.jsolly.com";
const JSOLLY_SECURITY_TXT = "public/.well-known/security.txt";
const LEGACY_SECURITY_TXT = `${LEGACY_PUBLIC}/.well-known/security.txt`;
const RSS_PATH = "/blog/rss.xml";
const ATOM_PATH = "/blog/atom.xml";
const FEED_TYPES = new Map([
	[RSS_PATH, "application/rss+xml"],
	[ATOM_PATH, "application/atom+xml"],
]);
// meta.header_policy: every path gets these, and kill-switch workers also
// get no-cache JavaScript headers.
const SECURITY_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Content-Security-Policy":
		"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const WORKER_TYPE = "application/javascript; charset=utf-8";
const WORKER_CACHE = "no-cache";
const DAY_MS = 86_400_000;

const VERCEL_REDIRECT_LIMIT = 2048;
const SERVICE_WORKERS = [
	"/recipe-service-worker.js",
	"/post/15-minute-dump-and-go-instant-pot-recipes/service-worker.js",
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

const repoText = (path: string): string =>
	readFileSync(join(ROOT, path), "utf8");
const repoBytes = (path: string): Uint8Array => readFileSync(join(ROOT, path));
const lexSorted = (values: readonly string[]): string[] =>
	values.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));

const map = parseUrlMap(repoText(URL_MAP));
const union = parseUrlUnion(repoText(`${LEGACY}/url-union.json`));
const routes = legacyVercelRoutes();
const rowsById = new Map(map.rows.map((row) => [row.id, row]));
const redirectRows = map.rows.flatMap((row) =>
	row.action === "redirect-301" ? [row] : [],
);

// meta.slash_policy: an exact redirect row whose source ends in "/" answers
// its slash, slashless, /index.html and /index.html/ forms.
function redirectForms(source: string): string[] {
	if (!source.endsWith("/") || source === "/") return [source];
	const base = source.slice(0, -1);
	return [source, base, `${base}/index.html`, `${base}/index.html/`];
}

// meta.case_policy: matching is case-sensitive, so the lowercase form of a
// mixed-case redirect source that no row owns stays 404.
function lowercaseNegatives(): string[] {
	const sources = new Set(map.rows.map((row) => row.source));
	return redirectRows
		.map((row) => row.source.toLowerCase())
		.filter((source) => !sources.has(source));
}

function trackedLegacyPublicFiles(): string[] {
	return git(["ls-files", "-z", "--", LEGACY_PUBLIC], { cwd: ROOT })
		.split("\0")
		.filter((path) => path !== "")
		.map((path) => path.slice(LEGACY_PUBLIC.length));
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
	const config = vercelConfig(map);
	const patternRegex = new Map(
		map.rows.flatMap((row) =>
			row.match === "pattern"
				? [
						[
							row.id,
							// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Unit fixture compiles reviewed static redirect patterns, not user input.
							new RegExp(sourceToRegex(row.source).src, "u"),
						] as const,
					]
				: [],
		),
	);

	// Whether `path` is one this row answers: a pattern row's pattern, a
	// redirect row's forms, or an exact row's source and, for a page, its
	// slashless form.
	function rowMatches(row: UrlRow, path: string): boolean {
		if (row.match === "pattern") {
			return patternRegex.get(row.id)?.test(path) ?? false;
		}
		if (row.action === "redirect-301") {
			return redirectForms(row.source).includes(path);
		}
		return path === row.source || `${path}/` === row.source;
	}

	function redirected(paths: readonly string[]): string[] {
		return paths.filter((path) => routePath(routes, path).redirectHits > 0);
	}

	// The committed map with its first page redirect row edited, as url-map.json text.
	function editedMapText(
		edit: (row: Readonly<Record<string, unknown>>) => Record<string, unknown>,
		extraRows: (row: Readonly<Record<string, unknown>>) => unknown[] = () => [],
	): string {
		const target = redirectRows.find(
			(row) => row.source.endsWith("/") && row.source !== "/",
		);
		if (target === undefined) {
			throw new Error("url-map.json has no page redirect row");
		}
		return JSON.stringify({
			...map,
			rows: [
				...map.rows.map((row) => (row === target ? edit(row) : row)),
				...extraRows(target),
			],
		});
	}

	function memoryDeps(files: ReadonlyMap<string, string>) {
		const written = new Map<string, string>();
		const { log, lines } = recordingLog();
		return {
			written,
			get out() {
				return messagesAt(lines, "info");
			},
			get err() {
				return messagesAt(lines, "error");
			},
			deps: {
				readText: (file: string) => {
					const text = written.get(file) ?? files.get(file);
					if (text === undefined) throw new Error(`no file ${file}`);
					return text;
				},
				writeText: (file: string, text: string) => {
					written.set(file, text);
				},
				log,
			},
		};
	}

	it("compiles within Vercel's redirect limit and routes every form of every old URL to one 301 on jsolly.com", () => {
		assert.ok(redirectRows.length > 0);
		assert.ok(config.redirects.length <= VERCEL_REDIRECT_LIMIT);
		assert.equal(config.redirects.length, redirectRows.length);
		assert.equal(
			routes.length,
			config.redirects.length + config.headers.length,
		);
		assert.equal("trailingSlash" in config, false);
		assert.equal(config.outputDirectory, "public");
		assert.equal(config.framework, null);
		for (const redirect of config.redirects) {
			assert.deepEqual(lexSorted(Object.keys(redirect)), [
				"destination",
				"source",
				"statusCode",
			]);
			assert.equal(redirect.statusCode, 301);
		}

		const failures: string[] = [];
		let forms = 0;
		for (const row of redirectRows) {
			for (const path of redirectForms(row.source)) {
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
			if (element.kind === "host-rule") continue;
			const row = rowsById.get(element.row_id);
			if (row?.action !== "redirect-301") continue;
			const { redirect } = routePath(routes, element.probe);
			if (redirect?.location !== row.destination) {
				failures.push(`known path ${element.probe}: got ${redirect?.location}`);
			}
		}
		assert.deepEqual(failures, []);
		assert.ok(forms > redirectRows.length);
		assert.ok(
			redirectRows.every((row) => row.destination.startsWith(`${JSOLLY}/`)),
		);
	});

	it("serves exactly the tracked public files with hardening and worker no-cache headers, and returns 404 for retired, near-miss, and lowercased slugs", () => {
		const served = map.rows.filter((row) => row.action === "serve-200");
		assert.deepEqual(redirected(served.map((row) => row.source)), []);
		for (const row of served) {
			assert.equal(row.destination, `${LEGACY_PUBLIC}${row.source}`);
			assert.ok(existsSync(join(ROOT, LEGACY_PUBLIC, row.source)), row.source);
		}
		assert.deepEqual(
			lexSorted(trackedLegacyPublicFiles()),
			lexSorted(served.map((row) => row.source)),
		);

		const workers = map.rows.filter((row) => row.class === "service-worker");
		assert.deepEqual(
			lexSorted(workers.map((row) => row.source)),
			lexSorted(SERVICE_WORKERS),
		);
		for (const row of workers) {
			const { headers } = routePath(routes, row.source);
			assert.equal(headers["Content-Type"], WORKER_TYPE, row.source);
			assert.equal(headers["Cache-Control"], WORKER_CACHE, row.source);
		}
		for (const row of served) {
			const { headers } = routePath(routes, row.source);
			for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
				assert.equal(headers[name], value, `${row.source} ${name}`);
			}
		}

		const stays404 = map.rows.flatMap((row) => {
			if (row.action !== "stays-404") return [];
			if (row.match === "pattern") return row.samples;
			return row.source.endsWith("/") && row.source !== "/"
				? [row.source, row.source.slice(0, -1)]
				: [row.source];
		});
		assert.deepEqual(redirected([...stays404, ...NEAR_MISSES]), []);

		const knownUnredirected = union.elements.flatMap((element) =>
			element.kind !== "host-rule" &&
			rowsById.get(element.row_id)?.action !== "redirect-301"
				? [element.probe]
				: [],
		);
		assert.ok(knownUnredirected.length > 0);
		assert.deepEqual(redirected(knownUnredirected), []);

		const lowercase = lowercaseNegatives();
		assert.ok(lowercase.length > 0);
		assert.deepEqual(redirected(lowercase), []);
	});

	it("maps every known old URL to exactly one row and pins the dropped ledger", () => {
		const hostRules = union.elements.filter(
			(element) => element.kind === "host-rule",
		);
		assert.equal(hostRules.length, 1);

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

		const dropped = union.elements.flatMap((element) =>
			element.kind !== "host-rule" &&
			element.served_today &&
			rowsById.get(element.row_id)?.action === "stays-404"
				? [element]
				: [],
		);
		const astro = dropped.filter((element) => element.row_id === ASTRO_ROW);
		assert.equal(astro.length, ASTRO_DROPPED);
		assert.ok(astro.every((element) => element.path.startsWith("/_astro/")));
		assert.deepEqual(
			lexSorted(
				dropped
					.filter((element) => element.row_id !== ASTRO_ROW)
					.map((element) => element.path),
			),
			OTHER_DROPPED,
		);
	});

	it("keeps the committed vercel.json byte for byte what redirects:write generates, and redirects:check names any drift", () => {
		const committed = new Map([
			[URL_MAP, repoText(URL_MAP)],
			[VERCEL_JSON, repoText(VERCEL_JSON)],
		]);

		const check = memoryDeps(committed);
		assert.equal(redirects(["--check"], check.deps), 0);
		assert.deepEqual(check.err, []);
		assert.deepEqual(check.out, [`✓ ${VERCEL_JSON} matches ${URL_MAP}.`]);

		const write = memoryDeps(new Map([...committed, [VERCEL_JSON, "stale"]]));
		assert.equal(redirects(["--write"], write.deps), 0);
		assert.equal(write.written.get(VERCEL_JSON), repoText(VERCEL_JSON));
		assert.deepEqual(write.out, [
			`✓ wrote ${VERCEL_JSON} (${redirectRows.length} redirects).`,
		]);
		assert.equal(redirects(["--check"], write.deps), 0);

		const moved = memoryDeps(
			new Map([
				...committed,
				[
					URL_MAP,
					editedMapText((row) => ({
						...row,
						destination: `${JSOLLY}/blog/elsewhere/`,
					})),
				],
			]),
		);
		assert.equal(redirects(["--check"], moved.deps), 1);
		assert.deepEqual(moved.err, [
			`✗ ${VERCEL_JSON} differs from what url-map.json generates in: redirects. Run \`npm run redirects:write\` and commit the result.`,
		]);

		const reformatted = memoryDeps(
			new Map([
				...committed,
				[
					VERCEL_JSON,
					`${JSON.stringify(JSON.parse(repoText(VERCEL_JSON)), null, 2)}\n`,
				],
			]),
		);
		assert.equal(redirects(["--check"], reformatted.deps), 1);
		assert.match(
			reformatted.err.join("\n"),
			/differs from what url-map\.json generates only in formatting/u,
		);

		for (const argv of [[], ["--fix"], ["--check", "--write"]]) {
			const usage = memoryDeps(committed);
			assert.equal(redirects(argv, usage.deps), 2, argv.join(" "));
			assert.deepEqual(usage.err, [
				"usage: node build/blogthedata-redirects.ts --write|--check",
			]);
			assert.equal(usage.written.size, 0);
		}
	});

	it("refuses a url-map.json that breaks its contract, naming each broken row", () => {
		const brokenEdits: {
			name: string;
			text: string;
			error: RegExp;
		}[] = [
			{
				name: "not JSON",
				text: "{",
				error: /legacy\/blogthedata\/url-map\.json is not JSON/u,
			},
			{
				name: "unknown action",
				text: editedMapText((row) => ({ ...row, action: "redirect-308" })),
				error: /unknown action "redirect-308"\n {2}→ at rows\[\d+\]\.action/u,
			},
			{
				name: "duplicate source",
				text: editedMapText(
					(row) => row,
					(row) => [{ ...row, id: "PST-999" }],
				),
				error: /two rows answer \/[^\n]+\n {2}→ at rows\[\d+\]\.source/u,
			},
			{
				name: "duplicate id",
				text: editedMapText(
					(row) => row,
					(row) => [{ ...row, source: "/post/a-new-old-path/" }],
				),
				error: /two rows are [A-Z]{3}-\d{3}/u,
			},
			{
				name: "`:slug` in an exact source",
				text: editedMapText((row) => ({ ...row, source: "/post/:slug/" })),
				error: /exact source \/post\/:slug\/ has pattern syntax/u,
			},
			{
				name: "off-origin destination",
				text: editedMapText((row) => ({
					...row,
					destination: "https://www.jsolly.com.evil.example/x",
				})),
				error:
					/redirects to https:\/\/www\.jsolly\.com\.evil\.example\/x, outside https:\/\/www\.jsolly\.com/u,
			},
			{
				name: "`$1` destination",
				text: editedMapText((row) => ({
					...row,
					destination: `${JSOLLY}/blog/$1/`,
				})),
				error: /has a parameter Vercel would interpolate/u,
			},
			{
				name: "`has` host condition",
				text: editedMapText((row) => ({
					...row,
					has: [{ type: "host", value: "blogthedata.com" }],
				})),
				error:
					/carries a host condition; every row is host-agnostic\n {2}→ at rows\[\d+\]\.has/u,
			},
			{
				name: "pattern row without samples",
				text: editedMapText((row) => ({
					...row,
					action: "stays-404",
					match: "pattern",
					source: "/post/:slug/",
					destination: null,
				})),
				error:
					/expected array, received undefined\n {2}→ at rows\[\d+\]\.samples/u,
			},
			{
				name: "pattern row with no samples",
				text: editedMapText((row) => ({
					...row,
					action: "stays-404",
					match: "pattern",
					source: "/post/:slug/",
					destination: null,
					samples: [],
				})),
				error: /a pattern row needs samples, its only probes/u,
			},
			{
				name: "pattern redirect",
				text: editedMapText((row) => ({
					...row,
					match: "pattern",
					source: "/post/:slug/",
				})),
				error: /is a pattern redirect; redirects must be exact/u,
			},
			{
				name: "a served path that leaves public/",
				text: editedMapText((row) => ({
					...row,
					action: "serve-200",
					source: "/../../package.json",
					destination: `${LEGACY_PUBLIC}/../../package.json`,
				})),
				error:
					/serves \/\.\.\/\.\.\/package\.json, which leaves legacy\/blogthedata\/public\n {2}→ at rows\[\d+\]\.source/u,
			},
			{
				name: "a field the contract does not know",
				text: editedMapText((row) => ({ ...row, destinaton: "typo" })),
				error: /Unrecognized key: "destinaton"/u,
			},
		];
		for (const { name, text, error } of brokenEdits) {
			assert.throws(() => parseUrlMap(text), error, name);
			const cli = memoryDeps(
				new Map([
					[URL_MAP, text],
					[VERCEL_JSON, repoText(VERCEL_JSON)],
				]),
			);
			assert.equal(redirects(["--check"], cli.deps), 1, name);
			assert.match(cli.err.join("\n"), error, name);
		}
	});

	it("lets a file it cannot read throw rather than report it as a broken contract", () => {
		const missing = memoryDeps(new Map());
		assert.throws(() => redirects(["--check"], missing.deps), {
			message: `no file ${URL_MAP}`,
		});
		assert.deepEqual(missing.err, []);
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
		const inRepo = (...args: string[]) => git(args, { cwd: dir, env });
		const skipCheck = (previous: string) =>
			spawnSync("sh", ["-c", config.ignoreCommand], {
				cwd: join(dir, "legacy"),
				encoding: "utf8",
				env: { ...env, VERCEL_GIT_PREVIOUS_SHA: previous },
			}).status;

		try {
			mkdirSync(dir);
			inRepo("init", "-q");
			writeFileSync(join(dir, "site.txt"), "site");
			mkdirSync(join(dir, "legacy"));
			cpSync(join(ROOT, VERCEL_JSON), join(dir, "legacy", "vercel.json"));
			inRepo("add", ".");
			inRepo("commit", "-qm", "deployed");
			const deployed = inRepo("rev-parse", "HEAD");
			writeFileSync(join(dir, "site.txt"), "site edit");
			inRepo("commit", "-qam", "website only");
			assert.equal(skipCheck(deployed), 0, "unchanged legacy folder skips");
			assert.equal(skipCheck("1".repeat(40)), 1, "missing history builds");
			assert.equal(skipCheck(""), 1, "no previous deployment builds");
			writeFileSync(join(dir, "legacy", "note.txt"), "legacy edit");
			inRepo("add", ".");
			inRepo("commit", "-qm", "legacy edit");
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
		for (const name of ["Contact", "expires"]) {
			assert.throws(
				() =>
					securityTxtProblems(
						makeSecurityTxt(),
						{ ...expectedJsolly, [name]: "x" },
						{ committed },
					),
				/is not a lowercase field name other than expires/u,
				name,
			);
		}
	});

	it("security.txt parser accepts RFC 9116 CRLF line endings", () => {
		const crlfText = makeSecurityTxt().replaceAll("\n", "\r\n");
		assert.deepEqual(
			securityTxtProblems(crlfText, expectedJsolly, { committed }),
			[],
		);
	});

	it("reads CRLF and LF site files alike, and keeps a stray carriage return inside a line unparsed", () => {
		const robots =
			"# robots\nUser-agent: *\nAllow: /\nSitemap: https://www.jsolly.com/sitemap-index.xml\n";
		assert.deepEqual(
			fieldLines(robots.replaceAll("\n", "\r\n")),
			fieldLines(robots),
		);
		assert.deepEqual(fieldLines(robots).fields, [
			["user-agent", "*"],
			["allow", "/"],
			["sitemap", "https://www.jsolly.com/sitemap-index.xml"],
		]);
		assert.deepEqual(fieldLines("Allow: /\rDisallow: /x\n").unparsed, [
			"Allow: /\rDisallow: /x",
		]);
	});

	it("verifies shipped robots.txt and both hosts' security.txt files stay valid and share one Expires", () => {
		const legacyRobots = fieldLines(repoText(`${LEGACY_PUBLIC}/robots.txt`));
		assert.deepEqual(legacyRobots.unparsed, []);
		assert.deepEqual(fieldValues(legacyRobots.fields, "user-agent"), ["*"]);
		assert.deepEqual(fieldValues(legacyRobots.fields, "allow"), ["/"]);
		assert.deepEqual(fieldValues(legacyRobots.fields, "disallow"), []);

		// HEAD's commit date; in the pre-commit hook HEAD is the parent of the
		// commit being made.
		const headDate = git(["log", "-1", "--format=%cI"], { cwd: ROOT });
		const jsollyText = repoText(JSOLLY_SECURITY_TXT);
		const legacyText = repoText(LEGACY_SECURITY_TXT);

		assert.deepEqual(
			securityTxtProblems(jsollyText, expectedJsolly, { committed: headDate }),
			[],
		);
		assert.deepEqual(
			securityTxtProblems(
				legacyText,
				{
					contact: `${JSOLLY}/contact/`,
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
	const { hosts } = map.meta;
	const legacyFiles = new Map(
		trackedLegacyPublicFiles().map((path) => [
			path,
			repoBytes(`${LEGACY_PUBLIC}${path}`),
		]),
	);
	const STATIC_TYPES = new Map([
		[".html", "text/html; charset=utf-8"],
		[".txt", "text/plain; charset=utf-8"],
	]);
	const { time: shippedExpires } =
		/^Expires: (?<time>.+)$/mu.exec(repoText(JSOLLY_SECURITY_TXT))?.groups ??
		{};
	const expiresAt = Date.parse(shippedExpires ?? "");
	if (Number.isNaN(expiresAt)) {
		throw new Error(`${JSOLLY_SECURITY_TXT} has no Expires time`);
	}
	const twoMonthsBefore = expiresAt - 60 * DAY_MS;
	const tenDaysBefore = expiresAt - 10 * DAY_MS;
	const usage = /usage: node monitoring\/verify-blogthedata-cutover\.ts/u;

	/** One answer a stand-in host gives, before the request decides whether its body is read. */
	interface Served {
		readonly status: number;
		readonly location?: string;
		readonly contentType?: string;
		readonly cacheControl?: string;
		readonly mitigated?: string;
		readonly body?: Uint8Array;
	}

	// The legacy project as Vercel serves it: the committed vercel.json's
	// redirects and headers, then its public files, then public/404.html.
	function legacyHost(url: URL): Served {
		const { redirect, headers } = routePath(routes, url.pathname);
		if (redirect !== null) {
			return {
				status: redirect.status,
				location: `${redirect.location}${url.search}`,
			};
		}
		const file = legacyFiles.get(url.pathname);
		if (file === undefined) {
			return {
				status: 404,
				contentType: "text/html; charset=utf-8",
				body: repoBytes(`${LEGACY_PUBLIC}/404.html`),
			};
		}
		const fields = new Headers(headers);
		const cacheControl = fields.get("cache-control");
		return {
			status: 200,
			contentType:
				fields.get("content-type") ??
				STATIC_TYPES.get(extname(url.pathname)) ??
				"",
			...(cacheControl === null ? {} : { cacheControl }),
			body: file,
		};
	}

	// jsolly.com: every destination is a page, the feeds carry their types,
	// and security.txt is the shipped file.
	function jsollyHost(url: URL): Served {
		if (url.pathname === "/.well-known/security.txt") {
			return {
				status: 200,
				contentType: "text/plain; charset=utf-8",
				body: repoBytes(JSOLLY_SECURITY_TXT),
			};
		}
		const feedType = FEED_TYPES.get(url.pathname);
		return {
			status: 200,
			contentType: `${feedType ?? "text/html"}; charset=utf-8`,
			body: new TextEncoder().encode("ok"),
		};
	}

	const answer = (served: Served, readBody: boolean): CutoverResponse => ({
		status: served.status,
		location: served.location ?? null,
		contentType: served.contentType ?? null,
		cacheControl: served.cacheControl ?? null,
		mitigated: served.mitigated ?? null,
		body: readBody ? (served.body ?? new Uint8Array()) : null,
	});

	// The legacy hosts over https and http, and jsolly.com, in memory, and
	// every URL asked of them in order. `overrides` replace the answer for one
	// URL (origin and path). `dropped` lists, for one full URL, the codes its
	// next requests get no response with, in order; the deployment drains its
	// own copy of each list. Each full URL in `oversized` answers with a body
	// over OVERSIZED_LIMIT bytes.
	const OVERSIZED_LIMIT = 4096;

	function deployment({
		overrides = new Map(),
		dropped = new Map(),
		oversized = new Set(),
	}: {
		readonly overrides?: ReadonlyMap<string, Served>;
		readonly dropped?: ReadonlyMap<string, readonly FailureCode[]>;
		readonly oversized?: ReadonlySet<string>;
	} = {}): { readonly request: CutoverRequest; readonly requested: string[] } {
		const requested: string[] = [];
		const pending = new Map(
			[...dropped].map(([url, codes]) => [url, [...codes]]),
		);
		const request: CutoverRequest = (raw, { readBody }) => {
			requested.push(raw);
			const code = pending.get(raw)?.shift();
			if (code !== undefined) {
				return Promise.reject(new RequestFailure(raw, { code }));
			}
			if (oversized.has(raw)) {
				return Promise.reject(new OversizedBody(raw, OVERSIZED_LIMIT));
			}
			const url = new URL(raw);
			const served =
				overrides.get(`${url.origin}${url.pathname}`) ??
				(url.protocol === "http:" && hosts.includes(url.hostname)
					? {
							status: 308,
							location: `https://${url.host}${url.pathname}${url.search}`,
						}
					: url.origin === JSOLLY
						? jsollyHost(url)
						: legacyHost(url));
			return Promise.resolve(answer(served, readBody));
		};
		return { request, requested };
	}

	// Every host down behind a 503: every check fails, so the report's failure
	// lines name every URL the verifier checked.
	const outage: CutoverRequest = (_url, { readBody }) =>
		Promise.resolve(answer({ status: 503 }, readBody));

	// For runs that must end before the network: any request is a bug, and
	// main lets a bug reject.
	const unreachable: CutoverRequest = (url) =>
		Promise.reject(new Error(`no request expected, got ${url}`));

	const FAILURE_LINE = /^✗ (?<group>[^:]+) (?<url>[a-z]+:\/\/\S+): /u;

	async function verify(
		argv: readonly string[],
		{
			request,
			now = twoMonthsBefore,
			files = repoBytes,
		}: {
			readonly request: CutoverRequest;
			readonly now?: number;
			readonly files?: (path: string) => Uint8Array;
		},
	) {
		const { log, lines } = recordingLog();
		const code = await verifyCutover(argv, {
			request,
			clock: { now: () => now },
			readFile: files,
			log,
		});
		const out = messagesAt(lines, "info");
		const err = messagesAt(lines, "error");
		const failures = lexSorted(out.filter((line) => FAILURE_LINE.test(line)));
		const tallies = out.filter((line) => !FAILURE_LINE.test(line));
		return {
			code,
			out,
			err,
			failures,
			// The report lists failures in probe order, which follows
			// url-map.json's row order rather than anything a test states, so
			// `report` is `out` with its failure lines sorted.
			report: [...tallies.slice(0, 1), ...failures, ...tallies.slice(1)],
		};
	}

	// A URL as the report names it, with its path decoded.
	const decoded = (raw: string): string => {
		const url = new URL(raw);
		return `${url.origin}${decodeURIComponent(url.pathname)}${url.search}`;
	};

	// The URLs, decoded, that the report's failure lines name, by group.
	function failedChecks(
		out: readonly string[],
	): ReadonlyMap<string, ReadonlySet<string>> {
		const checks = new Map<string, Set<string>>();
		for (const line of out) {
			const { group, url } = FAILURE_LINE.exec(line)?.groups ?? {};
			if (group === undefined || url === undefined) continue;
			const urls = checks.get(group) ?? new Set();
			checks.set(group, urls.add(decoded(url)));
		}
		return checks;
	}

	const allUrls = (
		checks: ReadonlyMap<string, ReadonlySet<string>>,
	): string[] => [...checks.values()].flatMap((urls) => [...urls]);

	// meta.slash_policy: a redirect page row answers its four forms, a retired
	// page stays 404 with and without its slash, a pattern row is probed
	// through its samples, and a file row matches exactly.
	function rowPaths(row: UrlRow): readonly string[] {
		if (row.match === "pattern") return row.samples;
		if (row.action === "redirect-301") return redirectForms(row.source);
		const page = row.source.endsWith("/") && row.source !== "/";
		return row.action === "stays-404" && page
			? [row.source, row.source.slice(0, -1)]
			: [row.source];
	}

	const ROW_GROUP = {
		"redirect-301": "301 redirect",
		"serve-200": "served 200",
		"stays-404": "stays 404",
	} as const;

	// Every check a --base-url run makes on `origin`, by group, from the
	// committed data: each row's paths, the /index.html forms url-union.json
	// records as served, the lowercase negatives (meta.case_policy), a recipe
	// query, a search query and a tracking query on a post that must each
	// survive their redirect, and every redirect destination on jsolly.com.
	// No URL belongs to two groups.
	function knownChecks(
		origin: string,
	): ReadonlyMap<string, ReadonlySet<string>> {
		const post = redirectRows.find((row) => row.class === "post");
		if (post === undefined)
			throw new Error("url-map.json has no post redirect");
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
				throw new Error(`url-union.json names unknown row ${element.row_id}`);
			}
			return [[ROW_GROUP[row.action], element.probe] as const];
		});
		const entries: (readonly [string, string])[] = [
			...map.rows.flatMap((row) =>
				rowPaths(row).map((path) => [ROW_GROUP[row.action], path] as const),
			),
			...indexForms,
			...lowercaseNegatives().map((path) => ["lowercase 404", path] as const),
			...[
				// biome-ignore lint/security/noSecrets: recipe query probe, not credential material.
				"/recipes/meals/?servings=6&starch=a:b",
				"/search/?searched=django",
				`${post.source}?utm_source=x`,
			].map((path) => ["query kept", path] as const),
		].map(([group, path]) => [group, decoded(`${origin}${path}`)] as const);
		for (const row of redirectRows) {
			entries.push(["destination 200", decoded(row.destination)]);
		}
		const checks = new Map<string, Set<string>>();
		const groupOf = new Map<string, string>();
		for (const [group, url] of entries) {
			const other = groupOf.get(url);
			if (other !== undefined && other !== group) {
				throw new Error(`${url} is both ${other} and ${group}`);
			}
			groupOf.set(url, group);
			checks.set(group, (checks.get(group) ?? new Set()).add(url));
		}
		return checks;
	}

	// The report's groups, in the order it tallies them.
	const REPORT_GROUPS = [
		"301 redirect",
		"http upgrade",
		"query kept",
		"served 200",
		"stays 404",
		"lowercase 404",
		"destination 200",
		"security.txt",
	];

	// The whole report of a run whose checks are `checks` and whose failures
	// are `failed` (group, URL, problem), failure lines sorted.
	function expectedReport(
		summary: string,
		checks: ReadonlyMap<string, ReadonlySet<string>>,
		failed: readonly (readonly [string, string, string])[] = [],
	): string[] {
		const lines = [
			`Checking ${summary}.`,
			...lexSorted(
				failed.map(([group, url, problem]) => `✗ ${group} ${url}: ${problem}`),
			),
		];
		let total = 0;
		for (const group of REPORT_GROUPS) {
			const count = checks.get(group)?.size;
			if (count === undefined) continue;
			const failing = failed.filter(([inGroup]) => inGroup === group).length;
			lines.push(
				`${failing > 0 ? "✗" : "✓"} ${group}: ${count - failing} of ${count} passed`,
			);
			total += count;
		}
		lines.push(
			failed.length > 0
				? `✗ ${failed.length} of ${total} checks failed.`
				: `✓ all ${total} checks passed.`,
		);
		return lines;
	}

	const baseUrlSummary = (origin: string): string =>
		`url-map.json on ${origin}; destinations on ${JSOLLY}`;

	it.each([
		{ argv: [] },
		{ argv: ["--sample"] },
		{ argv: ["--production", "--base-url", "https://stub.invalid"] },
		{ argv: ["--base-url", "https://stub.invalid", "--sample"] },
		{ argv: ["--base-url", "http://blogthedata.example"] },
		{ argv: ["--base-url", "https://stub.invalid/path"] },
		{ argv: ["--base-url", "https://user@stub.invalid"] },
		{ argv: ["--base-url", "not a url"] },
		{ argv: ["--production", "extra"] },
		{ argv: ["--nope"] },
	])(
		"refuses the command line $argv with the usage and exit 2, before any request",
		async ({ argv }) => {
			const { code, out, err } = await verify(argv, { request: unreachable });
			assert.equal(code, 2);
			assert.match(err.join("\n"), usage);
			assert.deepEqual(out, []);
		},
	);

	it("passes a base-url deployment that serves the committed config, asking each known check once", async () => {
		const { request, requested } = deployment({
			// Vercel's firewall may deny the WordPress login probe outright.
			overrides: new Map([
				[
					"https://legacy.test/wp-login.php",
					{ status: 403, mitigated: "deny" },
				],
			]),
		});
		const { code, out, err } = await verify(
			["--base-url", "https://legacy.test"],
			{ request },
		);
		const known = knownChecks("https://legacy.test");
		assert.deepEqual(err, []);
		assert.deepEqual(
			out,
			expectedReport(baseUrlSummary("https://legacy.test"), known),
		);
		assert.deepEqual(
			lexSorted(requested.map(decoded)),
			lexSorted(allUrls(known)),
		);
		assert.equal(code, 0);
	});

	it("checks every known path, form, lowercase variant, kept query and destination of a base-url deployment", async () => {
		const { code, out } = await verify(["--base-url", "https://legacy.test"], {
			request: outage,
		});
		const known = knownChecks("https://legacy.test");
		assert.equal(code, 1);
		assert.deepEqual(failedChecks(out), known);
		const total = allUrls(known).length;
		assert.equal(out.length, 1 + total + known.size + 1);
		assert.deepEqual(out.slice(-known.size - 1), [
			...REPORT_GROUPS.flatMap((group) => {
				const count = known.get(group)?.size;
				return count === undefined ? [] : [`✗ ${group}: 0 of ${count} passed`];
			}),
			`✗ ${total} of ${total} checks failed.`,
		]);
	});

	it("accepts a loopback http deployment for --base-url", async () => {
		const { code, out } = await verify(
			["--base-url", "http://127.0.0.1:4321"],
			{ request: deployment().request },
		);
		assert.deepEqual(
			out,
			expectedReport(
				baseUrlSummary("http://127.0.0.1:4321"),
				knownChecks("http://127.0.0.1:4321"),
			),
		);
		assert.equal(code, 0);
	});

	// Runs the verifier's own command line in a fresh Node process with `env`,
	// resolving with its exit status and its output lines once it exits.
	function runCommandLine(
		argv: readonly string[],
		env: Readonly<Record<string, string>>,
	): Promise<{ status: number | null; out: string[]; err: string[] }> {
		const child = spawn(
			process.execPath,
			[join(ROOT, "monitoring/verify-blogthedata-cutover.ts"), ...argv],
			{ env, stdio: ["ignore", "pipe", "pipe"] },
		);
		const out: string[] = [];
		const err: string[] = [];
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			out.push(chunk);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			err.push(chunk);
		});
		const lines = (chunks: readonly string[]) =>
			chunks
				.join("")
				.split("\n")
				.filter((line) => line !== "");
		return new Promise((resolveRun, rejectRun) => {
			child.once("error", rejectRun);
			child.once("close", (status) => {
				resolveRun({ status, out: lines(out), err: lines(err) });
			});
		});
	}

	it("ends its command line with the report's exit status while keep-alive connections stay open", async (context) => {
		// The deployment serves the committed config over loopback and never
		// closes an idle connection itself, so a process that waited on its
		// sockets would never exit.
		let connections = 0;
		let requests = 0;
		const deploymentServer = createServer((req, res) => {
			requests += 1;
			const served = legacyHost(new URL(req.url ?? "/", "http://loopback"));
			res.writeHead(served.status, {
				...(served.location === undefined ? {} : { Location: served.location }),
				...(served.contentType === undefined
					? {}
					: { "Content-Type": served.contentType }),
				...(served.cacheControl === undefined
					? {}
					: { "Cache-Control": served.cacheControl }),
			});
			res.end(served.body);
		});
		deploymentServer.keepAliveTimeout = 600_000;
		deploymentServer.on("connection", () => {
			connections += 1;
		});
		// jsolly.com is out of reach: the run's https proxy accepts each tunnel
		// and drops it before TLS completes, as a reset connection would.
		const tunnels: string[] = [];
		const proxy = createServer();
		proxy.on("connect", (req, socket) => {
			tunnels.push(req.url ?? "");
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			socket.once("data", () => socket.destroy());
		});
		context.onTestFinished(async () => {
			await Promise.all(
				[deploymentServer, proxy].map((server) => {
					server.closeAllConnections();
					return new Promise<void>((done) => server.close(() => done()));
				}),
			);
		});
		const origin = await listen(deploymentServer);
		const proxyOrigin = await listen(proxy);
		const { status, out, err } = await runCommandLine(["--base-url", origin], {
			NODE_USE_ENV_PROXY: "1",
			HTTPS_PROXY: proxyOrigin,
		});
		const known = knownChecks(origin);
		const destinations = known.get("destination 200");
		if (destinations === undefined)
			throw new Error("url-map.json has no redirects");
		const outOfReach = [...destinations].map(
			(url) => ["destination 200", url, "request failed: ECONNRESET"] as const,
		);
		assert.equal(status, 1);
		assert.deepEqual(
			out.filter((line) => !FAILURE_LINE.test(line)),
			expectedReport(baseUrlSummary(origin), known, outOfReach).filter(
				(line) => !FAILURE_LINE.test(line),
			),
		);
		assert.deepEqual(
			failedChecks(out),
			new Map([["destination 200", destinations]]),
		);
		assert.ok(
			out
				.filter((line) => FAILURE_LINE.test(line))
				.every((line) => line.endsWith(": request failed: ECONNRESET")),
		);
		const retried = err.map((line) => {
			const { url } =
				/^⚠ retrying (?<url>\S+) after ECONNRESET$/u.exec(line)?.groups ?? {};
			return url === undefined ? line : decoded(url);
		});
		assert.deepEqual(new Set(retried), destinations);
		assert.deepEqual(new Set(tunnels), new Set(["www.jsolly.com:443"]));
		// Connections carried more than one request each, so keep-alive held
		// them open while the run went on.
		assert.ok(
			requests > connections,
			`${requests} requests on ${connections} connections`,
		);
	});

	it("passes the daily sample on every legacy host over https and through http's 308, and jsolly.com's own security.txt", async () => {
		// Which rows the sample picks is the verifier's choice, so an outage
		// run names its checks; the test pins their shape, then requires a
		// passing run to report exactly those checks.
		const { out: down } = await verify(["--production", "--sample"], {
			request: outage,
		});
		const sampled = failedChecks(down);
		const upgraded = sampled.get("http upgrade");
		assert.ok(upgraded);
		const onJsolly = allUrls(sampled).filter(
			(url) => new URL(url).origin === JSOLLY,
		);
		const legacyHttps = allUrls(sampled).filter(
			(url) => new URL(url).origin !== JSOLLY && !upgraded.has(url),
		);
		const pathsOn = (host: string): Set<string> =>
			new Set(
				legacyHttps.flatMap((url) =>
					url.startsWith(`https://${host}/`)
						? [url.slice(`https://${host}`.length)]
						: [],
				),
			);
		// Every legacy host is asked the same paths over https, and each again
		// over http, whose 308 must lead to it.
		assert.deepEqual(
			new Set(
				hosts.flatMap((host) =>
					[...pathsOn(host)].map((path) => `https://${host}${path}`),
				),
			),
			new Set(legacyHttps),
		);
		const [first] = hosts;
		assert.ok(first);
		for (const host of hosts) {
			assert.deepEqual(pathsOn(host), pathsOn(first), host);
			for (const worker of SERVICE_WORKERS) {
				assert.ok(pathsOn(host).has(worker), `${host}${worker}`);
			}
		}
		assert.deepEqual(
			upgraded,
			new Set(legacyHttps.map((url) => url.replace(/^https:/u, "http:"))),
		);
		assert.deepEqual(
			sampled.get("security.txt"),
			new Set([`${JSOLLY}/.well-known/security.txt`]),
		);

		const { request, requested } = deployment();
		const { code, out, err } = await verify(["--production", "--sample"], {
			request,
		});
		assert.deepEqual(err, []);
		assert.deepEqual(
			out,
			expectedReport(
				`the url-map.json sample on ${hosts.join(", ")} (https and http); destinations on ${JSOLLY}`,
				sampled,
			),
		);
		// Each https URL is asked directly and again after its http 308.
		assert.deepEqual(
			lexSorted(requested.map(decoded)),
			lexSorted([...legacyHttps, ...legacyHttps, ...upgraded, ...onJsolly]),
		);
		assert.equal(code, 0);
	});

	it("reports a wrong status, header, feed type and a near Expires, one line each, and exits 1", async () => {
		const category = redirectRows.find((row) => row.class === "category");
		assert.ok(category);
		const { request } = deployment({
			overrides: new Map<string, Served>([
				[
					`https://legacy.test${category.source}`,
					{ status: 200, contentType: "text/html" },
				],
				[
					"https://legacy.test/recipe-service-worker.js",
					{
						status: 200,
						contentType: WORKER_TYPE,
						cacheControl: "max-age=3600",
						body: repoBytes(`${LEGACY_PUBLIC}/recipe-service-worker.js`),
					},
				],
				[`${JSOLLY}${RSS_PATH}`, { status: 200, contentType: "text/xml" }],
			]),
		});
		const { code, report } = await verify(
			["--base-url", "https://legacy.test"],
			{ request, now: tenDaysBefore },
		);
		assert.equal(code, 1);
		assert.deepEqual(
			report,
			expectedReport(
				baseUrlSummary("https://legacy.test"),
				knownChecks("https://legacy.test"),
				[
					[
						"301 redirect",
						`https://legacy.test${category.source}`,
						"status 200, not 301",
					],
					[
						"served 200",
						"https://legacy.test/recipe-service-worker.js",
						"cache-control max-age=3600, not no-cache",
					],
					[
						"destination 200",
						`${JSOLLY}${RSS_PATH}`,
						"content-type text/xml, not application/rss+xml",
					],
					[
						"served 200",
						"https://legacy.test/.well-known/security.txt",
						`Expires ${shippedExpires} is within 30 days`,
					],
				],
			),
		);
	});

	it("checks Expires through each host's http upgrade and on jsolly.com in the daily sample", async () => {
		const { code, failures } = await verify(["--production", "--sample"], {
			request: deployment().request,
			now: tenDaysBefore,
		});
		assert.equal(code, 1);
		const near = `Expires ${shippedExpires} is within 30 days`;
		assert.deepEqual(
			failures,
			lexSorted([
				...hosts.flatMap((host) => [
					`✗ served 200 https://${host}/.well-known/security.txt: ${near}`,
					`✗ http upgrade http://${host}/.well-known/security.txt: after the 308, ${near}`,
				]),
				`✗ security.txt ${JSOLLY}/.well-known/security.txt: ${near}`,
			]),
		);
	});

	it("retries a request that got no response once, noting why, and passes when the retry answers", async () => {
		const url = "https://legacy.test/robots.txt";
		const { request, requested } = deployment({
			dropped: new Map([[url, ["ECONNRESET"]]]),
		});
		const { code, out, err } = await verify(
			["--base-url", "https://legacy.test"],
			{ request },
		);
		assert.deepEqual(err, [`⚠ retrying ${url} after ECONNRESET`]);
		assert.deepEqual(
			requested.filter((asked) => asked === url),
			[url, url],
		);
		assert.deepEqual(
			out,
			expectedReport(
				baseUrlSummary("https://legacy.test"),
				knownChecks("https://legacy.test"),
			),
		);
		assert.equal(code, 0);
	});

	it("reports a request that gets no response twice as its check's failure, with the retry's reason", async () => {
		const url = "https://legacy.test/404.html";
		const { request, requested } = deployment({
			dropped: new Map([[url, ["ECONNRESET", "timeout"]]]),
		});
		const { code, err, report } = await verify(
			["--base-url", "https://legacy.test"],
			{ request },
		);
		assert.deepEqual(err, [`⚠ retrying ${url} after ECONNRESET`]);
		assert.deepEqual(
			requested.filter((asked) => asked === url),
			[url, url],
		);
		assert.deepEqual(
			report,
			expectedReport(
				baseUrlSummary("https://legacy.test"),
				knownChecks("https://legacy.test"),
				[["served 200", url, "request failed: timeout"]],
			),
		);
		assert.equal(code, 1);
	});

	it("reports a body too long to read as its check's failure, without a retry", async () => {
		const url = "https://legacy.test/robots.txt";
		const { request, requested } = deployment({ oversized: new Set([url]) });
		const { code, err, report } = await verify(
			["--base-url", "https://legacy.test"],
			{ request },
		);
		assert.deepEqual(err, []);
		assert.deepEqual(
			requested.filter((asked) => asked === url),
			[url],
		);
		assert.deepEqual(
			report,
			expectedReport(
				baseUrlSummary("https://legacy.test"),
				knownChecks("https://legacy.test"),
				[["served 200", url, `body over ${OVERSIZED_LIMIT} bytes`]],
			),
		);
		assert.equal(code, 1);
	});

	it("rejects with a request's bug rather than reporting it as a failed check", async () => {
		const bug = new TypeError("response.headers is undefined");
		await assert.rejects(
			verify(["--base-url", "https://legacy.test"], {
				request: () => Promise.reject(bug),
			}),
			(error) => error === bug,
		);
	});

	it("fails with exit 1, before any request, when url-map.json breaks its contract", async () => {
		const { code, out, err } = await verify(["--production", "--sample"], {
			request: unreachable,
			files: (path) =>
				path === URL_MAP ? new TextEncoder().encode("{") : repoBytes(path),
		});
		assert.equal(code, 1);
		assert.deepEqual(out, []);
		assert.deepEqual(err, [`✗ ${URL_MAP} is not JSON`]);
	});
});

describe("Cutover fetch adapter", () => {
	const url = "https://legacy.test/robots.txt";
	const maxBodyBytes = 64;

	// A fetch that answers through `respond`, which also sees the request's
	// signal. Like fetch, it refuses at once when that signal has already
	// aborted.
	const fakeFetch =
		(
			respond: (signal: AbortSignal) => Promise<Response>,
		): typeof globalThis.fetch =>
		(_input, init) => {
			const signal = init?.signal;
			if (!(signal instanceof AbortSignal)) {
				return Promise.reject(new Error("fetch was called without a signal"));
			}
			if (signal.aborted) return Promise.reject(signal.reason);
			return respond(signal);
		};

	const answering = (response: Response): typeof globalThis.fetch =>
		fakeFetch(() => Promise.resolve(response));

	const failing = (error: unknown): typeof globalThis.fetch =>
		fakeFetch(() => Promise.reject(error));

	// A failed connection as Node's fetch reports it: a TypeError whose cause is
	// the system error, carrying its code.
	const connectionError = (code: string): TypeError =>
		new TypeError("fetch failed", {
			cause: Object.assign(new Error(`read ${code}`), { code }),
		});

	// A body that fails with `error` once its first chunk is read.
	const failingBody = (error: unknown): ReadableStream<Uint8Array> =>
		new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("User-agent"));
				controller.error(error);
			},
		});

	// A body that never ends, until `signal` aborts it, as fetch's own does.
	const hangingBody = (signal: AbortSignal): ReadableStream<Uint8Array> =>
		new ReadableStream({
			start(controller) {
				signal.addEventListener(
					"abort",
					() => controller.error(signal.reason),
					{ once: true },
				);
			},
		});

	// A response that never arrives, until `signal` aborts the request.
	const hangingResponse = (signal: AbortSignal): Promise<Response> =>
		new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			});
		});

	// A body that hands over `chunks`, one per read, and then stays open, as a
	// server that keeps sending does; `cancelled` tells whether it was
	// cancelled.
	function openBody(chunks: readonly Uint8Array[]): {
		readonly body: ReadableStream<Uint8Array>;
		readonly cancelled: () => boolean;
	} {
		const pending = [...chunks];
		let cancelled = false;
		return {
			body: new ReadableStream({
				pull(controller) {
					const chunk = pending.shift();
					if (chunk !== undefined) controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			}),
			cancelled: () => cancelled,
		};
	}

	const bytes = (length: number): Uint8Array =>
		new Uint8Array(length).fill(0x41);

	const open = (): AbortSignal => new AbortController().signal;

	const adapter = (
		fetch: typeof globalThis.fetch,
		deadline: () => AbortSignal = open,
	): CutoverRequest => cutoverFetch({ fetch, deadline, maxBodyBytes });

	it("asks once, under the request's own deadline, without following a redirect, and returns it as answered", async () => {
		const signal = open();
		const calls: {
			readonly url: string;
			readonly redirect: RequestRedirect | undefined;
			readonly signal: AbortSignal | null | undefined;
		}[] = [];
		const fetch: typeof globalThis.fetch = (input, init) => {
			calls.push({
				url:
					input instanceof Request
						? input.url
						: input instanceof URL
							? input.href
							: input,
				redirect: init?.redirect,
				signal: init?.signal,
			});
			return Promise.resolve(
				new Response(null, {
					status: 301,
					headers: {
						Location: "https://www.jsolly.com/blog/",
						"Cache-Control": "no-store",
						"X-Vercel-Mitigated": "challenge",
					},
				}),
			);
		};
		const answer = await adapter(fetch, () => signal)(url, {
			readBody: false,
		});
		assert.deepEqual(answer, {
			status: 301,
			location: "https://www.jsolly.com/blog/",
			contentType: null,
			cacheControl: "no-store",
			mitigated: "challenge",
			body: null,
		});
		assert.deepEqual(
			calls.map((call) => [call.url, call.redirect]),
			[[url, "manual"]],
		);
		assert.equal(calls[0]?.signal, signal);
	});

	it("cancels an unread body, releasing its connection, before it answers", async () => {
		const events: string[] = [];
		const fetch = answering(
			new Response(
				new ReadableStream({
					// Settles only after the adapter has asked for the cancel, so
					// the order below shows the adapter waited for it.
					cancel: () =>
						Promise.resolve().then(() => {
							events.push("body cancelled");
						}),
				}),
			),
		);
		const answer = await adapter(fetch)(url, { readBody: false });
		events.push("answered");
		assert.deepEqual(events, ["body cancelled", "answered"]);
		assert.equal(answer.status, 200);
		assert.equal(answer.body, null);
	});

	it("reads the body only when asked for it", async () => {
		const fetch = answering(
			new Response("User-agent: *\n", {
				headers: { "Content-Type": "text/plain; charset=utf-8" },
			}),
		);
		const answer = await adapter(fetch)(url, { readBody: true });
		assert.equal(answer.status, 200);
		assert.equal(answer.contentType, "text/plain; charset=utf-8");
		assert.deepEqual(answer.body, new TextEncoder().encode("User-agent: *\n"));
	});

	it("reads a body of exactly maxBodyBytes, sent in chunks", async () => {
		const half = maxBodyBytes / 2;
		const fetch = answering(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(bytes(half));
						controller.enqueue(bytes(half));
						controller.close();
					},
				}),
			),
		);
		const answer = await adapter(fetch)(url, { readBody: true });
		assert.deepEqual(answer.body, bytes(maxBodyBytes));
	});

	it("stops reading at the byte past maxBodyBytes, cancels the body, and rejects with OversizedBody", async () => {
		const { body, cancelled } = openBody([bytes(maxBodyBytes), bytes(1)]);
		await assert.rejects(
			adapter(answering(new Response(body)))(url, { readBody: true }),
			(error) =>
				error instanceof OversizedBody &&
				error.url === url &&
				error.limit === maxBodyBytes,
		);
		assert.equal(cancelled(), true);
	});

	it.each([
		{ when: "before the request", readBody: false },
		{ when: "before the response", readBody: false },
		{ when: "while the body is read", readBody: true },
	])(
		"reports a deadline that passed $when as a timeout caused by the deadline",
		async ({ when, readBody }) => {
			const deadline = new AbortController();
			const reason = new DOMException("deadline passed", "TimeoutError");
			if (when === "before the request") deadline.abort(reason);
			const fetch = fakeFetch((signal) =>
				readBody
					? Promise.resolve(new Response(hangingBody(signal)))
					: hangingResponse(signal),
			);
			const pending = adapter(fetch, () => deadline.signal)(url, { readBody });
			deadline.abort(reason);
			await assert.rejects(
				pending,
				(error) =>
					error instanceof RequestFailure &&
					error.url === url &&
					error.code === "timeout" &&
					error.cause === reason,
			);
		},
	);

	it.each([
		{ name: "AbortError", readBody: false },
		{ name: "TimeoutError", readBody: true },
	])(
		"reports the runtime's own $name, raised in place of the deadline's reason, as a timeout",
		async ({ name, readBody }) => {
			const deadline = new AbortController();
			const reason = new DOMException("deadline passed", "TimeoutError");
			// A runtime that wraps the reason instead of rejecting with it.
			const wrapped = Object.assign(new DOMException("aborted", name), {
				cause: reason,
			});
			const fetch = fakeFetch(() => {
				deadline.abort(reason);
				return readBody
					? Promise.resolve(new Response(failingBody(wrapped)))
					: Promise.reject(wrapped);
			});
			await assert.rejects(
				adapter(fetch, () => deadline.signal)(url, { readBody }),
				(error) =>
					error instanceof RequestFailure &&
					error.code === "timeout" &&
					error.cause === wrapped,
			);
		},
	);

	it.each([
		{ code: "ECONNREFUSED", when: "before the response", readBody: false },
		{ code: "ENOTFOUND", when: "before the response", readBody: false },
		{ code: "UND_ERR_SOCKET", when: "while the body is read", readBody: true },
		{ code: "ECONNRESET", when: "while the body is read", readBody: true },
	])(
		"names $code, the code of a connection that failed $when",
		async ({ code, readBody }) => {
			const failure = connectionError(code);
			const fetch = readBody
				? answering(new Response(failingBody(failure)))
				: failing(failure);
			await assert.rejects(
				adapter(fetch)(url, { readBody }),
				(error) =>
					error instanceof RequestFailure &&
					error.url === url &&
					error.code === code &&
					error.cause === failure,
			);
		},
	);

	it("names a code found deeper along the cause chain", async () => {
		const failure = new TypeError("fetch failed", {
			cause: new Error("socket closed", { cause: connectionError("EPIPE") }),
		});
		await assert.rejects(
			adapter(failing(failure))(url, { readBody: false }),
			(error) => error instanceof RequestFailure && error.code === "EPIPE",
		);
	});

	// A cause chain that loops back on itself, naming no code.
	const looping = (): TypeError => {
		const first = new Error("first");
		const second = new Error("second", { cause: first });
		first.cause = second;
		return new TypeError("fetch failed", { cause: first });
	};

	it.each([
		{
			name: "a request fetch refuses to send",
			error: new TypeError(
				'Headers.append: "a\nb" is an invalid header value.',
			),
			readBody: false,
			deadlinePassed: false,
		},
		{
			// undici refuses an invalid argument with a code that is no failed
			// connection's.
			name: "a refusal with a coded cause",
			error: new TypeError("fetch failed", {
				cause: Object.assign(new Error("invalid method"), {
					code: "UND_ERR_INVALID_ARG",
				}),
			}),
			readBody: false,
			deadlinePassed: false,
		},
		{
			name: "a body failure naming no code",
			error: new TypeError("Body is unusable", {
				cause: new Error("already read"),
			}),
			readBody: true,
			deadlinePassed: false,
		},
		{
			name: "a TypeError whose cause chain loops",
			error: looping(),
			readBody: false,
			deadlinePassed: false,
		},
		{
			name: "an AbortError while the deadline has not passed",
			error: new DOMException("aborted elsewhere", "AbortError"),
			readBody: false,
			deadlinePassed: false,
		},
		{
			name: "a bug",
			error: new RangeError("a bug in the request path"),
			readBody: false,
			deadlinePassed: false,
		},
		{
			name: "a bug after the deadline passed",
			error: new RangeError("a bug in the request path"),
			readBody: false,
			deadlinePassed: true,
		},
	])(
		"lets $name propagate unchanged",
		async ({ error, readBody, deadlinePassed }) => {
			const deadline = new AbortController();
			const fetch = fakeFetch(() => {
				if (deadlinePassed) {
					deadline.abort(new DOMException("late", "TimeoutError"));
				}
				return readBody
					? Promise.resolve(new Response(failingBody(error)))
					: Promise.reject(error);
			});
			await assert.rejects(
				adapter(fetch, () => deadline.signal)(url, { readBody }),
				(rejection) => rejection === error,
			);
		},
	);

	it("rejects an unparsable URL as the caller's TypeError and sends no request", async () => {
		const fetch = failing(new Error("a request was sent"));
		await assert.rejects(adapter(fetch)("not a url", { readBody: false }), {
			name: "TypeError",
			code: "ERR_INVALID_URL",
		});
	});

	describe("over loopback HTTP", () => {
		// The origin of a loopback server answering with `handler`, closed when
		// the test finishes.
		function serve(
			{ onTestFinished }: TestContext,
			handler: RequestListener,
		): Promise<string> {
			const server = createServer(handler);
			onTestFinished(() => {
				server.closeAllConnections();
				return new Promise<void>((done) => server.close(() => done()));
			});
			return listen(server);
		}

		it("returns a redirect as answered, without following it", async (context) => {
			const origin = await serve(context, (_req, res) => {
				res.writeHead(301, {
					Location: "https://www.jsolly.com/blog/",
					"Cache-Control": "no-store",
				});
				res.end();
			});
			const answer = await adapter(fetch)(`${origin}/redirect`, {
				readBody: false,
			});
			assert.deepEqual(answer, {
				status: 301,
				location: "https://www.jsolly.com/blog/",
				contentType: null,
				cacheControl: "no-store",
				mitigated: null,
				body: null,
			});
		});

		it("reads the body when asked for it", async (context) => {
			const origin = await serve(context, (_req, res) => {
				res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("hello-cutover");
			});
			const answer = await adapter(fetch)(`${origin}/ok`, { readBody: true });
			assert.equal(answer.status, 200);
			assert.equal(answer.contentType, "text/plain; charset=utf-8");
			assert.deepEqual(answer.body, new TextEncoder().encode("hello-cutover"));
		});

		it("names ECONNRESET for a connection the server resets", async (context) => {
			const origin = await serve(context, (req) => {
				req.socket.resetAndDestroy();
			});
			await assert.rejects(
				adapter(fetch)(`${origin}/drop`, { readBody: false }),
				{ name: "RequestFailure", url: `${origin}/drop`, code: "ECONNRESET" },
			);
		});

		it("reports a request whose deadline passes before any answer as a timeout", async (context) => {
			// The server passes the deadline once the request arrives, and never
			// answers.
			const deadline = new AbortController();
			const origin = await serve(context, () => {
				deadline.abort();
			});
			await assert.rejects(
				adapter(fetch, () => deadline.signal)(`${origin}/hang`, {
					readBody: false,
				}),
				{ name: "RequestFailure", url: `${origin}/hang`, code: "timeout" },
			);
		});
	});
});

function listen(server: Server): Promise<string> {
	return new Promise((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") {
				rejectListen(new Error("the server has no port"));
				return;
			}
			resolveListen(`http://127.0.0.1:${address.port}`);
		});
	});
}

describe("Tailwind source boundaries", () => {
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
