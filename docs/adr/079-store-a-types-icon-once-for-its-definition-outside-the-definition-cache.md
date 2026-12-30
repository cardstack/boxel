---
status: proposed
date: 2026-12-30
scope:
  - packages/runtime-common/definition-icons.ts
  - packages/runtime-common/index-query-engine.ts
  - packages/runtime-common/realm-index-query-engine.ts
  - packages/runtime-common/index-writer.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/search-entry.ts
  - packages/host/app/resources/search-entries.ts
  - packages/realm-server/handlers/handle-search.ts
  - packages/realm-server/handlers/realm-destruction-utils.ts
---

# 079. Store a type's icon once for its definition, outside the definition cache

An icon belongs to a type, not to each of its cards. Stored on every card's
index row, it can change only by indexing every card of the type again. The
`definition_icons` table holds one rendered icon per definition, apart from the
`modules` cache, and readers look there before they look at a row. This ADR
says who may be shown a stored icon, how cached responses notice a new one, and
when one is deleted.

## 1. Decision

### 1.1. One icon per definition

A type's rendered icon MUST be stored once, in `definition_icons`, under the
type key that `boxel_index.types` holds, with the hash of the source it was
rendered from. That hash MUST cover the definition's module and each module it
inherits the icon through. Code that clears the definition cache (`modules`)
MUST NOT clear it.

### 1.2. The stored icon comes first

A reader of a type's icon MUST show the stored icon when there is one it may
show (§1.3), and otherwise the `icon_html` of the type's rows. This holds even
when the stored icon is older than the type's source. Where results from
several realms are merged, the stored icon MUST win over a row's.

### 1.3. Who may be shown one

A read of a realm MUST show a stored icon only when the definition's module is
in that realm or in a realm everyone may read. An archived realm is readable by
no one. Every reader MUST take stored icons through `definition-icons.ts`,
which applies this rule. A write MUST set `realm_url` to the realm that serves
the module, and never to the realm whose cards led to it.

### 1.4. Cached responses notice a new icon

A validator or cache key MUST change when a stored icon that its response
carries, as an `icon` resource or in a type list, changes. This does not cover
an icon inside a card's prerendered HTML.

The search caches' keys are made from `rendered_at`. A write that changes the
markup MUST set it to the current time. A write that stores the same markup for
newer source MUST keep it, so that an edit which leaves the icon alone does not
empty those caches.

### 1.5. An icon goes with its module

The commit that deletes a module MUST delete the icons stored for its
definitions, and deleting a realm MUST delete those of all its modules. A
module that fails to index keeps its icons.

A write MUST store an icon only while its module is live in the index and still
has the source the icon was rendered from. The check and the write MUST be
atomic with respect to the commit that changes or deletes the module.

## 2. Rationale

Some icons can't be read from a module's source and have to be rendered in a
prerender tab, in a job that ends after the type's cards are indexed. Its
result needs a home that readers see at once.

A server start, a deploy and a full reindex each clear `modules`. An icon kept
there would be rendered again after every one of them, though its source hadn't
changed.

A row's icon is protected by the row: whoever may read the card may see it. A
stored icon has no such row. It is the current icon of a definition that may sit
in a realm the reader can't open, so the realm of the definition decides.

A stored icon can be older than its source while a new one is rendered, or when
that render fails. The row is not a safer choice then: a row that Node wrote
for an icon it can't read holds a fallback, the nearest ancestor's icon. So the
last real icon stays until the writer replaces it, and the hash tells the
writer that it has to. A child's own module does not change when its parent's
icon does, so the hash covers the parent too.

A render can finish after its module was edited or deleted. Written then, the
icon would replace a newer one, or stay after the only delete meant for it.

Storing an icon commits no index pass, so no generation moves. The validators
and cache keys built from generations alone would keep serving the old icon.

## 3. Considered options

- **A table of its own (chosen).** It outlives the definition cache, and a new
  icon is one row to write.
- **A column on `modules`.** The definition is there already, but every cache
  clear would throw the icon away. That table also holds an entry per builder
  and per reader's scope, so an icon would be stored several times.
- **Updating `icon_html` on every row of the type.** Readers would stay as they
  are, but one icon would write thousands of rows, across every realm with
  cards of the type.
- **Moving a generation when an icon is stored.** The existing validators would
  notice, but a generation is the number of an index commit, and a definition's
  icon can show in realms that had none.
- **Showing whichever of the two icons is newer.** An edit would show at once,
  but on a row that Node wrote it could swap the real icon for a fallback.
- **Asking whether each reader may read the definition's realm.** It would show
  a stored icon to more readers, but two readers of one realm could get
  different responses, and the caches that share a response between readers
  would have to keep one for each.

## 4. Consequences

A card whose type is defined in another realm that isn't public keeps showing
its row's icon. Such a type gets a new icon when its cards are next indexed, as
before. Before readers stop falling back to `icon_html`, §1.3 has to give those
cards an icon some other way.

A merged search can show such a type's stored icon on a card from another
realm. When that card is next refreshed on its own, it goes back to its row's
icon.

A card whose own HTML lists search results keeps the icons they had when it was
rendered, until it is rendered again.

A search that shows icons makes two more reads: the icons of the types on its
page, and a fingerprint of the stored icons for its cache key. The fingerprint
grows with the number of icons in realms everyone may read, and a changed icon
in any of them changes the key of every such search.

## 5. Remediation

Known gaps are listed in [remediation/079.md](remediation/079.md).
