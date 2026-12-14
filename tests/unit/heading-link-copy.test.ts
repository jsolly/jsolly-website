import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	browserClipboard,
	createHeadingLinkCopier,
	type PageAddress,
} from "../../src/lib/blog/heading-link-copy.ts";
import type { ErrorCategory } from "../../src/lib/error-categories.ts";
import { createFakeTime, recordingLog } from "../support/fake-ports.ts";

// A post served on the legacy host: its canonical link names jsolly.com.
const FRAGMENT =
	"#how-i-improved-my-security-score-with-mozilla-observatory-a-guide";
const ON_LEGACY_HOST: PageAddress = {
	canonical:
		"https://www.jsolly.com/blog/how-to-get-a-perfect-mozilla-observatory-score/",
	location:
		"https://www.blogthedata.com/post/how-to-get-a-perfect-mozilla-observatory-score/",
};
const COPIED_ADDRESS = `${ON_LEGACY_HOST.canonical}${FRAGMENT}`;
// What the post page's status region announces (tests/built/blog-browser.test.ts).
const COPIED = "Heading link copied.";
// The message stays three seconds after the latest copy.
const ANNOUNCE_MS = 3000;
const COPY_FAILED = "Copying blog heading link failed.";

/** How a fake clipboard answers: it accepts the text, or rejects with `error`. */
type Answer = "accept" | Error;

/**
 * A fake post page whose clipboard answers as given (null: the browser has
 * none). It records what the clipboard received, every status message, every
 * log line and every report, and paints frames only when told to.
 */
function fakePage(clipboard: Answer | null) {
	const copied: string[] = [];
	const shown: string[] = [];
	const reported: [ErrorCategory, unknown][] = [];
	const frames: (() => void)[] = [];
	const time = createFakeTime();
	const { log, lines } = recordingLog();
	const writeText = browserClipboard(
		clipboard === null
			? {}
			: {
					clipboard: {
						writeText: (text) => {
							copied.push(text);
							return clipboard === "accept"
								? Promise.resolve()
								: Promise.reject(clipboard);
						},
					},
				},
	);
	const copy = createHeadingLinkCopier(
		(message) => {
			shown.push(message);
		},
		{
			writeText,
			nextFrame: (callback) => {
				frames.push(callback);
			},
			timers: time,
			log,
			report: (category, cause) => {
				reported.push([category, cause]);
				return Promise.resolve();
			},
		},
	);
	return {
		copy,
		writeText,
		copied,
		shown,
		reported,
		lines,
		time,
		/** Paints the next frame, running every callback waiting for it. */
		paint() {
			for (const callback of frames.splice(0)) callback();
		},
	};
}

describe("copying a post heading's link", () => {
	it("copies the heading's address on the canonical jsolly.com URL, then announces it for three seconds", async () => {
		const page = fakePage("accept");
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		assert.deepEqual(page.copied, [COPIED_ADDRESS]);
		// The region empties at once and fills on the next frame.
		assert.deepEqual(page.shown, [""]);
		page.paint();
		assert.deepEqual(page.shown, ["", COPIED]);
		await page.time.advance(ANNOUNCE_MS - 1);
		assert.deepEqual(page.shown, ["", COPIED]);
		await page.time.advance(1);
		assert.deepEqual(page.shown, ["", COPIED, ""]);
		assert.equal(page.time.pending, 0);
		assert.deepEqual(
			{ lines: page.lines, reported: page.reported },
			{
				lines: [],
				reported: [],
			},
		);
	});

	it("copies the heading's address on the page's own URL when the page declares no canonical URL", async () => {
		const page = fakePage("accept");
		await page.copy(FRAGMENT, {
			canonical: null,
			location: "http://localhost:4321/blog/some-post/?ref=feed#older",
		});
		assert.deepEqual(page.copied, [
			`http://localhost:4321/blog/some-post/?ref=feed${FRAGMENT}`,
		]);
	});

	it("announces every copy, keeping the message three seconds after the latest one", async () => {
		const page = fakePage("accept");
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		page.paint();
		await page.time.advance(2000);
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		page.paint();
		assert.deepEqual(page.shown, ["", COPIED, "", COPIED]);
		await page.time.advance(ANNOUNCE_MS - 1);
		assert.deepEqual(page.shown, ["", COPIED, "", COPIED]);
		await page.time.advance(1);
		assert.deepEqual(page.shown, ["", COPIED, "", COPIED, ""]);
		assert.equal(page.time.pending, 0);
		assert.deepEqual(page.copied, [COPIED_ADDRESS, COPIED_ADDRESS]);
	});

	it("does nothing where the browser has no clipboard", async () => {
		const page = fakePage(null);
		assert.equal(page.writeText, null);
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		page.paint();
		assert.deepEqual(
			{ shown: page.shown, lines: page.lines, reported: page.reported },
			{ shown: [], lines: [], reported: [] },
		);
		assert.equal(page.time.pending, 0);
	});

	it("stays quiet when the clipboard is not allowed: no announcement, log or report", async () => {
		const page = fakePage(new DOMException("Copy denied", "NotAllowedError"));
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		page.paint();
		assert.deepEqual(
			{
				copied: page.copied,
				shown: page.shown,
				lines: page.lines,
				reported: page.reported,
			},
			{ copied: [COPIED_ADDRESS], shown: [], lines: [], reported: [] },
		);
	});

	it("logs an unexpected clipboard failure with its cause and reports blog-copy once, without announcing", async () => {
		const failure = new Error("Clipboard service failed");
		const page = fakePage(failure);
		await page.copy(FRAGMENT, ON_LEGACY_HOST);
		page.paint();
		assert.deepEqual(
			{ shown: page.shown, lines: page.lines, reported: page.reported },
			{
				shown: [],
				lines: [["error", COPY_FAILED, failure]],
				reported: [["blog-copy", undefined]],
			},
		);
		assert.equal(page.time.pending, 0);
	});
});
