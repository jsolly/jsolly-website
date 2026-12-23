<script lang="ts">
	import type { ComponentProps } from "svelte";
	import type PopoverContent from "../../lib/components/ui/popover-content.svelte";
	import { reportFailure } from "./recipe-failures.js";

	type Props = ComponentProps<typeof PopoverContent> & { open: boolean };

	// Keep the trigger mounted while loading its panel. The caller's autofocus
	// policy still decides whether focus may enter when the import completes.
	let { open, ref = $bindable(null), ...props }: Props = $props();
	let Content = $state.raw<typeof PopoverContent | null>(null);
	let failure = $state(false);
	let pending: Promise<void> | null = null;
	$effect(() => {
		if (!open || Content || pending) return;
		failure = false;
		pending = import("../../lib/components/ui/popover-content.svelte")
			.then((module) => { Content = module.default; })
			.catch((error: unknown) => {
				reportFailure("recipe-browse", "Deferred popover content failed to load.", error);
				failure = true;
			})
			.finally(() => { pending = null; });
	});
</script>

{#if Content}<Content bind:ref {...props} />{:else if open && failure}<p role="status">This panel could not load. Close it and try again.</p>{/if}
