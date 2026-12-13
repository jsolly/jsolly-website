// Explicit Phase 1 quarantine ledger and temporary test workarounds.
//
// Every helper exported here exists ONLY because the underlying production
// module lacks a native external seam (injectable clock, env, logger, fs,
// HTTP/AWS transport, DOM/storage, or cache). Phase 2 (/gauntlet-loop) must
// refactor the supporting code to expose clean Sans-I/O seams, rewrite the
// callers to use those native seams, and delete this file completely.

const QUARANTINED_ENV_KEYS = ["MAINTENANCE_MODE"] as const;

export type QuarantinedEnvVar = (typeof QUARANTINED_ENV_KEYS)[number];

/**
 * QUARANTINE(phase-2): Mutates `process.env` because production modules read
 * global `process.env` directly:
 * - `api/recipe-browse.mjs:77` (`MAINTENANCE_MODE`)
 */
export async function withQuarantinedEnv<T>(
	overrides: Partial<Record<QuarantinedEnvVar, string | undefined>>,
	fn: () => Promise<T> | T,
): Promise<T> {
	// src/env.d.ts declares these variables read-only for production code.
	const env: Record<string, string | undefined> = process.env;
	const previous = new Map<QuarantinedEnvVar, string | undefined>();
	for (const key of QUARANTINED_ENV_KEYS) {
		if (!Object.hasOwn(overrides, key)) continue;
		const value = overrides[key];
		previous.set(key, env[key]);
		if (value === undefined) {
			Reflect.deleteProperty(env, key);
		} else {
			env[key] = value;
		}
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) {
				Reflect.deleteProperty(env, key);
			} else {
				env[key] = value;
			}
		}
	}
}

/*
 * Additional browser/tooling quarantines that cannot be expressed as a single
 * helper function and MUST be resolved and eliminated in Phase 2 (/gauntlet-loop):
 * - build/recipes/service-worker.js: implicit build-prepended globals + 742-line
 *   I/O-tangled worker forcing direct caches/registration.update/recipes-pwa-fixture
 *   HTML-mutation hacks
 * - src/components/recipes/recipe-pwa-client.mjs: module-level auto-boot + private
 *   state + hidden .recipe-pwa container forcing page.clock.fastForward(60_000) and
 *   synthetic focus events
 * - src/components/recipes/RecipeLibrary.svelte: 616-line god component flipping
 *   data-hydrated before async refreshSaved() completes, forcing
 *   ServiceWorker.prototype.postMessage proxying and #meal-results data-match-count
 * - api/recipe-browse.mjs: unseeded randomBytes(8) shuffle, process-global libraries
 *   Map cache, process.env.MAINTENANCE_MODE read, and process.cwd() defaults
 * - src/components/recipes/FilterMultiSelect.svelte & NutritionHelp.svelte:
 *   bits-ui 2.19.5 FocusScope remount timing workarounds
 */
