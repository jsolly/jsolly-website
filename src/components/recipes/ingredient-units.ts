import { FLUID_OUNCE_ML } from "./constants.js";
import type {
	DisplayPortion,
	MeasureUnit,
	PortionUnit,
	VolumeUnit,
	WeightReference,
} from "./types.js";

// NIST customary units. A fluid ounce is volume, never mass.
const OUNCE_GRAMS = 28.349523125;
const POUND_GRAMS = 453.59237;
const MASS_GRAMS: ReadonlyMap<MeasureUnit, number> = new Map([
	["g", 1],
	["oz", OUNCE_GRAMS],
	["lb", POUND_GRAMS],
]);
const VOLUME_ML: ReadonlyMap<MeasureUnit, number> = new Map([
	["ml", 1],
	["fl oz", FLUID_OUNCE_ML],
	["tsp", 4.92892159375],
	["tbsp", 14.78676478125],
	["cup", 236.5882365],
]);
const NIST_SOURCE = "https://www.nist.gov/pml/special-publication-811";
const SPOON_UNITS: readonly VolumeUnit[] = ["cup", "tbsp", "tsp"];
// Kitchen fractions a rounded household quantity may land on.
const KITCHEN_FRACTIONS = [
	1 / 8,
	1 / 6,
	1 / 4,
	1 / 3,
	3 / 8,
	1 / 2,
	5 / 8,
	2 / 3,
	3 / 4,
	5 / 6,
	7 / 8,
];
type PortionNames = Pick<DisplayPortion, "singular" | "plural" | "prefix">;
// Labels describe explicit observed portions, never inferred food identities.
const PORTION_LABELS: ReadonlyMap<PortionUnit, PortionNames> = new Map([
	["head", { singular: "head", plural: "heads" }],
	["bunch", { singular: "bunch", plural: "bunches" }],
	["slice", { singular: "slice", plural: "slices" }],
	["fillet", { singular: "fillet", plural: "fillets" }],
	["clove", { singular: "clove", plural: "cloves" }],
	["stalk", { singular: "stalk", plural: "stalks" }],
	["spear", { singular: "spear", plural: "spears" }],
	["strip", { singular: "strip", plural: "strips" }],
	["cube", { singular: "cube", plural: "cubes" }],
	["packet", { singular: "packet", plural: "packets" }],
	["stick", { singular: "stick", plural: "sticks" }],
]);
// A counted ingredient reads exactly against these observed portions.
const COUNTED_PORTIONS: ReadonlySet<PortionUnit> = new Set([
	"count",
	"clove",
	"lemon",
	"lime",
]);

/** An alternative product measured at its own amount and weight reference. */
interface MeasurableAlternative {
	readonly name: string;
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly weightReference?: WeightReference;
}
/** Anything measured from an amount, a unit and an explicit cooking weight basis. */
export interface Measurable {
	readonly amount: number;
	readonly unit: MeasureUnit;
	readonly weightReference?: WeightReference;
	readonly alternatives?: readonly MeasurableAlternative[];
	// Labels that name the measurement in a failure.
	readonly recipeId?: string;
	readonly id?: string;
	readonly name?: string;
	readonly ingredientName?: string;
}
export interface IngredientWeight {
	readonly gramsPerUnit: number;
	readonly source: string;
	readonly kind: WeightReference["kind"];
	readonly description?: string;
	readonly referenceId?: string;
	readonly gramsPerMl?: number;
	readonly referenceSource?: string;
}
interface Measurement {
	readonly quantity: string;
	readonly status: "portion" | "volume" | "mass";
}
export interface IngredientMeasure {
	/** The measurements joined for display, e.g. "1 cup / 120 g / 4.23 oz". */
	readonly quantity: string;
	readonly measurements: readonly Measurement[];
	readonly status: Measurement["status"] | "multiple";
	readonly grams: number;
	readonly source: string;
	readonly alternatives?: readonly AlternativeMeasure[];
}
export interface AlternativeMeasure extends IngredientMeasure {
	readonly name: string;
}
type Measurements = readonly [Measurement, ...Measurement[]];

