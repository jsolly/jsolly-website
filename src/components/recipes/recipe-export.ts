import { BASE_SERVINGS, mealLeftovers, recipeDisclaimer } from "./constants.js";
import { ingredientText } from "./cooking-notes.js";
import { cookingText } from "./cooking-quantities.js";
import {
	type IngredientMeasure,
	ingredientMeasure,
} from "./ingredient-units.js";
import {
	type DailyNutrient,
	dailyNutrition,
	glassesPerBatch,
	ingredientAmount,
	type ServingNutrition,
} from "./nutrition.js";
import { withDressing } from "./recipe-dressing.js";
import {
	displayNutrition,
	nutritionHeading,
	nutritionPortionLabel,
	purchaseNote,
	type SideNutrition,
	sideNutrition,
	totalTimeLabel,
} from "./recipe-logic.js";
import { formatNutrition } from "./recipe-settings.js";
import { type FlowCell, flowGrid, gridHtml } from "./trn-logic.js";
import type {
	Ingredient,
	Recipe,
	RecipeImage,
	RecipeSettings,
	RecipeType,
	SourceRecipe,
} from "./types.js";

/** An ingredient line: its measures, cleaned name and cooking notes. */
interface DocumentIngredient extends IngredientMeasure {
	readonly name: string;
	readonly state: string;
	readonly note: string;
}
interface DocumentSideOption {
	readonly choiceId: string;
	readonly label: string;
	readonly quantityPerPerson: string;
	readonly name: string;
	readonly state: string;
	readonly note: string;
	readonly nutritionAddedPerPerson: SideNutrition | null;
	readonly allergens: readonly string[];
}
/** A keto side listed with the recipe: one person's portion and its carb count. */
interface DocumentSide {
	readonly id: string;
	readonly name: string;
	readonly notes: string;
	readonly portion: string;
	readonly amountGrams: number;
	readonly carbCountG: number;
	readonly carbBasis: "net";
	readonly totalCarbsG: number;
	readonly fiberG: number;
	readonly source: string;
}
/** The other dressing a green salad can have: the ingredients it changes and the serving it gives. */
interface DocumentDressingSwap {
	readonly choiceId: string;
	readonly label: string;
	readonly inPlaceOf: string;
	readonly ingredients: readonly {
		readonly quantity: string;
		/** The recipe's own quantity, where this one takes its place. */
		readonly insteadOf: string | null;
		readonly name: string;
		readonly note: string;
	}[];
	readonly leavesOut: readonly string[];
	readonly steps: readonly string[];
	readonly nutrition: ServingNutrition;
}
/**
 * One cooking document at the published settings: the source of the Markdown and JSON
 * assistant downloads (public/recipes/data) and each recipe's Markdown sibling.
 */
interface RecipeDocument {
	readonly dailyNutrition: readonly DailyNutrient[];
	readonly recipeId: string;
	readonly type: RecipeType;
	readonly title: string;
	readonly dietaryClassification: "keto";
	readonly servings: RecipeSettings["servings"];
	readonly units: RecipeSettings["units"];
	readonly sideDiners: 0;
	readonly cookingFlow: {
		readonly notation: "Tabular Recipe Notation (TRN)";
		readonly prep: readonly string[];
		readonly columns: number;
		readonly rows: readonly (readonly FlowCell[])[];
	};
	readonly summary: string;
	readonly sharedTable: string;
	readonly activeMinutes: number;
	readonly portionLabel: "portions" | "adult servings";
	readonly timeBasis:
		| "publisher preparation"
		| "estimated preparation"
		| "active per base batch";
	readonly sourceRecipe: SourceRecipe | null;
	readonly totalTime: string;
	readonly attentionSummary: string;
	readonly capacity: string;
	readonly timingNote: string | undefined;
	readonly equipment: readonly string[];
	readonly ingredients: readonly DocumentIngredient[];
	readonly sideIngredient: null;
	readonly sideOptions: readonly DocumentSideOption[];
	readonly sides: readonly DocumentSide[];
	readonly dressingSwap: DocumentDressingSwap | null;
	readonly steps: readonly { readonly title: string; readonly text: string }[];
	readonly timeline: readonly {
		readonly phase: string;
		readonly duration: string;
		readonly attention: string;
	}[];
	readonly tips: readonly string[];
	readonly fallback: string;
	readonly limitations: readonly string[];
	readonly sources: readonly { readonly title: string; readonly url: string }[];
	readonly nutrition: ServingNutrition;
	readonly nutritionHeading: string;
	readonly nutritionPortionLabel: string;
	readonly nutritionModel: {
		readonly fatBasis: string;
		readonly fatSources: readonly string[];
		readonly fatAssumptions: readonly {
			readonly ingredientId: string;
			readonly basis: string;
			readonly source: string;
			readonly reviewedOn: string;
			readonly labelImage?: string;
		}[];
	};
	readonly sideNutritionPerDiner: null;
	readonly nutritionNote: string;
	readonly allergens: readonly string[];
	readonly flavorRationale: string;
	readonly disclaimer: string;
	readonly leftovers: string;
	readonly safety: string;
	readonly image: RecipeImage;
}
/** The JSON assistant download: every recipe's document. */
interface RecipeBundle {
	readonly schemaVersion: 2;
	readonly baseServings: number;
	readonly settings: RecipeSettings;
	readonly disclaimer: string;
	readonly recipes: readonly RecipeDocument[];
}

