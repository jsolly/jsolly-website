<script lang="ts">
	import type { Snippet } from "svelte";
	import NutritionPills from "./NutritionPills.svelte";
	import { nutrientFilters, nutritionPills } from "./nutrient-filters.js";
	import RecipeAttribution from "./RecipeAttribution.svelte";
	import RecipeBody from "./RecipeBody.svelte";
	import { withDressing } from "./recipe-dressing.js";
	import type { CookingSettings, Recipe } from "./types.js";

	interface Props {
		recipe: Recipe;
		settings: CookingSettings;
		interactive: boolean;
		onDressingChange: (dressing: string) => void;
		onSideChange: (side: string) => void;
		onSideDinersChange: (diners: string) => void;
		/** The page's own controls, between the attribution and the recipe body. */
		controls: Snippet;
	}

	// A recipe page's cooking document; printing the page shows only its table.
	let { recipe: published, settings, interactive, onDressingChange, onSideChange, onSideDinersChange, controls }: Props = $props();
	// Every part of the document reads the recipe as the chosen dressing makes it.
	const recipe = $derived(withDressing(published, settings.dressing));
</script>

<div class="recipe-content">
	<span class="badge">Keto</span>
	<h1>{recipe.title}</h1>
	<NutritionPills pills={nutritionPills(nutrientFilters(recipe, settings.servings))} />
	<p class="detail-summary">{recipe.summary}</p>
	<RecipeAttribution {recipe} />
	{@render controls()}
	<RecipeBody {recipe} {settings} {interactive} {onDressingChange} {onSideChange} {onSideDinersChange} />
</div>

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		h1 { font: 600 clamp(2rem, 4vw, 3rem) / 1.13 var(--font-heading); margin: 14px 0 10px; }
		.badge { display: inline-block; background: var(--recipe-badge); padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; }
		.detail-summary { margin: 10px 0 4px; line-height: 1.4; }
		@media print {
			.recipe-content > :global(:not(.recipe-body)) { display: none; }
		}
	}
</style>
