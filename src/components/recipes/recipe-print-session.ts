// Recipe printing marks the document with data-recipe-print, which the shared
// print styles read, for as long as a print is prepared: through a Print
// button or the browser's own print command. The document's prior mark is
// restored afterwards.
import { PRINT_FAILED } from "./constants.js";
import { reportFailure } from "./recipe-failures.js";

const PRINT_MARK = "data-recipe-print";

/** An island's part in printing: what it renders once marked, and drops once restored. */
export interface PrintHooks {
	readonly prepared?: () => void;
	readonly restored?: () => void;
}

export interface RecipePrintSession {
	/** Marks the document for recipe printing, then calls `prepared`. */
	prepare(): void;
	/** Restores the document's prior mark, then calls `restored`. */
	restore(): void;
	/** Follows the browser's print command; the returned function stops and restores. */
	listen(): () => void;
	/**
	 * A Print button: prepares, waits for `settle` (an island's tick(), so the
	 * print copy renders) and opens the print dialog. Resolves to the status
	 * to show: "" once printing opened, or PRINT_FAILED, reported and with the
	 * document restored, when the page cannot print.
	 */
	print(settle?: () => Promise<void>): Promise<string>;
}

/** A print session that marks the document element and follows the window's print events. */
export function createRecipePrintSession({
	prepared,
	restored,
}: PrintHooks = {}): RecipePrintSession {
	// The mark found when this session first prepared; held until restored.
	let prior: { readonly mark: string | null } | null = null;
	function prepare() {
		const root = document.documentElement;
		prior ??= { mark: root.getAttribute(PRINT_MARK) };
		root.setAttribute(PRINT_MARK, "recipe");
		prepared?.();
	}
	function restore() {
		const root = document.documentElement;
		if (prior) {
			if (prior.mark === null) root.removeAttribute(PRINT_MARK);
			else root.setAttribute(PRINT_MARK, prior.mark);
			prior = null;
		}
		restored?.();
	}
	function listen() {
		window.addEventListener("beforeprint", prepare);
		window.addEventListener("afterprint", restore);
		return () => {
			window.removeEventListener("beforeprint", prepare);
			window.removeEventListener("afterprint", restore);
			restore();
		};
	}
	async function print(settle = () => Promise.resolve()) {
		try {
			prepare();
			await settle();
			window.print();
			return "";
		} catch (error) {
			reportFailure("recipe-print", "Recipe printing failed.", error);
			restore();
			return PRINT_FAILED;
		}
	}
	return { prepare, restore, listen, print };
}
