<script lang="ts">
	import { onMount } from "svelte";
	import { type SearchState, startSearchSession } from "../../lib/blog/search-session.js";
	import type { Card } from "../../lib/blog/types.js";
	import { browserTimers } from "../../lib/browser-ports.js";
	import Button from "../../lib/components/ui/button.svelte";
	import Input from "../../lib/components/ui/input.svelte";
	import { reportError } from "../../lib/report-error.js";
	import PostCards from "./PostCards.svelte";

	// The published post cards; a search hit shows its post's card.
	let { posts }: { posts: Card[] } = $props();
	const cardsBySlug = $derived(new Map(posts.map((post) => [post.slug, post])));
	// The search box, which filters the results as the reader types.
	let query = $state("");
	// The status line's result count (null: no query, so the hint), trailing
	// the cards while the reader types.
	let announced = $state<number | null>(null);
	let status = $state<HTMLDivElement>();
	// idle until mount, so the server render (and a page without JavaScript)
	// carries no loading line.
	let searchState = $state<SearchState | { kind: "idle" }>({ kind: "idle" });
	const results = $derived(searchState.kind === "ready" ? searchState.search(query) : []);
	// The index and the cards cover the same published posts; a hit without a
	// card is a bug, not a result to drop.
	const resultCards = $derived(
		results.map((result) => {
			const card = cardsBySlug.get(result.slug);
			if (!card) throw new Error(`Search hit ${result.slug} has no post card`);
			return card;
		}),
	);

	// Each new count goes to the session, which announces it once typing pauses.
	$effect(() => {
		if (searchState.kind === "ready") searchState.announce(query.trim() ? results.length : null);
	});

	// Try again unmounts itself, so focus moves to the status line first
	// instead of falling to the page.
	async function retry(again: () => Promise<void>) {
		status?.focus();
		await again();
	}

	onMount(() => {
		query = new URLSearchParams(window.location.search).get("searched") ?? "";
		return startSearchSession(
			{
				fetch: (url, init) => window.fetch(url, init),
				deadline: (ms) => window.AbortSignal.timeout(ms),
				timers: browserTimers(window),
				log: window.console,
				report: reportError,
			},
			{
				state: (next) => {
					searchState = next;
				},
				announced: (count) => {
					announced = count;
				},
			},
		);
	});
</script>

<h1>Search posts</h1>
<search aria-label="Search articles">
	<form action="/blog/search/" method="get" class="search-form search-page-form">
		<label for="article-search">Search articles</label>
		<div><Input id="article-search" type="search" name="searched" bind:value={query} placeholder="Title, topic or phrase" /><Button type="submit">Search</Button></div>
	</form>
</search>
<div role="status" tabindex="-1" aria-busy={searchState.kind === "loading" ? "true" : undefined} bind:this={status}>
	{#if searchState.kind === "loading"}<p>Loading search...</p>
	{:else if searchState.kind === "error"}{@const again = searchState.retry}<p>Search couldn't load. <Button onclick={() => retry(again)}>Try again</Button> or <a href="/blog/all-posts/">browse all posts</a>.</p>
	{:else if searchState.kind === "ready" && announced !== null}<p>{announced} {announced === 1 ? "result" : "results"}</p>
	{:else if searchState.kind === "ready"}<p>Search titles and article text. Partial words and small typos work too.</p>{/if}
</div>
{#if searchState.kind === "ready" && query.trim()}
	{#if !results.length}<p>No articles matched. Try a shorter phrase or another topic.</p>{/if}
	<PostCards posts={resultCards} />
{/if}
<noscript><p>Search requires JavaScript. <a href="/blog/all-posts/">Browse all posts</a>.</p></noscript>
