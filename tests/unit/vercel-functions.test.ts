// Every Vercel function under api/, shipped as Vercel's Node builder ships it
// (tests/support/vercel-functions.ts: each file compiled alone, import
// specifiers untouched), must load in plain Node without type stripping, and
// the browse function must answer a native search from the shipped files.
// The Edge middleware is bundled instead; tests/unit/edge-middleware.test.ts
// holds its graph to .js specifiers without import attributes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { z } from "zod";
import {
	renderBrowseFragments,
	writeBrowseFragments,
} from "../../src/components/recipes/recipe-browse-fragments.server.ts";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "../../src/components/recipes/recipe-browse-library.server.ts";
import { browseLibraryPath } from "../../src/components/recipes/recipe-browse-library.ts";
import { browseSearchPath } from "../../src/components/recipes/recipe-browse-search.ts";
import { loadRecipeLibrary } from "../../src/components/recipes/recipe-data.server.ts";
import { recipeBrowseDestination } from "../../src/lib/recipe-browse-route.ts";
import { releaseId } from "../support/release-id.ts";
import { shipFunctions } from "../support/vercel-functions.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const release = releaseId("5".repeat(40));
const { recipes } = loadRecipeLibrary();
const MEALS = recipes.filter((recipe) => recipe.type === "meal");
const CARD_ID = /data-recipe-id="(?<id>[^"]+)"/gu;
// The page a native submission on /recipes/ renders into, as the build
// writes it: its first cards, the noscript browse form and the results.
const LANDING_PAGE = `<html><head><meta name="robots" content="index, follow"></head><body><astro-island><section class="meal-library"><div class="library-controls"><nav class="collection-options"></nav></div><noscript><form id="recipe-browse-form" action="/recipes/"><input name="q"><input name="seed"></form></noscript><div id="meal-results"><div class="recipe-grid"></div><p class="no-results"></p></div></section></astro-island></body></html>`;

const answerLine = z.object({
	status: z.number(),
	type: z.string().nullable(),
	body: z.string(),
});

/** What a shipped module did in a fresh `node`: its exit status, output and, when asked, its answer. */
interface Run {
	readonly status: number | null;
	readonly stderr: string;
	readonly answer: z.infer<typeof answerLine> | null;
}

// Runs in the shipped deployment: imports the entry and, given a URL, sends
// its default export's fetch handler one HTML GET.
const RUNNER = `
const [entry, url] = process.argv.slice(1);
const loaded = await import(new URL(entry, "file://" + process.cwd() + "/"));
if (url) {
	const response = await loaded.default.fetch(new Request(url, { headers: { accept: "text/html" } }));
	console.log(JSON.stringify({ status: response.status, type: response.headers.get("content-type"), body: await response.text() }));
}
`;

let deployment = "";
let shipped: readonly string[] = [];

/** The shipped `entry` run in plain Node, without type stripping, from the deployment's root. */
function runShipped(entry: string, url?: string): Run {
	const { PATH = "" } = process.env;
	const result = spawnSync(
		process.execPath,
		[
			"--no-strip-types",
			"--input-type=module",
			"--eval",
			RUNNER,
			entry,
			...(url === undefined ? [] : [url]),
		],
		{
			cwd: deployment,
			encoding: "utf8",
			env: {
				PATH,
				VERCEL_ENV: "production",
				MAINTENANCE_MODE: "false",
			},
		},
	);
	const output = result.stdout.trim();
	return {
		status: result.status,
		stderr: result.stderr,
		answer: output ? answerLine.parse(JSON.parse(output)) : null,
	};
}

beforeAll(async () => {
	deployment = await mkdtemp(join(tmpdir(), "vercel-functions-"));
	const api = await readdir(join(ROOT, "api"), { recursive: true });
	const entries = api
		.filter((name) => /\.(?:ts|mts|js|mjs)$/u.test(name))
		.map((name) => `api/${name}`);
	shipped = await shipFunctions(ROOT, entries, deployment);
	// The deployment's built files the browse function reads.
	const dist = join(deployment, "dist");
	await mkdir(join(dist, "recipes/data/summaries"), { recursive: true });
	await mkdir(join(dist, "recipes/data/search"), { recursive: true });
	await writeFile(join(dist, "release.json"), JSON.stringify({ sha: release }));
	await writeFile(join(dist, "recipes/index.html"), LANDING_PAGE);
	await writeFile(
		join(dist, browseLibraryPath(release)),
		JSON.stringify(buildBrowseLibrary(recipes, release)),
	);
	await writeFile(
		join(dist, browseSearchPath(release)),
		JSON.stringify(buildBrowseSearch(recipes, release)),
	);
	await writeBrowseFragments(
		deployment,
		"meal",
		renderBrowseFragments(
			({ recipe }) =>
				`<article class="recipe-card"><a data-recipe-id="${recipe.id}">${recipe.title}</a></article>`,
			recipes,
			"meal",
			release,
		),
	);
});

afterAll(async () => {
	if (deployment) await rm(deployment, { recursive: true, force: true });
});

describe("Vercel functions as Vercel's Node builder ships them", () => {
	it("ships every api/ function", () => {
		assert.deepEqual(
			[...shipped].sort((a, b) => a.localeCompare(b)),
			["api/client-error.js", "api/recipe-browse.js"],
		);
	});

	it("loads each shipped entry in plain Node", () => {
		assert.deepEqual(
			shipped
				.map((entry) => ({ entry, ...runShipped(entry) }))
				.filter(({ status }) => status !== 0)
				.map(({ entry, stderr }) => `${entry}: ${stderr}`),
			[],
		);
	});

	it("answers a native /recipes/?browse=1 search for salmon with the salmon meals", () => {
		const submission = new URL("https://www.jsolly.com/recipes/");
		submission.search = new URLSearchParams({
			browse: "1",
			q: "salmon",
		}).toString();
		const url = recipeBrowseDestination(new Request(submission));
		assert.ok(url, "the middleware sends the submission to the function");
		const { status, stderr, answer } = runShipped(
			"api/recipe-browse.js",
			url.href,
		);
		assert.equal(status, 0, stderr);
		const cards = [...(answer?.body ?? "").matchAll(CARD_ID)].map((match) => {
			const { id } = match.groups ?? {};
			return id;
		});
		// Meals that name salmon in their title or an ingredient.
		const salmon = MEALS.filter(({ title, ingredients }) =>
			[title, ...ingredients.map(({ name }) => name)].some((text) =>
				text.toLowerCase().includes("salmon"),
			),
		).map(({ id }) => id);
		assert.deepEqual(
			{
				status: answer?.status,
				type: answer?.type,
				shown: cards.length > 0,
				notSalmon: cards.filter(
					(id) => id === undefined || !salmon.includes(id),
				),
			},
			{
				status: 200,
				type: "text/html; charset=utf-8",
				shown: true,
				notSalmon: [],
			},
		);
	});
});
