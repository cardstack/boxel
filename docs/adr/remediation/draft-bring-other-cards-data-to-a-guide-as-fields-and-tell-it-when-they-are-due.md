# Remediation: bring other cards' data to a Guide as fields, and tell it when they are due

Places where the code does not meet
[the draft ADR](../draft-bring-other-cards-data-to-a-guide-as-fields-and-tell-it-when-they-are-due.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

`packages/runtime-common/lattice/rules.ts`:

- A derived field whose query or filter reads a same-card computed field is
  refused (`reads-js-computed`), because no same-card expression is computed
  at the write. Breaks §1.7.

`packages/runtime-common/lattice/write.ts`:

- A write to a derived field is dropped, not compared with the computed
  value, and there is no override flag. Breaks §1.6.
- Auto-fill expressions are not evaluated. Breaks §1.7.

`packages/runtime-common/lattice/field-state.ts`:

- A field never computed has no state of its own; it reads as not pending.
  Breaks §1.4 (`#N/A`).

`packages/host/app/services/store.ts`:

- Nothing gives a derived field's state to an expression evaluator as
  `.@derived`. Breaks §1.3. No Guide resolver exists in the host yet; the
  state is readable only through `annotations()`.

`packages/runtime-common/annotations.ts`:

- Nothing produces a pill, a `#CALC!` entry or a `pending` constraint from a
  derived field's state. Breaks §1.4.
