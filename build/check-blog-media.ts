// The build's first step: every file PagesCMS uploads under the blog media
// directory must be a WebP image that decodes, so a corrupt or mistyped
// upload fails the build instead of shipping a broken post image.
import { readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const MEDIA_DIRECTORY = fileURLToPath(
	new URL("../public/blog/media", import.meta.url),
);

// Every file under the media directory, recursively, must be a regular `.webp`
// file that holds WebP data whose every frame decodes. The first that is not
// fails the run with an error naming it.
const entries = await readdir(MEDIA_DIRECTORY, {
	recursive: true,
	withFileTypes: true,
});
for (const entry of entries) {
	if (entry.isDirectory()) continue;
	const path = join(entry.parentPath, entry.name);
	if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".webp") {
		throw new Error(`Expected a regular .webp file: ${path}`);
	}
	const image = sharp(path, { animated: true });
	try {
		// biome-ignore lint/performance/noAwaitInLoops: one image at a time bounds peak memory.
		const { format } = await image.metadata();
		if (format !== "webp") throw new Error(`It holds ${format} data`);
		await image.stats();
	} catch (cause) {
		throw new Error(`Cannot decode WebP: ${path}`, { cause });
	}
}
