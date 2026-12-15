// Generates and checks legacy/blogthedata/vercel.json, the config of the
// redirect-only Vercel project `blogthedata`. legacy/blogthedata/url-map.json
// is the source of truth: edit it, run `npm run redirects:write`, and the
// CI's `npm run redirects:check` fails whenever vercel.json is not, byte for
// byte, what the map generates.
//
// Redirect rows are host-agnostic exact paths that 301 straight to
// https://www.jsolly.com. A page row (source ending in "/") is emitted as
// `<base>{/index.html}?{/}?`, so the slashless, slash, /index.html and
// /index.html/ forms all take one hop. serve-200 rows are real files under
// legacy/blogthedata/public; stays-404 rows emit nothing and fall through to
// public/404.html. Rows of class "service-worker" also get the no-cache
// JavaScript headers.
//
// The map and its union of known paths are checked against their contract
// where they are read, so every reader, the cutover verifier included, gets
// rows that already obey it.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SITE_ORIGIN } from "../src/content/constants.ts";
import { isRecord } from "../src/lib/guards.ts";

/** The legacy project's directory, from the repository root. */
export const LEGACY_PROJECT = "legacy/blogthedata";
const URL_MAP = `${LEGACY_PROJECT}/url-map.json`;
const VERCEL_JSON = `${LEGACY_PROJECT}/vercel.json`;
const LEGACY_PUBLIC = `${LEGACY_PROJECT}/public`;
/** Where every redirect row lands; the cutover verifier and tests import it. */
export const JSOLLY_ORIGIN = SITE_ORIGIN;
// path-to-regexp syntax that would turn an exact source into a pattern.
const PATTERN_SYNTAX = /[:*?+(){}\\]/u;
// Vercel interpolates `$1` and `:param` into a redirect destination.
const DESTINATION_PARAM = /[$:]/u;
const UPPERCASE = /[A-Z]/u;
const USAGE = "usage: node build/blogthedata-redirects.ts --write|--check";

interface HeaderValue {
	readonly key: string;
	readonly value: string;
}

