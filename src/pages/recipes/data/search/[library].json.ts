import { buildBrowseSearch } from "../../../../components/recipes/recipe-browse-library.server.js";
import { loadRecipeLibrary } from "../../../../components/recipes/recipe-data.server.js";
import { gitHead, releaseSha } from "../../../../lib/build-release.js";
import type { ReleaseId } from "../../../../lib/release-id.js";

export function getStaticPaths() {
	const release = releaseSha(process.env, gitHead(process.cwd()));
	return [{ params: { library: `index-${release}` }, props: { release } }];
}

export function GET({ props }: { props: { release: ReleaseId } }) {
	return Response.json(
		buildBrowseSearch(loadRecipeLibrary().recipes, props.release),
	);
}
