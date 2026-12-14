// The fixtures browser scenarios share. `site` serves the built dist/ on
// loopback through the local Vercel deployment, with `siteHeaders` added to
// every response (a file overrides them with `it.override`); `browser` is one
// loopback-only Chromium. Each starts at its first use in a test file and
// closes after that file's last test.
import type { Browser } from "playwright";
import { it as vitestIt } from "vitest";
import { launchLoopbackBrowser } from "../monitoring/loopback-browser.ts";
import { serveStatic } from "./browser.helpers.ts";
import { DIST } from "./built-site.helpers.ts";
import type { VercelSite } from "./vercel-site.helpers.ts";

export const PHONE = { width: 390, height: 844 } as const;
export const DESKTOP = { width: 1280, height: 900 } as const;

export const it = vitestIt
	.extend(
		"siteHeaders",
		{ scope: "file" },
		(): Readonly<Record<string, string>> => ({}),
	)
	.extend(
		"site",
		{ scope: "file" },
		async ({ siteHeaders }, { onCleanup }): Promise<VercelSite> => {
			const site = await serveStatic(DIST, siteHeaders);
			onCleanup(() => site.close());
			return site;
		},
	)
	.extend(
		"browser",
		{ scope: "file" },
		// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the browser has none.
		async ({}, { onCleanup }): Promise<Browser> => {
			const browser = await launchLoopbackBrowser();
			onCleanup(() => browser.close());
			return browser;
		},
	);
