import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DefaultTreeAdapterTypes } from "parse5";
import { parse } from "parse5";
import { beforeAll, it } from "vitest";
import {
	destinationPaths,
	readLegacyJson,
} from "../../build/blogthedata-redirects.mjs";
import { DIST, distFileFor, distFiles } from "./pages.mjs";

const SITE = "https://www.jsolly.com";

interface RedirectRow {
	action: string;
	source: string;
	destination: string;
}

interface UrlMapJson {
	rows: RedirectRow[];
}

interface FragmentIdsJson {
	pages: Record<string, string[]>;
}

type DestinationLookup =
	| { old: string; path: string; problem?: undefined }
	| { old: string; problem: string; path?: undefined };

function destination(rows: RedirectRow[], old: string): DestinationLookup {
	const matches = rows.filter(
		(row) => row.action === "redirect-301" && row.source === old,
	);
	if (matches.length !== 1) {
		return { old, problem: `${matches.length} redirect-301 rows` };
	}
	const match = matches[0];
	if (!match) {
		return { old, problem: "0 redirect-301 rows" };
	}
	const target = new URL(match.destination);
	return target.origin === SITE
		? { old, path: target.pathname }
		: { old, problem: `redirects off ${SITE} (${target.href})` };
}

function collectElementIds(root: DefaultTreeAdapterTypes.Node): Set<string> {
	const present = new Set<string>();
	function visit(node: DefaultTreeAdapterTypes.Node): void {
		if ("attrs" in node) {
			const id = node.attrs.find((attr) => !attr.prefix && attr.name === "id");
			if (id) present.add(id.value);
		}
		// Template content is outside document selectors; noscript is parsed.
		if ("childNodes" in node) {
			for (const child of node.childNodes) visit(child);
		}
	}
	visit(root);
	return present;
}

let files: Set<string>;
let urlMap: UrlMapJson;
let fragmentPages: Record<string, string[]>;

beforeAll(async () => {
	files = await distFiles(DIST);
	urlMap = readLegacyJson("url-map.json");
	const fragments: FragmentIdsJson = readLegacyJson("fragment-ids.json");
	fragmentPages = fragments.pages;
	if (!files.has("index.html")) {
		throw new Error("dist/ is required: run `npm run build` first");
	}
});

it("every blogthedata.com 301 redirect destination exists exact-case in dist/", () => {
	const paths: string[] = destinationPaths(urlMap);
	assert.ok(paths.length > 0, "url-map.json has redirect destinations");
	const missing = paths.filter((path) => !files.has(distFileFor(path)));
	assert.deepEqual(missing, [], "redirect destinations missing from dist/");
});

it("every old blogthedata.com fragment id still exists on the page its URL now redirects to", async () => {
	const oldPaths = Object.keys(fragmentPages);
	assert.ok(oldPaths.length > 0, "fragment-ids.json lists old pages");

	const mapped = oldPaths.map((old) => destination(urlMap.rows, old));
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
				const present = collectElementIds(
					parse(html, { scriptingEnabled: false }),
				);
				return (fragmentPages[old] ?? [])
					.filter((id) => !present.has(id))
					.map((id) => `${old}#${id} -> ${path}#${id}`);
			}),
		)
	).flat();

	assert.deepEqual(missing, [], "old deep links that would lose their target");
});