const SECURITY_HEADERS: readonly HeaderValue[] = [
	{ key: "X-Content-Type-Options", value: "nosniff" },
	{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
	{ key: "X-Frame-Options", value: "DENY" },
	{
		key: "Content-Security-Policy",
		value:
			"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
	},
];
export const SERVICE_WORKER_HEADERS: readonly HeaderValue[] = [
	{ key: "Content-Type", value: "application/javascript; charset=utf-8" },
	{ key: "Cache-Control", value: "no-cache" },
];

const path = z.string().startsWith("/");
const exactSource = path.refine((source) => !PATTERN_SYNTAX.test(source), {
	error: (issue) =>
		`exact source ${String(issue.input)} has pattern syntax; use match "pattern"`,
});
const rowFields = {
	id: z.string().min(1),
	class: z.string().min(1),
	evidence: z.array(z.string()),
	decision_ref: z.string().nullable(),
	notes: z.string(),
	has: z
		.never({ error: "carries a host condition; every row is host-agnostic" })
		.optional(),
};
const redirectRow = z
	.strictObject({
		...rowFields,
		action: z.literal("redirect-301"),
		// A pattern redirect could send an unknown filename to a jsolly.com 404.
		match: z.literal("exact", {
			error: "is a pattern redirect; redirects must be exact",
		}),
		source: exactSource,
		destination: z.string(),
	})
	.superRefine(({ destination }, context) => {
		if (!destination.startsWith(`${JSOLLY_ORIGIN}/`)) {
			context.addIssue({
				code: "custom",
				path: ["destination"],
				message: `redirects to ${destination}, outside ${JSOLLY_ORIGIN}`,
			});
		} else if (
			DESTINATION_PARAM.test(destination.slice(JSOLLY_ORIGIN.length))
		) {
			context.addIssue({
				code: "custom",
				path: ["destination"],
				message: `${destination} has a parameter Vercel would interpolate`,
			});
		}
	});
const serveRow = z
	.strictObject({
		...rowFields,
		action: z.literal("serve-200"),
		match: z.literal("exact"),
		source: exactSource,
		destination: z.string(),
	})
	.superRefine(({ source, destination }, context) => {
		if (destination !== `${LEGACY_PUBLIC}${source}`) {
			context.addIssue({
				code: "custom",
				path: ["destination"],
				message: `serves ${destination}, not ${LEGACY_PUBLIC}${source}`,
			});
		} else if (
			source.split("/").some((segment) => segment === "." || segment === "..")
		) {
			// The verifier reads a served row's file; it must be one under public/.
			context.addIssue({
				code: "custom",
				path: ["source"],
				message: `serves ${source}, which leaves ${LEGACY_PUBLIC}`,
			});
		}
	});
const staysRow = z.discriminatedUnion("match", [
	z.strictObject({
		...rowFields,
		action: z.literal("stays-404"),
		match: z.literal("exact"),
		source: exactSource,
		destination: z.null(),
	}),
	z.strictObject({
		...rowFields,
		action: z.literal("stays-404"),
		match: z.literal("pattern"),
		source: path,
		destination: z.null(),
		// A pattern row's only probes.
		samples: z
			.array(path)
			.min(1, { error: "a pattern row needs samples, its only probes" }),
	}),
]);
const urlRow = z.discriminatedUnion(
	"action",
	[redirectRow, serveRow, staysRow],
	{
		error: (issue) =>
			`unknown action ${JSON.stringify(
				typeof issue.input === "object" &&
					issue.input !== null &&
					"action" in issue.input
					? issue.input.action
					: undefined,
			)}`,
	},
);
const urlMapSchema = z
	.strictObject({
		meta: z.strictObject({
			source_repo: z.string(),
			source_ref: z.string(),
			source_sha: z.string(),
			freeze_sha: z.string(),
			hosts: z.array(z.string().min(1)).min(1),
			host_policy: z.string(),
			slash_policy: z.string(),
			case_policy: z.string(),
			status: z.string(),
			header_policy: z.string(),
		}),
		rows: z.array(urlRow),
	})
	.superRefine(({ rows }, context) => {
		const ids = new Set<string>();
		const sources = new Set<string>();
		// A ported post keeps one old feed id, its post row's (J8).
		const posts = new Set<string>();
		for (const [index, row] of rows.entries()) {
			const { id, source } = row;
			if (row.class === "post" && row.action === "redirect-301") {
				if (posts.has(row.destination)) {
					context.addIssue({
						code: "custom",
						path: ["rows", index, "destination"],
						message: `two post rows redirect to ${row.destination}`,
					});
				}
				posts.add(row.destination);
			}
			if (ids.has(id)) {
				context.addIssue({
					code: "custom",
					path: ["rows", index, "id"],
					message: `two rows are ${id}`,
				});
			}
			if (sources.has(source)) {
				context.addIssue({
					code: "custom",
					path: ["rows", index, "source"],
					message: `two rows answer ${source}`,
				});
			}
			ids.add(id);
			sources.add(source);
		}
	});
const unionFields = {
	path: z.string(),
	queries: z.array(z.string()),
	hosts: z.array(z.string()),
	served_today: z.boolean(),
	evidence: z.array(z.string()),
};
const urlUnionSchema = z.strictObject({
	source_sha: z.string(),
	elements: z.array(
		z.discriminatedUnion("kind", [
			z.strictObject({
				...unionFields,
				kind: z.literal("host-rule"),
				probe: z.null(),
				row_id: z.null(),
			}),
			z.strictObject({
				...unionFields,
				kind: z.enum(["path", "template"]),
				probe: path,
				row_id: z.string().min(1),
			}),
		]),
	),
});

export type UrlMap = z.infer<typeof urlMapSchema>;
export type UrlRow = z.infer<typeof urlRow>;
export type UrlUnion = z.infer<typeof urlUnionSchema>;

/** The legacy project's Vercel config, as vercel.json carries it. */
interface LegacyVercelConfig {
	readonly $schema: string;
	readonly framework: null;
	readonly installCommand: string;
	readonly buildCommand: string;
	readonly outputDirectory: string;
	readonly ignoreCommand: string;
	readonly git: {
		readonly deploymentEnabled: Readonly<Record<string, boolean>>;
	};
	readonly headers: readonly {
		readonly source: string;
		readonly headers: readonly HeaderValue[];
	}[];
	readonly redirects: readonly {
		readonly source: string;
		readonly destination: string;
		readonly statusCode: 301;
	}[];
}

/** A committed data file (url-map.json, url-union.json) breaks its contract; the commands report it and exit 1. */
export class ContractError extends Error {
	override readonly name = "ContractError";
}

function parsedJson<Schema extends z.ZodType>(
	schema: Schema,
	file: string,
	text: string,
): z.infer<Schema> {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new ContractError(`${file} is not JSON`, { cause: error });
	}
	return checked(schema, file, json);
}

