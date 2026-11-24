# Remediation: declare a derived field as data in `computeVia`

Places where the code does not meet
[the draft ADR](../draft-declare-a-derived-field-as-data-in-computevia.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

The aliases kept for one release, each of which breaks §1.6 by reading a
spelling that says "lattice":

- `packages/runtime-common/lattice/capture.ts` (`legacyClassDeclarations`),
  read by `getFieldDefinitions` in `packages/runtime-common/definitions.ts`:
  a class's `static latticeRules`. It also breaks §1.3: an entry naming a
  field the class does not declare, or a field that is a link or a function
  computed, is dropped without a refusal.
- `packages/runtime-common/lattice/flag.ts` (`latticeEnabled`) and
  `packages/runtime-common/lattice/watches.ts` (`realmFillsValues`):
  `config.lattice`.
- `packages/runtime-common/lattice/read.ts` (`asksForFresh`): the request
  header `x-boxel-lattice-fresh`.

`packages/base/card-api.gts`:

- A field declared through the class-level static is an ordinary stored field
  to the tab: assignable and offered an editor. Breaks §1.5 for that
  spelling. The host leaves it out of a save only by the `derived` annotation
  its last read brought (`#leaveDerivedFieldsOut` in
  `packages/host/app/services/store.ts`), so a card not read from a realm
  with the switch on saves it.

`packages/runtime-common/lattice/field-state.ts`:

- The `derived` annotation is stamped on a single-card read only. A card that
  arrives in a search or collection document carries none, so §1.5's "how a
  derived field stands MUST reach a template" holds only after the card is
  read on its own.

`packages/runtime-common/lattice/write.ts`:

- `cardStatus`, and `cardFieldStatus` in
  `packages/runtime-common/lattice/status.ts`, served the per-card form of
  the status route, which is gone. Nothing calls them.
