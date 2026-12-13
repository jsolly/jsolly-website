<script lang="ts">
	import { onMount, untrack } from "svelte";
	import Button from "../../lib/components/ui/button.svelte";
	import { browserFailureReport, type ReportFailure } from "./recipe-failures.js";
	import { browserRecipeStoragePorts } from "./recipe-offline.js";
	import type { SaveReceipt } from "./recipe-offline-protocol.js";
	import { pageRelease, saveRecipeOffline } from "./recipe-offline-save.js";

	/** Saving for offline use, bound once the island mounts where a service worker can save. */
	interface OfflineSaving {
		save(id: string): Promise<SaveReceipt>;
		readonly reportFailure: ReportFailure;
	}

	let { recipe }: { recipe: { readonly id: string } } = $props();
	let enabled = $state(false);
	let saving = $state(false);
	let failed = $state(false);
	let status = $state("");
	let disposed = false;
	let generation = 0;
	let offline: OfflineSaving | null = null;

	// Saving starts only once the island has mounted and a worker controls the page.
	function bound(): OfflineSaving {
		if (!offline) throw new Error("The offline status saved before mounting.");
		return offline;
	}

	async function save(id = recipe.id) {
		const binding = bound();
		const own = ++generation;
		saving = true; failed = false; status = "Saving recipe for offline use…";
		try {
			await binding.save(id);
			if (!disposed && own === generation) status = "Available offline";
		} catch (error) {
			binding.reportFailure("recipe-offline", "Recipe offline save failed.", error);
			if (!disposed && own === generation) { failed = true; status = "This version could not be saved offline. Any previously saved version remains available."; }
		} finally { if (!disposed && own === generation) saving = false; }
	}
	onMount(() => {
		if (!("serviceWorker" in navigator) || !document.querySelector("#recipe-offline-status")) return;
		const container = navigator.serviceWorker;
		const ports = browserRecipeStoragePorts(window);
		offline = {
			save: (id) => saveRecipeOffline(ports, pageRelease(document), id),
			reportFailure: browserFailureReport(window.console),
		};
		const controlled = () => { enabled = container.controller !== null; };
		container.addEventListener("controllerchange", controlled);
		controlled();
		return () => { disposed = true; container.removeEventListener("controllerchange", controlled); };
	});
	$effect(() => { const id = recipe.id; if (enabled) untrack(() => { void save(id); }); });
</script>

{#if enabled}<div class="recipe-offline-feedback"><p role="status">{status}</p>{#if failed}<Button variant="outline" type="button" disabled={saving} onclick={() => save()}>Retry offline save</Button>{/if}</div>{/if}

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.recipe-offline-feedback { font-size: .85rem; color: var(--recipe-muted); }
		@media print { .recipe-offline-feedback { display: none; } }
	}
</style>