const positive = (value: number | undefined): value is number =>
	value !== undefined && Number.isFinite(value) && value > 0;

// Kitchen fractions, each with the glyph formatQuantity shows for it.
const FRACTION_GLYPHS: readonly (readonly [number, string])[] = [
	[0, ""],
	[1 / 8, "⅛"],
	[1 / 6, "⅙"],
	[1 / 4, "¼"],
	[1 / 3, "⅓"],
	[3 / 8, "⅜"],
	[1 / 2, "½"],
	[5 / 8, "⅝"],
	[2 / 3, "⅔"],
	[3 / 4, "¾"],
	[5 / 6, "⅚"],
	[7 / 8, "⅞"],
	[1, ""],
];

/** Use familiar fractions for kitchen measures; retain two decimals otherwise. */
function formatQuantity(value: number): string {
	if (!Number.isFinite(value)) return "—";
	if (value === 0) return "0";
	const sign = value < 0 ? "−" : "";
	const magnitude = Math.abs(value);
	if (magnitude >= 10) return sign + Number(magnitude.toFixed(2)).toString();
	const whole = Math.floor(magnitude + 1e-9);
	const remainder = magnitude - whole;
	const fraction = FRACTION_GLYPHS.find(
		([step]) => Math.abs(remainder - step) < 0.012,
	);
	if (!fraction) return sign + Number(magnitude.toFixed(2)).toString();
	const [decimal, glyph] = fraction;
	const integer = whole + (decimal === 1 ? 1 : 0);
	return (
		sign + (glyph ? `${integer ? `${integer} ` : ""}${glyph}` : String(integer))
	);
}

function invalid(measurable: Measurable, reason: string): never {
	const label =
		[measurable.id, measurable.name, measurable.ingredientName].find(Boolean) ??
		"unnamed ingredient";
	throw new Error(
		`Invalid measurement for ${measurable.recipeId ? `${measurable.recipeId}/` : ""}${label}: ${reason}`,
	);
}

/** Grams per unit of an observed portion, or undefined when it is unusable. */
function observedGrams(
	observation: WeightReference["measures"][MeasureUnit],
): number | undefined {
	return observation &&
		positive(observation.grams) &&
		positive(observation.amount)
		? observation.grams / observation.amount
		: undefined;
}

/** Round once for display and retain a positive numeric quantity for tiny spices. */
function measureNumber(
	value: number,
	decimals = value >= 10 ? 0 : value >= 1 ? 1 : 2,
): string {
	const rounded = Number(value.toFixed(decimals));
	return String(rounded || Number(value.toPrecision(2)));
}

/** The nearest candidate to value; ties keep the earlier candidate. */
function nearest(value: number, candidates: readonly number[]): number {
	return candidates.reduce((best, candidate) =>
		Math.abs(candidate - value) < Math.abs(best - value) ? candidate : best,
	);
}

function referenceGramsPerUnit(
	measurable: Measurable,
	reference: WeightReference,
): number {
	const { unit } = measurable;
	const direct = reference.measures[unit];
	if (direct) {
		const grams = observedGrams(direct);
		return (
			grams ??
			invalid(measurable, `invalid ${unit} observation in ${reference.id}`)
		);
	}
	const volume = VOLUME_ML.get(unit);
	const basis = reference.volumeInterpolationUnit;
	if (basis && volume) {
		const basisMl = VOLUME_ML.get(basis);
		const grams = observedGrams(reference.measures[basis]);
		return basisMl && grams !== undefined
			? (grams / basisMl) * volume
			: invalid(
					measurable,
					`invalid volume interpolation observation in ${reference.id}`,
				);
	}
	if (reference.kind === "liquid" && positive(reference.gramsPerMl) && volume) {
		return reference.gramsPerMl * volume;
	}
	return invalid(measurable, `no ${unit} observation in ${reference.id}`);
}

const gramsPerMlOf = (reference: WeightReference) =>
	reference.gramsPerMl === undefined
		? {}
		: { gramsPerMl: reference.gramsPerMl };

