// Focus readers for the recipe library's keyboard scenarios.
import type { Locator, Page } from "playwright";

/** Whether `locator`'s element holds keyboard focus. */
export function hasFocus(locator: Locator): Promise<boolean> {
	return locator.evaluate((element) => element === document.activeElement);
}

/** Waits until `locator`'s element holds keyboard focus. */
export async function focusReaches(locator: Locator): Promise<void> {
	const handle = await locator.elementHandle();
	await locator
		.page()
		.waitForFunction((element) => element === document.activeElement, handle);
}

/** Whether keyboard focus is inside an element matching `selector`. */
export function focusWithin(page: Page, selector: string): Promise<boolean> {
	return page.evaluate(
		(within) => Boolean(document.activeElement?.closest(within)),
		selector,
	);
}

/**
 * Lets two animation frames pass, so focus moves a component queued (such as
 * an autofocus after opening) have run.
 */
export function afterTwoFrames(page: Page): Promise<void> {
	return page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
			}),
	);
}
