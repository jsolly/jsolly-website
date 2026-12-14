// Audits built pages with axe-core in Chromium at each width in WIDTHS. With no
// arguments it audits every built HTML document; `--sample` audits SAMPLE (PR
// CI); route arguments audit only those routes. A11Y_RESULTS names the results
// file (default accessibility-results.json), which records every completed
// page-viewport, the number expected, and what stopped the audit, if anything;
// the a11y workflow reports it through monitoring/accessibility-report.ts.
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AxeResults } from "axe-core";
import axeCore from "axe-core";
import type { Browser } from "playwright";
import type { Env, Logger } from "../src/lib/ports.ts";
import { builtPages } from "./accessibility-pages.ts";
import { SAMPLE, WIDTHS, type Width } from "./constants.ts";
import { launchLoopbackBrowser } from "./loopback-browser.ts";

declare global {
	interface Window {
		// What axeCore.source defines in the audited page.
		readonly axe: typeof axeCore;
	}
}

// Pages audited at once at each width.
const PAGES_IN_FLIGHT = 4;
const VIEWPORT_HEIGHT = 900;
const MEDIA_TYPES: Readonly<Record<string, string>> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".webp": "image/webp",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
};

/** One page at one width: axe's findings, as the results file records them. */
export interface PageAudit {
	readonly path: string;
	readonly width: Width;
	readonly violations: AxeResults["violations"];
	readonly incomplete: AxeResults["incomplete"];
}

/** Every page-viewport that completed, and what stopped the others. */
export interface SiteAudit {
	readonly results: readonly PageAudit[];
	readonly failures: readonly unknown[];
}

const errorCode = (error: unknown): unknown =>
	error instanceof Error && "code" in error ? error.code : undefined;

async function auditPage(
	browser: Browser,
	origin: string,
	path: string,
	width: Width,
): Promise<PageAudit> {
	// Each document owns its browser state. Baseline DOM checks do not install
	// workers or carry saved recipes, preferences, or module requests between pages.
	const context = await browser.newContext({
		viewport: { width, height: VIEWPORT_HEIGHT },
		bypassCSP: true,
		serviceWorkers: "block",
	});
	try {
		// Avoid handling same-origin asset requests in this audit's route callback.
		await context.route(
			(url) => url.origin !== origin,
			(route) => route.abort(),
		);
		const page = await context.newPage();
		const response = await page.goto(origin + path, { waitUntil: "load" });
		if (!response?.ok())
			throw new Error(`Failed to load ${path}: ${response?.status()}`);
		try {
			await page.waitForFunction(
				() => !document.querySelector("astro-island[ssr]"),
			);
		} catch (error) {
			const pending = await page
				.locator("astro-island[ssr]")
				.evaluateAll((nodes) =>
					nodes.map(
						(node) => node.getAttribute("component-url") ?? "<unknown>",
					),
				);
			throw new Error(
				`Hydration failed for ${width}px ${path}; pending islands: ${pending.join(", ")}`,
				{ cause: error },
			);
		}
		await page.evaluate(() => document.fonts.ready);
		await page.evaluate(async () => {
			const finite = document
				.getAnimations()
				.filter(
					(animation) =>
						animation.effect?.getComputedTiming().iterations !== Infinity,
				);
			await Promise.all(
				finite.map((animation) => animation.finished.catch(() => undefined)),
			);
		});
		await page.evaluate(axeCore.source);
		const { violations, incomplete } = await page.evaluate(() =>
			window.axe.run(),
		);
		return { path, width, violations, incomplete };
	} finally {
		await context.close();
	}
}

/**
 * Audits each of `pages` on `origin` at every width, each page-viewport in a
 * fresh browser context with service workers blocked. A page that fails stops
 * only the worker that loaded it; the others finish the queue.
 */