function checked<Schema extends z.ZodType>(
	schema: Schema,
	file: string,
	json: unknown,
): z.infer<Schema> {
	const result = schema.safeParse(json);
	if (!result.success) {
		throw new ContractError(
			`${file} breaks its contract:\n${z.prettifyError(result.error)}`,
		);
	}
	return result.data;
}

/** The text of url-map.json as a map; throws a `ContractError`, naming every problem, when it breaks the map's contract. */
export function parseUrlMap(text: string): UrlMap {
	return parsedJson(urlMapSchema, URL_MAP, text);
}

/** url-map.json already decoded (the feeds import it as a JSON module), checked as `parseUrlMap` checks its text. */
export function urlMapOf(json: unknown): UrlMap {
	return checked(urlMapSchema, URL_MAP, json);
}

/** The text of url-union.json as the union of known paths; throws a `ContractError` when it breaks its contract. */
export function parseUrlUnion(text: string): UrlUnion {
	return parsedJson(urlUnionSchema, `${LEGACY_PROJECT}/url-union.json`, text);
}

function isPageRow(row: UrlRow): boolean {
	return row.source.endsWith("/") && row.source !== "/";
}

/** Whether a row's source has an uppercase letter; its lowercase is then a different URL, since matching is case-sensitive. */
export function isMixedCase(row: UrlRow): boolean {
	return UPPERCASE.test(row.source);
}

/**
 * The known paths one row answers, as probes: a pattern row's samples, a
 * redirect page row's slash, slashless, /index.html and /index.html/ forms,
 * any other page row's slash and slashless forms, and any other row's exact
 * source.
 */
export function probePaths(row: UrlRow): readonly string[] {
	if (row.match === "pattern") {
		return row.samples;
	}
	if (!isPageRow(row)) {
		return [row.source];
	}
	const base = row.source.slice(0, -1);
	return row.action === "redirect-301"
		? [row.source, base, `${base}/index.html`, `${base}/index.html/`]
		: [row.source, base];
}

/** The lowercase variants of mixed-case redirect sources that no row owns: matching is case-sensitive, so each must stay 404. */
export function lowercaseNegatives(rows: readonly UrlRow[]): string[] {
	const sources = new Set(rows.map((row) => row.source));
	return rows
		.filter((row) => row.action === "redirect-301" && isMixedCase(row))
		.map((row) => row.source.toLowerCase())
		.filter((source) => !sources.has(source));
}

/** The jsolly.com paths the redirect rows send visitors to, each once. */
export function destinationPaths(rows: readonly UrlRow[]): string[] {
	return [
		...new Set(
			rows.flatMap((row) =>
				row.action === "redirect-301"
					? [row.destination.slice(JSOLLY_ORIGIN.length)]
					: [],
			),
		),
	];
}

