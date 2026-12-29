<script lang="ts">
	import { onMount } from "svelte";
	import Button from "../../lib/components/ui/button.svelte";
	import { reportFailure } from "./recipe-failures.js";
	import { saveRecipeOffline } from "./recipe-offline.js";
	import { pageRelease } from "./recipe-worker-client.js";

	let { recipe }: { recipe: { readonly id: string } } = $props();
	let enabled = $state(false);
	let failed = $state(false);
	let updateFirst = false;
	let status = $state("");

	async function save() {
		failed = false; status = "Saving recipe for offline use…";
		try {
			updateFirst = (await saveRecipeOffline(pageRelease(), recipe.id)) === "update-first";
			status = updateFirst
				? "This version can be saved offline after an app update. Choose Update and reload when it is offered. Any previously saved version remains available."
				: "Available offline";
		} catch (error) {
			reportFailure("recipe-offline", "Recipe offline save failed.", error);
			failed = true; status = "This version could not be saved offline. Any previously saved version remains available.";
		}
	}
	// Saving starts once, when the island has mounted and a worker controls the
	// page, and again when an updated worker replaces one of another release.
	onMount(() => {
		if (!("serviceWorker" in navigator) || !document.querySelector("#recipe-offline-status")) return;
		const container = navigator.serviceWorker;
		const controlled = () => {
			if (container.controller === null || (enabled && !updateFirst)) return;
			enabled = true;
			void save();
		};
		container.addEventListener("controllerchange", controlled);
		controlled();
		return () => container.removeEventListener("controllerchange", controlled);
	});
</script>

{#if enabled}<div class="recipe-offline-feedback"><p role="status">{status}</p>{#if failed}<Button variant="outline" type="button" onclick={save}>Retry offline save</Button>{/if}</div>{/if}

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.recipe-offline-feedback { font-size: .85rem; color: var(--recipe-muted); }
		@media print { .recipe-offline-feedback { display: none; } }
	}
</style>
