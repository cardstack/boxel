---
status: proposed
date: 2026-11-24
scope:
  - packages/base/card-api.gts
  - packages/base/field-component.gts
  - packages/runtime-common/field-status.ts
  - packages/runtime-common/resource-types.ts
  - packages/runtime-common/lattice/**
  - packages/host/app/services/store.ts
---

# Hold each field's status beside its value in the card store

A field of a live card has a value, and it can also have a status: the value
is not saved yet, the server is recomputing it, the tab predicted it, a save
was refused, a newer value arrived while the user was typing. Today each of
these is told to a template in its own way, or not at all. This ADR gives every
field one status record, kept in the card store beside the value and never
inside it. A template can read the record, or ignore it and still render a
usable value.

## 1. Decision

### 1.1. The value stays a value

Reading a field MUST return a value of the field's own type whatever its
status: the last value known, or a predicted one. A status MUST NOT replace,
wrap or change the type of a value. A template that reads no status MUST
render correctly.

### 1.2. One record per field, made of channels

The store MUST keep at most one status record for each top-level field of each
live instance. A status about part of a field (one item of a list, one
sub-field of a compound) belongs to the top-level field's record.

A record is made of channels. Each channel has one writer and a typed payload.
The set of channels is closed and MUST be declared in
`runtime-common/field-status.ts`:

| Channel      | Written by                                          | Says                                                                               |
| ------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `save`       | the store                                           | the field differs from the last saved document, is being saved, or its save failed |
| `derived`    | the realm server, through the document              | the server fills this field: whether it is due, its lag, its last error            |
| `prediction` | the store, on behalf of a client engine             | the value shown was computed in the tab, and from which generation                 |
| `incoming`   | the store                                           | a newer server value arrived while the field had an unsaved edit                   |
| `validation` | the store, from field validators and write refusals | the value is not acceptable, and why                                               |

A new channel MUST be added to that file with its writer and payload type. A
subsystem MUST NOT add a symbol, accessor or document member of its own to
carry per-field state.

### 1.3. One summary every reader shares

A record MUST offer a summary computed from its channels, the same for every
reader:

- `phase`: the first that applies of `error` (a save or validation failed),
  `conflict` (`incoming` is set), `saving`, `predicted`, `pending` (the server
  says the value is due), `settled`.
- `pending`: true when the value shown may still change without the user
  acting (`saving`, `predicted` or `pending`).
- `error`: the channel and message, when `phase` is `error` or the `derived`
  channel holds an error beside a kept value.
- `lastChange`: `{ origin, generation, at }`, where `origin` is `local`,
  `server`, `prediction` or `correction` (a server value that replaced a
  different predicted one). It moves each time the value shown changes.

A field with no channel set MUST read as one shared, frozen `settled` record,
so a reader never tests for absence.

### 1.4. Reading

`@cardstack/base/card-api` MUST export `fieldStatus(instance, fieldName)`,
which returns the record, and `cardStatus(instance)`, which returns the same
summary folded over the card's fields. Both MUST be tracked per field: a
template that reads one field's status renders again when that field's status
changes, and not when another field's does.

Card and field code MUST treat a record as read-only. The functions that set
and clear a channel MUST live in `runtime-common/field-status.ts` and MUST NOT
be exported from `card-api`.

The default field components (`<@fields.x />`) MUST NOT draw a status. A card
that wants one reads the record and draws it with shared UI components.

### 1.5. How server channels travel

The realm server MUST send server-owned channels in a card resource's
`meta.fieldStatus`, as `{ [field]: { [channel]: payload } }`, and MUST leave
the member out when it is empty. The member MUST count toward the resource's
ETag. A collection or search document SHOULD carry it for each resource.

The store MUST load `meta.fieldStatus` into the records when it loads or
reloads an instance, and MUST clear a server channel the new document no
longer carries.

### 1.6. Never stored, never rendered into stored HTML

A status MUST NOT be written into a card's file, its index row or its search
document. A render whose output is stored or served to people other than the
viewer (an index visit, prerendered HTML, a published page) MUST see every
field as `settled`.

### 1.7. Saves

A save MUST leave out a field that has a `derived` channel, unless its `save`
channel says the user edited it. A save MUST NOT send a predicted value.

### 1.8. Predictions

A predicted value MUST be set through the store, with the generation it was
computed from. The store MUST keep the value it replaced. When a document at
or past that generation arrives with the field not due, the store MUST take the
server's value and clear the channel. When the save the prediction rests on is
refused, the store MUST put the replaced value back and set the refusal on the
`save` channel.

### 1.9. A server value never overwrites an unsaved edit

When a reload brings a different value for a field whose `save` channel says
it has an unsaved edit, the store MUST keep the edit, set `incoming` with the
server's value, and leave the choice to the card or the user.

## 2. Rationale

The use cases, and the channel each one reads:

| A template wants to                                             | Reads                              |
| --------------------------------------------------------------- | ---------------------------------- |
| show "updating" on a total the server is recomputing            | `pending`, `derived.lag`           |
| show a number at once on a click, then accept the server's      | `phase: predicted`, then `settled` |
| undo that number when the save is refused, and say why          | `phase: error`, `error.message`    |
| mark the one input that is unsaved or failed to save            | `save`                             |
| say "someone changed this while you were typing"                | `phase: conflict`, `incoming`      |
| flash or animate a value another person just changed            | `lastChange.origin: server`        |
| tell a correction from a confirmation                           | `lastChange.origin: correction`    |
| show a rule's failure beside the last good value                | `error` with a `settled` value     |
| disable a submit button while anything on the card is in flight | `cardStatus().pending`             |
| show nothing special at all                                     | nothing                            |

Three things drove the shape.

Most templates want the last case. A value that turns into a marker while it
is in flight breaks every template that did not plan for it, so the status
lives beside the value and the value is always renderable.

The states overlap. A field can be predicted, saving and due at the server in
the same moment. With one mechanism per subsystem, each card would decide for
itself which wins, and two cards would show the same field differently. One
record with one ordering gives every card the same answer.

A status is about one viewer's session at one moment. Written into a file, an
index row or cached HTML, it would be shown to other people later as if it
were still true.

## 3. Considered options

- **A record per field in the store, read through one function.** Chosen.
- **A marker in place of the value** (as `NotLoaded` stands in for an
  unloaded link). Rejected: the last known value is what a pending field
  should show, and every template would have to test for the marker.
- **Wrap the value** as `{ value, status }`. Rejected: it changes the type of
  every field read in every existing card.
- **One accessor per subsystem** (a symbol for Lattice state on `CardDef`,
  `AutoSaveState` for saves, the next one for predictions). Rejected: this is
  where the code was heading. Nothing orders the states, each needs its own
  transport, and a card rendered from a search result gets some and not
  others.
- **Real fields for status** (`totalsPending` beside `totals`). Rejected:
  they would be saved, indexed and queried, and every status change would be
  a write.
- **Events or callbacks on the store.** Rejected: a template renders from
  tracked state. An event has to be turned back into state by each card, and
  a card that mounts late misses it.
- **Status only through `@context`.** Rejected: a card rendered without a
  context (inside another card's template, in a search result) could not read
  it.

## 4. Consequences

A card author learns one function. A new source of per-field state costs one
channel declaration and no new API.

The store has to know, per field, what was last saved. It serializes the whole
document for a save today, so this is a comparison it can already make.

Link fields keep their existing markers for an unloaded or broken link. They
predate this ADR and are about whether a value exists at all, which §1.1
does not cover. A `link` channel that mirrors them can be added without
changing them.

## 5. Remediation

Known gaps are listed in
[remediation/draft-hold-each-fields-status-beside-its-value-in-the-card-store.md](remediation/draft-hold-each-fields-status-beside-its-value-in-the-card-store.md).
