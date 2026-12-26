// The unit audit, docs/recipe-units-audit.json: every base ingredient and
// optional side with its canonical state, source-backed weight, and the
// display at every supported serving and diner count, so a pull request's diff
// shows every display a recipe edit changes.
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts           fail when the committed audit is stale
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts --write   rewrite it
import { SERVING_CHOICES } from "../constants.js";
import {
	type IngredientMeasure,
	type IngredientWeight,
	ingredientGrams,
	ingredientMeasure,
	ingredientWeight,
} from "../ingredient-units.js";
import { ingredientAmount } from "../nutrition.js";
import { loadRecipeLibrary } from "../recipe-data.server.js";
import type {
	CanonicalAlternative,
	FamilyOption,
	Ingredient,
	MeasurementProvenance,
	MeasureUnit,
	Recipe,
	RecipeLibrary,
} from "../types.js";
import {
	type ExitCode,
	jsonText,
	readOptional,
	runCli,
	writeText,
} from "./cli.js";

const AUDIT = new URL(
	"../../../../docs/recipe-units-audit.json",
	import.meta.url,
);
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts [--write]";
const STALE =
	"Stale recipe unit audit. Run node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts --write.";
interface UnitAuditRow {
	readonly recipe: string;
	readonly family: boolean;
	readonly ingredient: string;
	readonly name: string;
	readonly canonical: {
		readonly amount: number;
		readonly unit: MeasureUnit;
		readonly state: string;
		readonly grams: number;
	};
	readonly weight: IngredientWeight;
	readonly provenance: MeasurementProvenance;
	/** Each alternative names its weight reference by its canonical weightRef link. */
	readonly alternatives: readonly CanonicalAlternative[];
	readonly displays: IngredientMeasure;
	/** By servings; an optional side's display goes one level deeper, by diners. */
	readonly scaling: Readonly<
		Record<
			string,
			IngredientMeasure | Readonly<Record<string, IngredientMeasure>>
		>
	>;
}
interface UnitAudit {
	readonly recipeCount: number;
	readonly ingredientCount: number;
	readonly alternativeCount: number;
	readonly rows: readonly UnitAuditRow[];
}

type Measured = (Ingredient | FamilyOption) & { readonly recipeId: string };

interface RowFacts {
	readonly family: boolean;
	readonly name: string;
	readonly alternatives: readonly CanonicalAlternative[];
	readonly scaling: UnitAuditRow["scaling"];
}

function auditRow(
	recipe: Recipe,
	ingredient: Measured,
	{ family, name, alternatives, scaling }: RowFacts,
): UnitAuditRow {
	const provenance = ingredient.measurementProvenance;
	const weight = ingredientWeight(ingredient);
	if (
		ingredient.weightReference !== undefined &&
		ingredient.weightReference.basis !== provenance.massBasis
	)
		throw new Error(
			`${recipe.id}/${ingredient.id}: ingredient cooking mass basis disagrees with its reference`,
		);
	return {
		recipe: recipe.id,
		family,
		ingredient: ingredient.id,
		name,
		canonical: {
			amount: ingredient.amount,
			unit: ingredient.unit,
			state: ingredient.state,
			grams: ingredientGrams(ingredient),
		},
		weight,
		provenance,
		alternatives,
		displays: ingredientMeasure(ingredient, ingredient.amount),
		scaling,
	};
}

function recipeRows(recipe: Recipe): UnitAuditRow[] {
	const cooked = [
		...recipe.ingredients,
		...(recipe.dressing?.swap.ingredients ?? []),
	];
	const ingredients = cooked.map((input) => {
		const ingredient = { ...input, recipeId: recipe.id };
		const scaling = Object.fromEntries(
			SERVING_CHOICES.map((servings) => [
				servings,
				ingredientMeasure(ingredient, ingredientAmount(ingredient, servings)),
			]),
		);
		return auditRow(recipe, ingredient, {
			family: false,
			name: ingredient.name,
			// Published alternatives also carry the linked reference; the audit keeps the link.
			alternatives: (ingredient.alternatives ?? []).map(
				({ weightReference: _linked, ...alternative }) => alternative,
			),
			scaling,
		});
	});
	const options = recipe.familyOptions.map((input) => {
		const option = { ...input, recipeId: recipe.id };
		const scaling = Object.fromEntries(
			SERVING_CHOICES.map((servings) => [
				servings,
				Object.fromEntries(
					Array.from({ length: servings }, (_, index) => [
						index + 1,
						ingredientMeasure(option, option.amount * (index + 1)),
					]),
				),
			]),
		);
		return auditRow(recipe, option, {
			family: true,
			name: option.ingredientName,
			alternatives: [],
			scaling,
		});
	});
	return [...ingredients, ...options];
}

/** Complete canonical rows, a swapped dressing's after its recipe's own, alternatives, serving scaling and every family-diner count. */
function unitAudit(library: RecipeLibrary): UnitAudit {
	const rows = library.recipes.flatMap(recipeRows);
	return {
		recipeCount: library.recipes.length,
		ingredientCount: rows.length,
		alternativeCount: rows.reduce(
			(sum, row) => sum + row.alternatives.length,
			0,
		),
		rows,
	};
}

await runCli(async (argv): Promise<ExitCode> => {
	const [mode, ...extra] = argv;
	if ((mode !== undefined && mode !== "--write") || extra.length > 0)
		throw new Error(USAGE);
	const expected = jsonText(unitAudit(loadRecipeLibrary()));
	if (mode === "--write") {
		await writeText(AUDIT, expected);
		console.info("✓ Wrote docs/recipe-units-audit.json.");
		return 0;
	}
	if ((await readOptional(AUDIT)) === expected) return 0;
	console.error(STALE);
	return 1;
});
