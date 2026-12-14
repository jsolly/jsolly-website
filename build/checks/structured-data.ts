// The structured data (JSON-LD) search engines read for rich results:
// - every block parses and names schema.org, every jsolly.com URL in it is
//   served, and every {"@id"} reference names a node on the same page;
// - each published post has one BlogPosting with its title and dates;
// - each published recipe has one Recipe with its title, ingredients, steps,
//   exact total time and per-serving calories, and no other page has one;
// - each breadcrumb list matches the trail the page shows.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { markdownForPath } from "../../src/content/agent-pages.ts";
import { isRecord } from "../../src/lib/guards.ts";
import { JSOLLY_ORIGIN } from "../blogthedata-redirects.ts";
import {
	type BuiltSite,
	type Crumb,
	fileFor,
	ROOT,
	urlFor,
} from "./built-site.ts";
import type { PostFacts } from "./posts.ts";

const RECIPES = "src/components/recipes/recipes.json";
const SCHEMA_ORG = "https://schema.org";

const recipeFacts = z.object({
	recipes: z.array(
		z.object({
			id: z.string(),
			title: z.string(),
			type: z.enum(["meal", "smoothie"]),
			totalMin: z.number(),
			totalMax: z.number(),
			ingredients: z.array(z.unknown()),
			nutrition: z.object({ kcal: z.number() }),
		}),
	),
});
type RecipeFacts = z.infer<typeof recipeFacts>["recipes"][number];

const blogPosting = z.object({
	headline: z.string(),
	datePublished: z.string(),
	dateModified: z.string(),
	mainEntityOfPage: z.object({ "@id": z.string() }),
});
const recipe = z.object({
	name: z.string(),
	url: z.string(),
	totalTime: z.string().optional(),
	recipeIngredient: z.array(z.string()),
	recipeInstructions: z.array(z.unknown()).min(1),
	nutrition: z.object({ calories: z.string() }),
});
const breadcrumbList = z.object({
	itemListElement: z.array(
		z.object({ position: z.number(), name: z.string(), item: z.string() }),
	),
});

type Node = Readonly<Record<string, unknown>>;

/** A page's JSON-LD nodes: each block, or each node of a block's @graph. */
function nodesOf(blocks: readonly unknown[]): Node[] {
	return blocks.flatMap((block) => {
		if (!isRecord(block)) return [];
		const graph = block["@graph"];
		return Array.isArray(graph) ? graph.filter(isRecord) : [block];
	});
}

function* stringsAndReferences(
	value: unknown,
): Generator<{ string: string } | { reference: string }> {
	if (typeof value === "string") yield { string: value };
	else if (Array.isArray(value))
		for (const item of value) yield* stringsAndReferences(item);
	else if (isRecord(value)) {
		const keys = Object.keys(value);
		const id = value["@id"];
		if (keys.length === 1 && typeof id === "string") {
			yield { reference: id };
			return;
		}
		for (const item of Object.values(value)) yield* stringsAndReferences(item);
	}
}

const served = (site: BuiltSite, url: URL) =>
	site.files.has(fileFor(url.pathname)) ||
	(url.pathname.endsWith(".md") &&
		markdownForPath(url.pathname.slice(0, -".md".length), JSOLLY_ORIGIN) !==
			null);

/** Parse, context, URL and reference problems of one page's blocks. */
function blockProblems(
	site: BuiltSite,
	file: string,
	raw: readonly string[],
): { blocks: unknown[]; problems: string[] } {
	const problems: string[] = [];
	const blocks = raw.flatMap((text) => {
		try {
			const block: unknown = JSON.parse(text);
			if (!isRecord(block) || block["@context"] !== SCHEMA_ORG)
				problems.push(`${file}: a JSON-LD block does not name ${SCHEMA_ORG}`);
			return [block];
		} catch {
			problems.push(`${file}: a JSON-LD block is not valid JSON`);
			return [];
		}
	});
	const defined = new Set(
		nodesOf(blocks).flatMap((node) =>
			typeof node["@id"] === "string" && Object.keys(node).length > 1
				? [node["@id"]]
				: [],
		),
	);
	for (const found of stringsAndReferences(blocks)) {
		if ("reference" in found) {
			if (!defined.has(found.reference))
				problems.push(
					`${file}: JSON-LD refers to ${found.reference}, defined nowhere on the page`,
				);
			continue;
		}
		if (!found.string.startsWith(`${JSOLLY_ORIGIN}/`)) continue;
		const url = new URL(found.string);
		if (!served(site, url))
			problems.push(
				`${file}: JSON-LD names ${url.pathname}, which the site does not serve`,
			);
	}
	return { blocks, problems };
}

