// Headless Chromium has no print dialog: window.print() fires beforeprint and
// afterprint, then returns. A page therefore holds its print state only while
// the browser prints, so these tests read it then, under print media, from an
// afterprint listener added before the page's own, which restores the page.
// The page's window.print() stays the browser's.
import type { BrowserContext, Locator, Page } from "playwright";
import { z } from "zod";
import { normalizeText } from "../canonical-recipes.helpers.ts";

/** One element a print probe matched, as the printed page showed it. */
const printedElement = z.object({
	visible: z.boolean(),
	/** The element's rendered text (innerText) under print media. */
	text: z.string(),
	textContent: z.string(),
	label: z.string().nullable(),
});
type PrintedElement = z.infer<typeof printedElement>;
/** The page as the browser printed it: the document's print mark and each probe's matches. */
const printedPage = z.object({
	mark: z.string().nullable(),
	probes: z.record(z.string(), z.array(printedElement)),
});
export type PrintedPage = z.infer<typeof printedPage>;

/** The CSS selectors a print probe reads, by name. */
type Probes = Readonly<Record<string, string>>;

/**
 * Runs in the page before its scripts, so this afterprint listener precedes
 * the page's: it reads every probe while the page is still prepared to print.
 */
function recordPrints(probes: Probes): void {
	const isRecorder = (value: unknown): value is (page: unknown) => void =>
		typeof value === "function";
	const renderedText = (element: Element) => {
		if (!(element instanceof HTMLElement)) return element.textContent ?? "";
		// biome-ignore lint/performance/useDomNodeTextContent: printed text depends on the print layout, which only innerText reads.
		return element.innerText;
	};
	const read = (element: Element) => {
		const { width, height } = element.getBoundingClientRect();
		return {
			// Playwright's visibility: a non-empty box that is not visibility: hidden.
			visible:
				width > 0 &&
				height > 0 &&
				getComputedStyle(element).visibility !== "hidden",
			text: renderedText(element),
			textContent: element.textContent ?? "",
			label: element.getAttribute("aria-label"),
		};
	};
	addEventListener("afterprint", () => {
		const page = {
			mark: document.documentElement.getAttribute("data-recipe-print"),
			probes: Object.fromEntries(
				Object.entries(probes).map(([name, selector]) => [
					name,
					Array.from(document.querySelectorAll(selector), read),
				]),
			),
		};
		if ("recordPrintedPage" in window && isRecorder(window.recordPrintedPage))
			window.recordPrintedPage(page);
	});
}

/** The pages a context prints, in order; `next` resolves to the next one printed. */
export async function watchPrints(context: BrowserContext, probes: Probes) {
	const printed: PrintedPage[] = [];
	const waiting: ((page: PrintedPage) => void)[] = [];
	let taken = 0;
	await context.exposeFunction("recordPrintedPage", (page: unknown) => {
		const parsed = printedPage.parse(page);
		printed.push(parsed);
		waiting.shift()?.(parsed);
	});
	await context.addInitScript(recordPrints, probes);
	return {
		/** How many pages printed so far. */
		get count() {
			return printed.length;
		},
		next(): Promise<PrintedPage> {
			const ready = printed[taken];
			taken += 1;
			if (ready) return Promise.resolve(ready);
			return new Promise((resolve) => {
				waiting.push(resolve);
			});
		},
	};
}

/** A probe's matches; a probe the test never set up fails loudly. */
export function matches(
	page: PrintedPage,
	probe: string,
): readonly PrintedElement[] {
	const found = page.probes[probe];
	if (!found) throw new Error(`No print probe named ${probe}`);
	return found;
}

/** How a probe's matches printed: all "shown", none ("hidden"), "mixed", or "absent". */
export function shown(page: PrintedPage, probe: string) {
	const found = matches(page, probe);
	if (found.length === 0) return "absent";
	if (found.every((element) => element.visible)) return "shown";
	return found.some((element) => element.visible) ? "mixed" : "hidden";
}

/** Whether any of a probe's matches printed. */
export const anyShown = (page: PrintedPage, probe: string) =>
	matches(page, probe).some((element) => element.visible);

export const texts = (page: PrintedPage, probe: string) =>
	matches(page, probe).map((element) => normalizeText(element.text));
export const textContents = (page: PrintedPage, probe: string) =>
	matches(page, probe).map((element) => normalizeText(element.textContent));

/**
 * Clicks `control`, found as the reader sees it, with print media on so the
 * page prints under it. Print media hides the control itself, so the click
 * is dispatched rather than aimed.
 */
export async function clickWhilePrinting(page: Page, control: Locator) {
	const element = await control.elementHandle();
	try {
		await page.emulateMedia({ media: "print" });
		await element.dispatchEvent("click");
	} finally {
		await element.dispose();
	}
}
