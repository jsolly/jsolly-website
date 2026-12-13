import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { RecipeFailureCategory } from "../../src/components/recipes/recipe-failures.ts";
import {
	browserSharePorts,
	type SharedLink,
	type SharePorts,
	type ShareWindow,
	shareRecipeLink,
} from "../../src/components/recipes/recipe-share.ts";

const LINK: SharedLink = {
	title: "Greek Turkey Patties",
	url: "https://www.jsolly.com/recipes/greek-turkey-patties/?servings=6",
};

/** How a fake share sheet or clipboard answers: it succeeds, or rejects with `error`. */
type Answer = "accept" | Error;

/**
 * A fake browser whose share sheet and clipboard answer as given (null: the
 * browser has none), recording what each received and every reported failure.
 */
function fakeBrowser({
	share,
	clipboard,
}: {
	share: Answer | null;
	clipboard: Answer | null;
}) {
	const shared: SharedLink[] = [];
	const copied: string[] = [];
	const reported: {
		category: RecipeFailureCategory;
		message: string;
		cause: unknown;
	}[] = [];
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
		reportFailure: (category, message, cause) => {
			reported.push({ category, message, cause });
		},
	};
	return { ports, shared, copied, reported };
}

// The console lines a reported failure logs, as the reader's developer tools show them.
const SHARE_FAILED = "Sharing a recipe link failed.";
const COPY_FAILED = "Copying a recipe link failed.";

const dismissed = () => new DOMException("Share canceled", "AbortError");
const denied = () => new DOMException("Permission denied", "NotAllowedError");

describe("sharing a recipe link", () => {
	it("hands the link to the share sheet and stops there once the reader shares", async () => {
		const { ports, shared, copied, reported } = fakeBrowser({
			share: "accept",
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), shared, copied, reported },
			{ outcome: { kind: "shared" }, shared: [LINK], copied: [], reported: [] },
		);
	});

	it("treats a dismissed share sheet as the reader's choice: no copy, no report", async () => {
		const { ports, copied, reported } = fakeBrowser({
			share: dismissed(),
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{ outcome: { kind: "cancelled" }, copied: [], reported: [] },
		);
	});

	it("copies the link without a report when the share sheet is not allowed", async () => {
		const { ports, copied, reported } = fakeBrowser({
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
		const { ports, copied, reported } = fakeBrowser({
			share: failure,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{
				outcome: { kind: "copied" },
				copied: [LINK.url],
				reported: [
					{ category: "recipe-share", message: SHARE_FAILED, cause: failure },
				],
			},
		);
	});

	it("copies the link where the browser has no share sheet", async () => {
		const { ports, copied, reported } = fakeBrowser({
			share: null,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{ outcome: { kind: "copied" }, copied: [LINK.url], reported: [] },
		);
	});

	it("shows the link to copy by hand when the clipboard is not allowed, without a report", async () => {
		const { ports, reported } = fakeBrowser({
			share: null,
			clipboard: denied(),
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{ outcome: { kind: "manual", url: LINK.url }, reported: [] },
		);
	});

	it("reports an unexpected clipboard failure and shows the link to copy by hand", async () => {
		const failure = new Error("Clipboard service failed");
		const { ports, reported } = fakeBrowser({
			share: denied(),
			clipboard: failure,
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{
				outcome: { kind: "manual", url: LINK.url },
				reported: [
					{ category: "recipe-copy", message: COPY_FAILED, cause: failure },
				],
			},
		);
	});

	it("reports both failures when the share sheet and clipboard each fail unexpectedly", async () => {
		const shareFailure = new TypeError("Invalid share data");
		const copyFailure = new Error("Clipboard service failed");
		const { ports, reported } = fakeBrowser({
			share: shareFailure,
			clipboard: copyFailure,
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), reported },
			{
				outcome: { kind: "manual", url: LINK.url },
				reported: [
					{
						category: "recipe-share",
						message: SHARE_FAILED,
						cause: shareFailure,
					},
					{ category: "recipe-copy", message: COPY_FAILED, cause: copyFailure },
				],
			},
		);
	});

	it("shows the link to copy by hand where the browser has neither", async () => {
		const { ports, reported } = fakeBrowser({ share: null, clipboard: null });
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
		const { ports, copied, reported } = fakeBrowser({
			share: lookalike,
			clipboard: "accept",
		});
		assert.deepEqual(
			{ outcome: await shareRecipeLink(LINK, ports), copied, reported },
			{
				outcome: { kind: "copied" },
				copied: [LINK.url],
				reported: [
					{ category: "recipe-share", message: SHARE_FAILED, cause: lookalike },
				],
			},
		);
	});
});

describe("binding sharing to a browser window", () => {
	const console: ShareWindow["console"] = { error: () => undefined };

	it("has no share sheet or clipboard where the window's navigator exposes neither", () => {
		// An insecure context hides both, as do browsers without a share sheet.
		const { share, writeText } = browserSharePorts({ navigator: {}, console });
		assert.deepEqual({ share, writeText }, { share: null, writeText: null });
	});

	it("calls the share sheet and clipboard on the navigator that owns them", async () => {
		// Browsers reject `share` and `writeText` called off their own objects.
		const calls: { on: unknown; argument: ShareData | string }[] = [];
		const clipboard = {
			writeText(this: unknown, text: string) {
				calls.push({ on: this, argument: text });
				return Promise.resolve();
			},
		};
		const navigator = {
			share(this: unknown, data: ShareData) {
				calls.push({ on: this, argument: data });
				return Promise.resolve();
			},
			clipboard,
		};
		const { share, writeText } = browserSharePorts({ navigator, console });
		await share?.(LINK);
		await writeText?.(LINK.url);
		const owner = (on: unknown) =>
			on === navigator ? "navigator" : on === clipboard ? "clipboard" : on;
		assert.deepEqual(
			calls.map(({ on, argument }) => ({ on: owner(on), argument })),
			[
				{ on: "navigator", argument: LINK },
				{ on: "clipboard", argument: LINK.url },
			],
		);
	});
});
