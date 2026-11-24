# Remediation: declare a derived field as data in `computeVia`

Places where the code does not meet
[the draft ADR](../draft-declare-a-derived-field-as-data-in-computevia.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

The aliases kept for one release, each of which breaks §1.6 by reading a
spelling that says "lattice":

- `packages/runtime-common/lattice/capture.ts` (`legacyClassDeclarations`),
  read by `getFieldDefinitions` in `packages/runtime-common/definitions.ts`:
  a class's `static latticeRules`. An entry naming a field the class does not
  declare, a link or a computed is recorded on the definition
  (`derivedRefused`) and reported as `derived-field-refused`.
- `packages/runtime-common/lattice/flag.ts` (`latticeEnabled`) and
  `packages/runtime-common/lattice/watches.ts` (`realmFillsValues`):
  `config.lattice`.
- `packages/runtime-common/lattice/read.ts` (`asksForFresh`): the request
  header `x-boxel-lattice-fresh`.

`packages/runtime-common/definitions.ts`:

- A computed declared with `expression()` now records its program in
  `FieldDefinition.computeVia`, as `{ expression, compiled }`. Breaks §1.2
  ("a field that is not derived MUST NOT gain a member") and adds a form to
  the public surface §1.6 lists. The Decision needs to say so, or the program
  needs another member.
- `Definition.derivedRefused` is a member the public surface of §1.6 does
  not list. It goes with the aliases.

`packages/host/app/services/store.ts`:

- `writeDerivedField` sends a derived field's value on purpose, for the
  override rule of the other draft ADR. §1.5 says a save leaves the field
  out. An ordinary save still does; this call is the exception the Decision
  does not name.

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

`packages/runtime-common/lattice/match.ts`:

- Nothing checks that the transform of a field keyed by a value inside a
  list's items reads only the items that carry the owner's value
  (`changedKeys`). One that reads the list's other items keeps its old value
  when only those change, until something else makes the field due. Breaks
  §1.1.
