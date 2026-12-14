import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Routing } from "../../src/lib/edge-routing.ts";
import { siteRouter } from "../../src/lib/site-router.ts";
import {
	type BuiltPage,
	exists,
	readBuiltPages,
	routeManifest,
} from "../built-site.helpers.ts";
import {
	attribute,
	elementsUnder,
	isHtmlElement,
	parseHtml,
} from "../html-tree.helpers.ts";
import {
	type MarkdownHtmlFacts,
	markdownHtmlFacts,
} from "./markdown-html.helpers.ts";
import type { Defer } from "./suite-facts.helpers.ts";
import { createTempCopy, requireSuccess } from "./temp-copy.helpers.ts";

/** The recipe service worker's path in dist/. */
export const RECIPE_WORKER = "recipes/service-worker.js";

type MaintenancePageFacts = BuiltPage &
	Pick<
		MarkdownHtmlFacts,
		| "main"
		| "manifest"
		| "blogPostings"
		| "firstHeading"
		| "noteHeading"
		| "note"
	> &
	Context7MetaFacts;

interface MaintenanceMarkdown {
	readonly key: string;
	readonly file: string;
	readonly body: string;
}

/**
 * Builds the site with MAINTENANCE_MODE=true in a throwaway copy of the
 * working tree and gathers what the maintenance scenarios read: the build's
 * dist/, its Markdown and HTML pages, whether it wrote the recipe service
 * worker, and the router a production deployment of it runs. The copy runs
 * every stage of `npm run build:maintenance` but the first, the blog media
 * check: it reads no switch, the gate's own build runs it, and it alone took
 * about 22 seconds. `defer` closes the copy after the suite.
 */
export async function buildMaintenanceSite(defer: Defer) {
	const copy = await createTempCopy("maintenance", {
		MAINTENANCE_MODE: "true",
	});
	defer(() => copy.remove());
	requireSuccess(copy.astroBuild());
	requireSuccess(copy.pwaBuild());
	const dist = join(copy.dir, "dist");
	const { markdownRoutes } = await routeManifest(copy.dir);
	const markdownPages: readonly MaintenanceMarkdown[] = await Promise.all(
		markdownRoutes.map(async ([key, file]) => ({
			key,
			file,
			body: await readFile(join(dist, file), "utf8"),
		})),
	);
	const pages: readonly MaintenancePageFacts[] = (
		await readBuiltPages(dist)
	).map(({ file, html }) => {
		const { main, manifest, blogPostings, firstHeading, noteHeading, note } =
			markdownHtmlFacts(html);
		return {
			file,
			html,
			main,
			manifest,
			blogPostings,
			firstHeading,
			noteHeading,
			note,
			...inspectContext7Meta(html),
		};
	});
	return {
		dist,
		markdownPages,
		pages,
		workerBuilt: await exists(join(dist, RECIPE_WORKER)),
		// The router a MAINTENANCE_MODE=true production deployment of this
		// build runs.
		maintenanceRouter: siteRouter(new Map(markdownRoutes), {
			VERCEL_ENV: "production",
			MAINTENANCE_MODE: "true",
		}),
	};
}

// biome-ignore lint/security/noSecrets: public Context7 site verification key, not a credential.
export const SITE_VERIFICATION = "ask_43369889032b1355b89bc7f4";

/** What a page carries for Context7 Ask: its verification meta tag and its hidden note. */
export interface Context7MetaFacts {
	readonly hasVerificationMeta: boolean;
	readonly hasContext7Note: boolean;
}

/** Reads the Context7 Ask verification meta tag and hidden note off the built page `html`. */
function inspectContext7Meta(html: string): Context7MetaFacts {
	const elements = [...elementsUnder(parseHtml(html))];
	return {
		hasVerificationMeta: elements.some(
			(element) =>
				element.tagName === "meta" &&
				isHtmlElement(element) &&
				attribute(element, "name") === "context7-site-verification" &&
				attribute(element, "content") === SITE_VERIFICATION,
		),
		hasContext7Note: elements.some(
			(element) => attribute(element, "data-context7-ask") !== null,
		),
	};
}

/** The router's own response; a continuation or rewrite fails, naming what the router decided. */
export function ownResponse(routing: Routing): Response {
	if (routing.kind !== "respond") {
		throw new Error(
			`The router decided to ${routing.kind} instead of answering itself.`,
		);
	}
	return routing.response;
}
