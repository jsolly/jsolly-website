<script lang="ts">
	import Checkbox from "../../lib/components/ui/checkbox.svelte";
	import Input from "../../lib/components/ui/input.svelte";
	import NativeSelect from "../../lib/components/ui/native-select.svelte";
	import ApplianceIcon from "./ApplianceIcon.svelte";
	import { nutritionChecks } from "./active-filters.js";
	import {
		applianceChoices,
		applianceLimits,
		defaultAppliances,
		nutritionThresholds,
		SERVING_CHOICES,
	} from "./constants.js";
	import FilterMultiSelect from "./FilterMultiSelect.svelte";
	import NutritionHelp from "./NutritionHelp.svelte";
	import type { FilterChoices } from "./recipe-summary.js";
	import type { ApplianceInventory, ApplianceKey, CheckFilter, ChoiceFilter, MealFilterOptions, RecipeFilters, RecipeType, ServingChoice } from "./types.js";

	// The recipe library's controls: the collection links, servings, the
	// appliances on hand, the filters (protein and carb or ingredient choices,
	// then the nutrition checks) and the search. Every control is disabled
	// until the library hydrates, and each reports its change to the library.
	interface Props {
		collection: RecipeType;
		saved?: boolean;
		onCollectionChange: (collection: RecipeType) => void;
		query: string;
		onQueryChange: (query: string) => void;
		pathname: string;
		hydrated: boolean;
		servings: ServingChoice;
		onServingsChange: (value: string) => void;
		/** Which filters can still match, and what the collection offers. */
		choices: FilterChoices;
		/** The protein and carb choices the library offers. */
		mealOptions: MealFilterOptions;
		filters: RecipeFilters;
		onFiltersChange: (filters: RecipeFilters) => void;
		appliancesOnHand: ApplianceInventory;
		onAppliancesChange: (appliances: ApplianceInventory) => void;
	}

	let {
		collection,
		saved = false,
		onCollectionChange,
		query,
		onQueryChange,
		pathname,
		hydrated,
		servings,
		onServingsChange,
		choices,
		mealOptions,
		filters,
		onFiltersChange,
		appliancesOnHand,
		onAppliancesChange,
	}: Props = $props();
	const COLLECTION_LINKS: readonly { readonly collection: RecipeType; readonly href: string; readonly label: string }[] = [
		{ collection: "meal", href: "/recipes/meals/", label: "Meals" },
		{ collection: "smoothie", href: "/recipes/smoothies/", label: "Smoothies" },
	];
	const uid = $props.id();
	const servingsId = `${uid}-servings`;
	const controlId = (name: string) => `${uid}-${name}`;
	// Unchecking handles zero; a checked appliance offers one up to its limit.
	const countChoices = (limit: number) => Array.from({ length: limit }, (_, count) => count + 1);

	const DUMP_AND_GO_HELP = "Load the cooker and start; no separate browning or mid-cook additions. Preparation and finishing may still be needed.";
	const checks = $derived(nutritionChecks(collection, choices.collectionHasIron));

	// The collection shown is "page" on its own page; on the landing, which
	// shows either, it is only the current one.
	function current(link: (typeof COLLECTION_LINKS)[number]) {
		if (link.collection !== collection) return ;
		return pathname === link.href ? "page" : "true";
	}

	function setAppliance(key: ApplianceKey, count: number) {
		onAppliancesChange({ ...appliancesOnHand, [key]: count });
	}

	function setChoice(filter: ChoiceFilter, values: readonly string[]) {
		onFiltersChange({ ...filters, [filter]: values });
	}

	function setCheck(filter: CheckFilter, checked: boolean) {
		onFiltersChange({ ...filters, [filter]: checked });
	}
</script>

