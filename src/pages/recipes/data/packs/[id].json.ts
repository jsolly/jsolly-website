import type { InferGetStaticPropsType } from "astro";
import { loadRecipeLibrary } from "../../../../components/recipes/recipe-data.server.js";
import { gitHead, releaseSha } from "../../../../lib/build-release.js";

export function getStaticPaths() {
	return loadRecipeLibrary().recipes.map((recipe) => ({
		params: { id: recipe.id },
		props: { recipe },
	}));
}

type Props = InferGetStaticPropsType<typeof getStaticPaths>;
export function GET({ props }: { props: Props }) {
	return Response.json({
		schemaVersion: 1,
		releaseId: releaseSha(process.env, gitHead(process.cwd())),
		recipe: props.recipe,
	});
}