function postProblems(
	file: string,
	nodes: readonly Node[],
	post: PostFacts,
): string[] {
	const found = nodes.filter((node) => node["@type"] === "BlogPosting");
	if (found.length !== 1)
		return [`${file}: ${found.length} BlogPosting blocks, expected 1`];
	const parsed = blogPosting.safeParse(found[0]);
	if (!parsed.success) return [`${file}: BlogPosting ${parsed.error.message}`];
	const posting = parsed.data;
	const fields: readonly [string, string, string][] = [
		["headline", posting.headline, post.title],
		["datePublished", posting.datePublished, post.published.toISOString()],
		["dateModified", posting.dateModified, post.updated.toISOString()],
		["mainEntityOfPage", posting.mainEntityOfPage["@id"], urlFor(file).href],
	];
	return fields.flatMap(([field, actual, expected]) =>
		actual === expected
			? []
			: [`${file}: BlogPosting ${field} is ${actual}, expected ${expected}`],
	);
}

function recipeProblems(
	file: string,
	nodes: readonly Node[],
	facts: RecipeFacts,
): string[] {
	const found = nodes.filter((node) => node["@type"] === "Recipe");
	if (found.length !== 1)
		return [`${file}: ${found.length} Recipe blocks, expected 1`];
	const parsed = recipe.safeParse(found[0]);
	if (!parsed.success) return [`${file}: Recipe ${parsed.error.message}`];
	const data = parsed.data;
	const problems: string[] = [];
	if (data.name !== facts.title)
		problems.push(
			`${file}: Recipe name is ${data.name}, expected ${facts.title}`,
		);
	if (data.url !== urlFor(file).href)
		problems.push(`${file}: Recipe url is ${data.url}`);
	if (data.recipeIngredient.length !== facts.ingredients.length)
		problems.push(
			`${file}: Recipe lists ${data.recipeIngredient.length} ingredients, the recipe has ${facts.ingredients.length}`,
		);
	// A time range is no exact duration, so only an exact total is published.
	const totalTime =
		facts.totalMin === facts.totalMax ? `PT${facts.totalMin}M` : undefined;
	if (data.totalTime !== totalTime)
		problems.push(
			`${file}: Recipe totalTime is ${data.totalTime}, expected ${totalTime}`,
		);
	// A meal's calories are per base serving; a smoothie's are per glass.
	const calories = `${Math.round(facts.nutrition.kcal)} kcal`;
	if (facts.type === "meal" && data.nutrition.calories !== calories)
		problems.push(
			`${file}: Recipe calories are ${data.nutrition.calories}, expected ${calories}`,
		);
	return problems;
}

function breadcrumbProblems(
	file: string,
	nodes: readonly Node[],
	visible: readonly Crumb[] | null,
): string[] {
	const lists = nodes.filter((node) => node["@type"] === "BreadcrumbList");
	if (visible === null)
		return lists.length === 0
			? []
			: [`${file}: a BreadcrumbList but no visible breadcrumb trail`];
	if (lists.length !== 1)
		return [`${file}: ${lists.length} BreadcrumbList blocks, expected 1`];
	const parsed = breadcrumbList.safeParse(lists[0]);
	if (!parsed.success)
		return [`${file}: BreadcrumbList ${parsed.error.message}`];
	const page = urlFor(file).href;
	const shown = visible.map(({ name, href }, index) => ({
		position: index + 1,
		name,
		item: href ?? page,
	}));
	const listed = parsed.data.itemListElement;
	return JSON.stringify(listed) === JSON.stringify(shown)
		? []
		: [
				`${file}: BreadcrumbList ${JSON.stringify(listed)} differs from the visible trail ${JSON.stringify(shown)}`,
			];
}

export async function structuredDataProblems(
	site: BuiltSite,
	posts: readonly PostFacts[],
): Promise<string[]> {
	const recipes = new Map(
		recipeFacts
			.parse(JSON.parse(await readFile(join(ROOT, RECIPES), "utf8")))
			.recipes.map((facts) => [`recipes/${facts.id}/index.html`, facts]),
	);
	const published = new Map(
		posts
			.filter((post) => !post.draft)
			.map((post) => [`blog/${post.slug}/index.html`, post]),
	);
	const problems: string[] = [];
	for (const file of [...recipes.keys(), ...published.keys()])
		if (!site.pages.has(file)) problems.push(`${file} was not built`);
	for (const [file, page] of site.pages) {
		const { blocks, problems: found } = blockProblems(site, file, page.jsonLd);
		problems.push(...found);
		const nodes = nodesOf(blocks);
		const post = published.get(file);
		const facts = recipes.get(file);
		if (post !== undefined) problems.push(...postProblems(file, nodes, post));
		else if (nodes.some((node) => node["@type"] === "BlogPosting"))
			problems.push(
				`${file}: a BlogPosting on a page that is no published post`,
			);
		if (facts !== undefined)
			problems.push(...recipeProblems(file, nodes, facts));
		else if (nodes.some((node) => node["@type"] === "Recipe"))
			problems.push(`${file}: a Recipe on a page that is no published recipe`);
		problems.push(...breadcrumbProblems(file, nodes, page.breadcrumbs));
	}
	return problems;
}
