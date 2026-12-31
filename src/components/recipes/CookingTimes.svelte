<script lang="ts">
	import Button from "../../lib/components/ui/button.svelte";
	import Input from "../../lib/components/ui/input.svelte";
	import NativeSelect from "../../lib/components/ui/native-select.svelte";
	import {
		cookingTimes,
		foodsForView,
		foodWeightGrams,
		groupedFoods,
		variantTimeLabel,
	} from "./cooking-times.js";

	const sheet = cookingTimes;
	const uid = $props.id();
	const searchId = `${uid}-search`;
	const scaleId = `${uid}-scale`;
	const vesselId = `${uid}-vessel`;
	const resultsId = `${uid}-results`;

	let query = $state("");
	let category = $state("all");
	let scaleReading = $state<string | number>("");
	let vesselIdValue = $state(sheet.tareWeights[0]?.id ?? "");

	const visibleFoods = $derived(foodsForView(sheet, query, category));
	const groups = $derived(groupedFoods(sheet, visibleFoods));
	const selectedVessel = $derived(
		sheet.tareWeights.find((vessel) => vessel.id === vesselIdValue) ??
			sheet.tareWeights[0],
	);
	const scaleText = $derived(String(scaleReading).trim());
	const parsedScale = $derived(Number(scaleText));
	const foodGrams = $derived(
		scaleText === "" || selectedVessel === undefined
			? null
			: foodWeightGrams(parsedScale, selectedVessel.grams),
	);
	const tareMessage = $derived.by(() => {
		if (scaleText === "") return "Enter the scale reading in grams.";
		if (!Number.isFinite(parsedScale)) return "Enter a number of grams.";
		if (selectedVessel === undefined) return "Choose a vessel.";
		if (foodGrams === null) {
			return `That reading is below the empty ${selectedVessel.name.toLowerCase()} (${selectedVessel.grams} g).`;
		}
		return `Food in the ${selectedVessel.name.toLowerCase()}: ${foodGrams} g.`;
	});

	function chooseCategory(next: string) {
		category = next;
	}
</script>

