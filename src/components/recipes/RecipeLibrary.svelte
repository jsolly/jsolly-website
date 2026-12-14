<script lang="ts">
	import Shuffle from "@lucide/svelte/icons/shuffle";
	import X from "@lucide/svelte/icons/x";
	import { flushSync, onMount, tick, untrack } from "svelte";
	import Button from "../../lib/components/ui/button.svelte";
	import { activeFilters, type FilterChip, withoutFilter, withoutFilters } from "./active-filters.js";
	import { STORAGE_KEY } from "./constants.js";
	import { isRecipeType } from "./guards.js";
	import LibraryControls from "./LibraryControls.svelte";
	import NativeRecipeControls from "./NativeRecipeControls.svelte";
	import RecipeCard from "./RecipeCard.svelte";
	import type RecipePrintComponent from "./RecipePrint.svelte";
	import RecipePrintButton from "./RecipePrintButton.svelte";
	import { browserDownloadPorts } from "./recipe-download.js";
	import type { ReportFailure } from "./recipe-failures.js";
	import { browserLibraryPorts, createLibraryController, type LibraryController, legacyRedirect } from "./recipe-library-controller.js";
	import { type InitialBrowse, initialLibraryState, type LibraryChange, type LibraryPage, libraryView } from "./recipe-library-state.js";
	import { readLibraryVisit, type VisitPosition, withLibraryVisit } from "./recipe-library-visit.js";
	import { type MadeRecipes, madeDateFor, readMadeRecipes, watchMadeRecipes } from "./recipe-made.js";
	import { clearLegacyRedirect, markLegacyRedirect } from "./recipe-navigation.js";
	import { createRecipePackLoader, type RecipePackLoader } from "./recipe-pack.js";
	import { browserPrintPorts, createRecipePrintSession, type RecipePrintSession } from "./recipe-print-session.js";
	import { parseCount, parseSavedSettings, validateSettings } from "./recipe-settings.js";
	import { browserStoragePorts, readStoredRecord, type StoragePorts } from "./recipe-storage.js";
	import { collectionHref, readRecipeURL, recipeBrowseHref } from "./recipe-url.js";
	import type { Recipe, RecipeIndexEntry, RecipeType, SavedSettings } from "./types.js";

	interface Props {
		/** The collection the page opens on. */
		initialCollection?: RecipeType;
		pathname: string;
		initial: InitialBrowse;
		recipeIndex: readonly RecipeIndexEntry[];
		/** Whether the page is the saved collection. */
		saved?: boolean;
	}

	/** The island's browser bindings, made once it mounts in a browser. */
	interface LibraryBindings {
		readonly controller: LibraryController;
		readonly printSession: RecipePrintSession;
		readonly loadPack: RecipePackLoader;
		readonly local: StoragePorts;
		readonly reportFailure: ReportFailure;
	}

	let { initialCollection = "meal", pathname, initial, recipeIndex, saved = false }: Props = $props();
	// Astro hands an island its props as deep state proxies, which history
	// entries cannot clone; the library keeps plain copies of them.
	const page: LibraryPage = untrack(() => ({ collection: initialCollection, saved, initial: $state.snapshot(initial), recipeIndex: $state.snapshot(recipeIndex) }));
	// The controller owns browsing; this island renders its view and owns the
	// page around it: focus, scrolling, history, printing and stored settings.
	let view = $state.raw(libraryView(initialLibraryState(page)));
	const started = $derived(view.started);
	const settings = $derived(view.settings);
	// Recipe id → the local date the reader last made it (recipe-made.ts).
	let made = $state.raw<MadeRecipes>({});
	let message = $state("");
	let RecipePrint = $state.raw<typeof RecipePrintComponent | null>(null);
	let printRecipes = $state.raw<readonly Recipe[]>([]);
	let printingCollection = $state(false);
	let printPrepared = $state(false);
	let libraryElement = $state<HTMLElement | null>(null);
	let listHeading = $state<HTMLElement | null>(null);
	// The recipe the reader opened from this page, kept in its history entry.
	let openedId = "";
	let bindings: LibraryBindings | null = null;
	const RECIPE_PATH = /^\/recipes\/(?<id>[^/]+)\/$/u;
	// The filters and search narrowing these results, shown as removable chips.
	const chips = $derived(activeFilters(settings.filters, view.query, { collection: view.collection, hasIron: view.filterChoices.collectionHasIron, ingredientLabels: view.filterChoices.smoothieIngredients }));

	// The controls that use these stay disabled until the island mounts.
	function mounted(): LibraryBindings {
		if (!bindings) throw new Error("The recipe library used its browser bindings before mounting.");
		return bindings;
	}

	function update(change: LibraryChange) {
		mounted().controller.update(change);
	}

	function focusElement(element: Element | null | undefined, options?: FocusOptions) {
		if (element instanceof HTMLElement) element.focus(options);
	}

	function focusCard(index: number) {
		focusElement(libraryElement?.querySelectorAll(".recipe-card .title-button")[index]);
	}

	// Load more moves keyboard focus to the first card it adds.
	async function showMore(focus: boolean) {
		const first = view.shown.length;
		if ((await mounted().controller.loadMore()) && focus) {
			await tick();
			focusCard(first);
		}
	}

	async function retry() {
		const first = view.shown.length;
		if (await mounted().controller.retry()) {
			await tick();
			focusCard(first);
		}
	}

	async function shuffle() {
		if (!(await mounted().controller.shuffle())) return;
		await tick();
		focusElement(listHeading, { preventScroll: true });
		listHeading?.scrollIntoView({ block: "start" });
	}

	function watchMore(node: HTMLElement) {
		if (!("IntersectionObserver" in window)) return;
		const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void showMore(false); }, { rootMargin: "300px" });
		observer.observe(node);
		return () => observer.disconnect();
	}

	async function updateLibrary() {
		try {
			const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/recipes/") : undefined;
			if (!registration) {
				window.location.reload();
				return;
			}
			await registration.update();
			const button = document.querySelector("#recipe-update-button");
			if (registration.waiting && button instanceof HTMLElement) button.click();
			else message = "Checking for an update. Use Update and reload when the update notice appears.";
		} catch (error) {
			mounted().reportFailure("recipe-update-library", "Recipe update check failed.", error);
			message = "The update could not be checked. Reconnect and choose Check for update to retry.";
		}
	}

	// Removing a chip moves focus to the chip now in its place, or to the
	// results heading when none remain, so keyboard focus is never lost.
	async function removeChip(chip: FilterChip, index: number) {
		if (chip.key === "query") update({ query: "" });
		else update({ settings: { ...settings, filters: withoutFilter(settings.filters, chip) } });
		await tick();
		const remaining = libraryElement?.querySelectorAll(".active-filters li button") ?? [];
		focusElement(remaining[Math.min(index, remaining.length - 1)] ?? listHeading);
	}

	async function clearChips() {
		update({ query: "", settings: { ...settings, filters: withoutFilters(settings.filters, chips) } });
		await tick();
		listHeading?.focus();
	}

	function setServings(value: string) {
		update({ settings: { ...settings, ...validateSettings({ servings: parseCount(value), familyDiners: settings.familyDiners }) } });
	}

	const failedMessage = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");

	// Saves a recipe printed from the library for offline use, where the recipe
	// worker runs; a failure leaves the print itself in place.
	async function saveOpened(recipe: Recipe) {
		if (!("serviceWorker" in navigator) || !document.querySelector("#recipe-offline-status")) return;
		try {
			if (!(await navigator.serviceWorker.getRegistration("/recipes/"))) return;
			const [{ saveRecipeOffline }, { browserRecipeStoragePorts }] = await Promise.all([import("./recipe-offline-save.js"), import("./recipe-offline.js")]);
			await saveRecipeOffline(browserRecipeStoragePorts(window), initial.release, recipe.id);
		} catch (error) {
			mounted().reportFailure("recipe-offline", "Recipe offline save failed.", error);
			message = "This recipe was prepared for printing, but could not be saved offline. Retry by printing or opening it again.";
		}
	}

	// The full recipe behind a card: its saved copy in the saved collection,
	// else the release's recipe pack.
	function detailOf(id: string): Promise<Recipe> {
		const { controller, loadPack } = mounted();
		if (!view.saved) return loadPack(id);
		const record = controller.savedRecipe(id);
		return record ? Promise.resolve(record.recipe) : Promise.reject(new Error("This recipe has not been saved offline."));
	}

	async function showPrint(component: typeof RecipePrintComponent, recipes: readonly Recipe[]) {
		RecipePrint = component;
		printRecipes = recipes;
		await tick();
		message = await mounted().printSession.print(tick);
	}

	async function print(id: string) {
		// A copy saved by another release prints from its own saved page.
		const record = mounted().controller.savedRecipe(id);
		if (record && record.release !== initial.release) {
			window.location.assign(recipeBrowseHref(record.recipe, settings));
			return;
		}
		message = "Loading recipe for printing…";
		try {
			const [recipe, module] = await Promise.all([detailOf(id), import("./RecipePrint.svelte")]);
			const saving = view.saved ? null : saveOpened(recipe);
			await showPrint(module.default, [recipe]);
			if (saving) await saving;
		} catch (error) {
			mounted().reportFailure("recipe-print", "Recipe print failed.", error);
			message = failedMessage(error);
		}
	}

	// Print all: the collection's packs download with bounded concurrency and
	// are not saved offline; only individually opened or printed recipes are.
	async function printCollection() {
		if (printingCollection) return;
		printingCollection = true;
		// Aborting on any failure stops the remaining downloads and their progress
		// messages, so the error stays visible.
		const downloads = new AbortController();
		// The collection pressed, not whichever is showing once the loader arrives.
		const chosen = view.collection;
		try {
			const [recipes, module] = await Promise.all([
				import("./recipe-collection-print.js").then(({ loadCollection }) => loadCollection(recipeIndex, chosen, mounted().loadPack, { signal: downloads.signal, onMessage: (text) => { message = text; } })),
				import("./RecipePrint.svelte"),
			]);
			await showPrint(module.default, recipes);
		} catch (error) {
			downloads.abort();
			mounted().reportFailure("recipe-print", "Recipe collection print failed.", error);
			message = failedMessage(error);
		} finally {
			printingCollection = false;
		}
	}

	// Card links navigate normally; recording the visit at click time, as well as
	// on pagehide, lets Back restore the order, search and scroll position.
	function rememberVisit(event: MouseEvent) {
		const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
		if (!(anchor instanceof HTMLAnchorElement)) return;
		const url = new URL(anchor.href, location.href);
		const { id } = RECIPE_PATH.exec(url.pathname)?.groups ?? {};
		if (url.origin !== location.origin || !id) return;
		openedId = id;
		saveVisit();
	}

	function saveVisit() {
		if (!bindings) return;
		history.replaceState(withLibraryVisit(history.state, bindings.controller.visit({ scrollY: window.scrollY, openedId })), "");
	}

	// Back returns to the saved scroll position with focus on the recipe left from.
	function restorePosition(position: VisitPosition) {
		window.scrollTo({ top: position.scrollY, behavior: "instant" });
		if (!position.openedId) return;
		const links = libraryElement?.querySelectorAll(".recipe-card a.title-button") ?? [];
		focusElement([...links].find((link) => link.getAttribute("data-recipe-id") === position.openedId) ?? listHeading, { preventScroll: true });
	}

	function readSettings(local: StoragePorts): SavedSettings {
		let stored: unknown = {};
		try {
			stored = readStoredRecord(local.storage, STORAGE_KEY);
		} catch (error) {
			local.reportFailure("recipe-storage-read", "Recipe settings could not be restored; using defaults.", error);
			message = "Saved preferences could not be read; using defaults.";
		}
		return parseSavedSettings(stored, { recipes: recipeIndex, ingredients: initial.filterChoices.smoothieIngredients });
	}

	function persistSettings(value: SavedSettings) {
		const { local } = mounted();
		try {
			local.storage.setItem(STORAGE_KEY, JSON.stringify(value));
		} catch (error) {
			local.reportFailure("recipe-storage-write", "Recipe settings could not be saved; changes apply only to this visit.", error);
			message = "Preferences apply to this visit but could not be saved.";
		}
	}

	onMount(() => {
		const element = libraryElement;
		if (!element) throw new Error("The recipe library mounted without its section.");
		const local = browserStoragePorts(window, "localStorage");
		const session = browserStoragePorts(window, "sessionStorage");
		const stored = readSettings(local);
		const url = new URL(window.location.href);
		const link = readRecipeURL(url, recipeIndex, stored);
		// Old blogthedata.com posts link to /recipes/#<recipe-id>, which the
		// redirect host carries here. This redirect exists only to accommodate
		// those legacy links: recipes render on their own pages, so the entry is
		// replaced before any browsing request, listener or settings write starts.
		const redirect = legacyRedirect(url, recipeIndex, link);
		if (redirect) {
			if (redirect.recipeId) markLegacyRedirect(redirect.recipeId, session);
			window.location.replace(redirect.href);
			return;
		}
		clearLegacyRedirect(session);
		const controller = createLibraryController(page, browserLibraryPorts(window, initial), (next) => { view = next; });
		const printSession = createRecipePrintSession(browserPrintPorts(window), {
			prepared: () => { if (printRecipes.length) flushSync(() => { printPrepared = true; }); },
			restored: () => { printPrepared = false; printRecipes = []; },
		});
		bindings = { controller, printSession, loadPack: createRecipePackLoader(browserDownloadPorts(window), initial.release), local, reportFailure: local.reportFailure };
		const refreshMade = () => { made = readMadeRecipes(local); };
		refreshMade();
		const stopWatchingMade = watchMadeRecipes(refreshMade, { window, document });
		const { servings, units, familyDiners, familyChoice } = link;
		const savedCollection = url.searchParams.get("collection");
		void controller
			.start({
				settings: { ...stored, servings, units, familyDiners, familyChoice },
				savedCollection: isRecipeType(savedCollection) ? savedCollection : null,
				visit: readLibraryVisit(history.state, initial.release),
			})
			.then(async (position) => {
				if (!position) return;
				await tick();
				restorePosition(position);
			});
		const stopPrint = printSession.listen();
		element.addEventListener("click", rememberVisit);
		window.addEventListener("pagehide", saveVisit);
		return () => {
			controller.dispose();
			stopPrint();
			element.removeEventListener("click", rememberVisit);
			window.removeEventListener("pagehide", saveVisit);
			stopWatchingMade();
		};
	});

	$effect(() => {
		if (started) persistSettings(settings);
	});
