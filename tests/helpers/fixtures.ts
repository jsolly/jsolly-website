import type { Browser } from "playwright";
import { it as vitestIt } from "vitest";
import { launchLoopbackBrowser } from "../../monitoring/loopback-browser.ts";
import { serveSite, type VercelSite } from "./deployment.ts";

// The fixtures browser scenarios share. `site` is the built dist/ deployed as
// production deploys it, on loopback; `browser` is one loopback-only Chromium. Each starts at its first use in a test file and
// closes after that file's last test.

export const PHONE = { width: 390, height: 844 } as const;
export const DESKTOP = { width: 1280, height: 900 } as const;

export const it = vitestIt
	.extend(
		"site",
		{ scope: "file" },
		// biome-ignore lint/correctness/noEmptyPattern: Vitest reads a fixture's dependencies from this pattern; the site has none.
		async ({}, { onCleanup }): Promise<VercelSite> => {
			const site = await serveSite();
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
