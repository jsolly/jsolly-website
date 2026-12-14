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
	type ServingNutrition,
} from "./nutrition.js";
import {
	capacityNote,
	dietaryClass,
	displayNutrition,
	formatIngredient,
	formatQuantity,
	ingredientAmount,
	nutritionHeading,
	nutritionPortionLabel,
	purchaseNote,
	type SideNutrition,
	selectedSide,
	sideNutrition,
	smoothieYieldNote,
	totalTimeLabel,
} from "./recipe-logic.js";
import {
	formatNutrition,
	UNIT_LABELS,
	validateSettings,
} from "./recipe-settings.js";
import { type FlowCell, flowGrid, gridHtml } from "./trn-logic.js";
import type {
	NutritionEstimate,
	Recipe,
	RecipeImage,
	RecipeSettings,
	RecipeType,
	SettingsInput,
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
/**
 * One cooking document at chosen settings: the source of the Markdown and JSON
 * assistant downloads (public/recipes/data) and each recipe's Markdown sibling.
 */
export interface RecipeDocument {
	readonly dailyNutrition: readonly DailyNutrient[];
	readonly recipeId: string;
	readonly type: RecipeType;
	readonly title: string;
	readonly dietaryClassification: ReturnType<typeof dietaryClass>;
	readonly servings: RecipeSettings["servings"];
	readonly units: RecipeSettings["units"];
	readonly sideDiners: number;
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
	readonly sideIngredient:
		| (DocumentIngredient & { readonly choiceId: string })
		| null;
	readonly sideOptions: readonly DocumentSideOption[];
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
	readonly sideNutritionPerDiner: SideNutrition | null;
	readonly nutritionNote: string;
	readonly allergens: readonly string[];
	readonly flavorRationale: string;
	readonly disclaimer: string;
	readonly leftovers: string;
	readonly safety: string;
	readonly image: RecipeImage;
}
/** The JSON assistant download: every document at one set of settings. */
export interface RecipeBundle {
	readonly schemaVersion: 2;
	readonly baseServings: number;
	readonly settings: RecipeSettings;
	readonly disclaimer: string;
	readonly recipes: readonly RecipeDocument[];
}

const HEADING_MARKS = /^(?<marks>#{1,6}) /gmu;
const FAT_BASIS =
	"Ingredient total fat observations at measured edible weights; no calorie residual inference.";
const MEAL_TIMING =
	"Ingredients are scaled; keep food thickness, spacing, settings and safe endpoints fixed. Timings assume the four-serving batch and specified shortcuts. More food can require additional batches.";
const SMOOTHIE_LEFTOVERS =
	"Serve chilled immediately for best texture; refrigerate any remainder promptly.";
const SMOOTHIE_SAFETY =
	"Wash fresh produce and use a clean blender. Keep yogurt and finished smoothies chilled.";
const MEAL_SAFETY =
	"Prepare cold sides first. Keep raw-poultry tools separate; use clean serving utensils. Probe more than one thick piece. A timer is not a doneness test.";

function copyEstimate<Estimate extends NutritionEstimate>(
	estimate: Estimate,
): Estimate {
	return {
		...estimate,
		estimatedMacroFields: [...estimate.estimatedMacroFields],
		ingredientSnapshot: estimate.ingredientSnapshot.map((item) => ({
			...item,
		})),
		...(estimate.publisherBaselineFields
			? { publisherBaselineFields: [...estimate.publisherBaselineFields] }
			: {}),
		...(estimate.assumptions ? { assumptions: [...estimate.assumptions] } : {}),
	};
}

/**
 * A plain copy of the publisher metadata, so a document built from an
 * island's reactive proxies still serializes and clones as data.
 */
function copySourceRecipe(source: SourceRecipe): SourceRecipe {
	return {
		...source,
		...(source.sourceYield && typeof source.sourceYield !== "string"
			? { sourceYield: [...source.sourceYield] }
			: {}),
		...(source.sourceNutrition
			? { sourceNutrition: { ...source.sourceNutrition } }
			: {}),
		nutritionEstimate: copyEstimate(source.nutritionEstimate),
		preMeasurementNutritionEstimate: copyEstimate(
			source.preMeasurementNutritionEstimate,
		),
		...(source.preCompleteIngredientNutritionEstimate
			? {
					preCompleteIngredientNutritionEstimate: copyEstimate(
						source.preCompleteIngredientNutritionEstimate,
					),
				}
			: {}),
		...(source.preKetoNutritionEstimate
			? {
					preKetoNutritionEstimate: copyEstimate(
						source.preKetoNutritionEstimate,
					),
				}
			: {}),
	};
}

/** One cooking document drives Markdown and JSON assistant exports. Model weights stay in recipes.json. */
export function recipeDocument(
	recipe: Recipe,
	settings: SettingsInput = {},
): RecipeDocument {
	const smoothie = recipe.type === "smoothie";
	const valid = validateSettings(settings);
	const { servings, units } = valid;
	const option =
		valid.familyDiners > 0
			? selectedSide(recipe, settings.familyChoice?.[recipe.id])
			: undefined;
	const sideDiners = option ? valid.familyDiners : 0;
	const text = (value: string) => cookingText(recipe, value, valid);
	const grid = flowGrid(recipe, {
		...valid,
		familyChoice: option ? { [recipe.id]: option.id } : {},
	});
	const ingredients = recipe.ingredients.map((ingredient) => {
		const measured = ingredientMeasure(
			ingredient,
			ingredientAmount(ingredient, servings),
			formatQuantity,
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
	const sideIngredient =
		option && sideDiners > 0
			? {
					...ingredientMeasure(
						option,
						option.amount * sideDiners,
						formatQuantity,
					),
					name: ingredientText(option.ingredientName),
					state: ingredientText(text(option.state)),
					note: ingredientText(text(option.note)),
					choiceId: option.id,
				}
			: null;
	const rows = recipe.calculation.rows;
	return {
		dailyNutrition: dailyNutrition(recipe, servings, ingredientAmount),
		recipeId: recipe.id,
		type: recipe.type,
		title: recipe.title,
		dietaryClassification: dietaryClass(recipe),
		servings,
		units,
		sideDiners,
		cookingFlow: {
			notation: "Tabular Recipe Notation (TRN)",
			prep: grid.prep,
			columns: grid.columns,
			rows: grid.rows.map(({ cells }) => cells),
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
		sourceRecipe: recipe.sourceRecipe
			? copySourceRecipe(recipe.sourceRecipe)
			: null,
		totalTime: totalTimeLabel(recipe, servings),
		attentionSummary: recipe.attentionSummary,
		capacity: text(smoothie ? (recipe.capacity ?? "") : capacityNote(servings)),
		timingNote: smoothie ? recipe.timingNote : MEAL_TIMING,
		equipment: recipe.equipment.map(text),
		ingredients,
		sideIngredient,
		sideOptions: recipe.familyOptions.map((side) => ({
			choiceId: side.id,
			label: side.label,
			quantityPerPerson: formatIngredient(
				{ ...side, scale: "fixed" },
				BASE_SERVINGS,
			),
			name: ingredientText(side.ingredientName),
			state: ingredientText(text(side.state)),
			note: ingredientText(text(side.note)),
			nutritionAddedPerPerson: sideNutrition(recipe, side.id),
			allergens: [...side.allergens],
		})),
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
		sources: recipe.sources.map((source) => ({ ...source })),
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
		sideNutritionPerDiner:
			option && sideDiners > 0 ? sideNutrition(recipe, option.id) : null,
		nutritionNote: recipe.sourceRecipe
			? recipe.sourceRecipe.nutritionBasis
			: `${smoothie ? `${smoothieYieldNote(recipe, servings)} ${recipe.yieldEstimateNote} ` : ""}Per ${smoothie ? "estimated glass" : "adult"}: base includes measured sauces, seeds and sides. Optional side nutrition is separate from the base meal. US net carbs = total carbohydrate − fiber − documented erythritol. Labels and food variation matter; no guarantee of ketosis.`,
		allergens: [
			...new Set([...recipe.allergens, ...(option?.allergens ?? [])]),
		],
		flavorRationale: recipe.flavorRationale,
		disclaimer: recipeDisclaimer,
		leftovers: text(smoothie ? SMOOTHIE_LEFTOVERS : mealLeftovers),
		// An empty recorded note falls back to the type's standard guidance.
		safety: recipe.safety?.length
			? recipe.safety
			: smoothie
				? SMOOTHIE_SAFETY
				: MEAL_SAFETY,
		image: { ...recipe.image },
	};
}

const nutritionSummary = (nutrition: ServingNutrition | SideNutrition) =>
	`Calories: ${formatNutrition(nutrition.kcal, "kcal")}; protein: ${formatNutrition(nutrition.protein_g, "g", 1)}; fat: ${formatNutrition(nutrition.fat_g, "g", 1)}; total carbs: ${formatNutrition(nutrition.carbs_g, "g", 1)}; fiber: ${formatNutrition(nutrition.fiber_g, "g", 1)}; net carbs: ${formatNutrition(nutrition.net_carbs_g, "g", 1)}`;

export function documentMarkdown(
	document: RecipeDocument,
	headingLevel = 1,
): string {
	const source = document.sourceRecipe;
	const lines = [
		`# ${document.title}`,
		`${document.servings} ${document.portionLabel} · ${UNIT_LABELS[document.units]} measures · ${document.dietaryClassification} · ${document.activeMinutes} min ${document.timeBasis} · ${document.totalTime}`,
		document.summary,
		document.attentionSummary,
		document.capacity,
		document.timingNote,
		"## Cooking flow (Tabular Recipe Notation)",
		gridHtml(document.title, {
			...document.cookingFlow,
			rows: document.cookingFlow.rows.map((cells) => ({ cells })),
		}),
		"## Ingredients",
		...document.ingredients.map(
			(ingredient) =>
				`- ${ingredient.quantity} ${ingredient.name}${(ingredient.alternatives ?? []).map((choice) => ` or ${choice.quantity} ${choice.name}`).join("")}${ingredient.state ? ` — ${ingredient.state}` : ""}${ingredient.note ? `. ${ingredient.note}` : ""}`,
		),
	];
	if (document.sideIngredient) {
		lines.push(
			`## Optional side for ${document.sideDiners} diners`,
			`${document.sideIngredient.quantity} ${document.sideIngredient.name} — ${document.sideIngredient.state}. ${document.sideIngredient.note}`,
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
	);
	if (document.sideNutritionPerDiner) {
		lines.push(
			`Selected optional side only, per diner: ${nutritionSummary(document.sideNutritionPerDiner)}`,
		);
	}
	lines.push(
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

export function recipeBundle(
	recipes: readonly Recipe[],
	settings: SettingsInput = {},
): RecipeBundle {
	return {
		schemaVersion: 2,
		baseServings: BASE_SERVINGS,
		settings: validateSettings(settings),
		disclaimer: recipeDisclaimer,
		recipes: recipes.map((recipe) => recipeDocument(recipe, settings)),
	};
}
