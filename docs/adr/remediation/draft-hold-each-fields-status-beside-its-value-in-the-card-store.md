# Remediation: hold each field's status beside its value in the card store

Places where the code does not meet
[the draft ADR](../draft-hold-each-fields-status-beside-its-value-in-the-card-store.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

- `packages/runtime-common/field-status.ts` does not exist. §1.2, §1.3 and
  §1.4 have nothing behind them yet.

`packages/base/card-api.gts`:

- `latticeState` and the `[latticeState]` accessor on `CardDef` break §1.2: a
  subsystem's own symbol for per-field state.
- `fieldStatus` and `cardStatus` are not exported. Breaks §1.4.

`packages/runtime-common/resource-types.ts`:

- `CardResourceMeta.lattice` breaks §1.5: the server's per-field state
  travels under a member of its own, not `meta.fieldStatus`.

`packages/runtime-common/lattice/field-state.ts`:

- The card read writes `meta.lattice`. Breaks §1.5. Search and collection
  documents carry no per-field state at all.

`packages/host/app/services/store.ts`:

- `AutoSaveState` is kept per card, with no record of which field is unsaved
  or failed. Breaks §1.2 for the `save` channel.
- `handleInvalidations` and `reloadTask` reload an instance on another
  writer's event without looking for an unsaved edit. Breaks §1.9.
- A save leaves out server-filled fields by reading `meta.lattice`, and has no
  way to keep one the user edited. Breaks §1.7.
- Nothing sets or rolls back a predicted value. Breaks §1.8.
- Nothing forces `settled` in a render whose output is stored. Breaks §1.6:
  today that holds only because such a render happens to load no status.
