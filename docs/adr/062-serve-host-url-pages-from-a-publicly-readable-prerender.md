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
  - packages/runtime-common/realm-procedures/procedures/entry-html.ts
  - packages/runtime-common/prerender-html-reconcile.ts
  - packages/runtime-common/tasks/prerender-html-reconcile.ts
  - packages/runtime-common/tasks/indexer.ts
  - packages/realm-server/handlers/serve-index.ts
  - packages/realm-server/lib/index-html-injection.ts
  - packages/realm-server/lib/retrieve-scoped-css.ts
  - packages/realm-server/realm-procedures/procedures/search-entries.ts
  - packages/postgres/migrations/*publicly-readable-prerender*
---

# 062. Serve host URL pages from a publicly readable prerender

A realm's cards are prerendered with the realm's own access. A realm with a
host URL also keeps a publicly readable prerender: each card rendered with no
session. Host URL pages, and every read by a caller who isn't signed in, serve
only the publicly readable prerender, and a change to what such a caller may
read takes it out of service at once.

## 1. Decision

### 1.1. A second set, beside the first

A realm with a host URL MUST render each card a second time with no session,
in every stored format, and store it on the card's `prerendered_html` row
beside the realm's own rendering, which stays as it is. A card a caller who
isn't signed in may not read, or whose own class or a class it descends from
they may not load, MUST get no publicly readable prerender. A file has none
either, since its rendering can draw the cards it links to, so a caller who
isn't signed in gets no markup for a file (§1.2). A realm without a host URL
SHOULD NOT render one.

### 1.2. Callers who aren't signed in get only the publicly readable prerender

A host URL page, and a search or read by a caller who isn't signed in in a
realm with a host URL, MUST serve markup only from the publicly readable
prerender. Where it holds no current rendering of a card, the caller MUST get
no markup for that card, never the realm's own. A search by such a caller in a
realm with no host URL that admits them only through its policy MUST serve no
markup, so its rows are drawn from their data. A host URL page whose card's
own code such a caller may not load MUST answer as not found.

### 1.3. A change to what may be read retires the whole set

Each publicly readable prerender MUST record the realm's epoch
(`realm_publicly_readable_prerender_epoch.epoch`) and MUST be served only
while the realm's epoch still equals it. The epoch MUST move when the realm's
public permission changes, when its `realm.json` or the policy card it names
is indexed with different content, wherever that card is stored, when a card
that could be read without signing in no longer can, and when the realm gets a
host URL while it has no other, since nothing moves it while the realm has
none. A host URL added beside another SHOULD NOT move it. The reconcile sweep
MUST render a stale set again. A move for an indexed `realm.json` or policy
card MUST NOT be lost when the step after the pass's commit fails or never
runs: the sweep MUST also compare each hosted realm's indexed `realm.json` and
policy card with what was last recorded, and move the epoch where they differ.

### 1.4. The rendering reads what a caller who isn't signed in reads

The publicly readable prerender MUST render from the same card document such
a caller's card+json read returns (§1.5). A card whose type's `read` projects
that document MUST get no publicly readable prerender. The realm's `_info` and
`_host-routes` MUST answer a caller who isn't signed in wherever the realm's
policy opens `read` or `query` to one. `_host-routes` MUST NOT send that
caller its validation warnings.

### 1.5. A caller who isn't signed in gets only the linked cards they may read

An answer to a caller who isn't signed in MUST NOT include a linked card of
the realm that the caller may not `read`, or whose class, or a class it
descends from, they may not load. A relationship to such a card MUST be left
out, so the field reads as empty rather than as an error. This holds for card
reads and for search rows. A query field in a card read MUST be answered with
the rows and the count the caller's own search of the realm finds, so it never
reports how many cards match that the caller may not find. A linked card in
another realm SHOULD be read from that realm as the caller, and a relationship
to one that realm withholds from them MUST be left out the same way. A signed-in caller keeps the full link closure ADR
024 §1.5 describes; this section narrows that description only for callers
who aren't signed in and breaks none of ADR 024's requirements.

## 2. Rationale

Nobody sends a session with a host URL page request (a session from ADR 052
travels only with the app's own requests), so every host URL page is read
without one. The realm's own rendering shows what the owner can see, so a
public page that linked or searched private cards showed them, and then the
app reloaded the card without a session and that content vanished or became an
error. Rendering from what a caller who isn't signed in can read, and sending
them only the linked cards they may read, makes the stored markup match what
the app draws.

A search's matches aren't recorded as dependencies, so retiring renderings one
at a time can't follow every change. One epoch per realm retires them all at
once, at the cost of pages rendering in the browser until the sweep catches up.

## 3. Considered options

- **A publicly readable prerender per realm with a host URL, retired by a
  realm-wide epoch (chosen).**
- **Serve the realm's own rendering and let the app correct it.** The page
  sent to the browser already holds the private content.
- **Retire each rendering by its dependencies.** A card that turns private
  stays visible on a page that finds it by search.
- **Render a publicly readable prerender for every realm.** Doubles rendering
  in realms nobody reads without signing in.

## 4. Sources

1. Matic Jurglic, 2026-12-15: a second prerender with no session, stored next
   to the existing markup; host URLs serve it; a policy change renders it
   again and stops the old one being served at once; only realms with a host
   URL, only readable cards, every stored format; a response to a caller who
   isn't signed in drops the linked cards they can't read.
2. `packages/runtime-common/publicly-readable-prerender.ts`.
3. Review of cardstack/boxel#8239
   (https://github.com/cardstack/boxel/pull/8239#discussion_r5001913387): a
   hosted card whose search reaches a realm with no host URL drew that realm's
   rows as its owner rendered them. Serving such a caller no markup from a
   realm with no host URL that not everyone may read, as a named query's
   `html` declaration serves rows data-only, keeps the realm free of a second
   rendering (§1.1, §3).

## 5. Remediation

Known gaps are listed in [remediation/062.md](remediation/062.md).
