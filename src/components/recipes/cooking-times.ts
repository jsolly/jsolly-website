// Kitchen cooking-times sheet: types, fail-closed parsing, search and tare
// math. The JSON is the editable source; this module never invents a time.
import { isArrayOf, isInteger, isRecord, isString } from "../../lib/guards.js";
import cookingTimesFile from "./cooking-times.json" with { type: "json" };

const COOKING_TIME_STATUSES = ["listed", "try", "prep"] as const;
type CookingTimeStatus = (typeof COOKING_TIME_STATUSES)[number];

interface CookingTimesCategory {
	readonly id: string;
	readonly name: string;
}

interface CookingTimesTare {
	readonly id: string;
	readonly name: string;
	readonly grams: number;
}

interface CookingTimeVariant {
	readonly id: string;
	readonly label: string;
	readonly minutes: number | null;
	readonly status: CookingTimeStatus;
	readonly notes: readonly string[];
}

interface CookingTimesFood {
	readonly id: string;
	readonly name: string;
	readonly category: string;
	readonly waterRatio: string | null;
	readonly aliases: readonly string[];
	readonly variants: readonly CookingTimeVariant[];
}

interface CookingTimesSheet {
	readonly appliance: string;
	readonly pressure: string;
	readonly applianceNote: string;
	readonly timeNote: string;
	readonly tryNote: string;
	readonly tareWeights: readonly CookingTimesTare[];
	readonly categories: readonly CookingTimesCategory[];
	readonly foods: readonly CookingTimesFood[];
}

const isStatus = (value: unknown): value is CookingTimeStatus =>
	value === "listed" || value === "try" || value === "prep";

const isMinutes = (value: unknown): value is number | null =>
	value === null || (isInteger(value) && value > 0);

function fail(message: string): never {
	throw new Error(`cooking-times.json: ${message}`);
}

function parseTare(value: unknown, index: number): CookingTimesTare {
	if (!isRecord(value)) fail(`tareWeights[${index}] must be an object`);
	const { id, name, grams } = value;
	if (!isString(id) || id === "") fail(`tareWeights[${index}].id`);
	if (!isString(name) || name === "") fail(`tareWeights[${index}].name`);
	if (!isInteger(grams) || grams <= 0) fail(`tareWeights[${index}].grams`);
	return { id, name, grams };
}

function parseCategory(value: unknown, index: number): CookingTimesCategory {
	if (!isRecord(value)) fail(`categories[${index}] must be an object`);
	const { id, name } = value;
	if (!isString(id) || id === "") fail(`categories[${index}].id`);
	if (!isString(name) || name === "") fail(`categories[${index}].name`);
	return { id, name };
}

function parseVariant(
	value: unknown,
	foodId: string,
	index: number,
): CookingTimeVariant {
	if (!isRecord(value)) fail(`${foodId}.variants[${index}] must be an object`);
	const { id, label, minutes, status, notes } = value;
	if (!isString(id) || id === "") fail(`${foodId}.variants[${index}].id`);
	if (!isString(label) || label === "")
		fail(`${foodId}.variants[${index}].label`);
	if (!isMinutes(minutes)) fail(`${foodId}.variants[${index}].minutes`);
	if (!isStatus(status)) fail(`${foodId}.variants[${index}].status`);
	if (!isArrayOf(notes, isString)) fail(`${foodId}.variants[${index}].notes`);
	if (status === "prep" && minutes !== null) {
		fail(`${foodId}.variants[${index}] prep rows have no minutes`);
	}
	if (status !== "prep" && minutes === null) {
		fail(`${foodId}.variants[${index}] needs minutes`);
	}
	return { id, label, minutes, status, notes };
}

function parseFood(
	value: unknown,
	index: number,
	categories: ReadonlySet<string>,
): CookingTimesFood {
	if (!isRecord(value)) fail(`foods[${index}] must be an object`);
	const { id, name, category, waterRatio, aliases, variants } = value;
	if (!isString(id) || id === "") fail(`foods[${index}].id`);
	if (!isString(name) || name === "") fail(`${id}.name`);
	if (!isString(category) || !categories.has(category)) {
		fail(`${id}.category`);
	}
	if (!(waterRatio === null || (isString(waterRatio) && waterRatio !== ""))) {
		fail(`${id}.waterRatio`);
	}
	if (!isArrayOf(aliases, isString)) fail(`${id}.aliases`);
	if (!Array.isArray(variants) || variants.length === 0) {
		fail(`${id}.variants`);
	}
	return {
		id,
		name,
		category,
		waterRatio,
		aliases,
		variants: variants.map((variant, variantIndex) =>
			parseVariant(variant, id, variantIndex),
		),
	};
}

