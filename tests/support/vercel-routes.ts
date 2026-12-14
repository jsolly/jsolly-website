// Vercel's own router library compiling a project's redirects and headers, so
// tests route a path exactly as Vercel does before its filesystem phase.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Header, Redirect } from "@vercel/routing-utils";
import { getTransformedRoutes, isHandler } from "@vercel/routing-utils";
import { z } from "zod";
import { config as rootConfig } from "../../vercel.ts";

const LEGACY_VERCEL_JSON = fileURLToPath(
	new URL("../../legacy/blogthedata/vercel.json", import.meta.url),
);

// The parts of a vercel.json that routing reads.
const routingSchema = z.object({
	redirects: z.array(
		z.strictObject({
			source: z.string(),
			destination: z.string(),
			statusCode: z.number(),
		}),
	),
	headers: z.array(
		z.strictObject({
			source: z.string(),
			headers: z.array(z.strictObject({ key: z.string(), value: z.string() })),
		}),
	),
});

/** One compiled route of the pre-filesystem phase. */
export interface CompiledRoute {
	readonly regex: RegExp;
	/** A redirect's status; undefined for a header route. */
	readonly status: number | undefined;
	readonly headers: Readonly<Record<string, string>>;
	/** Whether matching continues past this route, as header routes do. */
	readonly continue: boolean;
}

/** What Vercel answers for one path before its filesystem phase. */
export interface Routed {
	/** The first redirect that matches, if any. */
	readonly redirect: {
		readonly status: number;
		readonly location: string;
	} | null;
	/** The headers of every header route that matched before that redirect. */
	readonly headers: Readonly<Record<string, string>>;
	/** How many redirect routes match: an exact old URL must hit one. */
	readonly redirectHits: number;
}

function compileRoutes(config: {
	readonly redirects: readonly Redirect[];
	readonly headers: readonly Header[];
	readonly trailingSlash?: boolean;
}): readonly CompiledRoute[] {
	const { routes, error } = getTransformedRoutes({
		redirects: [...config.redirects],
		headers: [...config.headers],
		...(config.trailingSlash === undefined
			? {}
			: { trailingSlash: config.trailingSlash }),
	});
	if (error !== null || routes === null) {
		throw new Error(`routing-utils rejected config: ${error?.message}`, {
			cause: error,
		});
	}
	return routes.map((route) => {
		if (isHandler(route)) {
			throw new Error(`unexpected handle route ${route.handle}`);
		}
		return {
			// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- Tests compile reviewed route configuration, never request input.
			regex: new RegExp(route.src, "u"),
			status: route.status,
			headers: route.headers ?? {},
			continue: route.continue === true,
		};
	});
}

/** The legacy project's committed vercel.json, compiled. */
export function legacyVercelRoutes(): readonly CompiledRoute[] {
	return compileRoutes(
		routingSchema.parse(JSON.parse(readFileSync(LEGACY_VERCEL_JSON, "utf8"))),
	);
}

/**
 * The jsolly.com project's own config (the repository root's vercel.ts),
 * compiled. routePath ignores `has`, so the apex-host redirect (it only
 * answers jsolly.com) stays out.
 */
export function rootVercelRoutes(): readonly CompiledRoute[] {
	return compileRoutes({
		redirects: (rootConfig.redirects ?? []).filter((redirect) => !redirect.has),
		headers: rootConfig.headers ?? [],
		...(rootConfig.trailingSlash === undefined
			? {}
			: { trailingSlash: rootConfig.trailingSlash }),
	});
}

/**
 * Walks compiled routes in order, as Vercel does before its filesystem phase:
 * header routes continue and accumulate headers, the first redirect answers.
 */
export function routePath(
	routes: readonly CompiledRoute[],
	pathname: string,
): Routed {
	const headers: Record<string, string> = {};
	let redirect: Routed["redirect"] = null;
	let redirectHits = 0;
	for (const route of routes) {
		if (!route.regex.test(pathname)) continue;
		if (route.status !== undefined) {
			redirectHits += 1;
			const { Location: location } = route.headers;
			if (location === undefined) {
				throw new Error(`redirect route ${route.regex} has no Location`);
			}
			redirect ??= { status: route.status, location };
		} else if (redirect === null && route.continue) {
			Object.assign(headers, route.headers);
		}
	}
	return { redirect, headers, redirectHits };
}
