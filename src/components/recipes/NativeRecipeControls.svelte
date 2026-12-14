<script lang="ts">
	import Button from "../../lib/components/ui/button.svelte";
	import Input from "../../lib/components/ui/input.svelte";
	import NativeSelect from "../../lib/components/ui/native-select.svelte";
	import { applianceChoices, applianceLimits, DEFAULT_FILTERS, defaultAppliances, nutritionThresholds, proteins, starchOptions } from "./constants.js";
	import { APPLIANCE_KEYS } from "./recipe-settings.js";
	import type { FilterChoices } from "./recipe-summary.js";
	import type { ApplianceKey, CheckFilter, ChoiceFilter, RecipeType } from "./types.js";

	// The library's no-JavaScript form: a GET to the collection's browse
	// function, starting from the default filters and kitchen. The browse
	// function's own pages fill in what the reader submitted.
	interface Props {
		collection: RecipeType;
		pathname: string;
		/** Which filters and appliances the collection offers. */
		metadata: FilterChoices;
	}

	let { collection, pathname, metadata }: Props = $props();
	const LIMITS: Readonly<Partial<Record<ApplianceKey, number>>> = applianceLimits;
	const THRESHOLDS: Readonly<Partial<Record<CheckFilter, string>>> = nutritionThresholds;
	const shownAppliances = $derived(APPLIANCE_KEYS.filter((key) => metadata.shownAppliances.includes(key)).map((key) => [key, applianceChoices[key]] as const));
	const choiceGroups = $derived<readonly { readonly name: ChoiceFilter; readonly label: string; readonly options: Readonly<Record<string, string>> }[]>(
		collection === "meal"
			? [
					{ name: "proteinChoice", label: "Proteins", options: proteins },
					{ name: "starchChoice", label: "Carbs", options: starchOptions },
				]
			: [{ name: "ingredientChoice", label: "Ingredients", options: metadata.smoothieIngredients }],
	);
	const checks = $derived<readonly (readonly [CheckFilter, string])[]>([
		...(collection === "meal" ? ([["vegetarianOnly", "Vegetarian"], ["dumpAndGo", "Dump and go"]] as const) : []),
		["immuneSupport", "Immune support"],
		...(metadata.collectionHasIron ? ([["ironRich", "Iron-rich"]] as const) : []),
		["omega3", "High in Omega-3s"],
	]);
</script>

<form id="recipe-browse-form" class="native-recipe-controls" method="get" action={pathname}>
	<input type="hidden" name="browse" value="1" />
	<input type="hidden" name="seed" value="" />
	<fieldset><legend>Appliances on hand</legend><div class="appliances">{#each shownAppliances as [key, label], index (key)}<label for={`native-appliance-${index}`}>{label}<NativeSelect id={`native-appliance-${index}`} name={`appliance.${key}`} value={defaultAppliances[key]}>{#each Array.from({ length: (LIMITS[key] ?? 1) + 1 }, (_, count) => count) as count (count)}<option value={count}>{count === 0 ? "None" : count}</option>{/each}</NativeSelect></label>{/each}</div></fieldset>
	<fieldset class="filters"><legend>Filters</legend>
		{#each choiceGroups as group (group.name)}
			<fieldset><legend>{group.label}</legend><div class="choices">{#each Object.entries(group.options) as [value, label] (value)}<label><input type="checkbox" name={group.name} {value} checked={DEFAULT_FILTERS[group.name].includes(value)} />{label}</label>{/each}</div></fieldset>
		{/each}
		<div class="choices">{#each checks as [key, label] (key)}<label title={THRESHOLDS[key]}><input type="checkbox" name={key} value="1" checked={DEFAULT_FILTERS[key]} />{label}</label>{/each}</div></fieldset>
	<label for="native-recipe-search">Search recipes<Input id="native-recipe-search" name="q" type="search" value="" maxlength={200} placeholder="Try chicken, garlic, or air fryer" /></label>
	<p>Search names, ingredients, equipment and cooking details. Apply filters to reload the results.</p>
	<div class="actions"><Button type="submit">Apply filters</Button><a href={pathname}>Reset filters</a></div>
</form>

<style>
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.native-recipe-controls { display: grid; gap: 16px; padding: 18px; margin-bottom: 24px; border: 1px solid var(--recipe-line); border-radius: 12px; background: var(--recipe-paper); color: var(--recipe-ink); }
		fieldset { min-width: 0; border: 0; padding: 0; margin: 0; }
		legend { font-weight: 650; margin-bottom: 8px; }
		.filters { display: grid; gap: 12px; }
		.filters fieldset legend { font-weight: 600; font-size: 0.86rem; }
		.appliances { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 20px; }
		label { display: grid; gap: 6px; min-width: 0; }
		.choices { display: flex; flex-wrap: wrap; gap: 4px 20px; }
		.choices label { display: flex; align-items: center; gap: 8px; min-height: 44px; }
		input[type="checkbox"] { width: 18px; height: 18px; accent-color: var(--recipe-accent); }
		.native-recipe-controls :global(select), .native-recipe-controls :global(input[type="search"]) { min-height: 44px; height: auto; background: var(--recipe-paper); color: var(--recipe-ink); }
		.native-recipe-controls :global([data-slot="native-select-wrapper"]) { width: 100%; }
		.actions { display: flex; align-items: center; gap: 20px; }
		p { margin: 0; font-size: 0.86rem; }
		@media (max-width: 600px) { .appliances { grid-template-columns: 1fr; } }
		@media print { .native-recipe-controls { display: none; } }
	}
</style>