<div class="library-controls">
	<nav class="collection-options" aria-label="Recipe type"
		>{#each COLLECTION_LINKS as link (link.href)}<a href={saved ? `/recipes/saved/?collection=${link.collection}` : link.href} aria-current={current(link)} onclick={(event) => { if (saved) { event.preventDefault(); onCollectionChange(link.collection); } }}>{link.label}</a>{/each}</nav
	>
	<div class="library-intro">
		<div class="servings-setting">
			<label for={servingsId}>Servings</label><NativeSelect id={servingsId} value={servings} onchange={(event) => onServingsChange(event.currentTarget.value)} disabled={!hydrated}
				>{#each SERVING_CHOICES as choice (choice)}<option value={choice}>{choice}</option>{/each}</NativeSelect
			>
		</div>
	</div>

	<fieldset class="inventory">
		<legend>Appliances on hand</legend>
		<!-- Keyboard focus lets users scroll the meals' appliance list; the
		     smoothies' single appliance needs no scrolling region. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<section class="inventory-options" class:simple-inventory={collection === "smoothie"} tabindex={collection === "meal" ? 0 : undefined} aria-label={collection === "meal" ? "Appliances on hand, scroll for more" : undefined}>
			{#each choices.shownAppliances as value, index (value)}
				{@const label = applianceChoices[value]}
				{@const limit = applianceLimits[value]}
				{#if limit !== undefined}
					<!-- Re-ticking a counted appliance brings back its usual count. -->
					<div class="inventory-count">
						<label for={controlId(`appliance-${index}`)}
							><Checkbox id={controlId(`appliance-${index}`)} aria-label={label} checked={appliancesOnHand[value] > 0} onCheckedChange={(checked) => setAppliance(value, checked ? defaultAppliances[value] : 0)} disabled={!hydrated} /><ApplianceIcon
								name={value}
								decorative
							/>{label}</label
						><label class="visually-hidden" for={controlId(`count-${index}`)}>{label} count</label><NativeSelect
							id={controlId(`count-${index}`)}
							disabled={!hydrated || appliancesOnHand[value] === 0}
							value={appliancesOnHand[value] || defaultAppliances[value]}
							onchange={(event) => setAppliance(value, Number(event.currentTarget.value))}>{#each countChoices(limit) as count (count)}<option value={count}>{count}</option>{/each}</NativeSelect
						>
					</div>
				{:else}
					<label for={controlId(`appliance-${index}`)}
						><Checkbox
							id={controlId(`appliance-${index}`)}
							aria-label={label}
							checked={appliancesOnHand[value] > 0}
							onCheckedChange={(checked) => setAppliance(value, checked ? 1 : 0)}
							disabled={!hydrated}
						/><ApplianceIcon name={value} decorative />{label}</label
					>
				{/if}
			{/each}
		</section>
	</fieldset>
	<!-- The legend floats so it lines up with the help trigger beside it. -->
	<fieldset class="nutrient-filters">
		<legend>Filters</legend><NutritionHelp />
		<!-- The protein and carb (or ingredient) choices lead the filters. -->
		<div class="filter-fields" class:smoothie-filters={collection === "smoothie"}>
			{#if collection === "meal"}
				<FilterMultiSelect label="Proteins" options={mealOptions.proteins} selected={filters.proteinChoice} onSelectedChange={(values) => setChoice("proteinChoice", values)} emptyLabel="All proteins" disabled={!hydrated} available={choices.proteinChoice} />
				<FilterMultiSelect label="Carbs" showClear={false} options={mealOptions.starches} selected={filters.starchChoice} onSelectedChange={(values) => setChoice("starchChoice", values)} emptyLabel="All starches" disabled={!hydrated} available={choices.starchChoice} />
			{:else}
				<div class="smoothie-ingredients">
					<FilterMultiSelect label="Ingredients" options={choices.smoothieIngredients} selected={filters.ingredientChoice} onSelectedChange={(values) => setChoice("ingredientChoice", values)} emptyLabel="All ingredients" disabled={!hydrated} available={choices.ingredientChoice} />
				</div>
			{/if}
		</div>
		<div class="nutrient-options">
			{#each checks as check (check.key)}<label for={controlId(check.key)} title={check.key === "dumpAndGo" ? DUMP_AND_GO_HELP : check.threshold}
					><Checkbox
						id={controlId(check.key)}
						aria-label={check.label}
						aria-describedby={check.threshold ? controlId(`${check.key}-threshold`) : undefined}
						checked={filters[check.key]}
						onCheckedChange={(checked) => setCheck(check.key, checked)}
						disabled={!hydrated || !(filters[check.key] || choices.flags[check.key])}
					/>
					{check.label}</label
				>{/each}
		</div>
		<!-- The thresholds the nutrition help states, as each check's description. -->
		<div hidden>
			{#each Object.entries(nutritionThresholds) as [key, threshold] (key)}<p id={controlId(`${key}-threshold`)}>{threshold}</p>{/each}
		</div>
	</fieldset>
	<div class="recipe-search">
		<label for={`${uid}-search`}>Search recipes</label>
		<Input id={`${uid}-search`} type="search" bind:value={() => query, onQueryChange} disabled={!hydrated} placeholder="Try chicken, garlic, or air fryer" aria-describedby={`${uid}-search-help`} />
		<small id={`${uid}-search-help`}>Search names, ingredients, equipment and cooking details in this collection. Filters still apply.</small>
	</div>
</div>

<style>
	/* Every recipe stylesheet declares the full order (as the blog sheets do), so
	   blog stays last whichever stylesheet the browser reads first. */
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.library-controls {
			background: var(--recipe-paper);
			border: 1px solid var(--recipe-line);
			border-radius: 12px;
			padding: 18px;
			margin-bottom: 24px;
			display: grid;
			grid-template-columns: minmax(0, 1fr) auto;
			gap: 12px 24px;
		}
		.collection-options {
			grid-column: 1 / -1;
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 8px;
			padding: 6px;
			background: var(--recipe-soft);
			border-radius: 14px;
		}
		/* [href] outranks the library's link colour. */
		.collection-options a[href] {
			display: flex;
			align-items: center;
			justify-content: center;
			text-decoration: none;
			min-height: 72px;
			background: transparent;
			color: var(--recipe-ink);
			border: 1px solid transparent;
			border-radius: 10px;
			padding: 16px;
			font: 600 clamp(1.1rem, 3vw, 1.4rem) / 1.2 var(--font-heading);
		}
		.collection-options a[href][aria-current] {
			background: var(--recipe-accent);
			color: var(--recipe-accent-text);
		}
		.recipe-search { grid-column: 1 / -1; display: grid; gap: 4px; min-width: 0; }
		.recipe-search :global(input) { min-height: 44px; border-radius: 8px; }
		.library-intro {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			align-items: end;
			gap: 24px;
			grid-column: 1 / -1;
		}
		/* Each select sits beside its label, so it takes the label's text size
		   and weight from its row. */
		.servings-setting {
			font-size: 0.86rem;
			font-weight: 600;
			display: grid;
			gap: 4px;
		}
		.library-intro > .servings-setting {
			grid-column: 1;
			grid-row: 1;
		}
		.filter-fields {
			flex-basis: 100%;
			margin-top: 8px;
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 16px;
			min-height: 74px;
		}
		.smoothie-ingredients {
			grid-column: 1 / -1;
		}
		.filter-fields.smoothie-filters {
			min-height: 0;
			height: auto;
		}
		/* This outranks the library's general select rule. */
		.library-intro .servings-setting :global(select) {
			width: 72px;
			min-width: 72px;
			padding-right: 32px;
			appearance: none;
		}
		.inventory {
			grid-column: 1 / -1;
			border: 0;
			padding: 0;
			margin: 0;
			min-width: 0;
		}
		.inventory-options {
			height: 144px;
			overflow-y: auto;
			scrollbar-gutter: stable;
			border: 1px solid var(--recipe-line);
			border-radius: 8px;
			padding: 4px 12px;
		}
		.inventory-options.simple-inventory {
			height: auto;
			overflow: visible;
			scrollbar-gutter: auto;
			border: 0;
			padding: 0;
		}
		.inventory legend {
			font-size: 0.8rem;
			font-weight: 650;
			margin-bottom: 8px;
			padding: 0;
		}
		.inventory-options > label,
		.inventory-count {
			display: flex;
			align-items: center;
			gap: 10px;
			min-height: 44px;
			padding: 4px 0;
		}
		/* The count select sits beside the label, so it takes the label's text
		   size and weight from the row. */
		.inventory-count {
			font-size: 0.86rem;
			font-weight: 600;
		}
		.nutrient-options label {
			display: flex;
			align-items: center;
			gap: 8px;
			min-height: 44px;
		}
		.inventory-count > label:first-child {
			display: flex;
			align-items: center;
			gap: 10px;
		}
		.inventory .inventory-count :global(select) {
			width: 65px;
			display: inline-block;
		}
		.inventory-count :global([data-slot="native-select-wrapper"]) {
			margin-left: auto;
		}
		.library-intro .servings-setting :global([data-slot="native-select-wrapper"]) { width: 72px; }
		.inventory-options > label:has(:global(:disabled)),
		.inventory-count:has(:global(:disabled)),
		.nutrient-options label:has(:global(:disabled)) {
			opacity: 0.45;
			cursor: not-allowed;
		}
		.nutrient-filters {
			border: 0;
			padding: 0;
			margin: 0;
			display: flex;
			align-items: center;
			flex-wrap: wrap;
			gap: 0;
			grid-column: 1 / -1;
		}
		/* Floated, the legend is a flex item beside the help trigger rather
		   than the fieldset's caption. */
		.nutrient-filters legend {
			float: left;
			font-size: 0.8rem;
			font-weight: 650;
			margin-bottom: 0;
			padding: 0;
		}
		/* The nutrition help trigger is smaller than the library's buttons and
		   set like the legend beside it. */
		.nutrient-filters :global(.nutrition-info) {
			min-height: 32px;
			font-size: 0.8rem;
			font-weight: 650;
		}
		.nutrient-options {
			flex-basis: 100%;
			display: flex;
			align-items: center;
			gap: 8px 20px;
			flex-wrap: wrap;
		}
		@media (max-width: 600px) {
			.library-controls {
				padding: 14px;
				gap: 12px;
			}
			.library-intro {
				grid-template-columns: 1fr;
				gap: 14px;
			}
			.filter-fields {
				grid-template-columns: 1fr;
				min-height: 164px;
				align-content: start;
			}
			.nutrient-options {
				gap: 4px 12px;
			}
		}
	}
</style>
