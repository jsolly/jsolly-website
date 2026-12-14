// A deployment's files on disk, as the native browse function reads them.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { browseFragmentsFile } from "./recipe-browse-fragments.js";
import type { BrowseDeployment } from "./recipe-browse-handler.js";

/** Where a deployment keeps its files. */
export interface DeploymentDirectories {
	/** The built site. */
	readonly dist: string;
	/** The build's private card fragments. */
	readonly fragments: string;
}

/** Reads the built site in `dist` and the card fragments in `fragments`. */
export function fileDeployment({
	dist,
	fragments,
}: DeploymentDirectories): BrowseDeployment {
	const read = (path: string) => readFile(path, "utf8");
	return {
		readRelease: () => read(join(dist, "release.json")),
		readPage: (path) => read(join(dist, path, "index.html")),
		readDownload: (path) => read(join(dist, path)),
		readFragments: (collection) =>
			read(join(fragments, browseFragmentsFile(collection))),
	};
}