/** Explicit cooking references only. Display prose never determines food identity. */
export function ingredientWeight(measurable: Measurable): IngredientWeight {
	const reference = measurable.weightReference;
	const mass = MASS_GRAMS.get(measurable.unit);
	if (mass) {
		return {
			gramsPerUnit: mass,
			source: NIST_SOURCE,
			kind: reference?.kind ?? "mass",
			...(reference
				? {
						referenceId: reference.id,
						...gramsPerMlOf(reference),
						referenceSource: reference.source,
					}
				: {}),
		};
	}
	if (!reference) {
		return invalid(
			measurable,
			`missing weight reference for ${measurable.unit}`,
		);
	}
	return {
		gramsPerUnit: referenceGramsPerUnit(measurable, reference),
		source: reference.source,
		description: reference.description,
		kind: reference.kind,
		referenceId: reference.id,
		...gramsPerMlOf(reference),
	};
}

/** Preserve the unrounded cooking mass through scaling and every consumer. */
export function ingredientGrams(
	measurable: Measurable,
	amount = measurable.amount,
): number {
	if (!positive(amount)) {
		return invalid(measurable, "amount must be finite and positive");
	}
	const grams = amount * ingredientWeight(measurable).gramsPerUnit;
	return positive(grams)
		? grams
		: invalid(measurable, "resolved grams must be finite and positive");
}

function portionNames(
	reference: WeightReference,
): { readonly unit: PortionUnit; readonly names: PortionNames } | undefined {
	if (reference.displayPortion) {
		return {
			unit: reference.displayPortion.unit,
			names: reference.displayPortion,
		};
	}
	for (const [unit, names] of PORTION_LABELS)
		if (reference.measures[unit]) return { unit, names };
	return undefined;
}

function portionMeasure(
	measurable: Measurable,
	grams: number,
): Measurement | undefined {
	const reference = measurable.weightReference;
	const portion = reference && portionNames(reference);
	if (!reference || !portion) return undefined;
	const { unit, names } = portion;
	const gramsPerPortion = observedGrams(reference.measures[unit]);
	if (gramsPerPortion === undefined) {
		return invalid(
			measurable,
			`invalid household display portion in ${reference.id}`,
		);
	}
	const count = grams / gramsPerPortion;
	const exact =
		measurable.unit === unit ||
		(measurable.unit === "count" && COUNTED_PORTIONS.has(unit));
	if (!exact && count < 1 / 8) return undefined;
	const whole = Math.floor(count);
	const rounded = exact
		? count
		: count >= 5
			? Math.round(count)
			: nearest(
					count,
					[
						whole,
						...KITCHEN_FRACTIONS.map((fraction) => whole + fraction),
						whole + 1,
					].filter(positive),
				);
	const shown =
		!exact && Math.abs(rounded - count) / count <= 0.15 ? rounded : count;
	const article =
		unit === "can" && shown < 1
			? names.singular.startsWith("8 ")
				? "of an "
				: "of a "
			: "";
	return {
		quantity: `${names.prefix ?? ""}${exact ? "" : "about "}${formatQuantity(shown)} ${article}${shown <= 1 ? names.singular : names.plural}`,
		status: "portion",
	};
}

/** How many of a spoon unit the grams fill, from the first usable observation. */
function spoonAmount(
	reference: WeightReference,
	unit: VolumeUnit,
	grams: number,
): number | undefined {
	const direct = observedGrams(reference.measures[unit]);
	if (direct !== undefined) return grams / direct;
	const unitMl = VOLUME_ML.get(unit);
	if (unitMl === undefined) return undefined;
	const basis = reference.volumeInterpolationUnit;
	const basisMl = basis && VOLUME_ML.get(basis);
	const basisGrams = basis && observedGrams(reference.measures[basis]);
	if (basisMl && basisGrams !== undefined) {
		return grams / (basisGrams / basisMl) / unitMl;
	}
	if (reference.kind === "liquid" && positive(reference.gramsPerMl)) {
		return grams / reference.gramsPerMl / unitMl;
	}
	return undefined;
}

