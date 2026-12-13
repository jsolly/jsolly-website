<script lang="ts">
	import Share2 from "@lucide/svelte/icons/share-2";
	import Button from "../../lib/components/ui/button.svelte";
	import { browserSharePorts, shareRecipeLink } from "./recipe-share.js";
	import { recipeHref } from "./recipe-url.js";
	import type { RecipeIndexEntry, SettingsInput } from "./types.js";

	interface Props {
		recipe: RecipeIndexEntry & { readonly title: string };
		settings: SettingsInput;
		disabled?: boolean;
	}

	// Shares the recipe link with the reader's servings and optional side: the
	// share sheet where there is one, else the clipboard, else the link itself.
	let { recipe, settings, disabled = false }: Props = $props();
	let message = $state("");
	let fallbackUrl = $state("");

	async function share() {
		const url = new URL(recipeHref(recipe, settings), window.location.origin).href;
		fallbackUrl = "";
		message = "";
		const outcome = await shareRecipeLink({ title: recipe.title, url }, browserSharePorts(window));
		if (outcome.kind === "copied") message = "Recipe link copied.";
		else if (outcome.kind === "manual") {
			fallbackUrl = outcome.url;
			message = "Copy this recipe link:";
		}
	}
</script>

<div class="recipe-share">
	<Button variant="outline" {disabled} onclick={share}><Share2 aria-hidden="true" size={18} />Share this recipe</Button>
	<p role="status">{message}{#if fallbackUrl} <a href={fallbackUrl}>{fallbackUrl}</a>{/if}</p>
</div>

<style>
	/* Every recipe stylesheet declares the full order (as the blog sheets do), so
	   blog stays last whichever stylesheet the browser reads first. */
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.recipe-share {
			margin-top: 24px;
			padding-top: 16px;
			border-top: 1px solid var(--recipe-line);
		}
		/* The status line stays in the accessibility tree so announcements
		   fire; empty, it takes no space. */
		p:empty {
			margin: 0;
		}
		a {
			overflow-wrap: anywhere;
		}
		@media print {
			.recipe-share {
				display: none;
			}
		}
	}
</style>
