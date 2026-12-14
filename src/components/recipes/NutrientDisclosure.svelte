<script lang="ts">
	import CollapsibleRoot from "../../lib/components/ui/collapsible.svelte";
	import CollapsibleContent from "../../lib/components/ui/collapsible-content.svelte";
	import CollapsibleTrigger from "../../lib/components/ui/collapsible-trigger.svelte";
	import { type DailyNutrient, nutrientAmount } from "./nutrition.js";

	interface Props {
		nutrients: readonly DailyNutrient[];
		interactive?: boolean;
		printOnly?: boolean;
	}

	// The vitamins and minerals behind a disclosure, highest daily value first;
	// the trigger previews the top three. Without JavaScript it is a <details>.
	let { nutrients, interactive = true, printOnly = false }: Props = $props();
	const visibleNutrients = $derived(
		nutrients
			.filter((nutrient) => nutrient.percent !== 0)
			.sort((a, b) => (b.percent ?? -1) - (a.percent ?? -1)),
	);
	const preview = $derived(
		visibleNutrients
			.filter((nutrient) => nutrient.percent !== null)
			.slice(0, 3)
			.map((nutrient) => `${nutrient.label} ${nutrient.percent}% DV`)
			.join(" · "),
	);
</script>

{#snippet stats()}
	<dl class="daily-values">
		{#each visibleNutrients as nutrient (nutrient.key)}
			<div><dt>{nutrient.label}</dt><dd>{nutrientAmount(nutrient.amount)} {nutrient.unit}<span>{nutrient.percent === null ? "—" : `${nutrient.percent}% DV`}</span></dd></div>
		{/each}
	</dl>
{/snippet}
{#if printOnly}
	<div class="nutrient-disclosure"><h3 class="nutrient-heading">Vitamins &amp; minerals<small>{preview}</small></h3></div>
{:else}
	<CollapsibleRoot class="nutrient-disclosure recipe-enhanced" disabled={!interactive}>
		<h3 class="nutrient-heading"
			><CollapsibleTrigger class="nutrient-trigger">
				<span>Vitamins &amp; minerals<small>{preview}</small></span>
				<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6" /></svg>
			</CollapsibleTrigger></h3
		>
		<CollapsibleContent class="nutrient-content">
			<div class="nutrient-content-inner">{@render stats()}</div>
		</CollapsibleContent>
	</CollapsibleRoot>
<noscript>
	<details class="nutrient-disclosure"><summary>Vitamins &amp; minerals<small>{preview}</small></summary>{@render stats()}</details>
</noscript>
{/if}

<style>
	/* Every recipe stylesheet declares the full order (as the blog sheets do), so
	   blog stays last whichever stylesheet the browser reads first. */
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		:global(.nutrient-disclosure) {
			margin-top: 24px;
			border-top: 1px solid var(--recipe-line);
		}
		.nutrient-heading {
			margin: 0;
		}
		summary {
			cursor: pointer;
			padding: 14px 4px;
			font-weight: 650;
		}
		:global(.nutrient-trigger) {
			width: 100%;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 16px;
			text-align: left;
			border: 0;
			border-radius: 6px;
			background: transparent;
			color: var(--recipe-ink);
			padding: 14px 4px;
			font-weight: 650;
			font-size: 0.9rem;
		}
		:global(.nutrient-trigger:hover) {
			background: var(--recipe-soft);
		}
		small {
			display: block;
			margin-top: 5px;
			color: var(--recipe-muted);
			font-size: 0.76rem;
			font-weight: 400;
			line-height: 1.5;
		}
		:global(.nutrient-content) { overflow: hidden; }
		.nutrient-content-inner { display: flow-root; }
		:global(.nutrient-content[data-state="open"]) { animation: nutrient-expand 500ms cubic-bezier(0.22, 1, 0.36, 1); }
		:global(.nutrient-content[data-state="closed"]) { animation: nutrient-collapse 320ms cubic-bezier(0.4, 0, 0.2, 1); }
		@keyframes nutrient-expand { from { height: 0; opacity: 0; } to { height: var(--bits-collapsible-content-height); opacity: 1; } }
		@keyframes nutrient-collapse { from { height: var(--bits-collapsible-content-height); opacity: 1; } to { height: 0; opacity: 0; } }
		svg {
			flex-shrink: 0;
			transition: transform 0.4s;
		}
		:global(.nutrient-trigger[data-state="open"]) svg {
			transform: rotate(180deg);
		}
		dl {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 8px;
			font-size: 0.84rem;
			margin-top: 8px;
		}
		dl > div {
			padding: 8px;
			background: var(--recipe-soft);
			border-radius: 6px;
		}
		dt {
			font-size: 0.73rem;
			color: var(--recipe-muted);
		}
		dd {
			font-weight: 650;
			margin: 2px 0;
		}
		dd span {
			display: block;
			font-size: 0.75rem;
			font-weight: 400;
			color: var(--recipe-muted);
		}
		@media (prefers-reduced-motion: reduce) {
			:global(.nutrient-content[data-state]) { animation: none; }
			svg {
				transition: none;
			}
		}
	}
</style>