// Every document is the base recipe: four servings, US units and no optional
// side. The public JSON download (schemaVersion 2) still names these settings
// and the side it leaves out.
const SETTINGS = {
	servings: BASE_SERVINGS,
	familyDiners: 0,
	units: "us",
} as const satisfies RecipeSettings;
const HEADING_MARKS = /^(?<marks>#{1,6}) /gmu;
const FAT_BASIS =
	"Ingredient total fat observations at measured edible weights; no calorie residual inference.";
const MEAL_TIMING =
	"Ingredients are scaled; keep food thickness, spacing, settings and safe endpoints fixed. Timings assume the four-serving batch and specified shortcuts. More food can require additional batches.";
const MEAL_CAPACITY =
	"The listed pan and basket capacity, cook times, and thermometer endpoint are for four servings.";
const SMOOTHIE_LEFTOVERS =
	"Serve chilled immediately for best texture; refrigerate any remainder promptly.";
const SMOOTHIE_SAFETY =
	"Wash fresh produce and use a clean blender. Keep yogurt and finished smoothies chilled.";
const MEAL_SAFETY =
	"Prepare cold sides first. Keep raw-poultry tools separate; use clean serving utensils. Probe more than one thick piece. A timer is not a doneness test.";

/** A meal's own batch note, where it has one, ahead of the note every meal carries. */
const batchNote = (own: string | undefined, shared: string) =>
	own === undefined ? shared : `${own} ${shared}`;

function dressingSwap(
	recipe: Recipe,
	text: (value: string) => string,
): DocumentDressingSwap | null {
	if (!recipe.dressing) return null;
	const { label, swap } = recipe.dressing;
	const quantityOf = (ingredient: Ingredient) =>
		ingredientMeasure(
			ingredient,
			ingredientAmount(ingredient, SETTINGS.servings),
		).quantity;
	return {
		choiceId: swap.id,
		label: swap.label,
		inPlaceOf: label,
		ingredients: swap.ingredients.map((ingredient) => ({
			quantity: quantityOf(ingredient),
			insteadOf:
				recipe.ingredients
					.filter(({ id }) => id === ingredient.id)
					.map(quantityOf)[0] ?? null,
			name: ingredientText(ingredient.name),
			note: ingredientText(text(ingredient.note)),
		})),
		leavesOut: recipe.ingredients
			.filter(({ id }) => swap.without.includes(id))
			.map(({ name }) => ingredientText(name)),
		steps: swap.operations
			.filter(({ action, replaces }) => action !== replaces)
			.map(({ action }) => text(action)),
		nutrition: displayNutrition(
			withDressing(recipe, swap.id),
			SETTINGS.servings,
		),
	};
}

/** One cooking document drives Markdown and JSON assistant exports. Model weights stay in recipes.json. */
export function recipeDocument(recipe: Recipe): RecipeDocument {
	const smoothie = recipe.type === "smoothie";
	const { servings, units, familyDiners } = SETTINGS;
	const text = (value: string) => cookingText(recipe, value, SETTINGS);
	const grid = flowGrid(recipe, { ...SETTINGS, familyChoice: {} });
	const ingredients = recipe.ingredients.map((ingredient) => {
		const measured = ingredientMeasure(
			ingredient,
			ingredientAmount(ingredient, servings),
		);
		return {
			...measured,
			...(measured.alternatives
				? {
						alternatives: measured.alternatives.map((choice) => ({
							...choice,
							name: ingredientText(choice.name),
						})),
					}
				: {}),
			name: ingredientText(ingredient.name),
			state: ingredientText(text(ingredient.state)),
			note: ingredientText(
				text(
					[ingredient.note, purchaseNote(ingredient, servings)]
						.filter(Boolean)
						.join(" · "),
				),
			),
		};
	});
	const rows = recipe.calculation.rows;
	return {
		dailyNutrition: dailyNutrition(recipe, servings),
		recipeId: recipe.id,
		type: recipe.type,
		title: recipe.title,
		dietaryClassification: "keto",
		servings,
		units,
		sideDiners: familyDiners,
		cookingFlow: {
			notation: "Tabular Recipe Notation (TRN)",
			prep: grid.prep,
			columns: grid.columns,
			rows: grid.rows,
		},
		summary: recipe.summary,
		sharedTable: text(recipe.sharedTable),
		activeMinutes: recipe.activeMinutes,
		portionLabel: recipe.sourceRecipe ? "portions" : "adult servings",
		// An adaptation whose publisher gave no prep time carries a reviewed estimate.
		timeBasis: !recipe.sourceRecipe
			? "active per base batch"
			: recipe.sourceRecipe.prepMinutes === recipe.activeMinutes
				? "publisher preparation"
				: "estimated preparation",
		sourceRecipe: recipe.sourceRecipe ?? null,
		totalTime: totalTimeLabel(recipe, servings),
		attentionSummary: recipe.attentionSummary,
		capacity: text(
			smoothie
				? (recipe.capacity ?? "")
				: batchNote(recipe.capacity, MEAL_CAPACITY),
		),
		timingNote: smoothie
			? recipe.timingNote
			: batchNote(recipe.timingNote, MEAL_TIMING),
		equipment: recipe.equipment.map(text),
		ingredients,
		sideIngredient: null,
		sideOptions: recipe.familyOptions.map((side) => ({
			choiceId: side.id,
			label: side.label,
			quantityPerPerson: ingredientMeasure(side, side.amount).quantity,
			name: ingredientText(side.ingredientName),
			state: ingredientText(text(side.state)),
			note: ingredientText(text(side.note)),
			nutritionAddedPerPerson: sideNutrition(recipe, side.id),
			allergens: side.allergens,
		})),
		sides: recipe.sides.map((side) => ({
			id: side.id,
			name: side.name,
			notes: side.notes,
			portion: side.portion,
			amountGrams: side.amount,
			carbCountG: side.nutrition.net_carbs_g,
			carbBasis: "net",
			totalCarbsG: side.nutrition.carbs_g,
			fiberG: side.nutrition.fiber_g,
			source: side.source,
		})),
		dressingSwap: dressingSwap(recipe, text),
		steps: recipe.steps.map((step) => ({
			title: step.title,
			text: text(step.text),
		})),
		timeline: recipe.timeline.map((entry) => ({
			phase: entry.phase,
			duration: text(entry.duration),
			attention: text(entry.attention),
		})),
		tips: recipe.tips.map(text),
		fallback: text(recipe.fallback ?? ""),
		limitations: recipe.limitations.map(text),
		sources: recipe.sources,
		nutrition: displayNutrition(recipe, servings),
		nutritionHeading: nutritionHeading(recipe),
		nutritionPortionLabel: nutritionPortionLabel(recipe, servings),
		nutritionModel: {
			fatBasis: FAT_BASIS,
			fatSources: [
				...new Set(rows.map((row) => row.nutrientSources?.fat ?? row.source)),
			],
			fatAssumptions: rows.flatMap((row) =>
				row.fatReview
					? [{ ingredientId: row.ingredientId, ...row.fatReview }]
					: [],
			),
		},
		sideNutritionPerDiner: null,
		nutritionNote: recipe.sourceRecipe
			? recipe.sourceRecipe.nutritionBasis
			: `${smoothie ? `This batch makes about ${glassesPerBatch(recipe).toFixed(1)} eight-fluid-ounce glasses. Yield is estimated; added liquid and blending affect actual volume. ${recipe.yieldEstimateNote} ` : ""}Per ${smoothie ? "estimated glass" : "adult"}: base includes measured sauces, seeds and sides. Optional side nutrition is separate from the base meal. US net carbs = total carbohydrate − fiber − documented erythritol. Labels and food variation matter; no guarantee of ketosis.`,
		allergens: recipe.allergens,
		flavorRationale: recipe.flavorRationale,
		disclaimer: recipeDisclaimer,
		leftovers: text(smoothie ? SMOOTHIE_LEFTOVERS : mealLeftovers),
		safety: smoothie ? SMOOTHIE_SAFETY : MEAL_SAFETY,
		image: recipe.image,
	};
}

const nutritionSummary = (nutrition: ServingNutrition) =>
	`Calories: ${formatNutrition(nutrition.kcal, "kcal")}; protein: ${formatNutrition(nutrition.protein_g, "g", 1)}; fat: ${formatNutrition(nutrition.fat_g, "g", 1)}; total carbs: ${formatNutrition(nutrition.carbs_g, "g", 1)}; fiber: ${formatNutrition(nutrition.fiber_g, "g", 1)}; net carbs: ${formatNutrition(nutrition.net_carbs_g, "g", 1)}`;

export function documentMarkdown(
	document: RecipeDocument,
	headingLevel = 1,
): string {
	const source = document.sourceRecipe;
	const lines = [
		`# ${document.title}`,
		`${document.servings} ${document.portionLabel} · US imperial measures · ${document.dietaryClassification} · ${document.activeMinutes} min ${document.timeBasis} · ${document.totalTime}`,
		document.summary,
		document.attentionSummary,
		document.capacity,
		document.timingNote,
		"## Cooking flow (Tabular Recipe Notation)",
		gridHtml(document.title, document.cookingFlow),
		"## Ingredients",
		...document.ingredients.map(
			(ingredient) =>
				`- ${ingredient.quantity} ${ingredient.name}${(ingredient.alternatives ?? []).map((choice) => ` or ${choice.quantity} ${choice.name}`).join("")}${ingredient.state ? ` — ${ingredient.state}` : ""}${ingredient.note ? `. ${ingredient.note}` : ""}`,
		),
	];
	if (document.sides.length > 0) {
		lines.push(
			"## Sides",
			"Each side is one person's portion. The carb count is net carbs: total carbohydrate minus fiber, the same convention as the recipe. Side nutrition stays outside the base meal.",
			...document.sides.map(
				(side) =>
					`- ${side.name}: ${formatNutrition(side.carbCountG, "g", 1)} net carbs (${formatNutrition(side.totalCarbsG, "g", 1)} total carbs, ${formatNutrition(side.fiberG, "g", 1)} fiber) for ${side.portion} (${side.amountGrams} g). ${side.notes}`,
			),
		);
	}
	if (document.sideOptions.length > 0) {
		lines.push(
			"## Optional side choices (per diner)",
			...document.sideOptions.map(
				(side) =>
					`- ${side.label}: ${side.quantityPerPerson} ${side.name} — ${side.state}. ${side.note}`,
			),
		);
	}
	const swap = document.dressingSwap;
	if (swap) {
		lines.push(
			`## ${swap.label} in place of ${swap.inPlaceOf.toLowerCase()}`,
			...swap.ingredients.map(
				({ quantity, insteadOf, name, note }) =>
					`- ${quantity} ${name}${insteadOf ? ` in all, instead of ${insteadOf}` : ""}. ${note}`,
			),
			swap.leavesOut.length > 0
				? `- Leave out: ${swap.leavesOut.join(", ")}`
				: "",
			...swap.steps.map((step) => `- ${step}`),
			`Per serving with this dressing: ${nutritionSummary(swap.nutrition)}`,
		);
	}
	lines.push(
		"## Equipment",
		...document.equipment.map((item) => `- ${item}`),
		"## Cook",
		document.safety,
		...document.steps.map(
			(step, index) => `${index + 1}. **${step.title}.** ${step.text}`,
		),
		"## For a shared table",
		document.sharedTable,
		"## Attention timeline",
		...document.timeline.map(
			(entry) => `- ${entry.phase}: ${entry.duration}. ${entry.attention}`,
		),
		"Stages can overlap; endpoints and appliance behavior override the estimate.",
		"## Flavor and capacity",
		document.flavorRationale,
		...document.tips.map((tip) => `- ${tip}`),
		document.fallback,
		`## ${document.nutritionHeading}`,
		document.nutritionPortionLabel,
		nutritionSummary(document.nutrition),
		document.nutritionNote,
		`Fat estimate: ${document.nutritionModel.fatBasis}`,
		...document.nutritionModel.fatAssumptions.map(({ basis }) => basis),
		...(source
			? [
					"Nutrition assumptions:",
					...source.nutritionEstimate.assumptions.map(
						(assumption) => `- ${assumption}`,
					),
				]
			: []),
		`Known allergens for these plates: ${document.allergens.join(", ") || "none listed; check every product label"}. Check product labels and cross-contact.`,
		"## First-cook checks and limits",
		...document.limitations.map((limit) => `- ${limit}`),
		"## Leftovers",
		document.leftovers,
		"## Sources",
		...document.sources.map(({ title, url }) => `- [${title}](${url})`),
		source?.resolvedUrl &&
			!document.sources.some(({ url }) => url === source.resolvedUrl)
			? `- [Resolved publisher source](${source.resolvedUrl})`
			: "",
		document.disclaimer,
	);
	const body = lines
		.filter((line): line is string => Boolean(line))
		.map((line) =>
			line.replace(
				HEADING_MARKS,
				(_match, marks: string) =>
					`${"#".repeat(marks.length + headingLevel - 1)} `,
			),
		)
		.join("\n\n");
	return `${body}\n`;
}

export function recipeBundle(recipes: readonly Recipe[]): RecipeBundle {
	return {
		schemaVersion: 2,
		baseServings: BASE_SERVINGS,
		settings: SETTINGS,
		disclaimer: recipeDisclaimer,
		recipes: recipes.map(recipeDocument),
	};
}
