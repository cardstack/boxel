---
status: proposed
date: 2026-12-30
scope:
  - packages/base/card-api.gts
  - packages/base/field-support.ts
  - packages/bxl/src/bxl/bridge/card-input-native.ts
  - packages/host/app/routes/render.ts
  - packages/host/app/services/realm.ts
  - packages/realm-server/realm-procedures/procedures/search-entries.ts
  - packages/runtime-common/card-operations/policy-reach.ts
  - packages/runtime-common/card-operations/read.ts
  - packages/runtime-common/definitions.ts
  - packages/runtime-common/definition-resolver/resolve.ts
  - packages/runtime-common/index-runner.ts
  - packages/runtime-common/module-ir/members.ts
  - packages/runtime-common/realm-index-query-engine.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/realm-name.ts
  - packages/runtime-common/realm-procedures/procedures/search.ts
  - packages/runtime-common/node-indexer/computed-fields.ts
  - packages/runtime-common/node-indexer/stored-fields.ts
---

# 077. Read a realm's settings in a formula only through an `ownRealm` link

A computed field's value is stored in the index, so a formula may read only what
the index notices a change to. A realm's settings live in its `realm.json`, not
in the card. A card that reads them declares a link to that file,
`linksTo(RealmConfig, { ownRealm: true })`, whose target is always the
`realm.json` of the card's own realm. The link gives the card its dependency, as
any link does, so a change to the settings indexes the cards that read them and
no others.

## 1. Decision

### 1.1. Settings are read through the link

A formula MUST read its realm's settings only through a `linksTo` field with
`ownRealm: true`. No BXL builtin may give a realm's settings, and `cardMeta`
MUST NOT give `realmInfo`. Reading a setting through the link of a linked card
MUST give the setting of that card's own realm.

### 1.2. Reading it is a dependency

A card with an `ownRealm` link that is read while it is indexed MUST have its
realm's `realm.json` in its index deps. A JavaScript computed field that reads
`[realmInfo]` MUST add it too. A template or a tool that reads `[realmInfo]`
MUST NOT.

### 1.3. The file decides the settings

A pass that a write to `realm.json` starts MUST compute from the new file, and
not from its index row. `[realmInfo]` MUST take the realm's name from the file
when it can be read. A JavaScript computed field of a linked card MUST get the
name from it whether or not the pass indexes that card too. A prerender tab MUST
NOT compute from realm info read before the render scope it renders in, whether
the tab read it or the index pass handed it over with the visit.

### 1.4. The realm decides the target

An `ownRealm` link is computed. A card's file MUST NOT hold it, nothing may
assign it, and a document's entry for it MUST be ignored unless it names the
realm's `realm.json`. It MUST NOT be combined with `computeVia` or `query`.

### 1.5. A response stops at the config

A card's response MUST include the `realm.json` an `ownRealm` link leads to, and
MUST NOT follow the config's own links on that link's account. An ordinary link
to `realm.json` is followed like any other.

### 1.6. The link grants no access to the config

A caller a realm admits only through its policy, signed in or not, MUST NOT be
sent `realm.json` on account of an `ownRealm` link. The link MUST be left out of
every card they are sent, whether by a read, a search or a write's answer, and
for a linked card as for the card itself, so the field reads as empty. A link to
`realm.json` whose field can't be looked up MUST be left out too, since it may
be an `ownRealm` link. This narrows, for this link only, the link closure that
ADR 024 §1.5 serves with a granted card.

## 2. Rationale

A rename writes `realm.json`, and the pass that write starts indexes the cards
that depend on it. The row of `realm.json` is committed only when that pass
ends. A setting taken from the row would give those cards the old value, and
nothing would index them again. Both indexers build a linked card from its file
during a pass, so a link has the new value without a rule of its own.

Every field of `RealmConfig` is in `realm.json`, so a dependency on the file
covers all of them. That isn't so of `realmInfo`, which carries `visibility` and
`lastPublishedAt` from elsewhere.

A config links to the realm's home page, theme and policy. Index cards read the
realm's name, and following those links would add them to every index card's
response.

`realm.json` holds the realm's operation settings and names its policy, and no
grant admits a read of it (ADR 024 §1.5). An author who shares an index card
through a policy sees no link to it in the card's file, so sending it along
would hand it over unnoticed.

## 3. Considered options

- **A link whose target the realm decides (chosen).** It uses the dependency
  tracking, broken-link reporting and loading that links already have, in both
  indexers, and reads any setting.
- **A `realmName` builtin that depends on `realm.json`.** It needs no field on
  the card and works on any linked card, but it gives one setting, and each
  indexer needs code of its own to read the realm and record the dependency.
- **A stored link to `./realm`.** It gives the same dependency, but every card
  file would have to carry it, and one could name another target.
- **`realmInfo` in `cardMeta`.** It would let a formula store settings that
  change without a write to `realm.json`, so nothing would index the card again.
- **A cut-down config for a caller who may not read it.** It would keep the
  realm's name for them, but one link would lead to different contents depending
  on who asks, and every route would have to cut the file down.
- **The link on `CardDef`.** A change to a realm's icon would index the whole
  realm.

## 4. Consequences

A linked card's type has to declare the link before a formula can read that
card's realm. Each formula says what to show for a realm with no name.

Any change to `realm.json` indexes every card that reads a setting, whichever
one changed. Such a change doesn't index the cards in other realms that read it
through a linked card, as with any change to a card in another realm. They get
the new value when they are next indexed.

A formula computed in the browser of a caller only the policy admits finds no
settings, so an index card shows them the name of its type. The value stored in the
index, which the realm computed, still has the realm's name. A template can show
them the name from `[realmInfo]`.

## 5. Remediation

Known gaps are listed in [remediation/077.md](remediation/077.md).
