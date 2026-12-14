import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "vitest";
import { z } from "zod";
import {
	LEGACY_PROJECT,
	parseUrlMap,
	type UrlRow,
} from "../../build/blogthedata-redirects.ts";
import { suiteFacts } from "../support/suite-facts.ts";
import { attribute, elementsUnder, parseHtml } from "./html-tree.ts";
import { DIST, distFileFor, distFiles } from "./pages.ts";

const SITE = "https://www.jsolly.com";

// fragment-ids.json: the fragment ids each old page offered.
const fragmentIdsSchema = z.strictObject({
	source_sha: z.string(),
	pages: z.record(z.string(), z.array(z.string())),
});

function legacyText(name: string): Promise<string> {
	return readFile(
		new URL(`../../${LEGACY_PROJECT}/${name}`, import.meta.url),
		"utf8",
	);
}

type DestinationLookup =
	| { old: string; path: string; problem?: undefined }
	| { old: string; problem: string; path?: undefined };

function destination(rows: readonly UrlRow[], old: string): DestinationLookup {
	const matches = rows.flatMap((row) =>
		row.action === "redirect-301" && row.source === old
			? [row.destination]
			: [],
	);
	const [match] = matches;
	if (matches.length !== 1 || match === undefined) {
		return { old, problem: `${matches.length} redirect-301 rows` };
	}
	const target = new URL(match);
	return target.origin === SITE
		? { old, path: target.pathname }
		: { old, problem: `redirects off ${SITE} (${target.href})` };
}

// Template content is outside document selectors; noscript is parsed.
function collectElementIds(html: string): ReadonlySet<string> {
	return new Set(
		[...elementsUnder(parseHtml(html))].flatMap(
			(element) => attribute(element, "id") ?? [],
		),
	);
}

const suite = suiteFacts(async () => {
	const files = await distFiles(DIST);
	if (!files.has("index.html")) {
		throw new Error("dist/ is required: run `npm run build` first");
	}
	const [{ rows: mapRows }, { pages: fragmentPages }] = await Promise.all([
		legacyText("url-map.json").then(parseUrlMap),
		legacyText("fragment-ids.json").then((text) =>
			fragmentIdsSchema.parse(JSON.parse(text)),
		),
	]);
	return { files, mapRows, fragmentPages };
});

it("every blogthedata.com 301 redirect destination exists exact-case in dist/", () => {
	const { files, mapRows } = suite();
	const paths = [
		...new Set(
			mapRows.flatMap((row) =>
				row.action === "redirect-301"
					? [new URL(row.destination).pathname]
					: [],
			),
		),
	];
	assert.ok(paths.length > 0, "url-map.json has redirect destinations");
	const missing = paths.filter((path) => !files.has(distFileFor(path)));
	assert.deepEqual(missing, [], "redirect destinations missing from dist/");
});

it("every old blogthedata.com fragment id still exists on the page its URL now redirects to", async () => {
	const { files, mapRows, fragmentPages } = suite();
	const oldPaths = Object.keys(fragmentPages);
	assert.ok(oldPaths.length > 0, "fragment-ids.json lists old pages");

	const mapped = oldPaths.map((old) => destination(mapRows, old));
	const unmapped = mapped.filter((page) => page.problem !== undefined);
	assert.deepEqual(
		unmapped,
		[],
		"each old page with fragment ids redirects to one jsolly.com page in url-map.json",
	);

	const resolved = mapped.flatMap((page) =>
		page.path === undefined
			? []
			: [{ old: page.old, path: page.path, file: distFileFor(page.path) }],
	);
	const missingPages = resolved
		.filter(({ file }) => !files.has(file))
		.map(({ path }) => path);
	assert.deepEqual(
		missingPages,
		[],
		"every legacy fragment destination exists in the completed migration",
	);

	const missing = (
		await Promise.all(
			resolved.map(async ({ old, path, file }) => {
				const html = await readFile(join(DIST, file), "utf8");
				const present = collectElementIds(html);
				return (fragmentPages[old] ?? [])
					.filter((id) => !present.has(id))
					.map((id) => `${old}#${id} -> ${path}#${id}`);
			}),
		)
	).flat();

	assert.deepEqual(missing, [], "old deep links that would lose their target");
});
