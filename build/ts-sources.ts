// Lets plain Node run modules under src/ from their TypeScript sources. Every
// command-line entry that reaches src/ preloads it:
//
//   node --import ./build/ts-sources.ts <entry>
//
// Modules under src/ name each relative import by the .js file it compiles
// to, because Vercel's Node builder compiles every traced file on its own and
// leaves its import specifiers as written (tests/unit/vercel-functions.test.ts).
// Node's type stripping runs the .ts sources and resolves specifiers exactly,
// so for a .ts module this hook resolves a relative .js name that names no
// file to the .ts source beside it. Every other specifier resolves as Node's
// own resolver would.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

const JS_NAME = /\.js$/u;
const TS_MODULE = /\.ts$/u;
const RELATIVE = /^\.\.?\//u;

registerHooks({
	resolve(specifier, context, nextResolve) {
		const { parentURL } = context;
		if (
			parentURL !== undefined &&
			TS_MODULE.test(parentURL) &&
			RELATIVE.test(specifier) &&
			JS_NAME.test(specifier)
		) {
			const source = new URL(specifier.replace(JS_NAME, ".ts"), parentURL);
			if (!existsSync(new URL(specifier, parentURL)) && existsSync(source))
				return nextResolve(source.href, context);
		}
		return nextResolve(specifier, context);
	},
});
