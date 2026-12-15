// The build's first step: every file PagesCMS uploads under the blog media
// directory must be a WebP image that decodes, so a corrupt or mistyped
// upload fails the build instead of shipping a broken post image.
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const MEDIA_DIRECTORY = fileURLToPath(
	new URL("../public/blog/media", import.meta.url),
);

const USAGE =
	"usage: node build/check-blog-media.ts (it takes no arguments; it checks public/blog/media)";

// Whether `data` is a complete RIFF WebP container: the RIFF and WEBP tags
// and a RIFF size that matches the file's length.
function isWebpContainer(data: Buffer): boolean {
	return (
		data.length >= 12 &&
		data.toString("latin1", 0, 4) === "RIFF" &&
		data.toString("latin1", 8, 12) === "WEBP" &&
		data.readUInt32LE(4) === data.length - 8
	);
}

// Every file under the media directory, recursively, must be a regular `.webp`
// file whose container is intact and whose every frame decodes. The first that
// is not fails the run with an error naming it.
if (process.argv.length > 2) throw new Error(USAGE);
if (!(await lstat(MEDIA_DIRECTORY)).isDirectory()) {
	throw new Error(`Expected a blog media directory: ${MEDIA_DIRECTORY}`);
}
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
	// biome-ignore lint/performance/noAwaitInLoops: one image at a time bounds peak memory.
	const data = await readFile(path);
	if (!isWebpContainer(data)) {
		throw new Error(`Invalid WebP container: ${path}`);
	}
	try {
		await sharp(data, { animated: true }).stats();
	} catch (cause) {
		throw new Error(`Cannot decode WebP: ${path}`, { cause });
	}
}