function vercelConfig(map: UrlMap): LegacyVercelConfig {
	return {
		$schema: "https://openapi.vercel.sh/vercel.json",
		framework: null,
		installCommand: "",
		buildCommand: "",
		outputDirectory: "public",
		// Skip a build when nothing under this Root Directory changed since the
		// last successful blogthedata deployment. Vercel skips on exit 0, builds on
		// exit 1 and fails the deployment on any other exit, so map every non-zero
		// git result to 1: a change, no previous deployment, or a commit missing
		// from Vercel's shallow clone (git's exit 128) all build.
		ignoreCommand:
			'git diff --quiet "$VERCEL_GIT_PREVIOUS_SHA" HEAD -- . || exit 1',
		git: {
			deploymentEnabled: {
				main: true,
				"*": false,
				"*/*": false,
				"*/*/*": false,
				"*/*/*/*": false,
				"**": false,
			},
		},
		headers: [
			{ source: "/(.*)", headers: SECURITY_HEADERS },
			...map.rows
				.filter((row) => row.class === "service-worker")
				.map((row) => ({
					source: row.source,
					headers: SERVICE_WORKER_HEADERS,
				})),
		],
		redirects: map.rows.flatMap((row) =>
			row.action === "redirect-301"
				? [
						{
							source: isPageRow(row)
								? `${row.source.slice(0, -1)}{/index.html}?{/}?`
								: row.source,
							destination: row.destination,
							statusCode: 301 as const,
						},
					]
				: [],
		),
	};
}

// How committed vercel.json text differs from the generated `expected` text:
// the top-level keys whose values differ, or its formatting alone.
function driftOf(expected: string, committed: string): string {
	let actual: unknown;
	try {
		actual = JSON.parse(committed);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return "is not JSON";
	}
	const generated: unknown = JSON.parse(expected);
	if (!isRecord(actual) || !isRecord(generated)) {
		return "is not a JSON object";
	}
	const keys = new Set([...Object.keys(generated), ...Object.keys(actual)]);
	const differing = [...keys].filter(
		(key) => !isDeepStrictEqual(actual[key], generated[key]),
	);
	return differing.length > 0
		? `differs from what url-map.json generates in: ${differing.join(", ")}`
		: "differs from what url-map.json generates only in formatting";
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const readText = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** `--write` regenerates vercel.json from url-map.json; `--check` fails when the committed file is not what the map generates. */
function run(argv: readonly string[]): 0 | 1 | 2 {
	const [mode, ...extra] = argv;
	if ((mode !== "--write" && mode !== "--check") || extra.length > 0) {
		console.error(USAGE);
		return 2;
	}
	try {
		const config = vercelConfig(parseUrlMap(readText(URL_MAP)));
		// Tab-indented JSON.stringify output is already Biome's JSON format.
		const expected = `${JSON.stringify(config, null, "\t")}\n`;
		if (mode === "--write") {
			writeFileSync(join(ROOT, VERCEL_JSON), expected);
			console.info(
				`✓ wrote ${VERCEL_JSON} (${config.redirects.length} redirects).`,
			);
			return 0;
		}
		const committed = readText(VERCEL_JSON);
		if (committed !== expected) {
			console.error(
				`✗ ${VERCEL_JSON} ${driftOf(expected, committed)}. Run \`npm run redirects:write\` and commit the result.`,
			);
			return 1;
		}
		console.info(`✓ ${VERCEL_JSON} matches ${URL_MAP}.`);
		return 0;
	} catch (error) {
		if (!(error instanceof ContractError)) throw error;
		console.error(`✗ ${error.message}`);
		return 1;
	}
}

// The cutover verifier and the kill-switch test import this module; only a
// direct run is the command.
if (import.meta.main) process.exitCode = run(process.argv.slice(2));
