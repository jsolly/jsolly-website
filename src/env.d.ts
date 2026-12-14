/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

declare namespace NodeJS {
	interface ProcessEnv {
		readonly MAINTENANCE_MODE?: string;
		readonly VERCEL_ENV?: string;
		readonly VERCEL_GIT_COMMIT_SHA?: string;
		readonly GITHUB_SHA?: string;
		readonly NODE_ENV?: string;
		readonly CI?: string;
		readonly CLIENT_ERROR_BUCKET_SECRET?: string;
		readonly VERCEL?: string;
		readonly VERCEL_SKEW_PROTECTION_ENABLED?: string;
		readonly VERCEL_DEPLOYMENT_ID?: string;
		readonly TEST_SUITE?: string;
		readonly A11Y_RESULTS?: string;
		readonly PRODUCTION_SANITY_REQUEST_ID?: string;
		readonly PRODUCTION_SANITY_RELEASE_SHA?: string;
		readonly USDA_API_KEY?: string;
	}
}
