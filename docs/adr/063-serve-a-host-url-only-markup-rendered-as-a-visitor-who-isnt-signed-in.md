---
status: proposed
date: 2026-12-15
scope:
  - packages/runtime-common/publicly-readable-prerender.ts
  - packages/runtime-common/index-runner/prerender-html-visit.ts
  - packages/runtime-common/index-writer.ts
  - packages/runtime-common/index-query-engine.ts
  - packages/runtime-common/realm-index-query-engine.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/prerender-html-reconcile.ts
  - packages/runtime-common/tasks/prerender-html-reconcile.ts
  - packages/runtime-common/tasks/indexer.ts
  - packages/realm-server/handlers/serve-index.ts
  - packages/realm-server/lib/index-html-injection.ts
  - packages/realm-server/lib/retrieve-scoped-css.ts
  - packages/postgres/migrations/*publicly-readable-prerender*
---

# 063. Serve a host URL only markup rendered as a visitor who isn't signed in

A realm's cards are prerendered with the realm's own access, and before this
ADR that markup was served to everyone. A realm with a host URL now keeps a
second set beside it, each card rendered as a visitor who isn't signed in,
and serves only that set to such visitors. The code calls this set the
publicly readable prerender. This ADR records what the set
holds, when it is served, and how a change to what visitors may read takes it
out of service.

## 1. Decision

### 1.1. A second set, beside the first

A realm with a host URL MUST render each card it holds a second time with no
session, and store that rendering, in every stored format, on the card's
`prerendered_html` row beside the realm's own. The realm's own set MUST stay
as it is. A card a visitor may not read MUST get no second rendering. A card
whose own class, or a class it descends from, a visitor may not load MUST get
none either. A realm without a host URL SHOULD NOT render the second set.

### 1.2. Visitors are served only the second set

A page on a host URL, and a search or read by a caller who isn't signed in in
a realm with a host URL, MUST serve markup only from the second set. Where the
second set holds no current rendering of a card, the caller MUST be served no
markup for it, never the realm's own. A page on a host URL whose card's own
code a visitor may not load MUST answer as not found.

### 1.3. A change to what visitors may read retires the set at once

Each rendering in the second set MUST record the realm's publicly readable
prerender epoch (`realm_publicly_readable_prerender_epoch.epoch`) it was rendered under, and MUST be
served only while the realm's epoch equals it. The epoch MUST move when the
realm's public permission row changes, when the realm's `realm.json` or the
policy card it names is indexed with different content, wherever that card is
stored, and when a card a visitor could read under the epoch can no longer be
read. The reconcile sweep MUST render a realm's stale second set again.

### 1.4. The second rendering reads only what a visitor reads

The second rendering MUST be handed the card's stored document with each
relationship left out that the visitor's own card+json read leaves out (ADR
062 §1.8), so it links only the cards the app links once it loads the card as
the visitor. The realm-wide reads a rendering makes that name no one card, the
realm's `_info` and its `_host-routes`, MUST answer a caller who isn't signed
in wherever the realm's policy opens `read` or `query` to one, since a page on
a host URL already shows how the realm presents itself and carries its routes
as the site's addresses. `_host-routes` MUST NOT send such a caller its
validation warnings, and MUST answer a signed-in caller the realm ACL declines
as a realm with no routes.

## 2. Rationale

A page on a host URL is requested without a session: a visitor who connects
there (ADR 052) sends theirs only with the app's own requests. So every page
there is read as a visitor who isn't signed in. The realm's own markup shows what the realm's owner can
see, so a public page that links or searches private cards showed them to the
visitor, and the app then reloaded the card as the visitor and the content
vanished or turned into an error. Rendering as the visitor makes the stored
markup match what the app draws (ADR 062 §1.8).

What a visitor may read depends on the realm's permissions and policy and on
other cards, and a search's matches aren't recorded as a card's dependencies.
So invalidating one rendering at a time can't follow every change. One epoch
per realm takes every rendering out of service at the moment anything that
could matter changes, at the cost of pages rendering in the browser until the
sweep renders them again.

## 3. Considered options

- **A second set per realm with a host URL, retired by a realm-wide epoch
  (chosen).**
- **Serving the realm's own set and relying on the app to correct it.** The
  visitor receives private content in the page they were sent.
- **Invalidating each rendering by its dependencies.** A search's matches are
  not dependencies, so a card that turns private would stay visible in the
  markup of a page that searches for it.
- **Rendering the second set for every realm.** Doubles rendering in realms
  nobody visits without signing in.

## 4. Sources

1. Matic Jurglic, 2026-12-15: a second prerender as visitors, stored next to
   the existing markup; host URLs serve it; a policy change renders it again
   and stops the old renderings being served at once; only realms with a host
   URL, only readable cards, every stored format.
2. `packages/runtime-common/publicly-readable-prerender.ts`.

## 5. Remediation

Known gaps are listed in [remediation/063.md](remediation/063.md).
