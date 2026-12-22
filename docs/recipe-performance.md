# Recipe browsing performance

Collection pages start with six card summaries. Further summaries and images load
separately; full recipe data loads only on a card's individual print or on Print
all, which downloads the collection's packs six at a time, and opening a card
navigates to its recipe page. Background summary downloads do not add cards to
the document. The complete immutable summary download stays within the summary
response target; prebuilt full-text indexes download separately only for a
nonempty search.

## Targets

Nothing in the build, the tests or CI measures these numbers; check them by hand
when a change could move them.

| Measurement | Target |
| --- | --- |
| Initial cards | 6 |
| Collection HTML, decoded | 200,000 bytes |
| Initial JavaScript, shared chunks and worker included, gzip | 100,000 bytes |
| Each summary response, gzip | 30,000 bytes |
| Cold startup, worker installation included, before summary trickling | 1,000,000 transferred bytes |
| Five-run mobile median Performance | At least 82 |
| Mobile blocking time | Below 200 ms |
| Accessibility, Best Practices and SEO | 100 |

Keep the initial count at six unless controlled scrolling tests show the next
batch arrives after the visible cards are exhausted. The next batch starts
within 300 px of the list end; a keyboard-accessible Load more button remains
available. Run `npm run build && npm test` after changes affecting collection rendering or
offline assets.
