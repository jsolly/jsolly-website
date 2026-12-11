import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "parse5";
import { it } from "vitest";
import { DIST, exists } from "./pages.mjs";

const SITE = "https://www.jsolly.com";
const FRAGMENTS = new URL(
	"../../legacy/blogthedata/fragment-ids.json",
	import.meta.url,
);
const URL_MAP = new URL(
	"../../legacy/blogthedata/url-map.json",
	import.meta.url,
);

async function readJson(url) {
	return JSON.parse(await readFile(url, "utf8"));
}

// The jsolly.com path each old page 301s to, or why it has none: an old page
// with fragments needs exactly one redirect row, onto jsolly.com.
function destination(rows, old) {
	const matches = rows.filter(
		(row) => row.action === "redirect-301" && row.source === old,
	);
	if (matches.length !== 1) {
		return { old, problem: `${matches.length} redirect-301 rows` };
	}
	const target = new URL(matches[0].destination);
	return target.origin === SITE
		? { old, path: target.pathname }
		: { old, problem: `redirects off ${SITE} (${target.href})` };
}

// Compares the recorded fragment ids (`pages`, old path to ids) with the
// built pages under `distRoot`, following the url-map.json `rows`. Returns the
// old pages without a single jsolly.com redirect, the old deep links whose
// target id is missing, the missing destination pages, and how many pages and ids were checked.
async function compareFragments(pages, rows, distRoot) {
	const mapped = Object.keys(pages).map((old) => destination(rows, old));
	const unmapped = mapped.filter((page) => page.problem);
	const built = await Promise.all(
		mapped
			.filter((page) => !page.problem)
			.map(async (page) => {
				const file = join(
					distRoot,
					page.path.endsWith("/") ? `${page.path}index.html` : page.path,
				);
				return { ...page, file, landed: await exists(file) };
			}),
	);
	const landed = built.filter((page) => page.landed);
	const missing = (
		await Promise.all(
			landed.map(async ({ old, path, file }) => {
				const present = new Set();
				function visit(node) {
					const id = node.attrs?.find(
						(attr) => !attr.prefix && attr.name === "id",
					);
					if (id) present.add(id.value);
					// Template content is outside document selectors; noscript is parsed.
					for (const child of node.childNodes ?? []) visit(child);
				}
				visit(parse(await readFile(file, "utf8"), { scriptingEnabled: false }));
				return pages[old]
					.filter((id) => !present.has(id))
					.map((id) => `${old}#${id} -> ${path}#${id}`);
			}),
		)
	).flat();
	return {
		unmapped,
		missing,
		landed: landed.length,
		missingPages: built.filter((page) => !page.landed).map((page) => page.path),
		ids: landed.reduce((sum, { old }) => sum + pages[old].length, 0),
	};
}

it("every old blogthedata.com fragment id still exists on the page its URL now redirects to", async () => {
	assert.ok(
		await exists(join(DIST, "index.html")),
		"dist/ is required: run `npm run build` first",
	);
	const [{ pages }, { rows }] = await Promise.all([
		readJson(FRAGMENTS),
		readJson(URL_MAP),
	]);
	assert.ok(Object.keys(pages).length > 0, "fragment-ids.json lists old pages");
	const result = await compareFragments(pages, rows, DIST);
	assert.deepEqual(
		result.unmapped,
		[],
		"each old page with fragment ids redirects to one jsolly.com page in url-map.json",
	);
	assert.deepEqual(
		result.missingPages,
		[],
		"every legacy fragment destination exists in the completed migration",
	);
	console.info(`checked ${result.ids} ids on ${result.landed} pages`);
	assert.deepEqual(
		result.missing,
		[],
		"old deep links that would lose their target",
	);
});
