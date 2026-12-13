import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { RecipeFailureCategory } from "../../src/components/recipes/recipe-failures.ts";
import {
	type SharedLink,
	type SharePorts,
	shareRecipeLink,
} from "../../src/components/recipes/recipe-share.ts";

const LINK: SharedLink = {
	title: "Greek Turkey Patties",
	url: "https://www.jsolly.com/recipes/greek-turkey-patties/?servings=6",
};

/** How a fake share sheet or clipboard answers: it succeeds, or rejects with `error`. */
type Answer = "accept" | Error;

/**
 * A browser whose share sheet and clipboard answer as given (null: the
 * browser has none), recording what each received and every reported failure.
 */
function browser({
	share,
	clipboard,
}: {
	share: Answer | null;
	clipboard: Answer | null;
}) {
	const shared: SharedLink[] = [];
	const copied: string[] = [];
	const reported: { category: RecipeFailureCategory; cause: unknown }[] = [];
	const answer = (value: Answer) =>
		value === "accept" ? Promise.resolve() : Promise.reject(value);
	const ports: SharePorts = {
		share:
			share === null
				? null
				: (link) => {
						shared.push(link);
						return answer(share);
					},
		writeText:
			clipboard === null
				? null
				: (text) => {
						copied.push(text);
						return answer(clipboard);
					},
		reportFailure: (category, _message, cause) => {
			reported.push({ category, cause });
		},
	};
	return { ports, shared, copied, reported };
}

const dismissed = () => new DOMException("Share canceled", "AbortError");
const denied = () => new DOMException("Permission denied", "NotAllowedError");

describe("sharing a recipe link", () => {
	it("hands the link to the share sheet and stops there once the reader shares", async () => {
		const { ports, shared, copied, reported } = browser({
			share: "accept",
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), shared, copied, reported },
			{ outcome: { kind: "shared" }, shared: [LINK], copied: [], reported: [] },
		);
	});

	it("treats a dismissed share sheet as the reader's choice: no copy, no report", async () => {
		const { ports, copied, reported } = browser({
			share: dismissed(),
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{ outcome: { kind: "cancelled" }, copied: [], reported: [] },
		);
	});

	it("copies the link without a report when the share sheet is not allowed", async () => {
		const { ports, copied, reported } = browser({
			share: denied(),
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{ outcome: { kind: "copied" }, copied: [LINK.url], reported: [] },
		);
	});

	it("reports an unexpected share failure, then copies the link", async () => {
		const failure = new Error("Share service failed");
		const { ports, copied, reported } = browser({
			share: failure,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{
				outcome: { kind: "copied" },
				copied: [LINK.url],
				reported: [{ category: "recipe-share", cause: failure }],
			},
		);
	});

	it("copies the link where the browser has no share sheet", async () => {
		const { ports, copied, reported } = browser({
			share: null,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{ outcome: { kind: "copied" }, copied: [LINK.url], reported: [] },
		);
	});

	it("shows the link to copy by hand when the clipboard is not allowed, without a report", async () => {
		const { ports, reported } = browser({ share: null, clipboard: denied() });
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{ outcome: { kind: "manual", url: LINK.url }, reported: [] },
		);
	});

	it("reports an unexpected clipboard failure and shows the link to copy by hand", async () => {
		const failure = new Error("Clipboard service failed");
		const { ports, reported } = browser({
			share: denied(),
			clipboard: failure,
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{
				outcome: { kind: "manual", url: LINK.url },
				reported: [{ category: "recipe-copy", cause: failure }],
			},
		);
	});

	it("reports both failures when the share sheet and clipboard each fail unexpectedly", async () => {
		const shareFailure = new TypeError("Invalid share data");
		const copyFailure = new Error("Clipboard service failed");
		const { ports, reported } = browser({
			share: shareFailure,
			clipboard: copyFailure,
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{
				outcome: { kind: "manual", url: LINK.url },
				reported: [
					{ category: "recipe-share", cause: shareFailure },
					{ category: "recipe-copy", cause: copyFailure },
				],
			},
		);
	});

	it("shows the link to copy by hand where the browser has neither", async () => {
		const { ports, reported } = browser({ share: null, clipboard: null });
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{ outcome: { kind: "manual", url: LINK.url }, reported: [] },
		);
	});

	it("does not mistake an error merely named like a refusal for one", async () => {
		// Only the platform's DOMException carries the refusal; an ordinary
		// error with the same name is a failure worth reporting.
		const lookalike = Object.assign(new Error("Cancelled"), {
			name: "AbortError",
		});
		const { ports, copied, reported } = browser({
			share: lookalike,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{
				outcome: { kind: "copied" },
				copied: [LINK.url],
				reported: [{ category: "recipe-share", cause: lookalike }],
			},
		);
	});
});