/** Parse the kitchen sheet; throws when a field is missing or malformed. */
function parseCookingTimes(value: unknown): CookingTimesSheet {
	if (!isRecord(value)) fail("root must be an object");
	const {
		appliance,
		pressure,
		applianceNote,
		timeNote,
		tryNote,
		tareWeights,
		categories,
		foods,
	} = value;
	if (!isString(appliance) || appliance === "") fail("appliance");
	if (!isString(pressure) || pressure === "") fail("pressure");
	if (!isString(applianceNote) || applianceNote === "") fail("applianceNote");
	if (!isString(timeNote) || timeNote === "") fail("timeNote");
	if (!isString(tryNote) || tryNote === "") fail("tryNote");
	if (!Array.isArray(tareWeights) || tareWeights.length === 0) {
		fail("tareWeights");
	}
	if (!Array.isArray(categories) || categories.length === 0) fail("categories");
	if (!Array.isArray(foods) || foods.length === 0) fail("foods");
	const parsedCategories = categories.map(parseCategory);
	const categoryIds = new Set(parsedCategories.map(({ id }) => id));
	if (categoryIds.size !== parsedCategories.length) fail("duplicate category");
	const parsedFoods = foods.map((food, index) =>
		parseFood(food, index, categoryIds),
	);
	const foodIds = new Set(parsedFoods.map(({ id }) => id));
	if (foodIds.size !== parsedFoods.length) fail("duplicate food");
	return {
		appliance,
		pressure,
		applianceNote,
		timeNote,
		tryNote,
		tareWeights: tareWeights.map(parseTare),
		categories: parsedCategories,
		foods: parsedFoods,
	};
}

export const cookingTimes = parseCookingTimes(cookingTimesFile);

const normalize = (value: string) => value.trim().toLowerCase();

/** Whether a food or one of its variants matches the kitchen search. */
function foodMatchesQuery(
	food: CookingTimesFood,
	query: string,
	categoryName: string,
): boolean {
	const needle = normalize(query);
	if (needle === "") return true;
	const haystack = [
		food.name,
		food.category,
		categoryName,
		food.waterRatio ?? "",
		...food.aliases,
		...food.variants.flatMap((variant) => [
			variant.label,
			variant.status,
			variant.minutes === null ? "" : String(variant.minutes),
			...variant.notes,
		]),
	]
		.map(normalize)
		.join(" ");
	return haystack.includes(needle);
}

export function foodsForView(
	sheet: CookingTimesSheet,
	query: string,
	category: string,
): readonly CookingTimesFood[] {
	const names = new Map(sheet.categories.map(({ id, name }) => [id, name]));
	return sheet.foods.filter((food) => {
		if (category !== "all" && food.category !== category) return false;
		return foodMatchesQuery(food, query, names.get(food.category) ?? "");
	});
}

export function groupedFoods(
	sheet: CookingTimesSheet,
	foods: readonly CookingTimesFood[],
): readonly {
	category: CookingTimesCategory;
	foods: readonly CookingTimesFood[];
}[] {
	return sheet.categories.flatMap((category) => {
		const grouped = foods.filter((food) => food.category === category.id);
		return grouped.length === 0 ? [] : [{ category, foods: grouped }];
	});
}

export function variantTimeLabel(variant: CookingTimeVariant): string {
	if (variant.minutes === null) return "No time yet";
	const minutes = `${variant.minutes} min`;
	return variant.status === "try" ? `Try ${minutes}` : minutes;
}

/** Food weight after subtracting a vessel tare; null when the reading is short. */
export function foodWeightGrams(
	scaleGrams: number,
	tareGrams: number,
): number | null {
	if (!Number.isFinite(scaleGrams) || !Number.isFinite(tareGrams)) return null;
	const food = scaleGrams - tareGrams;
	return food < 0 ? null : food;
}
