// The unit audit, docs/recipe-units-audit.json: every base ingredient and
// optional side with its canonical state, source-backed weight, and the
// display at every supported serving and diner count, each held to the
// display rules below.
//
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts           fail when the committed audit is stale
//   node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts --write   rewrite it
import { createHash } from "node:crypto";
import { SERVING_CHOICES } from "../constants.js";
import {
	type IngredientMeasure,
	type IngredientWeight,
	ingredientGrams,
	ingredientMeasure,
	ingredientWeight,
} from "../ingredient-units.js";
import weightsData from "../ingredient-weights.json" with { type: "json" };
import { loadRecipeLibrary } from "../recipe-data.server.js";
import { formatQuantity, ingredientAmount } from "../recipe-logic.js";
import { parseWeightRegistry } from "../recipe-schema.server.js";
import type {
	CanonicalAlternative,
	FamilyOption,
	Ingredient,
	MeasurementProvenance,
	MeasureUnit,
	Recipe,
	RecipeLibrary,
	WeightRegistry,
} from "../types.js";
import {
	type CliDeps,
	type ExitCode,
	jsonText,
	nodeCliDeps,
	runCli,
} from "./cli.js";

const AUDIT = new URL(
	"../../../../docs/recipe-units-audit.json",
	import.meta.url,
);
const USAGE =
	"Usage: node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts [--write]";
const STALE =
	"Stale recipe unit audit. Run node --import ./build/ts-sources.ts src/components/recipes/tools/audit-units.ts --write.";
const BAD_DISPLAY =
	/unavailable|unspecified|to taste|NaN|Infinity|undefined|~|\(/u;
const GRAMS = /^\d+ g$/u;

const positive = (value: number) => Number.isFinite(value) && value > 0;
function requireEvidence(
	condition: boolean,
	identity: string,
	message: string,
): asserts condition {
	if (!condition) throw new Error(`${identity}: ${message}`);
}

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
export interface UnitAudit {
	readonly recipeCount: number;
	readonly ingredientCount: number;
	readonly alternativeCount: number;
	readonly sourceIdentityCount: number;
	readonly sourceIdentitySha256: string;
	readonly rows: readonly UnitAuditRow[];
}

/** Every weight reference is unique, sourced, reviewed and internally consistent. */
function referenceAudit(weights: WeightRegistry): void {
	const ids = new Set<string>();
	for (const ref of weights.references) {
		requireEvidence(
			ref.id !== "" && !ids.has(ref.id),
			ref.id,
			"reference id must be unique",
		);
		ids.add(ref.id);
		requireEvidence(
			ref.state !== "",
			ref.id,
			"reference needs its preparation state and cooking mass basis",
		);
		requireEvidence(
			ref.source !== "" &&
				ref.description !== "" &&
				ref.provenance.decision !== "" &&
				ref.provenance.evidence !== "" &&
				ref.provenance.reviewedOn !== "",
			ref.id,
			"reference needs source, food description and review evidence",
		);
		for (const [unit, observation] of Object.entries(ref.measures)) {
			requireEvidence(
				observation !== undefined &&
					positive(observation.amount) &&
					positive(observation.grams) &&
					observation.portion !== "",
				ref.id,
				`invalid ${unit} observation`,
			);
		}
		if (ref.gramsPerMl !== undefined)
			requireEvidence(
				ref.kind === "liquid" && positive(ref.gramsPerMl),
				ref.id,
				"density belongs only to a supported liquid",
			);
		if (ref.volumeInterpolationUnit !== undefined)
			requireEvidence(
				ref.measures[ref.volumeInterpolationUnit] !== undefined,
				ref.id,
				"interpolation needs its named observation",
			);
	}
}

type Measured = (Ingredient | FamilyOption) & { readonly recipeId: string };

/** The display of `amount`, held to whole grams, one to three measures and no unresolved prose. */
function displays(ingredient: Measured, amount: number): IngredientMeasure {
	const shown = ingredientMeasure(ingredient, amount, formatQuantity);
	for (const choice of [shown, ...(shown.alternatives ?? [])]) {
		requireEvidence(
			positive(choice.grams),
			ingredient.id,
			"display has no positive cooking mass",
		);
		requireEvidence(
			!BAD_DISPLAY.test(choice.quantity),
			ingredient.id,
			"display contains unresolved conversion prose",
		);
		requireEvidence(
			choice.measurements.length >= 1 && choice.measurements.length <= 3,
			ingredient.id,
			"display needs one to three useful measures",
		);
		requireEvidence(
			choice.grams < 1
				? choice.quantity === "A pinch"
				: choice.measurements.some(({ quantity }) => GRAMS.test(quantity)),
			ingredient.id,
			"display needs whole grams or a pinch",
		);
		requireEvidence(
			choice.measurements.every(
				({ quantity }) => !quantity.endsWith(" g") || GRAMS.test(quantity),
			),
			ingredient.id,
			"display contains fractional grams",
		);
	}
	return shown;
}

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
	const identity = `${recipe.id}/${family ? "family" : "ingredient"}/${ingredient.id}`;
	const provenance = ingredient.measurementProvenance;
	requireEvidence(
		provenance.sourceIngredientId !== "" &&
			provenance.decision !== "" &&
			provenance.reviewedOn !== "",
		identity,
		"missing source identity or measurement review",
	);
	const weight = ingredientWeight(ingredient);
	requireEvidence(
		ingredient.weightReference === undefined ||
			ingredient.weightReference.basis === provenance.massBasis,
		identity,
		"ingredient cooking mass basis disagrees with its reference",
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
		alternatives: alternatives.map(
			({ name: label, amount, unit, weightRef, ...rest }) => ({
				name: label,
				amount,
				unit,
				...(weightRef === undefined ? {} : { weightRef }),
				...rest,
			}),
		),
		displays: displays(ingredient, ingredient.amount),
		scaling,
	};
}

