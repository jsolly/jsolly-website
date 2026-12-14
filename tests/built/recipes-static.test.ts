import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { it } from "vitest";
import { z } from "zod";
import { markdownHtmlFacts } from "./markdown-html.mjs";
import {
	type CanonicalRecipe,
	DIST,
	fileExists,
	loadCanonicalRecipes,
	readBuiltDocument,
	readRobotsMeta,
} from "./recipes-helpers.ts";

const COLLECTIONS = [
	{ slug: "meals", type: "meal" },
	{ slug: "smoothies", type: "smoothie" },
] as const;

const WHITESPACE = /\s+/u;
const UNRESOLVED_QUANTITY = /\{\{/u;
const QUANTITY_TEMPLATE = /\{\{[^}]+\}\}/u;
const INGREDIENT_PRODUCTION_WORDS = /\b(?:organic|conventional)\b\s*/giu;
const INGREDIENT_SECTION = /## Ingredients\n(?<body>[\s\S]*?)(?=\n## |$)/u;
const COOK_SECTION = /## Cook\n(?<body>[\s\S]*?)(?=\n## |$)/u;
const SEARCH_SECTION_HEADING =
	"\n\n## Search\n\nThis site has a search endpoint:";
const SMOOTHIE_SAFETY =
	"Wash fresh produce and use a clean blender. Keep yogurt and finished smoothies chilled.";
const MEAL_SAFETY =
	"Prepare cold sides first. Keep raw-poultry tools separate; use clean serving utensils. Probe more than one thick piece. A timer is not a doneness test.";

const itemListJsonLd = z.object({
	"@type": z.string().optional(),
	itemListElement: z
		.array(z.object({ position: z.number(), url: z.string() }))
		.optional(),
});

const assistantLibrary = z.object({
	schemaVersion: z.number(),
	recipes: z.array(z.object({ recipeId: z.string(), title: z.string() })),
});

function literalFragments(value: string): string[] {
	return value
		.split(QUANTITY_TEMPLATE)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

function recipeMarkdownGaps(
	markdown: string,
	recipe: CanonicalRecipe,
): string[] {
	const gaps: string[] = [];
	const check = (condition: boolean, message: string) => {
		if (!condition) gaps.push(message);
	};
	check(
		!UNRESOLVED_QUANTITY.test(markdown),
		`${recipe.id} resolves every cooking quantity`,
	);
	const { body: ingredientsBody = "" } =
		INGREDIENT_SECTION.exec(markdown)?.groups ?? {};
	const { body: cookBody = "" } = COOK_SECTION.exec(markdown)?.groups ?? {};

	for (const ingredient of recipe.ingredients) {
		const displayName = ingredient.name
			.replace(INGREDIENT_PRODUCTION_WORDS, "")
			.trim();
		const hasLine = ingredientsBody
			.split("\n")
			.some((line) => line.startsWith("- ") && line.includes(displayName));
		check(hasLine, `${recipe.id} retains ingredient ${ingredient.name}`);
		for (const detail of [ingredient.state, ingredient.note].filter(Boolean)) {
			for (const fragment of literalFragments(detail)) {
				check(
					ingredientsBody.includes(fragment),
					`${recipe.id} retains ingredient detail fragment "${fragment}"`,
				);
			}
		}
	}

	for (const [index, step] of recipe.steps.entries()) {
		check(
			cookBody.includes(`${index + 1}. **${step.title}.**`),
			`${recipe.id} retains cooking step ${index + 1} heading`,
		);
		for (const fragment of literalFragments(step.text)) {
			check(
				cookBody.includes(fragment),
				`${recipe.id} retains cooking step ${index + 1} text`,
			);
		}
	}

	const expectedSafety =
		recipe.safety ??
		(recipe.type === "smoothie" ? SMOOTHIE_SAFETY : MEAL_SAFETY);
	check(
		cookBody.includes(expectedSafety),
		`${recipe.id} retains safety instructions`,
	);

	for (const limit of recipe.limitations) {
		for (const fragment of literalFragments(limit)) {
			check(
				markdown.includes(fragment),
				`${recipe.id} retains cooking limit "${fragment}"`,
			);
		}
	}
	return gaps;
}

it("/recipes/all/ links every published recipe in canonical order with ItemList JSON-LD, sitemap entry, and zero islands", async () => {
	const { recipes } = await loadCanonicalRecipes();
	const actual = await readBuiltDocument("recipes/all", (document) => {
		const scripts = [
			...document.querySelectorAll('script[type="application/ld+json"]'),
		].map(({ textContent }) =>
			itemListJsonLd.parse(JSON.parse(textContent ?? "{}")),
		);
		return {
			links: [...document.querySelectorAll(".recipe-catalog a")].map((link) =>
				link.getAttribute("href"),
			),
			items: scripts.find((entry) => entry["@type"] === "ItemList"),
			canonical: [...document.querySelectorAll("link")]
				.find((link) => link.getAttribute("rel") === "canonical")
				?.getAttribute("href"),
			islands: document.querySelectorAll(".recipe-catalog astro-island").length,
		};
	});

	const expected = ["meal", "smoothie"].flatMap((type) =>
		recipes
			.filter((recipe) => recipe.type === type)
			.map(({ id }) => `/recipes/${id}/`),
	);
	assert.deepEqual(actual.links, expected);
	assert.equal(actual.canonical, "https://www.jsolly.com/recipes/all/");
	assert.equal(actual.islands, 0);
	assert.ok(
		actual.items?.itemListElement,
		"the recipe layout forwards the catalog ItemList into its head",
	);
	assert.deepEqual(
		actual.items.itemListElement.map(({ position, url }) => [position, url]),
		expected.map((href, index) => [index + 1, `https://www.jsolly.com${href}`]),
	);

	const sitemap = new JSDOM(
		await readFile(join(DIST, "sitemap-0.xml"), "utf8"),
		{ contentType: "application/xml" },
	);
	try {
		const locations = new Set(
			[...sitemap.window.document.querySelectorAll("loc")].map(
				({ textContent }) => textContent,
			),
		);
		assert.ok(locations.has("https://www.jsolly.com/recipes/all/"));
	} finally {
		sitemap.window.close();
	}
});

it("/recipes/ landing and collection pages keep overview links, legacy anchors, 200 KB HTML budgets, and 6-card initial SSR", async () => {
	const { recipes } = await loadCanonicalRecipes();
	const landingHtml = await readFile(join(DIST, "recipes/index.html"), "utf8");
	assert.ok(
		Buffer.byteLength(landingHtml) <= 200_000,
		"the recipe landing HTML fits the 200 KB initial HTML budget",
	);

	const landing = await readBuiltDocument("recipes", (document) => ({
		headings: document.querySelectorAll("h1:not(.print-title)").length,
		hero: document.querySelectorAll(".article-hero, #print-article").length,
		openRecipes: document.querySelectorAll(".recipe-detail").length,
		collections: [
			...document.querySelectorAll(".collection-overview h2 a"),
		].map((link) => link.getAttribute("href")),
		index: document.querySelector('main a[href="/recipes/all/"]')?.textContent,
		legacy: ["easy-meals--smoothies", "meal-results", "about-author"].map(
			(id) => Boolean(document.querySelector(`#${id}`)),
		),
		canonical: [...document.querySelectorAll("link")]
			.find((link) => link.getAttribute("rel") === "canonical")
			?.getAttribute("href"),
	}));

	assert.deepEqual(landing, {
		headings: 1,
		hero: 0,
		openRecipes: 0,
		collections: ["/recipes/meals/", "/recipes/smoothies/"],
		index: `Browse all ${recipes.length} recipes`,
		legacy: [true, true, true],
		canonical: "https://www.jsolly.com/recipes/",
	});

	const collections = await Promise.all(
		COLLECTIONS.map(async ({ slug, type }) => {
			const expected = recipes
				.filter((recipe) => recipe.type === type)
				.slice(0, 6);
			const html = await readFile(
				join(DIST, "recipes", slug, "index.html"),
				"utf8",
			);
			assert.ok(
				Buffer.byteLength(html) <= 200_000,
				`${slug} HTML fits the 200 KB initial HTML budget`,
			);
			const facts = markdownHtmlFacts(html);
			assert.deepEqual(
				new Set(facts.openLinks),
				new Set(expected.map((recipe) => `/recipes/${recipe.id}/`)),
				`${slug} links its first six recipes directly to canonical URLs`,
			);
			const page = await readBuiltDocument(`recipes/${slug}`, (document) => ({
				hasCatalogLink: Boolean(
					document.querySelector('main a[href="/recipes/all/"]'),
				),
				printMeals: document.querySelectorAll(".print-meal").length,
				cards: document.querySelectorAll(".recipe-card").length,
				linked: expected.filter(
					(recipe) =>
						document.querySelectorAll(
							`a.title-button[href^="/recipes/${recipe.id}/"]`,
						).length === 1,
				).length,
			}));
			return { slug, ...page, expected: expected.length };
		}),
	);

	assert.deepEqual(
		collections,
		collections.map(({ slug, expected }) => ({
			slug,
			hasCatalogLink: true,
			printMeals: 0,
			cards: expected,
			linked: expected,
			expected,
		})),
		"each collection starts with the first six canonical recipes",
	);
});

it("representative meal and smoothie pages render complete SSR bodies and every recipe image exists in dist/", async () => {
	const { recipes } = await loadCanonicalRecipes();
	const representatives = COLLECTIONS.map(({ type }) => {
		const match = recipes.find((recipe) => recipe.type === type);
		assert.ok(match, `canonical ${type} exists`);
		return match;
	});

	const details = await Promise.all(
		representatives.map(async (recipe) => {
			const page = await readBuiltDocument(
				`recipes/${recipe.id}`,
				(document) => {
					const body =
						document.querySelector(".recipe-body")?.textContent ?? "";
					return {
						detail: document.querySelectorAll(".recipe-detail").length,
						flow: document.querySelectorAll(".recipe-body .trn-table").length,
						disclosure: document.querySelectorAll("details.nutrient-disclosure")
							.length,
						photo: document
							.querySelector(".recipe-photo img")
							?.getAttribute("src"),
						missingIngredients: recipe.ingredients
							.filter((ingredient) => !body.includes(ingredient.name))
							.map((ingredient) => ingredient.name),
					};
				},
			);
			return { id: recipe.id, ...page };
		}),
	);

	assert.deepEqual(
		details,
		representatives.map((recipe) => ({
			id: recipe.id,
			detail: 1,
			flow: 1,
			disclosure: 1,
			photo: recipe.image.src,
			missingIngredients: [],
		})),
	);

	const images = await Promise.all(
		recipes.map(async (recipe) => {
			const candidates = [recipe.image.cardSrcset, recipe.image.detailSrcset]
				.flatMap((srcset) => srcset.split(","))
				.map((candidate) => candidate.trim().split(WHITESPACE)[0] ?? "")
				.filter((candidate) => candidate.length > 0);
			const present = await Promise.all(
				candidates.map((candidate) => fileExists(join(DIST, candidate))),
			);
			return {
				id: recipe.id,
				missingImages: candidates.filter(
					(_candidate, index) => !present[index],
				),
			};
		}),
	);

	assert.deepEqual(
		images,
		recipes.map((recipe) => ({ id: recipe.id, missingImages: [] })),
		"every recipe's srcset images exist in dist/",
	);
});

it("assistant downloads match canonical recipes, exclude retired IDs, and /recipes/saved/ is built as noindex", async () => {
	const { recipes, retired } = await loadCanonicalRecipes();
	const library = assistantLibrary.parse(
		JSON.parse(
			await readFile(join(DIST, "recipes/data/recipe-library.json"), "utf8"),
		),
	);
	assert.equal(library.schemaVersion, 2);
	assert.deepEqual(
		library.recipes.map((entry) => entry.recipeId),
		recipes.map((recipe) => recipe.id),
	);
	const libraryIds = new Set(library.recipes.map((entry) => entry.recipeId));
	for (const entry of retired) {
		assert.equal(
			libraryIds.has(entry.id),
			false,
			`retired recipe ${entry.id} is absent from recipe-library.json`,
		);
	}

	const guide = await readFile(join(DIST, "llms.txt"), "utf8");
	assert.ok(
		guide.includes("https://www.jsolly.com/recipes/data/recipe-library.json"),
	);

	const markdownLibraryPath = join(DIST, "recipes/data/recipe-library.md");
	assert.ok(await fileExists(markdownLibraryPath), "recipe-library.md ships");
	const markdownLibrary = await readFile(markdownLibraryPath, "utf8");
	for (const recipe of recipes.slice(0, 5)) {
		assert.ok(
			markdownLibrary.includes(recipe.title),
			`recipe-library.md includes ${recipe.title}`,
		);
	}
	for (const entry of retired) {
		assert.equal(
			markdownLibrary.includes(`# ${entry.title}`),
			false,
			`retired recipe ${entry.id} is absent from recipe-library.md`,
		);
	}

	assert.ok(
		await fileExists(join(DIST, "recipes/saved/index.html")),
		"/recipes/saved/ exists in dist/",
	);
	const savedRobots = await readRobotsMeta("recipes/saved");
	assert.ok(
		savedRobots?.includes("noindex"),
		`/recipes/saved/ carries noindex robots meta (got ${String(savedRobots)})`,
	);
});

it("published and retired recipe Markdown siblings retain canonical cooking content, uncertainty, retired notices, and Context7 Search", async () => {
	const { recipes, retired } = await loadCanonicalRecipes();

	await Promise.all(
		recipes.map(async (recipe) => {
			const facts = markdownHtmlFacts(
				await readFile(join(DIST, `recipes/${recipe.id}/index.html`), "utf8"),
			);
			assert.equal(facts.related, "/recipes/data/recipe-library.json");
			assert.equal(facts.alternate, `/recipes/${recipe.id}.md`);
			assert.equal(facts.image, `https://www.jsolly.com${recipe.image.src}`);
			assert.equal(facts.imageAlt, recipe.image.alt);
			assert.equal(facts.title, recipe.title);
			assert.equal(facts.bodyText.includes("Download Markdown"), false);
			assert.equal(facts.bodyText.includes("Download JSON"), false);

			const markdown = await readFile(
				join(DIST, `recipes/${recipe.id}.md`),
				"utf8",
			);
			assert.deepEqual(recipeMarkdownGaps(markdown, recipe), []);
			assert.ok(markdown.includes(recipe.title), recipe.id);
			assert.match(
				markdown,
				/\b4\s+(?:adult servings|portions)\b/u,
				`${recipe.id} documents 4 servings`,
			);
			assert.ok(
				markdown.includes("US imperial measures"),
				`${recipe.id} documents US measures`,
			);
			assert.ok(
				markdown.includes(recipe.image.src),
				`${recipe.id} retains its illustration`,
			);
			assert.ok(
				markdown.includes(recipe.image.caption),
				`${recipe.id} retains its illustration disclosure`,
			);
			assert.ok(
				markdown.includes(`https://www.jsolly.com/recipes/${recipe.id}/`),
			);
			assert.ok(
				markdown.includes(
					"canonical four-serving recipe with ingredient measurement equivalents shown together",
				),
			);
			assert.ok(
				markdown.includes(
					"query parameters do not change this static Markdown",
				),
			);
			for (const source of recipe.sources) {
				assert.ok(
					markdown.includes(source.url),
					`${recipe.id} retains ${source.url}`,
				);
			}
			assert.ok(
				markdown.includes(recipe.sourceRecipe?.nutritionBasis ?? ""),
				`${recipe.id} retains nutrition uncertainty`,
			);
			assert.ok(
				markdown.includes(SEARCH_SECTION_HEADING),
				`${recipe.id} ends with Context7 Search section`,
			);
		}),
	);

	await Promise.all(
		retired.map(async (entry) => {
			const markdown = await readFile(
				join(DIST, `recipes/${entry.id}.md`),
				"utf8",
			);
			assert.ok(
				markdown.includes(`# ${entry.title}`),
				`retired ${entry.id} keeps title`,
			);
			assert.ok(
				markdown.includes("no longer in the keto collection"),
				`retired ${entry.id} explains retirement`,
			);
			assert.equal(
				markdown.includes("## Ingredients"),
				false,
				`retired ${entry.id} omits ingredients`,
			);
			assert.equal(
				markdown.includes("## Cook"),
				false,
				`retired ${entry.id} omits cooking steps`,
			);
			assert.equal(
				entry.replacementId === null ||
					markdown.includes(
						`https://www.jsolly.com/recipes/${entry.replacementId}/`,
					),
				true,
				`retired ${entry.id} links replacement ${String(entry.replacementId)}`,
			);
			assert.ok(
				markdown.includes(SEARCH_SECTION_HEADING),
				`retired ${entry.id} ends with Context7 Search section`,
			);
		}),
	);
});
