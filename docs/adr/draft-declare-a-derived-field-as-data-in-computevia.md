---
status: proposed
date: 2026-11-24
scope:
  - packages/base/card-api.gts
  - packages/base/field-support.ts
  - packages/runtime-common/definitions.ts
  - packages/runtime-common/lattice/**
  - packages/realm-server/lattice/**
---

# Declare a derived field as data in `computeVia`

A derived field is a card field the realm server fills from a query over
other cards: a count of open tasks, a team's total, a league's standings. This
ADR says how an author declares one, what the server and the tab each do with
the declaration, and which names are public. It matters to anyone adding a
field option, touching how computeds serialize, or naming anything in the
subsystem that fills these fields.

## 1. Decision

### 1.1. The declaration is an object on the field

A derived field MUST be declared by giving `contains` or `containsMany` a
`computeVia` that is a plain object with a `query` member:

```ts
@field openCount = contains(NumberField, {
  computeVia: {
    query: { type: Task, filter: { eq: { listId: '$this.listId' } } },
    transform: 'map(.points) | add',
    lag: '5s',
  },
});
```

`computeVia` MUST keep accepting everything it accepted before, with the same
behaviour. The object form is told apart by its shape alone.

`query.type` MAY be a card class, a function returning one, the name of an
export of the owner's module, `'./module/Name'` or `{ module, name }`. `lag`
is `0`, a period such as `'5s'`, `'with-reader'` or `'on-read'`.

A field whose filter has no equality with the owner has no owner to look up
from a change, so each refresh of it is a search of the whole queried type.
Declared with lag `0`, such a field MUST be refreshed at once while the
queried type has fewer than 2,000 index rows in the realm, and the server MAY
hold it to one refresh a second while the type has more. The size MUST NOT
cost a count at each write. The field's `derived` annotation MUST report the
lag the field runs at now (`immediate` or `1s`), not the lag declared.

A filter MAY tie the owner to a value inside the items of a list of compound
fields: `{ eq: { 'lines.player': '$this.playerId' } }`. Such a field's
transform MUST read, of that list, only the items that carry the owner's
value. When a write changes other items of the list and nothing else the
query reads, the server does not refresh the field.

### 1.2. The definition carries the declaration as data

Where a type's definition is built, the declaration MUST be copied as plain
JSON into `FieldDefinition.computeVia`, with a class resolved to its code
ref, and `isComputed` MUST be true for the field. A field computed by a
BXL expression MUST record the expression the same way, as `{ expression,
compiled }`, so the server can compute it at a write. A field that is neither
MUST NOT gain a member: its definition is what it was.

The server MUST lower declarations from stored definitions alone. It MUST NOT
load card code to learn what a derived field queries.

### 1.3. What is refused

A declaration the server cannot keep current MUST be refused, by field, with a
reason, and reported as `derived-field-refused` among the realm's indexing
errors. A field refused when it is first declared is never filled. A field
whose declaration was accepted and is then edited into one that is refused
MUST go on being filled under the last accepted declaration, with the refusal
reported beside it, until a declaration that is accepted replaces it. Refused
are: a field that is not a
number, string or boolean, one compound field or a list of one; a query that
reads a computed whose value needs card code; a queried type in another realm
or one that cannot be found; a transform outside the transform profile or
without the fields it selects named; a lag that is not one; a limit without a
sort; a field that reads its own value through other derived fields.

### 1.4. The value is kept beside the index

The server MUST keep each derived value in a table of its own and merge it
into the index row a pass builds for the card, and into the document a render
of the card is handed. It MUST NOT write the value into the card's file while
the field is derived.

When a field's declaration is removed and the field remains, the server MUST
write the last value it filled into the card's file, once, and forget what it
kept for the field. The field is from then on an ordinary stored one.

### 1.5. The tab never computes or saves it

In a tab and in a render, a derived field MUST hold what the card's document
carries for it. Nothing in `packages/base` or the host MAY evaluate the query
or the transform. Assigning to the field MUST do nothing, the default edit
format MUST NOT offer an editor for it, and a save MUST leave it out, on the
terms that hold for a computed.

How a derived field stands (due, its lag, its last error) MUST reach a
template as the field's `derived` annotation, carried in the document's
`meta.annotations`, and by no other accessor or document member.

### 1.6. "Lattice" is internal

The subsystem is called Lattice in its code folder, class names, logs, test
files, its table and its operator status route. Nothing a card author or an
API client reads or writes MAY say "lattice". The public surface is:
`computeVia`'s object form, `FieldDefinition.computeVia`, the `derived`
annotation, the `derived-field-refused` finding, the request header
`x-boxel-fresh-read`, and `config.derivedFields` in `realm.json`.

`config.derivedFields` is a rollout switch. It SHOULD be removed once what
Lattice costs a realm is keyed on the realm declaring such a field.

## 2. Rationale

A function tells the server nothing it can act on without running card code,
and the server keeps these values current precisely by not running card code
on a write: it reads which rows a change can reach from the query's filter. So
the declaration has to be data. `computeVia` already means "this field's value
comes from elsewhere, not from the user", and every consumer that skips a
computed (the serializer, the edit template, the file writer) must skip a
derived field for the same reason. Reusing the option gets that for free and
gives authors one place to look.

The value cannot be computed in the tab because the tab does not hold the
queried cards, and it cannot be saved because the file would then carry a copy
that is wrong as soon as another card changes.

The internal name describes how the values are ordered and refreshed, which
no author needs to know. A public word that says what the author gets,
a field derived from other cards, survives a change of mechanism.

## 3. Considered options

- **An object form of `computeVia`.** Chosen.
- **A class-level static** (`static latticeRules = { field: { query } }`).
  What this replaces. Rejected: the declaration sits away from the field it
  fills, nothing ties the two names together until the server refuses one, the
  field looked like a stored field to the tab (editable, saved), and the name
  leaked the mechanism.
- **A separate decorator** (`@derived({ query }) @field x = contains(...)`).
  Rejected: a second way to say where a field's value comes from, which every
  consumer of `computeVia` would have to learn, and a field could then carry
  both.
- **A new field option beside `computeVia`** (`derive: { query }`). Rejected
  for the same reason: the two are exclusive, so they are one option.
- **A query-backed `containsMany` evaluated in the tab**, as query-backed
  links are. Rejected: an aggregate over thousands of rows would be fetched
  and reduced by every viewer, and could not be searched or sorted on.
- **Compute in the index pass.** Rejected: the value would wait for a render
  of its owner, and a change to a queried card renders nothing.

## 4. Consequences

A realm's definitions say which fields are derived, so tools can list them
without the server. A change to what lowering accepts needs no rebuild of the
host. The class-level static, `config.lattice` and the request header
`x-boxel-lattice-fresh` are read for one release as aliases and then removed.

## 5. Remediation

Known gaps are listed in
[remediation/draft-declare-a-derived-field-as-data-in-computevia.md](remediation/draft-declare-a-derived-field-as-data-in-computevia.md).