function spoonMeasure(
	measurable: Measurable,
	grams: number,
): Measurement | undefined {
	const reference = measurable.weightReference;
	if (!reference) return undefined;
	const quantities = SPOON_UNITS.flatMap((unit) => {
		const amount = spoonAmount(reference, unit, grams);
		return amount === undefined ? [] : [{ unit, amount }];
	});
	const choice =
		quantities.find(
			({ unit, amount }) =>
				(unit === "cup" && amount >= 0.25) || (unit === "tbsp" && amount >= 1),
		) ?? quantities.at(-1);
	if (!choice) return undefined;
	const whole = Math.floor(choice.amount);
	const kitchen = nearest(
		choice.amount,
		[
			whole,
			...[...KITCHEN_FRACTIONS, 1].map((fraction) => whole + fraction),
		].filter(positive),
	);
	const approximate =
		Math.abs(kitchen - choice.amount) > 1e-9 &&
		Math.abs(kitchen - choice.amount) / choice.amount <= 0.1;
	return {
		quantity: `${approximate ? "about " : ""}${formatQuantity(approximate ? kitchen : choice.amount)} ${choice.unit}`,
		status: "volume",
	};
}

/** A liquid's volume, from its own unit or its reference density. */
function liquidMl(
	measurable: Measurable,
	amount: number,
	grams: number,
	gramsPerMl: number | undefined,
): number {
	const volume = VOLUME_ML.get(measurable.unit);
	const ml = volume
		? amount * volume
		: positive(gramsPerMl)
			? grams / gramsPerMl
			: undefined;
	return positive(ml)
		? ml
		: invalid(
				measurable,
				"liquid mass or portion needs an explicit gramsPerMl",
			);
}

/** Up to three equivalents: a household measure, whole grams, then customary units. */
function equivalents(
	measurable: Measurable,
	weight: IngredientWeight,
	amount: number,
	grams: number,
): Measurements {
	const household =
		portionMeasure(measurable, grams) ?? spoonMeasure(measurable, grams);
	if (grams < 1) return [{ quantity: "A pinch", status: "portion" }];
	const mass: Measurement = {
		quantity: `${Math.round(grams)} g`,
		status: "mass",
	};
	const known: Measurements = household ? [household, mass] : [mass];
	if (weight.kind === "liquid") {
		const ml = liquidMl(measurable, amount, grams, weight.gramsPerMl);
		const metric: Measurement = {
			quantity: `${measureNumber(ml)} mL`,
			status: "volume",
		};
		return household
			? [...known, metric]
			: [
					...known,
					metric,
					{
						quantity: `${measureNumber(ml / FLUID_OUNCE_ML, 2)} fl oz`,
						status: "volume",
					},
				];
	}
	const [unit, unitGrams] =
		grams >= POUND_GRAMS
			? (["lb", POUND_GRAMS] as const)
			: (["oz", OUNCE_GRAMS] as const);
	return [
		...known,
		{
			quantity: `${measureNumber(grams / unitGrams, 2)} ${unit}`,
			status: "mass",
		},
	];
}

/** Show useful household, whole-gram and customary equivalents from one exact mass. */
export function ingredientMeasure(
	measurable: Measurable,
	amount: number,
): IngredientMeasure {
	const grams = ingredientGrams(measurable, amount);
	const weight = ingredientWeight(measurable);
	const measurements = equivalents(measurable, weight, amount, grams);
	const measure: IngredientMeasure = {
		quantity: measurements.map(({ quantity }) => quantity).join(" / "),
		measurements,
		status: measurements.length > 1 ? "multiple" : measurements[0].status,
		grams,
		source: weight.source,
	};
	const { alternatives } = measurable;
	if (alternatives === undefined || alternatives.length === 0) return measure;
	if (!positive(measurable.amount)) {
		return invalid(
			measurable,
			"alternative scaling needs a positive base amount",
		);
	}
	const ratio = amount / measurable.amount;
	return {
		...measure,
		alternatives: alternatives.map((alternative) => ({
			name: alternative.name,
			...ingredientMeasure(
				{
					...alternative,
					...(measurable.recipeId === undefined
						? {}
						: { recipeId: measurable.recipeId }),
					id: `${measurable.id}/${alternative.name}`,
				},
				alternative.amount * ratio,
			),
		})),
	};
}
