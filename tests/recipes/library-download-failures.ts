// The meal library with one of its downloads failing, as the reader reads the
// failure and the actions the library offers.
import type { Browser, Route } from "playwright";
import { waitForHydration } from "../browser.ts";
import { DESKTOP_VIEWPORT } from "./recipes-browser.ts";

export const RETRY = "Retry";
export const UPDATE = "Check for update";

/** How a download request is answered, given the release its URL names. */
type Answer = (route: Route, release: string) => Promise<void>;

/** An answer that serves `body` as JSON with status 200. */
export const answerWithJson =
	(body: unknown): Answer =>
	(route) =>
		route.fulfill({ status: 200, json: body });

/**
 * Opens the meal library with every request for `download` answered by
 * `answer`, asks for more recipes (or searches for `query`), and returns
 * the failure the library shows and the actions it offers.
 */
export async function failureShown(
	browser: Browser,
	origin: string,
	download: RegExp,
	answer: Answer,
	query?: string,
): Promise<{ readonly copy: string; readonly actions: readonly string[] }> {
	const context = await browser.newContext({
		serviceWorkers: "block",
		viewport: DESKTOP_VIEWPORT,
		reducedMotion: "reduce",
	});
	try {
		await context.route(download, (route) => {
			const { release = "" } =
				download.exec(route.request().url())?.groups ?? {};
			return answer(route, release);
		});
		const page = await context.newPage();
		await page.goto(`${origin}/recipes/meals/`);
		await waitForHydration(page);
		await page.locator("[data-hydrated=true]").waitFor();
		if (query === undefined)
			await page.getByRole("button", { name: "Load more recipes" }).click();
		else
			await page.getByRole("searchbox", { name: "Search recipes" }).fill(query);
		const results = page.locator("#meal-results");
		const alert = results.getByRole("alert");
		await alert.waitFor();
		const actions = await results
			.getByRole("button", {
				name: new RegExp(`^(?:${RETRY}|${UPDATE})$`, "u"),
			})
			.allTextContents();
		return {
			copy: (await alert.textContent()) ?? "",
			actions,
		};
	} finally {
		await context.close();
	}
}
