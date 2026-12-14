import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

// Runs the real `recipes:usda` command for the USDA API check and describes the
// reviewed nutrition values its printed records are held to.

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export const nutritionData = z.object({
	nutrients: z.array(
		z.object({ key: z.string(), usdaId: z.number(), unit: z.string() }),
	),
	recipes: z.record(
		z.string(),
		z.array(
			z.looseObject({
				source: z.string(),
				nutrients: z.record(z.string(), z.number().nullable()),
				macros: z.record(z.string(), z.number().nullable()),
				nutrientSources: z.record(z.string(), z.string()).optional(),
				macroSource: z.string().optional(),
				assumedMacroFields: z.array(z.string()).optional(),
			}),
		),
	),
});

function usdaKey(): string {
	const key = process.env.USDA_API_KEY;
	if (!key) {
		throw new Error(
			"USDA_API_KEY is not set: the third-party API suite needs the USDA FoodData Central key.",
		);
	}
	return key;
}

const TS_SOURCES = fileURLToPath(
	new URL("../../build/ts-sources.ts", import.meta.url),
);
const USDA_TOOL = fileURLToPath(
	new URL("../../src/components/recipes/tools/usda.ts", import.meta.url),
);

interface UsdaRun {
	readonly key: string;
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs `npm run recipes:usda -- <args>` with the key on stdin, as a person's run does. */
export function runUsda(args: readonly string[]): UsdaRun {
	const key = usdaKey();
	const { status, stdout, stderr } = spawnSync(
		"node",
		["--import", TS_SOURCES, USDA_TOOL, ...args],
		{ cwd: ROOT, input: key, encoding: "utf8", timeout: 45_000 },
	);
	return { key, status, stdout, stderr };
}

/** The run's printed JSON, once it succeeded without printing its key. */
export function printedJson({ key, status, stdout, stderr }: UsdaRun): unknown {
	if (stdout.includes(key) || stderr.includes(key))
		throw new Error("the USDA tool printed its key");
	if (status !== 0) throw new Error(`recipes:usda failed: ${stderr}`);
	return JSON.parse(stdout);
}
