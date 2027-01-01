<script lang="ts">
	import NativeSelect from "../../lib/components/ui/native-select.svelte";
	import ApplianceIcon from "./ApplianceIcon.svelte";
	import { BASE_SERVINGS } from "./constants.js";
	import { ingredientText } from "./cooking-notes.js";
	import { ingredientMeasure } from "./ingredient-units.js";
	import NutrientDisclosure from "./NutrientDisclosure.svelte";
	import NutritionHelp from "./NutritionHelp.svelte";
	import { dailyNutrition, isObserved } from "./nutrition.js";
	import RecipeFlow from "./RecipeFlow.svelte";
	import { displayNutrition, nutritionHeading, nutritionPortionLabel, selectedSide, sideNutrition, totalTimeLabel } from "./recipe-logic.js";
	import { formatNutrition } from "./recipe-settings.js";
	import type { CookingSettings, Recipe } from "./types.js";

	interface Props {
		recipe: Recipe;
		settings: CookingSettings;
		interactive: boolean;
		/** The chosen dressing's id, as its control reads. */
		onDressingChange: (dressing: string) => void;
		/** The chosen side's id, or "" for none, as its control reads. */
		onSideChange: (side: string) => void;
		/** How many people have the side, as its control reads. */
		onSideDinersChange: (diners: string) => void;
	}

	// A recipe's appliances, facts, photo, family side, cooking flow and
	// nutrition, as its page shows them.
	let {
		recipe,
		settings,
		interactive,
		onDressingChange,
		onSideChange,
		onSideDinersChange,
	}: Props = $props();
	const sideId = $props.id();
	const sideDinersId = `${sideId}-diners`;
	const dressingId = `${sideId}-dressing`;
	const selectedSideId = $derived(
		settings.familyChoice[recipe.id] ?? "",
	);
	const swapped = $derived(recipe.dressing !== undefined && recipe.dressing.swap.id === settings.dressing);
	const baseNutrition = $derived(displayNutrition(recipe, settings.servings));
	const dailyValues = $derived(dailyNutrition(recipe, settings.servings).filter(isObserved));
	// A smoothie's cooking table already states its batches.
	const batchNotes = $derived(recipe.type === "meal" ? [recipe.capacity, recipe.timingNote].filter((note) => note !== undefined) : []);
	const side = $derived(selectedSide(recipe, selectedSideId));
	const sideMacros = $derived(sideNutrition(recipe, selectedSideId));
	// The optional side is a fixed amount per diner, whatever the servings.
	const sideAmount = $derived(
		side && settings.familyDiners > 0
			? ingredientMeasure(side, side.amount * settings.familyDiners).quantity
			: "",
	);
</script>

