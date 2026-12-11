import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { afterAll as after, beforeAll as before, it } from "vitest";
import { browseResponse } from "../../../api/recipe-browse.mjs";
import { filterBrowseRecipes, parseBrowseParams } from "./recipe-browse.mjs";
import { browseLibraryPath } from "./recipe-browse-library.mjs";
import {
	buildBrowseLibrary,
	buildBrowseSearch,
} from "./recipe-browse-library.server.mjs";
import { browseSearchPath } from "./recipe-browse-search.mjs";
import data from "./recipe-data.server.mjs";
import { createBrowsePage } from "./recipe-summary.mjs";

const release = "a".repeat(40);
let directory;
let root;
let fragmentRoot;
const meals = data.recipes.filter((recipe) => recipe.type === "meal");
const card = (recipe) =>
	`<article class="recipe-card"><a data-recipe-id="${recipe.id}" href="/recipes/${recipe.id}/">${recipe.id}</a></article>`;

before(async () => {
	directory = await mkdtemp(join(tmpdir(), "recipe-browse-"));
	root = join(directory, "recipes");
	fragmentRoot = join(directory, "fragments");
	await mkdir(join(root, "meals"), { recursive: true });
	await mkdir(join(root, "data/summaries"), { recursive: true });
	await mkdir(join(root, "data/search"), { recursive: true });
	await mkdir(fragmentRoot, { recursive: true });
	await writeFile(
		join(directory, browseLibraryPath(release)),
		JSON.stringify(buildBrowseLibrary(data.recipes, release)),
	);
	await writeFile(
		join(directory, browseSearchPath(release)),
		JSON.stringify(buildBrowseSearch(data.recipes, release)),
	);
	await writeFile(
		join(directory, "release.json"),
		JSON.stringify({ sha: release }),
	);
	await writeFile(
		join(fragmentRoot, "meal.json"),
		JSON.stringify({
			release,
			cards: {
				4: Object.fromEntries(meals.map((recipe) => [recipe.id, card(recipe)])),
			},
		}),
	);
	await writeFile(
		join(root, "meals/index.html"),
		`<html><head><meta name="robots" content="index, follow"></head><body><astro-island><section class="meal-library"><div class="library-controls"><nav class="collection-options"></nav></div><noscript><form id="recipe-browse-form" action="/recipes/meals/"><input name="q"><input name="seed"></form></noscript><div id="meal-results"><div class="recipe-grid">${meals.slice(0, 6).map(card).join("")}</div><p class="no-results"></p></div></section></astro-island></body></html>`,
	);
});

after(async () => {
	await rm(directory, { recursive: true, force: true });
});

const request = (query = "", options = {}) =>
	new Request(
		`https://example.test/api/recipe-browse/?path=/recipes/meals/&${query}`,
		{ headers: { accept: "text/html" }, ...options },
	);

it("browse HTML rejects non-HTML, handles maintenance and gives HEAD no body", async () => {
	const notHtml = await browseResponse(
		request("", { headers: { accept: "application/json" } }),
		root,
		fragmentRoot,
	);
	assert.equal(notHtml.status, 406);

	const missing = await browseResponse(
		request(),
		join(directory, "missing/recipes"),
		fragmentRoot,
	);
	assert.equal(missing.status, 503);

	const old = process.env.MAINTENANCE_MODE;
	try {
		process.env.MAINTENANCE_MODE = "true";
		const maintenance = await browseResponse(request(), root, fragmentRoot);
		assert.equal(maintenance.status, 503);
	} finally {
		if (old === undefined) delete process.env.MAINTENANCE_MODE;
		else process.env.MAINTENANCE_MODE = old;
	}

	const head = await browseResponse(
		request("", { method: "HEAD", headers: { accept: "text/html" } }),
		root,
		fragmentRoot,
	);
	assert.equal(head.status, 200);
	assert.equal(await head.text(), "");
});

it("filter availability remains based on the full collection and current filters", () => {
	const state = parseBrowseParams(
		new URLSearchParams({ q: "zzznomatch", proteinChoice: "fish" }),
		data.recipes,
	);
	const result = createBrowsePage(data.recipes, "meal", state, release);
	assert.equal(result.total, 0);
	assert.equal(result.filterChoices.proteinChoice.chicken, true);
	assert.ok(result.filterChoices.shownAppliances.includes("Oven"));
	assert.ok(Object.keys(result.filterChoices.smoothieIngredients).length);
});

it("native pagination renders every recipe from private build fragments despite a six-card template", async () => {
	const ids = [];
	let query = "seed=native-pages";
	do {
		// biome-ignore lint/performance/noAwaitInLoops: each page supplies the next URL
		const response = await browseResponse(request(query), root, fragmentRoot);
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(response.headers.get("vary"), "Accept");
		const dom = new JSDOM(await response.text());
		const document = dom.window.document;
		const cards = [
			...document.querySelectorAll(".recipe-card [data-recipe-id]"),
		];
		assert.ok(cards.length <= 6);
		ids.push(...cards.map((link) => link.dataset.recipeId));
		assert.equal(document.querySelector("astro-island"), null);
		const next = [...document.querySelectorAll(".recipe-pagination a")].find(
			(link) => link.textContent === "Next recipes",
		);
		query = next
			? new URL(next.href, "https://example.test").searchParams.toString()
			: "";
		dom.window.close();
	} while (query);
	const expected = filterBrowseRecipes(
		data.recipes,
		"meal",
		parseBrowseParams(new URLSearchParams("seed=native-pages"), data.recipes),
	);
	assert.deepEqual(
		ids,
		expected.map((recipe) => recipe.id),
	);
	assert.equal(new Set(ids).size, meals.length);
});