function recipeRows(recipe: Recipe): UnitAuditRow[] {
	const ingredients = recipe.ingredients.map((input) => {
		const ingredient = { ...input, recipeId: recipe.id };
		const scaling = Object.fromEntries(
			SERVING_CHOICES.map((servings) => [
				servings,
				displays(ingredient, ingredientAmount(ingredient, servings)),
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
						displays(option, option.amount * (index + 1)),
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
	const identities = [...ingredients, ...options].map(
		(row) =>
			`${row.recipe}/${row.family ? "family" : "ingredient"}/${row.ingredient}`,
	);
	const repeated = identities.find(
		(identity, index) => identities.indexOf(identity) !== index,
	);
	requireEvidence(
		repeated === undefined,
		repeated ?? recipe.id,
		"duplicate ingredient id",
	);
	return [...ingredients, ...options];
}

/** Complete canonical rows, alternatives, serving scaling and every family-diner count. */
export function unitAudit(
	library: RecipeLibrary,
	weights: WeightRegistry,
): UnitAudit {
	referenceAudit(weights);
	const rows = library.recipes.flatMap(recipeRows);
	const sourceIdentities = [
		...new Set(
			rows.map(
				(row) =>
					`${row.recipe}/${row.family ? "family" : "ingredient"}/${row.provenance.sourceIngredientId}`,
			),
		),
	].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return {
		recipeCount: library.recipes.length,
		ingredientCount: rows.length,
		alternativeCount: rows.reduce(
			(sum, row) => sum + row.alternatives.length,
			0,
		),
		sourceIdentityCount: sourceIdentities.length,
		sourceIdentitySha256: createHash("sha256")
			.update(JSON.stringify(sourceIdentities))
			.digest("hex"),
		rows,
	};
}

export async function main(
	argv: readonly string[],
	deps: CliDeps,
): Promise<ExitCode> {
	const [mode, ...extra] = argv;
	if ((mode !== undefined && mode !== "--write") || extra.length > 0)
		throw new Error(USAGE);
	const expected = jsonText(
		unitAudit(loadRecipeLibrary(), parseWeightRegistry(weightsData)),
	);
	if (mode === "--write") {
		await deps.files.write(AUDIT, expected);
		deps.log.info("✓ Wrote docs/recipe-units-audit.json.");
		return 0;
	}
	if ((await deps.files.read(AUDIT)) === expected) return 0;
	deps.log.error(STALE);
	return 1;
}

if (import.meta.main) await runCli(main, nodeCliDeps);
