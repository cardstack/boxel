---
status: proposed
date: 2026-12-29
scope:
  - packages/bxl/src/bxl/bridge/card-input-native.ts
  - packages/bxl/src/bxl/bridge/linked-cards.ts
  - packages/base/card-api.gts
  - packages/host/app/lib/gc-card-store.ts
  - packages/host/app/routes/render.ts
  - packages/host/app/services/realm.ts
  - packages/host/app/services/store.ts
  - packages/runtime-common/realm.ts
  - packages/runtime-common/realm-name.ts
  - packages/runtime-common/index-runner/linked-card-reader.ts
  - packages/runtime-common/node-indexer/computed-fields.ts
---

# 077. Read a realm's name in a formula only through `realmName`, which depends on `realm.json`

A computed field's value is stored in the index, so a formula may read only what
the index notices a change to. A realm's name lives in its `realm.json`, not in
the card. `realmName()` gives a formula that name and makes the card depend on
that file, so renaming the realm indexes the cards that read the name and no
others. The rest of what a realm says of itself stays out of a formula's reach.

## 1. Decision

### 1.1. The name, and only the name

A formula MUST read a realm's name only through the `realmName` builtin.
`cardMeta` MUST NOT give `realmInfo`. `realmName` MUST give the name of the
realm its input card is in, so that for a linked card it is that card's own
realm. For a value that isn't a card it MUST give `null`.

### 1.2. Reading it is a dependency

A computed field that reads a card's realm name, in BXL or in JavaScript, MUST
add that realm's `realm.json` to the index deps of the card it is on. A template
or a tool that reads realm info MUST NOT add it.

### 1.3. The file decides the name

Every reader MUST take the name from `realm.json` when it can read the file,
and not from the file's index row. A realm without the file is unnamed, whatever
the row says. A prerender tab MUST NOT compute from realm info it read in an
earlier render scope.

## 2. Rationale

A rename writes `realm.json`, and the pass that write starts indexes the cards
that depend on it. The row of `realm.json` is committed only when that pass
ends. A name taken from the row, or from info the tab read before the pass,
would give those cards the old name, and nothing would index them again.

The browser and Node indexers compute the same formulas, and their rows are
compared. Both therefore need one definition of the name, including what a realm
without one is called.

A template shows what it reads when it renders and stores nothing in the search
doc. A dependency there would index every card whose template shows a realm name,
on every change to the realm's settings.

## 3. Considered options

- **A builtin that depends on `realm.json` (chosen).** It uses the invalidation
  that links already use, and only the cards that read the name pay for it.
- **A relationship from the card to `realm.json`.** It gives the same
  dependency, but every card definition that wants the name would declare a link,
  each card file would carry it, and a formula could read any setting through it.
- **`realmInfo` in `cardMeta`.** It would let a formula store settings such as
  `visibility` or `lastPublishedAt` that change without a write to `realm.json`,
  so nothing would index the card again.
- **A dependency on `realm.json` for every card.** A change to a realm's icon
  would index the whole realm.

## 4. Consequences

Any change to `realm.json`, not only a rename, indexes the cards that read the
name. Renaming a realm doesn't index the cards in other realms that read its
name through a link, as with any change to a card in another realm. They get the
new name when they are next indexed.

## 5. Remediation

Known gaps are listed in [remediation/077.md](remediation/077.md).
