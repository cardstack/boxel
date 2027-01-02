---
status: proposed
date: 2026-12-28
scope:
  - packages/runtime-common/node-definitions/**
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/index-runner/index-backed-dependency-errors.ts
---

# 075. Trust a Node definition on its last match, and keep that trust through edits

The Node builder resolves a module's definitions from source, and the shadow
compares each with the one a prerender tab builds and records a verdict in
`shadow_definitions`. Readers may use Node's definition in place of the
browser's only where it is trusted. This ADR says when it is: a definition is
trusted on its last `match`, keeps that trust while the shadow checks an edit
unless the edit changes its adoption chain, and loses it when the check finds
a difference or when the builder, not the card, changed. Verdicts are recorded by what was checked, so they outlive a
cache clear, a restart and a deploy that leave definitions as they were.

## 1. Decision

### 1.1. One function decides

Code that chooses between a Node definition and the browser's MUST ask
`definitionTrust` (`node-definitions/definition-trust.ts`), and MUST NOT read
`shadow_definitions` to decide on its own. It MUST use Node's definition only
where the answer is trusted. Code that chooses between a module's two entries
MUST ask `moduleTrust` and `isPromoted`, in the same file (§1.7).

### 1.2. What is trusted

A definition MUST be trusted only when its last verdict is `match`, recorded
with the hashes of what it checked, and the Node builder's current definition
isn't `rejected`. A definition with no verdict, or one without hashes, MUST NOT
be trusted.

### 1.3. Verdicts record what was checked

A verdict MUST record three hashes: a source hash of the realm modules the Node
build read (the module and every module its definitions reach, by content
hash), a platform hash of the base realm modules it read, which change only
with a deploy, and a definition hash of everything parity compares in Node's
definition, its `types` included. The definition hash MUST also cover each
part of a definition and of its fields that parity compares, with the code a
difference in that part is recorded with (`DEFINITION_CODES`, `FIELD_CODES`
and `TYPES_CODE`), so that comparing one more part, or renaming one of those
codes, ends the trust of every `match` recorded before until it is checked
again. A change to how a part is compared,
such as comparing a list as a set, SHOULD change what the hash covers too.
Each definition in a Node entry MUST carry the same three hashes. A verdict
MUST NOT depend on a `modules` row still existing.

### 1.4. An edit keeps the trust until it is checked

When the sources changed since a `match`, the definition MUST stay trusted and
be due a check, as long as the `indexer_version` that built it is one known to
build the checked sources the same way. When a version is found to build them
the same way, the verdict MUST record it beside the version that was checked.
When only the platform hash changed, the definition MUST stay trusted and be
due a check, since the tab may now build it differently. The shadow SHOULD
check modules with definitions due a check before others. A check that finds a
difference MUST end the trust.

An edit that changes `types`, the adoption chain recorded beside a definition,
MUST end the trust until the shadow checks the new chain. Operation-permission
policies decide which rules apply from that chain, so a chain no tab has
confirmed MUST NOT decide access. The verdict MUST record the chain it checked,
and an edit that puts that chain back brings the trust back. The shadow SHOULD
check these modules before others too, since their cards wait for the check.

### 1.5. A builder change ends the trust until a check

When the sources are the same but the definition differs from the one checked,
the definition MUST NOT be trusted by that `indexer_version` until a new
verdict, and that MUST be recorded so that a later edit doesn't bring the
trust back. A version that has built only sources other than those checked
MUST NOT trust the definition either, since an edit could hide a builder
change. A builder change MUST bind only the version that made it, so a
rollback keeps the trust of the version that was checked.

### 1.6. The shadow builds in a tab only what it can learn from

The shadow MUST pass over a module whose verdicts all hold for its Node entry,
without a tab build. A `mismatch` on a Node entry that holds definitions MUST
hold only for a limited time: the shadow MUST check its module again when a job
reaches it after that. It MUST keep a module's verdicts while neither side can
build the module. Before a `match` counts for a module that reaches another
realm, a tab MUST build the module from the current modules of every realm.

### 1.7. A whole module follows its definitions

A module is promoted when it exports at least one definition and every one it
exports is trusted. An export that the last check found only in the tab's entry
counts as one that isn't trusted. A reader of a module's whole entry MUST get
the Node entry of a promoted module, and the tab's otherwise.

A reader that takes only what is cached, to forward a broken module's error,
MUST get one entry per module, and the other builder's when that is the only
one. A Node entry it gets for a module that isn't promoted MUST come without
its definitions. It MUST also look behind a Node entry, at the modules in its
`deps`: the Node builder reads no further than the module's own definitions
need, so a type it links to can be broken while the entry is good. A module
found that way may have no entry yet, or be another realm's, and a Node entry
with an error can predate the fix of a module in another realm. The Node entry
of such a module MUST be read, or built again once its error is past its
lifetime, in the realm that holds it, if the reader may read that realm. Its
error MUST NOT be forwarded when that realm has a tab entry of the module
without one, unless the error says that a module isn't there, and MUST NOT
quote a module of a realm the reader may not read. No error that only says a
module is past a limit of Node's parser may be forwarded. The time one card's
search waits for these entries MUST be bounded, and a module that can't be had
MUST NOT be tried again for each card.

## 2. Rationale

Promotion replaces the tab's definition with Node's wherever Node's has
matched. Waiting for the shadow's check after each edit would be safer, but
every edit would then index the definition's cards in the browser again, just
when its author is waiting for the result. Keeping the trust through an edit
makes edits fast; the cost is that a bug in the Node builder can reach readers
until the check, which the shadow runs soon after the edit's index pass.

A deploy is different. It can change the builder for every definition at once
without any author having touched one, so a definition the same sources now
build differently isn't trusted until it is checked.
A deploy that changes the base realm's modules makes every definition reaching
them due a check, since the tab may now build them differently, without taking
the trust away. A deploy that changes only host code a tab builds with changes
no hash, so the shadow compares such a definition again only after its sources
change, unless its verdict is a `mismatch`. That one is checked again after ten
minutes, since the tab's side may be what differed. A deploy replaces the
shadow's worker before the realm server that compiles modules for a tab, so a
check in between can find a difference that is gone minutes later. Some
mismatches never go away, such as a module a tab can't build, and jobs of every
realm can reach a shared one. Once a check records its verdict, jobs pass over
the module for ten minutes. Until then, every shadow worker whose job reaches
the module checks it too, so the number of shadow workers bounds the tab builds
that overlap, however many jobs are waiting.

The `modules` table is a cache: a realm server start, the post-deployment step
and a full reindex clear it. Verdicts tied to its rows would stop applying each
time, although no definition changed, and every deploy would send every
definition back to a prerender tab.

An edit that changes a definition's chain is the exception to keeping the
trust through an edit. A Node builder bug there could grant access a rule
wouldn't otherwise give, and a grant can't be taken back once made, while
waiting only sends that type's cards back to the browser's definition until
the check. Edits that change the chain are rare, so authors keep fast edits
nearly always.

A whole-module read has one answer for all of a module's exports, so one export
that isn't trusted keeps the module on the tab's entry. Mixing the two builders'
definitions in one entry would leave its `deps` and its error describing
neither. An edit that adds an export the Node builder doesn't take for a
definition goes unseen until the check, as a builder bug in any other edit does
(§1.4).

A Node entry's `deps` leave out the modules its definitions don't need, such as
those that only a template or a method uses, so the error of such a module no
longer reaches the index row of a card through a promoted module. The card's
index row doesn't depend on it. The same goes for a module that parses but
throws when it runs, wherever it is used: Node never runs one, so a definition
that reaches it stays trusted until the shadow checks the edit. The card's HTML
render loads the module in both cases, and records the error on its own row. A
realm whose workers are told to skip its HTML (`--skipPrerenderHtmlRealm`) may
have no such row, and then nothing reports it.

## 3. Considered options

- **Keep the trust through an edit, end it on a builder change (chosen).**
  Fast edits, and a deploy can't silently change many definitions.
- **Wait for the check after every edit.** Safest, but each edit re-indexes the
  definition's cards in the browser while its author waits.
- **Keep the trust through an edit that changes the chain.** Edits stay fast
  for every definition, but an unconfirmed chain decides access until the
  check.
- **Tie a verdict to the `modules` entry it checked.** Every cache clear and
  deploy would undo every verdict, though nothing changed.
- **Hash each definition's own sources rather than the module's.** The resolver
  reads a module's imports once for all its definitions, so it doesn't know
  which definition reached which module. The module's sources are a superset,
  so an edit to an import one definition doesn't use only makes that definition
  due a check sooner than it needs to be.

## 4. Remediation

Known gaps are listed in [remediation/075.md](remediation/075.md).
