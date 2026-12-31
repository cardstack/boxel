---
status: proposed
date: 2026-12-29
scope:
  - packages/runtime-common/node-definitions/**
  - packages/runtime-common/definition-resolver/formulas.ts
  - packages/runtime-common/definition-resolver/types.ts
  - packages/runtime-common/node-indexer/search-doc.ts
  - packages/runtime-common/node-indexer/computed-fields.ts
  - packages/runtime-common/node-indexer/index-visit.ts
  - packages/runtime-common/node-indexer/stored-fields.ts
  - packages/runtime-common/node-indexer/base-computeds.ts
  - packages/runtime-common/index-runner.ts
  - packages/runtime-common/index-runner/**
  - packages/runtime-common/tasks/shadow-index.ts
---

# 076. Route a definition to Node only when everything its cards reach is trusted

A definition's route says whether Node or the browser indexes its cards. It is
`node` when the definition is trusted (ADR 075) and so is every definition its
cards reach: ancestors, field types, and the types of linked cards that a
formula or a searchable route reads. It is worked out when an index pass asks
for it, and is never stored. A card that holds a value or a linked card of a
subtype that isn't trusted goes to the browser by itself, and leaves its
definition's route as it is.

## 1. Decision

### 1.1. One function decides

Code that chooses an indexer for a definition's cards MUST ask
`DefinitionRoutes` (`node-definitions/definition-route.ts`). A further
condition on a single definition MUST be added there, so that every definition
that reaches it is held back by it too.

### 1.2. What counts as reached

A route MUST count the definition's ancestors, the types of its fields and of
their fields, the types its formulas make their values, and the type of each
linked card that a formula or a searchable route reads, with what that read
reaches in turn. A read past a computed field MUST count what the field's
formula returned, whatever type the field declares.

A route counts the types a definition declares. It MUST NOT count the subtypes
that cards hold in their place, which §1.8 checks for each card.

A route MUST NOT count a link that nothing reads, unless its type doesn't say
whether it is a card's or a file's, or the value of a computed field the
indexer doesn't run. Where a formula's analysis can't tell how much of a value
is read, the route MUST count all of it.

### 1.3. Trust, not routes, is asked of what is reached

A definition reached MUST be asked only whether it is trusted. Its own route
MUST NOT be asked for.

### 1.4. A route is computed, not stored

A route MUST NOT be stored in a definition's `modules` entry or beside its
verdict. An index pass SHOULD use one `DefinitionRoutes` for all its cards. A
cache that outlives a pass MUST NOT return a route once the definition or the
trust of anything it counts has changed.

### 1.5. A browser route names its cause

A `browser` route MUST name the definition that holds it back, the path to it
and the cause. When the sources of that definition changed while it was
trusted, the route MUST say when they first did. That time is about that
definition alone.

### 1.6. The walk follows what the indexer reads

A change to what the Node indexer reads of a card or of a linked card MUST
make the same change to the walk. An implementation of a base realm computed
field MUST list the paths it reads in `base-computeds.ts`.

### 1.7. What acting on a route requires

Code MUST NOT choose an indexer by a route while the walk leaves out anything
§1.2 counts.

Once code does, and for as long as the browser indexes any cards, some of the
cards indexed in Node MUST still have their rows compared with the browser's. A
row that differs while its definition routes to Node MUST be treated as a
possible fault in the walk, as well as in the indexer, and its definition MUST
be able to go back to the browser.

### 1.8. A card's subtypes are checked for that card

Before code uses the result of a card's Node visit, it MUST ask
`DefinitionRoutes.blockerOfCard` about the definitions the visit names. When it
names a blocker, or the visit is `rejected`, the card MUST be indexed in the
browser instead.

Those definitions MUST include the type of every compound value and linked card
the visit read, whichever type its field declares. A type its module doesn't
export MUST be given as the definition that names it and those it extends. The
definitions MUST NOT depend on what the visits before it read. The type of a
primitive value MAY be left out when the visit didn't read its definition.

The visit writes the row of the card's file too, so the file's type MUST be
among them. A pass MUST ask for that type's route before it visits cards in
Node, since a file type that isn't ready holds back every card.

## 2. Rationale

A row is right only if every definition used to compute it is. A formula that
reads `customer.total` runs the customer's formula from Node's definition of
`Customer`, so a wrong one there makes a wrong row here. A link that nothing
reads puts only an id in the row, whatever its type.

Cards that link to each other are common. Asking a reached definition for its
route would ask back, and the answer would depend on where the walk began.
Trust is a property of one definition, so a walk that visits each once settles
any loop. It also keeps a definition on Node when a card it links to is indexed
in the browser for a reason of its own, which changes nothing it reads.

A verdict comes after the entry it is about, and one verdict can change the
route of every definition that reaches it, across realms. A stored route would
need all of those found and rewritten with each verdict. The price is that a
pass over one card pays for that card's whole walk, which a cache in memory can
save under §1.4.

Any card can hold a subtype its definition doesn't name, and a definition can
be shared by every realm. A `Spec` holds an example of a field type from its
own realm. Were those types counted by the route of `Spec`, one saved card with
an example that Node rejects would send the `Spec` cards of every realm to the
browser. Checking each card sends only that one there.

All that a row takes from a primitive type, such as its serializer, is in the
definition that has the field, and the verdict on that one covers it.

The check searches no cards, because a visit already names what it used. A pass
reads the verdicts of a module once, however many of its cards use it. The check
comes after the visit, so a card that falls back has paid for a Node visit too,
which is small beside the browser's.

A wrong definition shows up in its verdict, and the routes that count it change
with it. An edge the walk misses does not: every verdict still says `match`,
and the route stays `node`. Only comparing rows finds it, which is why that
can't stop when a definition moves to Node.

## 3. Considered options

- **Trust of everything reached, worked out for each pass (chosen).** Always
  agrees with the verdicts, and the work is shared by the pass's cards.
- **Require every definition reached to route to Node.** Needs a rule for
  loops, and sends cards to the browser over definitions they never use.
- **Store the route with the definition.** Cheap to read, but stale with each
  verdict on anything reached.
- **Count the subtypes a definition's cards hold in its route.** One card holds
  back all the others. Finding them in `boxel_index` means reading every card
  of the definition, which a pass over one saved card would pay for, and a card
  saved a moment ago would need its own check anyway.
- **Count every link.** Simpler, but most cards link to something, so one
  rejected type would hold back most of a realm.

## 4. Remediation

Known gaps are listed in [remediation/076.md](remediation/076.md).
