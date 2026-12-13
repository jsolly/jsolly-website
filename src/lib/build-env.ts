import type { Env } from "./ports.js";

type VercelEnv = "production" | "preview" | "development";

/** The build-time switches the deployment environment sets, parsed. */
interface BuildEnv {
	/** `MAINTENANCE_MODE=true`: every page renders only the maintenance notice. */
	readonly maintenance: boolean;
	/** Vercel's deployment target; `undefined` for local and CI builds. */
	readonly vercelEnv: VercelEnv | undefined;
}

/**
 * Parses the build's switches. A value outside each variable's documented
 * spellings fails the build: a typo must not silently publish the live site
 * during maintenance or ship a Preview build as Production.
 */
export function readBuildEnv(
	env: Env<"MAINTENANCE_MODE" | "VERCEL_ENV">,
): BuildEnv {
	return {
		maintenance: parseMaintenanceMode(env.MAINTENANCE_MODE),
		vercelEnv: parseVercelEnv(env.VERCEL_ENV),
	};
}

function parseMaintenanceMode(value: string | undefined): boolean {
	switch (value) {
		case undefined:
		case "false":
			return false;
		case "true":
			return true;
		default:
			throw new Error(
				`MAINTENANCE_MODE must be "true" or "false", but is ${JSON.stringify(value)}.`,
			);
	}
}

function parseVercelEnv(value: string | undefined): VercelEnv | undefined {
	switch (value) {
		case undefined:
		case "production":
		case "preview":
		case "development":
			return value;
		default:
			throw new Error(
				`VERCEL_ENV must be "production", "preview" or "development", but is ${JSON.stringify(value)}.`,
			);
	}
}