<div class="cooking-times">
	<p class="cooking-times-lead">{sheet.appliance} · {sheet.pressure}. {sheet.timeNote} {sheet.tryNote}</p>
	<p class="cooking-times-note">{sheet.applianceNote}</p>

	<div class="cooking-times-controls recipe-enhanced">
		<div class="cooking-times-search">
			<label for={searchId}>Search foods</label>
			<Input
				id={searchId}
				type="search"
				placeholder="Salmon, quinoa, shrimp…"
				autocomplete="off"
				bind:value={query}
			/>
		</div>
		<fieldset class="cooking-times-categories">
			<legend>Food category</legend>
			<Button
				type="button"
				variant={category === "all" ? "default" : "outline"}
				aria-pressed={category === "all"}
				onclick={() => chooseCategory("all")}
			>All</Button>
			{#each sheet.categories as item (item.id)}
				<Button
					type="button"
					variant={category === item.id ? "default" : "outline"}
					aria-pressed={category === item.id}
					onclick={() => chooseCategory(item.id)}
				>{item.name}</Button>
			{/each}
		</fieldset>
		<p id={resultsId} class="cooking-times-count" role="status">
			{visibleFoods.length === 1
				? "1 food"
				: `${visibleFoods.length} foods`}
		</p>
	</div>

	{#if groups.length === 0}
		<p class="cooking-times-empty">No foods match that search.</p>
	{:else}
		{#each groups as group (group.category.id)}
			<section class="cooking-times-group" aria-labelledby={`${uid}-${group.category.id}`}>
				<h2 id={`${uid}-${group.category.id}`}>{group.category.name}</h2>
				<ul>
					{#each group.foods as food (food.id)}
						<li class="cooking-times-food" data-food={food.id}>
							<div class="cooking-times-food-head">
								<h3>{food.name}</h3>
								{#if food.waterRatio}
									<p class="cooking-times-water">Water {food.waterRatio}</p>
								{/if}
							</div>
							<ul class="cooking-times-variants">
								{#each food.variants as variant (variant.id)}
									<li data-variant={variant.id} data-status={variant.status}>
										<span class="cooking-times-variant-label">{variant.label}</span>
										<strong class="cooking-times-minutes">{variantTimeLabel(variant)}</strong>
										{#if variant.status === "try"}
											<span class="cooking-times-try">Still testing</span>
										{/if}
										{#each variant.notes as note (note)}
											<p class="cooking-times-variant-note">{note}</p>
										{/each}
									</li>
								{/each}
							</ul>
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}

	<section class="cooking-times-tare" aria-labelledby={`${uid}-tare`}>
		<h2 id={`${uid}-tare`}>Vessel weights</h2>
		<p>Empty weights from the kitchen sheet, for subtracting a pot or pan on the scale.</p>
		<ul class="cooking-times-vessels">
			{#each sheet.tareWeights as vessel (vessel.id)}
				<li>{vessel.name}: {vessel.grams} g</li>
			{/each}
		</ul>
		<div class="cooking-times-tare-form recipe-enhanced">
			<div>
				<label for={scaleId}>Scale reading (g)</label>
				<Input id={scaleId} type="number" inputmode="decimal" min="0" step="1" bind:value={scaleReading} />
			</div>
			<div>
				<label for={vesselId}>Vessel</label>
				<NativeSelect id={vesselId} bind:value={vesselIdValue}>
					{#each sheet.tareWeights as vessel (vessel.id)}
						<option value={vessel.id}>{vessel.name} ({vessel.grams} g)</option>
					{/each}
				</NativeSelect>
			</div>
			<p class="cooking-times-tare-result" role="status">{tareMessage}</p>
		</div>
	</section>
</div>

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.cooking-times {
			display: grid;
			gap: 1.25rem;
		}
		.cooking-times-lead,
		.cooking-times-note,
		.cooking-times-count,
		.cooking-times-empty,
		.cooking-times-variant-note {
			margin: 0;
		}
		.cooking-times-note,
		.cooking-times-variant-note,
		.cooking-times-water,
		.cooking-times-try {
			color: var(--recipe-muted);
		}
		.cooking-times-controls,
		.cooking-times-tare-form {
			display: grid;
			gap: 0.75rem;
		}
		.cooking-times-search,
		.cooking-times-tare-form > div {
			display: grid;
			gap: 0.35rem;
		}
		.cooking-times-search :global(input),
		.cooking-times-tare-form :global(input),
		.cooking-times-tare-form :global(select) {
			min-height: 44px;
		}
		.cooking-times-categories {
			display: flex;
			flex-wrap: wrap;
			gap: 0.5rem;
			border: 0;
			margin: 0;
			padding: 0;
		}
		.cooking-times-categories legend {
			padding: 0;
			margin-bottom: 0.35rem;
			width: 100%;
		}
		.cooking-times-categories :global(button) {
			min-height: 44px;
		}
		.cooking-times-group,
		.cooking-times-tare {
			display: grid;
			gap: 0.75rem;
		}
		.cooking-times-group h2,
		.cooking-times-tare h2,
		.cooking-times-food h3 {
			margin: 0;
			font-family: var(--font-heading);
		}
		.cooking-times-group ul,
		.cooking-times-variants,
		.cooking-times-vessels {
			list-style: none;
			margin: 0;
			padding: 0;
		}
		.cooking-times-group > ul {
			display: grid;
			gap: 0.75rem;
		}
		.cooking-times-food {
			background: var(--recipe-paper);
			border: 1px solid var(--recipe-line);
			border-radius: 12px;
			padding: 0.9rem 1rem;
			display: grid;
			gap: 0.65rem;
		}
		.cooking-times-food-head {
			display: flex;
			flex-wrap: wrap;
			justify-content: space-between;
			gap: 0.35rem 1rem;
			align-items: baseline;
		}
		.cooking-times-water {
			margin: 0;
			font-size: 0.95rem;
		}
		.cooking-times-variants {
			display: grid;
			gap: 0.55rem;
		}
		.cooking-times-variants li {
			display: grid;
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 0.2rem 0.75rem;
			align-items: baseline;
		}
		.cooking-times-minutes {
			font-variant-numeric: tabular-nums;
			font-size: 1.15rem;
		}
		.cooking-times-try {
			grid-column: 1 / -1;
			font-size: 0.9rem;
		}
		.cooking-times-variant-note {
			grid-column: 1 / -1;
			font-size: 0.9rem;
		}
		.cooking-times-tare {
			background: var(--recipe-soft);
			border-radius: 12px;
			padding: 1rem;
		}
		.cooking-times-vessels {
			display: grid;
			gap: 0.25rem;
		}
		.cooking-times-tare-result {
			margin: 0;
			font-weight: 600;
		}
		@media (min-width: 40rem) {
			.cooking-times-tare-form {
				grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			}
			.cooking-times-tare-result {
				grid-column: 1 / -1;
			}
		}
	}
</style>
