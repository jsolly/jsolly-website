<script lang="ts">
	import type { SourceRecipe } from "./types.js";

	let { recipe }: { recipe: { readonly sourceRecipe?: Pick<SourceRecipe, "url" | "resolvedUrl" | "author"> } } = $props();
</script>

{#if recipe.sourceRecipe}<p class="source-credit">Adapted from <a href={recipe.sourceRecipe.resolvedUrl || recipe.sourceRecipe.url}>{recipe.sourceRecipe.author || "the original publisher"}</a>.</p>{/if}

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.source-credit { margin: 4px 0 12px;
			overflow-wrap: anywhere; font-size: 0.9rem;
			line-height: 1.4; color: var(--recipe-muted); }
	}
</style>
