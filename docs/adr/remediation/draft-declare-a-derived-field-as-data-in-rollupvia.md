# Remediation: declare a derived field as data in `rollupVia`

Places where the code does not meet
[the draft ADR](../draft-declare-a-derived-field-as-data-in-rollupvia.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

The aliases kept for one release, each of which breaks §1.7 by reading a
spelling that says "lattice":

- `packages/runtime-common/invalidation/capture.ts` (`legacyClassDeclarations`),
  read by `getFieldDefinitions` in `packages/runtime-common/definitions.ts`:
  a class's `static latticeRules`. An entry naming a field the class does not
  declare, a link or a computed is recorded on the definition
  (`derivedRefused`) and reported as `derived-field-refused`. An entry's
  transform is held to §1.1 as a `rollupVia`'s is, so an entry with a plain
  string transform is refused as `transform-not-bxl-tagged`.
- `packages/runtime-common/invalidation/flag.ts` (`derivedFieldsEnabled`) and
  `packages/runtime-common/invalidation/watches.ts` (`realmFillsValues`):
  `config.lattice`.
- `packages/runtime-common/invalidation/read.ts` (`asksForFresh`): the request
  header `x-boxel-lattice-fresh`.

`packages/runtime-common/definitions.ts`:

- `Definition.derivedRefused` is a member the public surface of §1.7 does
  not list. It carries the aliases' refusals and the `use-rollupVia` refusal
  of a `computeVia` in the shape of a `rollupVia`.

`packages/host/app/services/store.ts`:

- `writeDerivedField` sends a derived field's value on purpose, for the
  override rule of the other draft ADR. §1.6 says a save leaves the field
  out. An ordinary save still does; this call is the exception the Decision
  does not name.

`packages/base/card-api.gts`:

- A field declared through the class-level static is an ordinary stored field
  to the tab: assignable and offered an editor. Breaks §1.6 for that
  spelling. The host leaves it out of a save only by the `derived` annotation
  its last read brought (`#leaveDerivedFieldsOut` in
  `packages/host/app/services/store.ts`), so a card not read from a realm
  with the switch on saves it.

`packages/runtime-common/derived-fields/field-state.ts`:

- The `derived` annotation is stamped on a single-card read only. A card that
  arrives in a search or collection document carries none, so §1.6's "how a
  derived field stands MUST reach a template" holds only after the card is
  read on its own.

`packages/runtime-common/invalidation/write.ts`:

- `cardStatus`, and `cardFieldStatus` in
  `packages/runtime-common/invalidation/status.ts`, served the per-card form of
  the status route, which is gone. Nothing calls them.

`packages/runtime-common/invalidation/match.ts`:

- Nothing checks that the transform of a field keyed by a value inside a
  list's items reads only the items that carry the owner's value
  (`changedKeys`). One that reads the list's other items keeps its old value
  when only those change, until something else makes the field due. Breaks
  §1.1.

`packages/runtime-common/derived-fields/refresh.ts` (`#reconcile`):

- A pass after a module write makes a rule's fields due only through the
  cards whose files were written since the rule last ran, told by the index
  row's file time, which is in whole seconds. A file written in the second
  before a refresh counts as written after it, so its owners and the rules
  querying its type are refreshed once more than they need to be. A rule
  that queries a type with such a file is marked whole (`markBehind`), not
  only for the cards that moved.
- A rule's fingerprint covers the definitions of the fields it reads by
  their top-level name only. A change inside a compound field type a rule
  reads (a field added to the compound) does not change it, so the rule's
  values are not made due by that change.
- The daily sweep makes a field due when the day it was computed for has
  passed. A clock set back leaves values computed for a later day standing
  until that day passes.

`packages/runtime-common/invalidation/follow-up.ts`, `onFollowUp` in
`packages/runtime-common/realm-index-updater.ts`, and `commitAttempt` in
`packages/runtime-common/index-writer.ts`:

- A pass whose validation rounds run out keeps the live row of a card a peer
  committed since the pass read it, in a realm with derived fields. When the
  peer commits list no URLs (a full-realm pass), it cannot tell which, and
  promotes its rows as before; and when the peer was another pass that read
  the card before this one did, the row kept is the older of the two. Either
  way the fields that read the row are made due when the commit's landing
  is told, a moment after it lands, and again when the follow-up job that
  puts the row right lands, so they end right; but until the first they are
  not due though the row moved, and between the two they hold a value
  computed from the older row. The staged row records
  no content hash to tell which is newer: its `source_content_hash` is what
  the render reported, and a render in a realm with derived fields is handed
  a document with the kept values in it.
- Only the process that waited for the stale pass waits for its follow-up. If
  that process stops first, the follow-up's rows are taken up at the realm's
  next start, which reconciles every rule, and not before. A queue without
  `waitFor` (anything but Postgres) waits for none.

`packages/runtime-common/invalidation/type-sizes.ts`, used by `#rules` in
`packages/runtime-common/derived-fields/refresh.ts`:

- The size of a queried type is counted when the refresher reconciles, and
  moved between counts by the creates and deletes it is handed. A card created
  by a write that commits just before a count and is handed to the refresher
  after it is counted twice until the next count, so near 2,000 rows a field
  can be held, or run at once, a few cards early. Each process counts for
  itself, so two processes can disagree about a type at the threshold for as
  long.
- The threshold is one number, from a measurement of cards of up to 1.5 KB
  (`lattice-s0-bench-test.ts`, module "keyless"). A realm whose cards are much
  wider reaches 25 ms per refresh with fewer rows; nothing measures that.
- A type not counted yet is taken as large, so a rule is held until the
  refresher's first look at the realm.

`packages/runtime-common/derived-fields/refresh.ts` (`#owe`):

- A change whose mark fails is kept in memory and matched again by the next
  step, or by a retry that waits up to 30 seconds between tries and never
  stops while the failure lasts. A process that stops while holding one leaves
  it to the realm's next start.

What §1.4 asks of the field's type, none of which is built:

- `packages/runtime-common/invalidation/rules.ts` and `kernel.ts`: a `rollupVia`
  on a `linksTo` or `linksToMany` is not taken. `card-api.gts` gives the link
  functions no `rollupVia` option, and nothing supplies the field's type to a
  query or refuses one that leaves it.
- `packages/runtime-common/invalidation/kernel.ts`: nothing checks that a
  transform's output fits the field's type, at lowering or at a refresh. A
  transform that gives a string to a number field writes the string.
- The `query` option of `linksTo` and `linksToMany` is not lowered as a
  `rollupVia`. It resolves as on main, at a visit, in every realm, and no
  refusal is listed for one the rules could not take.