<div class="recipe-body">
	<div class="detail-appliances">
		<span>Kitchen stuff needed</span>
		<div class="appliance-icons">{#each recipe.appliancesNeeded as name (name)}<ApplianceIcon {name} />{/each}</div>
	</div>
	<div class="detail-facts">
		<span><strong>{recipe.activeMinutes} min</strong> {recipe.sourceRecipe ? "prep time" : "active time"}{settings.servings > BASE_SERVINGS ? " / base batch" : ""}</span>
		<span><strong>{settings.servings}</strong> servings</span>
		<span><strong>{totalTimeLabel(recipe, settings.servings)}</strong> ready in</span>
	</div>
	<figure class="recipe-photo">
		<img src={recipe.image.src} srcset={recipe.image.detailSrcset} sizes="(max-width:600px) 320px, (max-width:1000px) 680px, 960px" width={recipe.image.width} height={recipe.image.height} alt={recipe.image.alt} loading="eager" decoding="async" />
	</figure>
	{#if recipe.dressing || recipe.familyOptions.length}
		<div class="family-box">
			{#if recipe.dressing}
				{@const { swap, id, label } = recipe.dressing}
				<label for={dressingId}
					>Salad dressing<NativeSelect id={dressingId} value={swapped ? swap.id : id} disabled={!interactive} onchange={(event) => onDressingChange(event.currentTarget.value)}>
						{#each [{ id, label }, swap] as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
					</NativeSelect></label
				>
			{/if}
			{#if recipe.familyOptions.length}
				<label for={sideId}
					>Add a side<NativeSelect id={sideId} value={selectedSideId} disabled={!interactive} onchange={(event) => onSideChange(event.currentTarget.value)}>
						<option value="">None</option>
						{#each recipe.familyOptions as option (option.id)}<option value={option.id}>{option.label}</option>{/each}
					</NativeSelect></label
				>
				{#if side && sideMacros}
					<label class="side-diners recipe-enhanced" for={sideDinersId}>People having this side<NativeSelect id={sideDinersId} value={settings.familyDiners} disabled={!interactive} onchange={(event) => onSideDinersChange(event.currentTarget.value)}>
						{#each Array.from({ length: settings.servings + 1 }, (_, count) => count) as count (count)}<option value={count}>{count}</option>{/each}
					</NativeSelect></label>
					{#if settings.familyDiners > 0}<p>{sideAmount} {ingredientText(side.ingredientName)} · for {settings.familyDiners} {settings.familyDiners === 1 ? "person" : "people"} · serve separately</p>{:else}<p>No side prepared.</p>{/if}
					<div class="side-nutrition">Side only, per person: {formatNutrition(sideMacros.kcal, "kcal")} · Protein {formatNutrition(sideMacros.protein_g, "g")} · Fat {formatNutrition(sideMacros.fat_g, "g")} · Carbs {formatNutrition(sideMacros.carbs_g, "g")} · Fiber {formatNutrition(sideMacros.fiber_g, "g")} · Net carbs {formatNutrition(sideMacros.net_carbs_g, "g")}. Base nutrition below excludes this side.</div>
				{/if}
			{/if}
		</div>
	{/if}
	<!-- Cooking checks belong to one dressing's steps, so a swap clears them. -->
	{#key swapped}<RecipeFlow {recipe} {settings} {interactive} />{/key}
	{#if batchNotes.length}<section class="batch-notes" aria-label="Batch size and timing"><h2>Batch size and timing</h2>{#each batchNotes as note (note)}<p>{note}</p>{/each}</section>{/if}
	{#if recipe.sides?.length}
		<section class="recipe-sides" data-recipe-sides aria-label="Sides">
			<h2>Sides</h2>
			<p class="sides-note">Each side is one person's portion. The carb count is net carbs, total carbohydrate minus fiber. Side nutrition stays outside the base meal.</p>
			<ul>
				{#each recipe.sides as ketoSide (ketoSide.id)}
					<li data-side-id={ketoSide.id} data-side-name={ketoSide.name} data-side-net-carbs={ketoSide.nutrition.net_carbs_g} data-side-notes={ketoSide.notes}>
						<strong>{ketoSide.name}</strong>
						<span>{formatNutrition(ketoSide.nutrition.net_carbs_g, "g", 1)} net carbs · {ketoSide.portion}</span>
						<p>{ketoSide.notes}</p>
					</li>
				{/each}
			</ul>
		</section>
	{/if}
	<section class="shared-table" aria-label="For a shared table"><h2>For a shared table</h2><p>{recipe.sharedTable}</p></section>
	<section class="nutrition" aria-label={nutritionHeading(recipe)}>
		<h2>Nutrition</h2><p class="nutrition-portion">{nutritionPortionLabel(recipe, settings.servings)}</p>
		<dl>
			<div><dt><span aria-hidden="true">🔥</span> Calories</dt><dd>{formatNutrition(baseNutrition.kcal, "kcal")}</dd></div>
			<div><dt><span aria-hidden="true">💪</span> Protein</dt><dd>{formatNutrition(baseNutrition.protein_g, "g")}</dd></div>
			<div><dt>Fat</dt><dd>{formatNutrition(baseNutrition.fat_g, "g")}</dd></div>
			<div><dt>Carbs</dt><dd>{formatNutrition(baseNutrition.carbs_g, "g")}</dd></div>
			<div><dt>Fiber</dt><dd>{formatNutrition(baseNutrition.fiber_g, "g")}</dd></div>
			<div><dt>Net carbs <NutritionHelp topic="net-carbs" /></dt><dd>{formatNutrition(baseNutrition.net_carbs_g, "g")}</dd></div>
		</dl>
		<NutrientDisclosure nutrients={dailyValues} {interactive} />
	</section>
</div>

<style>
	/* Every recipe stylesheet declares the full order (as the blog sheets do), so
	   blog stays last whichever stylesheet the browser reads first. */
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.detail-appliances {
			display: grid;
			gap: 8px;
			margin: 12px 0;
			font-size: 0.84rem;
		}
		.appliance-icons {
			display: flex;
			align-items: center;
			gap: 10px;
		}
		.detail-facts {
			display: flex;
			gap: 25px;
			flex-wrap: wrap;
			margin: 12px 0;
		}
		.detail-facts span {
			font-size: 0.84rem;
		}
		.detail-facts strong {
			display: block;
			font-size: 1.1rem;
			color: var(--recipe-ink);
		}
		.recipe-photo {
			max-width: 60rem;
			margin: 16px 0;
		}
		.recipe-photo img {
			display: block;
			width: 100%;
			height: auto;
			border-radius: 10px;
		}
		.family-box {
			background: var(--recipe-family);
			border-radius: 12px;
			padding: 16px 20px;
			margin: 12px 0;
		}
		.family-box > label + label:not(.side-diners) {
			display: block;
			margin-top: 12px;
		}
		.family-box p {
			font-size: 0.9rem;
		}
		.side-diners {
			display: grid;
			gap: 4px;
			margin-top: 12px;
		}
		.batch-notes,
		.recipe-sides,
		.shared-table {
			margin-top: 20px;
		}
		.batch-notes p,
		.shared-table p {
			margin: 8px 0;
		}
		.sides-note {
			margin: 8px 0 12px;
			font-size: 0.85rem;
			color: var(--recipe-muted);
		}
		.recipe-sides ul {
			margin: 0;
			padding: 0;
			list-style: none;
			display: grid;
			gap: 10px;
		}
		.recipe-sides li {
			padding: 10px 12px;
			background: var(--recipe-soft);
			border-radius: 6px;
		}
		.recipe-sides strong {
			display: block;
		}
		.recipe-sides span {
			display: block;
			margin-top: 2px;
			font-size: 0.8rem;
			color: var(--recipe-muted);
		}
		.recipe-sides li p {
			margin: 6px 0 0;
			font-size: 0.9rem;
		}
		.family-box :global(select) {
			/* Muted ink keeps the control's boundary at 3:1 or more. */
			border-color: var(--recipe-muted);
			max-width: 360px;
			margin-top: 6px;
			appearance: none;
		}
		.nutrition {
			margin-top: 20px;
		}
		.nutrition-portion { margin: 0 0 12px; font-size: 0.85rem; color: var(--recipe-muted); }
		.nutrition dl {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 8px;
			font-size: 0.84rem;
		}
		.nutrition dl > div {
			padding: 8px;
			background: var(--recipe-soft);
			border-radius: 6px;
		}
		.nutrition dt {
			font-size: 0.73rem;
			color: var(--recipe-muted);
		}
		.nutrition dd {
			font-weight: 650;
			margin: 2px 0;
		}
		@media (max-width: 600px) {
			.detail-facts {
				gap: 16px;
			}
			.detail-facts strong {
				font-size: 0.95rem;
			}
			.family-box {
				padding: 15px;
			}
		}
		/* The blog focus orange is under 3:1 on the family box; the recipe focus
		   colour is not. */
		.family-box :global(select:focus-visible) {
			outline-color: var(--recipe-focus);
		}
		.family-box :global([data-slot="native-select-wrapper"]) {
			width: 100%;
			max-width: 360px;
		}
		@media print {
			.recipe-body > :global(:not(.trn-view)) { display: none; }
		}
	}
</style>
