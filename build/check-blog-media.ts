// The build's first step: every file PagesCMS uploads under the blog media
// directory must be a WebP image that decodes, so a corrupt or mistyped
// upload fails the build instead of shipping a broken post image.
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import sharp from "sharp";

const BLOG_MEDIA = "public/blog/media";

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

/**
 * Checks every file under `directory`, recursively: each must be a regular
 * `.webp` file whose container is intact and whose every frame decodes.
 * Throws, naming the file, on the first that is not.
 */
export async function checkBlogMedia(directory: string): Promise<void> {
	if (!(await lstat(directory)).isDirectory()) {
		throw new Error(`Expected a blog media directory: ${directory}`);
	}
	const entries = await readdir(directory, {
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
}

if (import.meta.main) await checkBlogMedia(BLOG_MEDIA);
