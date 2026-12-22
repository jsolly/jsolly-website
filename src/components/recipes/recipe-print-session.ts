// Recipe printing marks the document with data-recipe-print, which the shared
// print styles read, for as long as a print is prepared: through a Print
// button or the browser's own print command.
import { PRINT_FAILED } from "./constants.js";
import { reportFailure } from "./recipe-failures.js";

const PRINT_MARK = "data-recipe-print";

/** An island's part in printing: what it renders once marked, and drops once the mark goes. */
interface PrintHooks {
	readonly prepared?: () => void;
	readonly restored?: () => void;
}

export interface RecipePrintSession {
	/** Follows the browser's print command; the returned function stops and removes the mark. */
	listen(): () => void;
	/**
	 * A Print button: prepares, waits for `settle` (an island's tick(), so the
	 * print copy renders) and opens the print dialog. Resolves to the status
	 * to show: "" once printing opened, or PRINT_FAILED, reported and with the
	 * mark removed, when the page cannot print.
	 */
	print(settle?: () => Promise<void>): Promise<string>;
}

/** A print session that marks the document element and follows the window's print events. */
export function createRecipePrintSession({
	prepared,
	restored,
}: PrintHooks = {}): RecipePrintSession {
	const root = () => document.documentElement;
	function prepare() {
		root().setAttribute(PRINT_MARK, "recipe");
		prepared?.();
	}
	function restore() {
		root().removeAttribute(PRINT_MARK);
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
	return { listen, print };
}