export async function auditSite({
	origin,
	pages,
	widths,
	browser,
	log,
}: {
	readonly origin: string;
	readonly pages: readonly string[];
	readonly widths: readonly Width[];
	readonly browser: Browser;
	readonly log: Logger;
}): Promise<SiteAudit> {
	const results: PageAudit[] = [];
	const workers = widths.flatMap((width) => {
		const queue = [...pages];
		async function drain(): Promise<void> {
			const path = queue.shift();
			if (path === undefined) return;
			const audit = await auditPage(browser, origin, path, width);
			results.push(audit);
			log.info(
				`${width} ${path}: ${audit.violations.length} violations, ${audit.incomplete.length} need review`,
			);
			return drain();
		}
		return Array.from({ length: PAGES_IN_FLIGHT }, drain);
	});
	const settled = await Promise.allSettled(workers);
	return {
		results,
		failures: settled.flatMap((outcome): unknown[] =>
			outcome.status === "rejected" ? [outcome.reason] : [],
		),
	};
}

// Serves root on a loopback port: 403 outside root, 404 for a missing file.
async function serveDirectory(root: string) {
	const errors: unknown[] = [];
	const server = createServer(async (req, res) => {
		try {
			let path = resolve(
				root,
				`.${decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname)}`,
			);
			if (path !== root && !path.startsWith(root + sep)) {
				res.writeHead(403).end();
				return;
			}
			if ((await stat(path)).isDirectory()) path = join(path, "index.html");
			res.setHeader(
				"Content-Type",
				MEDIA_TYPES[extname(path)] ?? "application/octet-stream",
			);
			res.end(await readFile(path));
		} catch (error) {
			const code = errorCode(error);
			if (code === "ENOENT" || code === "ENOTDIR") {
				res.writeHead(404).end();
				return;
			}
			errors.push(error);
			res.writeHead(500).end();
		}
	});
	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolveListen);
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("Accessibility fixture did not bind a TCP port");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		errors: (): readonly unknown[] => errors,
		close: () =>
			new Promise<void>((resolveClose, reject) => {
				server.close((error) => (error ? reject(error) : resolveClose()));
			}),
	};
}

async function pagesToAudit(
	args: readonly string[],
	root: string,
): Promise<readonly string[]> {
	if (args.includes("--sample")) {
		if (args.length > 1) throw new Error("--sample takes no route arguments");
		return SAMPLE.map(({ route }) => route);
	}
	const pages = args.length ? args : await builtPages(root);
	if (!pages.length)
		throw new Error("No HTML pages found. Run npm run build first.");
	return pages;
}

async function settle(
	operation: () => Promise<unknown>,
	failures: unknown[],
): Promise<void> {
	try {
		await operation();
	} catch (error) {
		failures.push(error);
	}
}

export interface AuditDeps {
	readonly env: Env<"A11Y_RESULTS">;
	/** The built site to serve and audit. */
	readonly root: string;
	readonly log: Logger;
}

/** 0 when every page passed, 1 when any has a violation; rejects when the audit did not complete. */
export async function main(
	argv: readonly string[],
	{ env, root, log }: AuditDeps,
): Promise<0 | 1> {
	const pages = await pagesToAudit(argv, root);
	const output = env.A11Y_RESULTS ?? "accessibility-results.json";
	const site = await serveDirectory(root);
	const failures: unknown[] = [];
	const results: PageAudit[] = [];
	await settle(async () => {
		const browser = await launchLoopbackBrowser();
		try {
			const audit = await auditSite({
				origin: site.origin,
				pages,
				widths: WIDTHS,
				browser,
				log,
			});
			results.push(...audit.results);
			failures.push(...audit.failures);
		} finally {
			await settle(() => browser.close(), failures);
		}
	}, failures);
	failures.push(...site.errors());
	await settle(site.close, failures);
	await writeFile(
		output,
		JSON.stringify(
			{
				expected: pages.length * WIDTHS.length,
				error: failures.length ? failures.map(String).join("; ") : null,
				results,
			},
			null,
			2,
		),
	);
	if (failures.length)
		throw new AggregateError(failures, "Accessibility audit failed");
	return results.some(({ violations }) => violations.length) ? 1 : 0;
}

if (import.meta.main)
	process.exitCode = await main(process.argv.slice(2), {
		env: process.env,
		root: fileURLToPath(new URL("../dist", import.meta.url)),
		log: console,
	});
