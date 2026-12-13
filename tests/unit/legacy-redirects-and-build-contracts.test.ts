import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { sourceToRegex } from "@vercel/routing-utils";
import { globby } from "globby";
import { describe, it } from "vitest";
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
	fetchTransport,
	RequestFailure,
} from "../../monitoring/cutover/transport.ts";
import { main as verifyCutover } from "../../monitoring/verify-blogthedata-cutover.ts";
import type { Logger } from "../../src/lib/ports.ts";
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

function recordingLog(): {
	readonly out: string[];
	readonly err: string[];
	readonly log: Logger;
} {
	const out: string[] = [];
	const err: string[] = [];
	return {
		out,
		err,
		log: {
			info: (line) => {
				out.push(line);
			},
			error: (line) => {
				err.push(line);
			},
		},
	};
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

	function memoryIo(files: ReadonlyMap<string, string>) {
		const written = new Map<string, string>();
		const { out, err, log } = recordingLog();
		return {
			written,
			out,
			err,
			io: {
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

		const check = memoryIo(committed);
		assert.equal(redirects(["--check"], check.io), 0);
		assert.deepEqual(check.err, []);
		assert.deepEqual(check.out, [`✓ ${VERCEL_JSON} matches ${URL_MAP}.`]);

		const write = memoryIo(new Map([...committed, [VERCEL_JSON, "stale"]]));
		assert.equal(redirects(["--write"], write.io), 0);
		assert.equal(write.written.get(VERCEL_JSON), repoText(VERCEL_JSON));
		assert.deepEqual(write.out, [
			`✓ wrote ${VERCEL_JSON} (${redirectRows.length} redirects).`,
		]);
		assert.equal(redirects(["--check"], write.io), 0);

		const moved = memoryIo(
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
		assert.equal(redirects(["--check"], moved.io), 1);
		assert.deepEqual(moved.err, [
			`✗ ${VERCEL_JSON} differs from what url-map.json generates in: redirects. Run \`npm run redirects:write\` and commit the result.`,
		]);

		const reformatted = memoryIo(
			new Map([
				...committed,
				[
					VERCEL_JSON,
					`${JSON.stringify(JSON.parse(repoText(VERCEL_JSON)), null, 2)}\n`,
				],
			]),
		);
		assert.equal(redirects(["--check"], reformatted.io), 1);
		assert.match(
			reformatted.err.join("\n"),
			/differs from what url-map\.json generates only in formatting/u,
		);

		for (const argv of [[], ["--fix"], ["--check", "--write"]]) {
			const usage = memoryIo(committed);
			assert.equal(redirects(argv, usage.io), 2, argv.join(" "));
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
				name: "a field the contract does not know",
				text: editedMapText((row) => ({ ...row, destinaton: "typo" })),
				error: /Unrecognized key: "destinaton"/u,
			},
		];
		for (const { name, text, error } of brokenEdits) {
			assert.throws(() => parseUrlMap(text), error, name);
			const cli = memoryIo(
				new Map([
					[URL_MAP, text],
					[VERCEL_JSON, repoText(VERCEL_JSON)],
				]),
			);
			assert.equal(redirects(["--check"], cli.io), 1, name);
			assert.match(cli.err.join("\n"), error, name);
		}
	});

	it("lets a file it cannot read throw rather than report it as a broken contract", () => {
		const missing = memoryIo(new Map());
		assert.throws(() => redirects(["--check"], missing.io), {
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
				body: legacyFiles.get("/404.html") ?? new Uint8Array(),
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

	// The legacy hosts over https and http, and jsolly.com, in memory.
	// `overrides` replace the answer for one URL (origin and path). `dropped`
	// lists, for one full URL, the codes its next requests get no response
	// with, in order; the deployment drains its own copy of each list.
	function deployment({
		overrides = new Map(),
		dropped = new Map(),
	}: {
		readonly overrides?: ReadonlyMap<string, Served>;
		readonly dropped?: ReadonlyMap<string, readonly string[]>;
	} = {}): CutoverRequest {
		const pending = new Map(
			[...dropped].map(([url, codes]) => [url, [...codes]]),
		);
		return (raw, { readBody }) => {
			const code = pending.get(raw)?.shift();
			if (code !== undefined) {
				return Promise.reject(new RequestFailure(raw, { code }));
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
	}

	// Every host down behind a 503: every check fails, so the report's failure
	// lines name every URL the verifier checked.
	const outage: CutoverRequest = (_url, { readBody }) =>
		Promise.resolve(answer({ status: 503 }, readBody));

	// For runs that must end before the network: any request is a bug, and
	// main lets a bug reject.
	const unreachable: CutoverRequest = (url) =>
		Promise.reject(new Error(`no request expected, got ${url}`));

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
		const { out, err, log } = recordingLog();
		const code = await verifyCutover(argv, {
			request,
			clock: { now: () => now },
			readFile: files,
			log,
		});
		return {
			code,
			out,
			err,
			// The report lists failures in probe order, which follows
			// url-map.json's row order rather than anything a test states, so
			// the tests compare them sorted.
			failures: lexSorted(
				out.filter((line) => /^✗ [^:]+ [a-z]+:\/\/\S+: /u.test(line)),
			),
		};
	}

	// The URLs the report's failure lines name.
	const failedUrls = (out: readonly string[]): URL[] =>
		out.flatMap((line) => {
			const { url } =
				/^✗ [^:]+ (?<url>[a-z]+:\/\/\S+): /u.exec(line)?.groups ?? {};
			return url === undefined ? [] : [new URL(url)];
		});

	// The paths, decoded and with any query, that failure lines name on `origin`.
	const failedPaths = (out: readonly string[], origin: string): Set<string> =>
		new Set(
			failedUrls(out).flatMap((url) =>
				url.origin === origin
					? [`${decodeURIComponent(url.pathname)}${url.search}`]
					: [],
			),
		);

	it("refuses an invalid command line with the usage and exit 2, before any request", async () => {
		const commandLines = [
			[],
			["--sample"],
			["--production", "--base-url", "https://stub.invalid"],
			["--base-url", "https://stub.invalid", "--sample"],
			["--base-url", "http://blogthedata.example"],
			["--base-url", "https://stub.invalid/path"],
			["--base-url", "https://user@stub.invalid"],
			["--base-url", "not a url"],
			["--production", "extra"],
			["--nope"],
		];
		const runs = await Promise.all(
			commandLines.map(async (argv) => ({
				argv,
				...(await verify(argv, { request: unreachable })),
			})),
		);
		for (const { argv, code, out, err } of runs) {
			assert.equal(code, 2, argv.join(" "));
			assert.match(err.join("\n"), usage, argv.join(" "));
			assert.deepEqual(out, []);
		}
	});

	it("passes a base-url deployment that serves the committed config, group by group", async () => {
		const request = deployment({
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
		assert.deepEqual(err, []);
		assert.equal(
			out[0],
			`Checking url-map.json on https://legacy.test; destinations on ${JSOLLY}.`,
		);
		assert.match(out.at(-1) ?? "", /^✓ all \d+ checks passed\.$/u);
		assert.equal(code, 0);
		for (const group of [
			"301 redirect",
			"query kept",
			"served 200",
			"stays 404",
			"lowercase 404",
			"destination 200",
		]) {
			assert.ok(
				out.some((line) =>
					new RegExp(`^✓ ${group}: (\\d+) of \\1 passed$`, "u").test(line),
				),
				group,
			);
		}
	});

	it("checks every known path, form, lowercase variant, kept query and destination of a base-url deployment", async () => {
		const { code, out } = await verify(["--base-url", "https://legacy.test"], {
			request: outage,
		});
		assert.equal(code, 1);
		assert.match(
			out.at(-1) ?? "",
			/^✗ (?<failed>\d+) of \k<failed> checks failed\.$/u,
		);

		const legacy = failedPaths(out, "https://legacy.test");
		const servedIndexForms = union.elements.flatMap((element) =>
			element.kind === "path" &&
			element.served_today &&
			element.path.endsWith("index.html")
				? [element.probe]
				: [],
		);
		assert.ok(servedIndexForms.length > 0);
		const expected = [
			...redirectRows.flatMap((row) => redirectForms(row.source)),
			...servedIndexForms,
			...lowercaseNegatives(),
		];
		assert.deepEqual(
			expected.filter((path) => !legacy.has(path)),
			[],
		);
		assert.ok([...legacy].some((path) => path.includes("?")));
		const destinations = failedPaths(out, JSOLLY);
		assert.deepEqual(
			redirectRows
				.map((row) => new URL(row.destination).pathname)
				.filter((path) => !destinations.has(path)),
			[],
		);
	});

	it("accepts a loopback http deployment for --base-url", async () => {
		const { code, out } = await verify(
			["--base-url", "http://127.0.0.1:4321"],
			{ request: deployment() },
		);
		assert.equal(
			out[0],
			`Checking url-map.json on http://127.0.0.1:4321; destinations on ${JSOLLY}.`,
		);
		assert.equal(code, 0);
	});

	it("passes the daily sample on every legacy host over https and through http's 308, and jsolly.com's own security.txt", async () => {
		const { code, out } = await verify(["--production", "--sample"], {
			request: deployment(),
		});
		assert.equal(
			out[0],
			`Checking the url-map.json sample on ${hosts.join(", ")} (https and http); destinations on ${JSOLLY}.`,
		);
		assert.equal(code, 0);
		assert.ok(out.some((line) => /^✓ http upgrade: /u.test(line)));
		assert.ok(out.includes("✓ security.txt: 1 of 1 passed"));

		const { out: down } = await verify(["--production", "--sample"], {
			request: outage,
		});
		const checked = new Set(failedUrls(down).map((url) => url.href));
		for (const host of hosts) {
			for (const worker of SERVICE_WORKERS) {
				assert.ok(checked.has(`https://${host}${worker}`), host);
				assert.ok(checked.has(`http://${host}${worker}`), host);
			}
		}
		assert.ok(checked.has(`${JSOLLY}/.well-known/security.txt`));
	});

	it("reports a wrong status, header, feed type and a near Expires, one line each, and exits 1", async () => {
		const category = redirectRows.find((row) => row.class === "category");
		assert.ok(category);
		const request = deployment({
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
						body:
							legacyFiles.get("/recipe-service-worker.js") ?? new Uint8Array(),
					},
				],
				[`${JSOLLY}${RSS_PATH}`, { status: 200, contentType: "text/xml" }],
			]),
		});
		const { code, out, failures } = await verify(
			["--base-url", "https://legacy.test"],
			{ request, now: tenDaysBefore },
		);
		assert.equal(code, 1);
		assert.deepEqual(
			failures,
			lexSorted([
				`✗ 301 redirect https://legacy.test${category.source}: status 200, not 301`,
				"✗ served 200 https://legacy.test/recipe-service-worker.js: cache-control max-age=3600, not no-cache",
				`✗ destination 200 ${JSOLLY}${RSS_PATH}: content-type text/xml, not application/rss+xml`,
				`✗ served 200 https://legacy.test/.well-known/security.txt: Expires ${shippedExpires} is within 30 days`,
			]),
		);
		assert.match(out.at(-1) ?? "", /^✗ 4 of \d+ checks failed\.$/u);
	});

	it("checks Expires through each host's http upgrade and on jsolly.com in the daily sample", async () => {
		const { code, failures } = await verify(["--production", "--sample"], {
			request: deployment(),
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
		const { code, out, err } = await verify(
			["--base-url", "https://legacy.test"],
			{ request: deployment({ dropped: new Map([[url, ["ECONNRESET"]]]) }) },
		);
		assert.deepEqual(err, [`⚠ retrying ${url} after ECONNRESET`]);
		assert.match(out.at(-1) ?? "", /^✓ all \d+ checks passed\.$/u);
		assert.equal(code, 0);
	});

	it("reports a request that gets no response twice as its check's failure, with the retry's reason", async () => {
		const url = "https://legacy.test/404.html";
		// A third request would be answered: one warning and the second
		// reason prove exactly one retry.
		const { code, err, failures } = await verify(
			["--base-url", "https://legacy.test"],
			{
				request: deployment({
					dropped: new Map([[url, ["ECONNRESET", "timeout"]]]),
				}),
			},
		);
		assert.deepEqual(err, [`⚠ retrying ${url} after ECONNRESET`]);
		assert.deepEqual(failures, [
			`✗ served 200 ${url}: request failed: timeout`,
		]);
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

	it("fetches over loopback HTTP without following redirects, reads bodies only on demand, and classifies failures", async () => {
		// Aborted by the server once /hang arrives: that request's deadline
		// passes while no answer comes.
		const deadline = new AbortController();
		const server = createServer((req, res) => {
			switch (req.url) {
				case "/redirect":
					res.writeHead(301, {
						Location: "https://www.jsolly.com/blog/",
						"Cache-Control": "no-store",
					});
					res.end();
					return;
				case "/hang":
					deadline.abort();
					return;
				case "/drop":
					req.socket.resetAndDestroy();
					return;
				default:
					res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
					res.end("hello-cutover");
			}
		});
		const origin = await listen(server);
		// No deadline here passes.
		const transport = fetchTransport({
			fetch,
			deadline: () => new AbortController().signal,
		});
		try {
			const redirect = await transport(`${origin}/redirect`, {
				readBody: false,
			});
			assert.deepEqual(redirect, {
				status: 301,
				location: "https://www.jsolly.com/blog/",
				contentType: null,
				cacheControl: "no-store",
				mitigated: null,
				body: null,
			});

			const text = await transport(`${origin}/ok`, { readBody: true });
			assert.equal(text.status, 200);
			assert.equal(text.contentType, "text/plain; charset=utf-8");
			assert.equal(
				new TextDecoder().decode(text.body ?? new Uint8Array()),
				"hello-cutover",
			);

			await assert.rejects(transport(`${origin}/drop`, { readBody: false }), {
				name: "RequestFailure",
				url: `${origin}/drop`,
				code: "ECONNRESET",
			});

			const hung = fetchTransport({ fetch, deadline: () => deadline.signal });
			await assert.rejects(hung(`${origin}/hang`, { readBody: false }), {
				name: "RequestFailure",
				url: `${origin}/hang`,
				code: "timeout",
			});

			await assert.rejects(transport("not a url", { readBody: false }), {
				name: "TypeError",
			});
		} finally {
			server.closeAllConnections();
			await new Promise<void>((done) => server.close(() => done()));
		}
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
