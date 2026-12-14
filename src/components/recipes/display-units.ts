import { temperature } from "./recipe-logic.js";
import type { UnitPreference } from "./types.js";

const FRACTION_VALUES: ReadonlyMap<string, number> = new Map([
	["¼", 0.25],
	["½", 0.5],
	["¾", 0.75],
	["⅛", 0.125],
]);
const INCHES = /^(?<whole>\d*)(?<fraction>[¼½¾⅛])?$/u;
const FAHRENHEIT = /(?<degrees>\d+)°F/gu;
const GEOMETRY =
	/(?<![\d×])(?<a>\d+(?:\.\d+)?[¼½¾⅛]?|[¼½¾⅛])(?:(?<separator>×|–|-| to )(?<b>\d+(?:\.\d+)?[¼½¾⅛]?|[¼½¾⅛]))?(?:-inch| inches| inch)\b/gu;
/** Food-safety endpoints that round up rather than to the nearest 5°C. */
const SAFE_ENDPOINTS: ReadonlySet<number> = new Set([145, 160, 165]);

function inches(value: string): number {
	const groups = INCHES.exec(value)?.groups;
	if (!groups) return Number(value);
	const { whole, fraction } = groups;
	return (
		Number(whole || 0) + (fraction ? (FRACTION_VALUES.get(fraction) ?? 0) : 0)
	);
}
const centimetres = (value: string): number =>
	Number((inches(value) * 2.54).toFixed(2));

/** Convert display geometry only. Preserve the original setting and safe endpoint. */
export function cookText(text: string, units: UnitPreference = "us"): string {
	if (units === "us") return text;
	return text
		.replace(FAHRENHEIT, (_match, fahrenheit: string) =>
			temperature(
				Number(fahrenheit),
				"metric",
				SAFE_ENDPOINTS.has(Number(fahrenheit)),
			),
		)
		.replace(
			GEOMETRY,
			(original, a: string, separator: string | undefined, b?: string) =>
				`${centimetres(a)}${b ? `${separator ?? ""}${centimetres(b)}` : ""} cm (${original})`,
		);
}
