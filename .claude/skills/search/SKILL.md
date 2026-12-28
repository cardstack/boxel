---
name: search
description: The search surface across the platform is the `entry` API — realm endpoints `/_search` + `/_federated-search`, the host resource `getSearchEntriesResource`, the `<SearchResults>` component (provided to cards as `@context.searchResultsComponent`), and the `RenderableSearchEntryLike` row view-model. Use whenever adding a search/query call site, choosing which search API to call, reviewing or refactoring search code, or writing a card that lists/queries other cards.
---

# Search — the `entry` API

Search is **one engine** exposed as the **`entry` API**. An `entry`
is a heterogeneous result: the engine prefers prerendered HTML (the fast path)
and falls back to a live serialization per row. **The governing invariant: a
consumer never assumes whether a result came back as prerendered HTML or a live
card — it renders the entry transparently.**

## Quick map

| When you need to…                    | Use                                                                     |
| ------------------------------------ | ----------------------------------------------------------------------- |
| Search from the realm / over HTTP    | `/_search`, `/_federated-search`                                        |
| Fetch results in a host resource     | `getSearchEntriesResource` (`host/app/resources/search-entries`)        |
| Render a result list in host UI      | `<SearchResults>` (`host/app/components/card-search/search-results`)    |
| Render a result list from a **card** | `@context.searchResultsComponent`                                       |
| Type a single result row             | `RenderableSearchEntryLike` (`runtime-common/search-results-component`) |
| Get instances programmatically       | `StoreService.search(query, realms?)` → `CardDef[]`                     |
| Get raw wire data (host only)        | `StoreService.searchEntries(query, realms?)`                            |

## Realm server / API

- `/_search` (single realm — the `searchRealm` procedure, `realm-procedures/procedures/search.ts`) and
  `/_federated-search` (realm-server — `handleSearch`) emit the
  `entry` document natively (heterogeneous `html` / `item` results).

## Host

- **Resource:** `getSearchEntriesResource(parent, () => query)` → a reactive
  `{ entries, isLoading, meta, errors }`; subscribes per realm and re-issues on
  invalidation.
- **Component:** `<SearchResults @query=… as |results| />` renders the
  heterogeneous stream — prerendered HTML inert (lazily hydrated) or a live card.
  Used block-less it renders the default stream itself.
- **Programmatic split (`StoreService`):** `search` returns **instances only**
  (hydrates full serializations into the Store); `searchEntries` returns the
  **raw wire format** (host-only — the cards-facing `Store` interface omits it).
  Commands (`SearchCardsByQueryCommand`, `SearchAndChooseCommand`, …) ride
  `search` → instances.

## Cards — using search via `@context`

A card that lists or queries other cards renders results through the component
the host provides on `@context`: **`@context.searchResultsComponent`**. The card
never branches on prerendered-vs-live — `entry.component` resolves that.

```gts
import {
  searchEntryWireQueryFromQuery,
  type SearchEntryWireQuery,
} from '@cardstack/runtime-common';

// `@query` is an `entry`-rooted query (`SearchEntryWireQuery`).
// Build one from an ordinary `Query` with `searchEntryWireQueryFromQuery`,
// then add `realms` / `page` / a `fields[entry]` fieldset as needed.
get query(): SearchEntryWireQuery {
  return {
    ...searchEntryWireQueryFromQuery({
      filter: { on: this.authorRef, eq: { status: 'ready' } },
      sort: [{ by: 'title', direction: 'asc' }],
    }),
    realms: this.realms,
  };
}
```

```hbs
<@context.searchResultsComponent
  @query={{this.query}}
  @mode='none'
  as |results|
>
  {{#each results.entries key='id' as |entry|}}
    <entry.component />
    {{! html inert | live card; the consumer never branches }}
  {{else}}
    {{#if results.isLoading}}<LoadingIndicator />{{else}}<p>No results</p>{{/if}}
  {{/each}}
</@context.searchResultsComponent>
```

Yielded `results`:

- `results.entries` — `RenderableSearchEntryLike[]`. Each `entry` exposes
  `entry.component` (the ready-to-render component — inert HTML or live card,
  owns lazy hydration), `entry.id` (the card/file URL), `entry.isError`,
  `entry.displayName` / `entry.iconHtml` / `entry.name` (the deduped type
  descriptor, resolvable without loading the instance), and the raw
  `entry.html?` / `entry.item?` branches for custom rendering.
- `results.isLoading`, `results.meta` (`{ page: { total } }`), `results.errors`.
- `results.entriesQuery?` — the query `results.entries` answers, absent until
  a search succeeds. While a changed query loads, `entries` still holds the
  previous query's rows (a live re-run of an unchanged query keeps them on
  purpose), and `isLoading` alone can't tell the two apart. Compare it against
  the query you passed — `CardList` shows its loading state instead of the last
  page's rows only when the two differ in `page.number` and match in everything
  else (a filter or search-term change keeps the old rows up while it loads).

`@mode` is the hydration gesture for HTML-backed rows — `none` (stay inert),
`hover` (default), `click`, `touch`. It is host UX only, never on the wire; a
fully-live row ignores it. Hydration is always lazy-on-interaction — never eager.

For raw HTML strings / field-limited data / the page doc, a **host** consumer
reaches past the component to `StoreService.searchEntries`; a **card** cannot
(the boundary is codified at the type level — cards get instances or rendered
HTML, never the raw wire format).

## Why it's shaped this way

One engine, one query vocabulary, one heterogeneous result. Prerendered HTML is
the preferred fast path (orders of magnitude cheaper than a live card); a result
lacks HTML only transiently (the prerender channel briefly lags the search-doc
index, plus render errors), so the live-serialization fallback self-heals as
HTML lands. `<SearchResults>` / `entry.component` hide the split so no consumer —
host UI or card author — ever forks on prerendered-vs-live.