</script>

<section class="meal-library" data-hydrated={started} data-preferences-ready={started} aria-busy={!started} data-print-prepared={printPrepared} bind:this={libraryElement} aria-label={view.saved ? "Saved recipes" : "Keto meals & smoothies recipe library"}>
	{#if saved}<p>Saved recipes are available offline. Search, filters and shuffle use this saved collection.</p>{:else}<p><a href="/recipes/saved/">Saved recipes</a></p>{/if}
	<LibraryControls collection={view.collection} saved={view.saved} onCollectionChange={(collection) => update({ collection })} query={view.query} onQueryChange={(query) => update({ query })} {pathname} hydrated={started} servings={settings.servings} onServingsChange={setServings} choices={view.filterChoices} filters={settings.filters} onFiltersChange={(filters) => update({ settings: { ...settings, filters } })} appliancesOnHand={settings.appliancesOnHand} onAppliancesChange={(appliancesOnHand) => update({ settings: { ...settings, appliancesOnHand } })} />
	{#if !saved}<noscript><NativeRecipeControls collection={view.collection} {pathname} metadata={view.filterChoices} /></noscript>{/if}
	<div class="browse" id="meal-results" aria-busy={view.busy}>
		<div class="results-heading"><h2 bind:this={listHeading} tabindex="-1">{view.saved ? "Saved recipes" : view.collection === "smoothie" ? "Find your smoothie" : "Find your meal"}</h2><div class="results-actions"><Button class="enhanced-shuffle" variant="outline" type="button" disabled={!started || view.shuffling || view.total < 2} onclick={shuffle}><Shuffle aria-hidden="true" />{view.collection === "smoothie" ? "Shuffle smoothies" : "Shuffle meals"}</Button>{#if !saved}<noscript><Button variant="outline" type="submit" form="recipe-browse-form" name="shuffle" value="1"><Shuffle aria-hidden="true" />{view.collection === "smoothie" ? "Shuffle smoothies" : "Shuffle meals"}</Button></noscript>{/if}{#if !view.saved}<RecipePrintButton class="enhanced-print-all" variant="outline" label={view.collection === "smoothie" ? "Print all smoothies" : "Print all meals"} subject="collection" href={collectionHref(view.collection, settings, recipeIndex)} disabled={!started} busy={printingCollection} onPrint={printCollection} />{/if}</div></div>
		{#if started && chips.length}<div class="active-filters"><ul aria-label="Active filters and search">{#each chips as chip, index (`${chip.key}:${"value" in chip ? chip.value : ""}`)}<li><Button variant="outline" size="sm" type="button" aria-label={`Remove ${chip.key === "query" ? "search" : "filter"}: ${chip.label}`} onclick={() => removeChip(chip, index)}>{chip.label}<X aria-hidden="true" /></Button></li>{/each}</ul><Button variant="ghost" size="sm" type="button" onclick={clearChips}>Clear all</Button></div>{/if}
		<p class="no-results" role="status">{!view.total ? view.saved ? "No saved recipes match. Open a recipe online to save it for offline use." : "No recipes match your search and filters. Try fewer words or adjust the filters." : view.query.trim() ? `${view.total} recipes found` : ""}</p>
		<div class="recipe-grid">
			{#each view.shown as recipe (recipe.id)}<RecipeCard {recipe} madeOn={madeDateFor(made, recipe.id)} href={recipeBrowseHref(recipe, settings)} print={{ settings, onPrint: () => print(recipe.id), disabled: !started }} />{/each}
		</div>
		{#if view.olderSaved.length}<ul>{#each view.olderSaved as record (record.id)}<li><a referrerpolicy="same-origin" href={`/recipes/${record.id}/`}>{record.title}</a> - saved with another version; open its saved page to cook.</li>{/each}</ul>{/if}
		{#if started && view.hasMore}<div class="load-more" {@attach watchMore}><Button variant="outline" type="button" aria-busy={view.loading} onclick={() => showMore(true)}>Load more recipes</Button><p>{view.shown.length} of {view.total} recipes shown</p></div>{/if}
		{#if !view.saved && initial.nextPage}<noscript><nav class="recipe-pagination" aria-label="Recipe pages"><a href={`${pathname}?browse=1&page=2`}>Next recipes</a></nav></noscript>{/if}
		{#if view.failure}<p role="alert">{view.failure.message}</p>{#if view.failure.remedy === "update"}<Button variant="outline" onclick={updateLibrary}>Check for update</Button>{:else}<Button variant="outline" onclick={retry}>Retry</Button>{/if}{/if}
	</div>
	<p class="action-status" role="status" aria-live="polite">{message}</p>
	<div class="print-output">{#if printPrepared && RecipePrint}<RecipePrint recipes={printRecipes} {settings} />{/if}</div>
</section>
<style>
	/* Every recipe stylesheet declares the full order (as the blog sheets do), so
	   blog stays last whichever stylesheet the browser reads first. */
	@layer properties, theme, base, components, utilities, blog, blog-no-script;
	@layer blog {
		.results-heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 0.8rem; }
		.results-heading :global(h2) { margin: 0; }
		.results-actions { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px; }
		.active-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 0.8rem; }
		/* .meal-library outranks the library's general list indent. */
		.meal-library .active-filters ul { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; list-style: none; }
		.meal-library {
			background: var(--recipe-canvas);
			border-radius: 16px;
			padding: 18px;
			container-type: inline-size;
			color: var(--recipe-ink);
			font: 16px/1.55 var(--font-body);
			min-width: 0;
		}
		.meal-library :global(*) {
			box-sizing: border-box;
		}
		.meal-library :global(button),
		.meal-library :global(input),
		.meal-library :global(select) {
			font: inherit;
		}
		.meal-library :global(button),
		.meal-library :global(select) {
			min-height: 44px;
		}
		.meal-library :global(button) {
			cursor: pointer;
		}
		/* Chips are compact; this follows and outranks the library's button sizing. */
		.meal-library .active-filters :global(button) { min-height: 36px; gap: 6px; font-size: 0.86rem; }
		.meal-library :global(button:disabled) {
			cursor: default;
			opacity: 0.7;
		}
		.meal-library :global(a) {
			color: var(--recipe-accent);
			text-underline-offset: 3px;
		}
		.meal-library :global(:focus-visible) {
			outline: 3px solid var(--recipe-focus);
			outline-offset: 3px;
		}
		.meal-library :global(h2:focus) {
			outline: none;
		}
		.meal-library :global(h1),
		.meal-library :global(h2),
		.meal-library :global(h3) {
			line-height: 1.18;
			letter-spacing: -0.035em;
			color: var(--recipe-ink);
		}
		.meal-library :global(h2) {
			font-size: clamp(1.6rem, 3vw, 2.1rem);
			margin: 0 0 0.8rem;
		}
		.meal-library :global(h3) {
			font-size: 1.2rem;
		}
		.meal-library :global(p) {
			margin: 0.65rem 0 1rem;
		}
		.meal-library :global(label) {
			font-size: 0.86rem;
			font-weight: 600;
		}
		.meal-library :global(input[type="checkbox"]) {
			width: 19px;
			height: 19px;
			min-height: 19px;
			accent-color: var(--recipe-accent);
			flex-shrink: 0;
		}
		/* Muted ink keeps a control's boundary at 3:1 or more. */
		.meal-library :global(select) {
			background: var(--recipe-paper);
			color: var(--recipe-ink);
			border: 1px solid var(--recipe-muted);
			border-radius: 8px;
			padding: 10px;
			max-width: 100%;
			min-width: 0;
			display: block;
			width: 100%;
		}
		.meal-library :global(summary) {
			cursor: pointer;
			font-weight: 650;
			min-height: 44px;
			padding: 10px 0;
		}
		.meal-library :global(details p),
		.meal-library :global(details li) {
			font-size: 0.95rem;
		}
		.meal-library :global(details) {
			border-top: 1px solid var(--recipe-line);
		}
		.meal-library :global(small) {
			display: block;
			font-size: 0.77rem;
			font-weight: 400;
			color: var(--recipe-muted);
			line-height: 1.45;
			margin-top: 3px;
		}
		.meal-library :global(ul) {
			padding-left: 1.25rem;
		}
		.meal-library :global(li) {
			margin: 0.35rem 0;
		}
		/* The bits-ui checks (each a <button>) drawn as checkboxes rather than the
		   blog's button pill, filled only when checked. */
		.meal-library :global([data-slot="checkbox"]) {
			width: 19px;
			height: 19px;
			min-height: 19px;
			padding: 0;
			border: 1px solid var(--recipe-muted);
			border-radius: 4px;
			color: var(--recipe-accent-text);
			background: var(--recipe-paper);
			flex-shrink: 0;
		}
		.meal-library :global([data-slot="checkbox"][data-state="checked"]) {
			border-color: var(--recipe-accent);
			background: var(--recipe-accent);
		}
		.meal-library :global([data-slot="native-select-wrapper"]) {
			width: auto;
			max-width: 100%;
		}
		.meal-library :global([data-slot="native-select"]) {
			background-image: none;
			height: auto;
		}
		.browse {
			scroll-margin-top: 1rem;
		}
		.load-more { text-align: center; padding: 24px 0; }
		.load-more p { color: var(--recipe-muted); font-size: .85rem; }
		.recipe-grid {
			display: grid;
			grid-template-columns: repeat(3, minmax(0, 1fr));
			gap: 18px;
		}
		.no-results:empty {
			margin: 0;
		}
		.action-status {
			font-size: 0.85rem;
			color: var(--recipe-accent);
		}
		.print-output {
			display: none;
		}
		@container (max-width: 1000px) {
			.recipe-grid {
				grid-template-columns: repeat(2, minmax(0, 1fr));
			}
		}
		@container (max-width: 600px) {
			.recipe-grid {
				grid-template-columns: 1fr;
			}
		}
		@media (max-width: 1000px) {
			.recipe-grid {
				grid-template-columns: repeat(2, minmax(0, 1fr));
			}
		}
		@media (max-width: 600px) {
			.meal-library {
				padding: 12px;
			}
			.recipe-grid {
				grid-template-columns: 1fr;
				gap: 14px;
			}
		}
		@media (prefers-reduced-motion: reduce) {
			.meal-library :global(*) {
				scroll-behavior: auto;
			}
		}
		@media print {
			@page {
				size: auto;
				margin: 15mm;
			}
			.meal-library {
				display: block;
				container-type: normal;
				padding: 0;
				margin: 0;
				border: 0;
				border-radius: 0;
				background: white;
				color: black;
			}
			/* The controls are another component's root, hence :global. */
			.meal-library[data-print-prepared="true"] > :global(:not(.print-output)) { display: none; }
			.meal-library:not([data-print-prepared="true"]) > :global(.library-controls),
			.meal-library:not([data-print-prepared="true"]) .results-heading,
			.meal-library:not([data-print-prepared="true"]) .load-more { display: none; }
			.meal-library[data-print-prepared="true"] > .print-output { display: block; }
		}
	}
</style>
