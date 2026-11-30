---
status: proposed
date: 2026-11-24
scope:
  - packages/base/card-api.gts
  - packages/base/field-support.ts
  - packages/runtime-common/definitions.ts
  - packages/runtime-common/invalidation/**
  - packages/runtime-common/derived-fields/**
  - packages/realm-server/lattice/**
---

# Declare a derived field as data in `rollupVia`

A derived field is a card field the realm server fills from a query over
other cards: a count of open tasks, a team's total, a league's standings. This
ADR says how an author declares one, what the server and the tab each do with
the declaration, and which names are public. It matters to anyone adding a
field option, touching how computeds serialize, or naming anything in the
subsystem that fills these fields.

## 1. Decision

### 1.1. The declaration is an object on the field, in `rollupVia`

A derived field MUST be declared by giving `contains` or `containsMany` a
`rollupVia` that is a plain object with a `query` member:

```ts
@field openCount = contains(NumberField, {
  rollupVia: {
    query: { type: Task, filter: { eq: { listId: '$this.listId' } } },
    transform: bxl`map(.points) | add`,
    lag: '5s',
  },
});
```

`computeVia` MUST keep the meaning it has on main: a function, or an
expression over the card's own fields, whose value is current whenever the
card is. A field MUST NOT have both `computeVia` and `rollupVia`; a field
given both MUST be an error where its class is defined. A `computeVia` written
in the shape of a `rollupVia` (an object with a `query`) MUST NOT be read as a
derived field: it MUST be refused, as `use-rollupVia`, by the rules of §1.3,
and the tab MUST NOT run it.

A `transform` MUST be written with the `bxl` template tag of
`@cardstack/base/operations`, the tag operations use, which records it as
`{ $bxl }`. A transform written as a plain string MUST be refused, as
`transform-not-bxl-tagged`. The tag keeps the program's backslashes, which a
plain string loses (`"\(.x)"` breaks silently), and it takes no
substitutions, so a value reaches a program as data it reads (`$this`,
`$today`), never spliced into its text.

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
JSON into `FieldDefinition.rollupVia`, with a class resolved to its code ref,
and `isComputed` MUST be true for the field. A field computed by a BXL
expression MUST record the expression in `FieldDefinition.computeVia`, as
`{ expression, compiled }`, so the server can compute it at a write. A field
that is neither MUST NOT gain a member: its definition is what it was.

The server MUST lower declarations from stored definitions alone. It MUST NOT
load card code to learn what a derived field queries.

### 1.3. What is refused

A declaration the server cannot keep current MUST be refused, by field, with a
reason, and reported as `derived-field-refused` among the realm's indexing
errors. A field refused when it is first declared is never filled. A field
whose declaration was accepted and is then edited into one that is refused
MUST go on being filled under the last accepted declaration, with the refusal
reported beside it, until a declaration that is accepted replaces it. Refused
are: a `computeVia` in the shape of a `rollupVia`; a transform that is not
written with the `bxl` tag; a field that is not a
number, string or boolean, one compound field or a list of one; a query that
reads a computed whose value needs card code; a queried type in another realm
or one that cannot be found; a transform outside the transform profile or
without the fields it selects named; a lag that is not one; a limit without a
sort; a field that reads its own value through other derived fields.

### 1.4. What the field's type asks of the query and the transform

A `rollupVia` on a `linksTo` or `linksToMany` MUST return only cards of the
field's declared type. The lowering MUST supply the type from the field, as
main's `normalizeQueryDefinition` does for a query-backed link (`on` on leaves
and sorts), or MUST refuse a query that does not keep to it.

A transform's output MUST fit the field's type: a number for a number field,
an object of the compound's fields for one compound field, a list of them for
a list. A transform whose output cannot fit MUST be refused, and a value that
does not fit at a refresh MUST be reported as that field's error rather than
written.

main's `query` option on `linksTo` and `linksToMany` MUST be kept as a
shorthand for, and the compatibility layer of, `rollupVia`.
`linksToMany(Hold, { query })` MUST mean a `rollupVia` with that query, the
field's own card as its type (and `on` on leaves and sorts, as
`normalizeQueryDefinition` sets it), the query's `page.size` as its limit (one
card for a `linksTo`), no transform and lag `0`. In a realm without
`config.derivedFields`, or where the rules refuse the query (a query over many
realms, a realm with a policy, a filter node lowering does not take), the
field MUST keep main's behaviour, resolved when the card is visited, and a
refusal MUST be listed as in §1.3. Anything beyond that shorthand MUST be
written as `rollupVia`.

### 1.5. The value is kept beside the index

The server MUST keep each derived value in a table of its own and merge it
into the index row a pass builds for the card, and into the document a render
of the card is handed. It MUST NOT write the value into the card's file while
the field is derived.

When a field's declaration is removed and the field remains, the server MUST
write the last value it filled into the card's file, once, and forget what it
kept for the field. The field is from then on an ordinary stored one.

### 1.6. The tab never computes or saves it

In a tab and in a render, a derived field MUST hold what the card's document
carries for it. Nothing in `packages/base` or the host MAY evaluate the query
or the transform. Assigning to the field MUST do nothing, the default edit
format MUST NOT offer an editor for it, and a save MUST leave it out, on the
terms that hold for a computed.

How a derived field stands (due, its lag, its last error) MUST reach a
template as the field's `derived` annotation, carried in the document's
`meta.annotations`, and by no other accessor or document member.

### 1.7. "Lattice" is internal

The subsystem is called Lattice in some class names, logs, test files and
environment variables. Its code folders (`invalidation/`, `derived-fields/`),
its tables (`invalidation_watches`, `derived_field_accepted_rules`) and its
routes (`_derived-field-status`, `_derived-write-result`) do not say
"lattice". Nothing a card author or an API client reads or writes MAY say
"lattice". The public surface is:
the `rollupVia` field option, `FieldDefinition.rollupVia`,
`FieldDefinition.computeVia` as an expression's program, the `derived`
annotation, the `derived-field-refused` finding, the request header
`x-boxel-fresh-read`, and `config.derivedFields` in `realm.json`.

`config.derivedFields` is a rollout switch. It SHOULD be removed once what
Lattice costs a realm is keyed on the realm declaring such a field.

## 2. Rationale

A function tells the server nothing it can act on without running card code,
and the server keeps these values current precisely by not running card code
on a write: it reads which rows a change can reach from the query's filter. So
the declaration has to be data.

It goes in its own option, not in `computeVia`, so that a reader can tell at
the declaration whether the value can lag. A `computeVia` is current whenever
the card is: it reads only the card. A `rollupVia` reads other cards, and is
current only to within its lag. Folding both into `computeVia` made the two
differ by the shape of an object, and made the definition's `computeVia`
carry either a query or a program. Every consumer that skips a computed (the
serializer, the edit template, the file writer) skips a derived field all the
same, because both are recorded with `isComputed`.

The transform is tagged so a program is written once, the way operations
write theirs, and so the only way to give a program a value is to bind it.

The value cannot be computed in the tab because the tab does not hold the
queried cards, and it cannot be saved because the file would then carry a copy
that is wrong as soon as another card changes.

The internal name describes how the values are ordered and refreshed, which
no author needs to know. A public word that says what the author gets,
a field derived from other cards, survives a change of mechanism.

## 3. Considered options

- **A new field option beside `computeVia`, `rollupVia`.** Chosen.
- **An object form of `computeVia`.** What this draft first chose. Rejected:
  a field current with its card and one that can lag read the same at the
  declaration, and `FieldDefinition.computeVia` held two kinds of thing.
- **A class-level static** (`static latticeRules = { field: { query } }`).
  What this replaces. Rejected: the declaration sits away from the field it
  fills, nothing ties the two names together until the server refuses one, the
  field looked like a stored field to the tab (editable, saved), and the name
  leaked the mechanism.
- **A separate decorator** (`@derived({ query }) @field x = contains(...)`).
  Rejected: the declaration would sit outside the field's options, where
  every other statement of where a field's value comes from is.
- **A query-backed `containsMany` evaluated in the tab**, as query-backed
  links are. Rejected: an aggregate over thousands of rows would be fetched
  and reduced by every viewer, and could not be searched or sorted on.
- **Compute in the index pass.** Rejected: the value would wait for a render
  of its owner, and a change to a queried card renders nothing.

## 4. Consequences

A realm's definitions say which fields are derived, so tools can list them
without the server. A change to what lowering accepts needs no rebuild of the
host. The class-level static is not read. `config.lattice` and the request
header `x-boxel-lattice-fresh` are read for one release as aliases and then
removed.
The object form of `computeVia` is not an alias: a module that still uses it
is refused, field by field, until it is rewritten with `rollupVia`.

## 5. Remediation

Known gaps are listed in
[remediation/draft-declare-a-derived-field-as-data-in-rollupvia.md](remediation/draft-declare-a-derived-field-as-data-in-rollupvia.md).
