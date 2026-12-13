import type { VercelConfig } from "@vercel/config/v1";
import type { AstroUserConfig } from "astro";
import type { VercelEnv } from "./build-env.js";

type AstroCsp = Exclude<
	NonNullable<NonNullable<AstroUserConfig["security"]>["csp"]>,
	boolean
>;

// The Vercel Toolbar (Preview comments) loads from these hosts.
// https://vercel.com/docs/vercel-toolbar/managing-toolbar
export const VERCEL_TOOLBAR_SOURCES = {
	"script-src": ["https://vercel.live"],
	"connect-src": ["https://vercel.live", "wss://ws-us3.pusher.com"],
	"frame-src": ["https://vercel.live"],
	"img-src": ["https://vercel.live", "https://vercel.com", "data:", "blob:"],
	"font-src": ["https://vercel.live", "https://assets.vercel.com"],
	"style-src": ["https://vercel.live", "'unsafe-inline'"],
} as const;

type ToolbarDirective = keyof typeof VERCEL_TOOLBAR_SOURCES;

const TOOLBAR_BY_DIRECTIVE: ReadonlyMap<string, readonly string[]> = new Map(
	Object.entries(VERCEL_TOOLBAR_SOURCES),
);
const WHITESPACE = /\s+/u;

function withToolbar(directive: ToolbarDirective): string[] {
	return [...new Set(["'self'", ...VERCEL_TOOLBAR_SOURCES[directive]])];
}

/**
 * The Astro meta policy. Production builds allow only same-origin resources
 * plus Astro's script hashes. Vercel Preview builds (VERCEL_ENV=preview) also
 * allow the Vercel Toolbar so reviewers can comment on the deployment.
 * Browsers enforce the intersection with the header, so the middleware widens
 * the header the same way on Preview deployments (previewResponseHeaders).
 */
export function astroCsp(vercelEnv: VercelEnv | undefined): AstroCsp {
	if (vercelEnv !== "preview") {
		return {
			directives: ["default-src 'self'"],
			styleDirective: { resources: ["'self'", "'unsafe-inline'"] },
		};
	}
	return {
		directives: [
			"default-src 'self'",
			...(["connect-src", "frame-src", "img-src", "font-src"] as const).map(
				(directive) =>
					`${directive} ${withToolbar(directive).join(" ")}` as const,
			),
		],
		scriptDirective: { resources: withToolbar("script-src") },
		styleDirective: { resources: withToolbar("style-src") },
	};
}

/** The one Content-Security-Policy vercel.ts sends on every route. */
export function siteHeaderPolicy(config: VercelConfig): string {
	const policies = (config.headers ?? []).flatMap(({ source, headers }) =>
		headers
			.filter(({ key }) => key.toLowerCase() === "content-security-policy")
			.map(({ value }) => ({ source, value })),
	);
	const [policy] = policies;
	if (policies.length !== 1 || policy?.source !== "/(.*)") {
		throw new Error(
			'vercel.ts must send exactly one Content-Security-Policy, on "/(.*)"',
		);
	}
	return policy.value;
}

/** Directive name (lowercased, as browsers match it) to its source list. */
export type Directives = ReadonlyMap<string, readonly string[]>;

/**
 * Parses a serialized policy. Browsers ignore a repeated directive, so a
 * duplicate throws instead of being silently dropped.
 */
export function parseDirectives(policy: string): Directives {
	const directives = new Map<string, readonly string[]>();
	for (const entry of policy.split(";")) {
		const [rawName, ...sources] = entry.trim().split(WHITESPACE);
		if (!rawName) continue;
		const name = rawName.toLowerCase();
		if (directives.has(name)) {
			throw new Error(
				`${name} appears twice; browsers ignore a repeated directive`,
			);
		}
		directives.set(name, sources);
	}
	return directives;
}

/**
 * The header policy with the Vercel Toolbar hosts added to each directive it
 * already restricts. Directives the header leaves to the Astro meta stay absent.
 */
function previewHeaderPolicy(policy: string): string {
	return [...parseDirectives(policy)]
		.map(([name, sources]) => {
			const toolbar = TOOLBAR_BY_DIRECTIVE.get(name) ?? [];
			return [name, ...new Set([...sources, ...toolbar])].join(" ");
		})
		.join("; ");
}

/**
 * Response headers the middleware adds to pages and browse rewrites: the
 * widened policy on Vercel Preview deployments, nothing anywhere else.
 */
export function previewResponseHeaders(
	vercelEnv: VercelEnv | undefined,
	config: VercelConfig,
): Readonly<Record<string, string>> {
	return vercelEnv === "preview"
		? {
				"Content-Security-Policy": previewHeaderPolicy(
					siteHeaderPolicy(config),
				),
			}
		: {};
}
