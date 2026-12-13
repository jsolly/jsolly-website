import type { Env } from "./ports.js";

/** Vercel's deployment target. */
export type VercelEnv = "production" | "preview" | "development";

/** The build-time switches the deployment environment sets, parsed. */
export interface BuildEnv {
	/** `MAINTENANCE_MODE=true`: every page renders only the maintenance notice. */
	readonly maintenance: boolean;
	/** Vercel's deployment target; `undefined` for local and CI builds. */
	readonly vercelEnv: VercelEnv | undefined;
	/**
	 * The deployment ID build assets carry as `?dpl=` so Vercel Skew Protection
	 * serves each page the assets it was built with; `undefined` for local and
	 * CI builds, which stay portable.
	 */
	readonly assetPin: string | undefined;
}

/**
 * Parses the build's switches. A value outside each variable's documented
 * spellings fails the build: a typo must not silently publish the live site
 * during maintenance, ship a Preview build as Production or ship a Vercel
 * build with unpinned assets.
 */
export function readBuildEnv(
	env: Env<
		| "MAINTENANCE_MODE"
		| "VERCEL_ENV"
		| "VERCEL"
		| "VERCEL_SKEW_PROTECTION_ENABLED"
		| "VERCEL_DEPLOYMENT_ID"
	>,
): BuildEnv {
	return {
		maintenance: parseMaintenanceMode(env.MAINTENANCE_MODE),
		vercelEnv: parseVercelEnv(env.VERCEL_ENV),
		assetPin: parseAssetPin(env),
	};
}

/**
 * `MAINTENANCE_MODE`, which the build and the edge middleware both read: only
 * `"true"` takes the site offline, and any spelling but `"true"` or `"false"`
 * throws.
 */
export function parseMaintenanceMode(value: string | undefined): boolean {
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

/** `VERCEL_ENV`, which the build and the edge middleware both read; an unknown target throws. */
export function parseVercelEnv(
	value: string | undefined,
): VercelEnv | undefined {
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

function parseAssetPin(
	env: Env<
		"VERCEL" | "VERCEL_SKEW_PROTECTION_ENABLED" | "VERCEL_DEPLOYMENT_ID"
	>,
): string | undefined {
	if (env.VERCEL === undefined) return;
	if (env.VERCEL !== "1") {
		throw new Error(
			`VERCEL must be "1" on Vercel builds, but is ${JSON.stringify(env.VERCEL)}.`,
		);
	}
	if (
		env.VERCEL_SKEW_PROTECTION_ENABLED !== "1" ||
		env.VERCEL_DEPLOYMENT_ID === undefined ||
		env.VERCEL_DEPLOYMENT_ID === ""
	) {
		throw new Error(
			"Vercel asset pinning requires enabled Skew Protection and VERCEL_DEPLOYMENT_ID.",
		);
	}
	return env.VERCEL_DEPLOYMENT_ID;
}
