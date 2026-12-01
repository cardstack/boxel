---
status: proposed
date: 2026-11-24
scope:
  - packages/runtime-common/invalidation/**
  - packages/runtime-common/derived-fields/**
  - packages/runtime-common/annotations.ts
  - packages/base/card-api.gts
  - packages/host/app/services/store.ts
---

# Bring other cards' data to a Guide as fields, and tell it when they are due

A Guide annotates a card type: labels, constraints, visibility, defaults. Its
expressions read the current card and nothing else, and it has no way to say
that a value is not ready. A derived field is one the realm server fills from
a query over other cards. This ADR connects the two: data from other cards
reaches a Guide only as fields of the card, the Guide is told which of those
fields are due, and what the server computes and stores it computes at the
write. Where an earlier Guides design document says otherwise, this ADR
decides.

## 1. Decision

### 1.1. An expression reads the current card

A Guide expression, and a field's own expression, MUST read only the current
card and the host context of §1.3. It MUST NOT read a linked card, run a
search or call the network.

Data from other cards MUST reach an expression as a field of the current
card: a derived field, declared with `deriveVia: { query, transform, lag }`
on the field. A rule such as "the amount is within what the budget has left"
is then an ordinary expression over two fields.

### 1.2. A change elsewhere re-evaluates through the card

When the server refreshes a derived field, the card's document changes and
the host reloads it from the realm's index event. An expression that read the
field MUST be evaluated again by the same dependency tracking that follows a
local edit. Nothing MAY subscribe a Guide to another card.

### 1.3. A derived field's state is host context

The card document carries each derived field's state in
`meta.annotations.fields.<field>.derived`: `pending`, `lag`, `behind` when a
field it reads at any depth is due, `overridden`, `neverComputed` and, after a
failed refresh, `error`. The host MUST give it to the expression evaluator as
the context root `.@derived.<field>`, so an expression can read it and is
evaluated again when it changes. A template MAY read the same state with
`annotations(card, field)`.

### 1.4. Not ready is said in the Guide's vocabulary

A field's evaluated guide MUST show a derived field's state with what a
template already reads, and MUST NOT add a second way to draw it:

- a pill: `updating` while the field is due, `behind` while a field it reads
  is due, otherwise its cadence;
- a failed refresh: an entry among the field's constraint results with
  severity `warning` and code `#CALC!`, beside the last good value;
- a field never computed: severity `info`, code `#N/A`.

A constraint whose expression read a field that is due MUST be evaluated on
the value shown and marked `pending`. A form SHOULD hold back the error of a
pending constraint.

### 1.5. The value is always the last one known

A derived field MUST read as its last computed value while it is due, after a
failed refresh, and in stored HTML. A due field MUST NOT read as empty or as a
marker.

### 1.6. One override rule for every value the server fills

A field the server fills (a derived field, an auto-filled field) follows one
rule. A save that writes a value different from what the server would compute
at that moment overrides it: the written value is stored and the server stops
filling the field. A save that writes the computed value, or leaves the field
out, changes nothing. A save that clears the field resumes filling.

The override MUST be detected by that comparison at the save, never from an
input event, so a person, an agent and a script are treated alike. Its only
stored state MUST be one boolean per field, held with the card and written by
the server alone. The last computed value MUST NOT be stored anywhere except
as the field's value.

### 1.7. What is stored is computed at the write

The server MUST compute a derived field, a same-card `computeVia` expression
and an auto-fill expression when a write lands, without a render, and store
the result with the card's index row. A render MUST NOT be what first
produces such a value. A value a render computes for the same field MUST
agree with it.

A computed that is a plain function is not computed at the write, also when
it reads a derived field. It is brought up to date by a follow-up the server
asks for once the derived value is stored. The server MUST ask for at most
one follow-up for a card in about two seconds, however many of the card's
derived fields changed in that time. For a card type that declares a function
computed of its own, the follow-up MUST be an index pass of the card, which
computes the function again, stores it with the row and announces the card.
For every other card type it MUST be a render of the card's stored HTML
alone, which changes no row and announces nothing. The event that announces
the stored derived values themselves is sent when they commit, as before.

### 1.8. Labels, visibility and suggestions stay with the viewer

The server MUST NOT evaluate a Guide's labels, helper text, visibility or
suggested values. They depend on who is looking and are evaluated where the
card is shown.

The server MAY evaluate a card type's constraints at the write, to answer a
writer that is not a browser and to record failures with the index row. When
it does, it MUST use the same expressions and report the same result shape.

## 2. Rationale

The demo apps set the requirements. A box office needs a section's seats left
on the section card and a rule that a hold does not exceed it. A set of books
needs a statement that says it is behind until someone opens it. A board needs
"updating" on a total in every tab. Each is a value from other cards, plus the
knowledge of whether it is current.

Keeping expressions to the current card keeps them synchronous, cheap to
track and identical on the server and in a tab. The cost is that outside data
must be declared as a field, which is also what makes it queryable, visible in
the card's JSON and refreshed by one mechanism.

Measured on a local stack with real renders: a dependent value is right about
50 ms after a save when computed at the write, and about 480 ms after it when
it waits for the render-based index pass. That is the reason for §1.7.

Comparison at the save is the only override test a server can make, and the
only one that does not depend on which client wrote.

## 3. Considered options

- **Data from other cards arrives as fields.** Chosen.
- **Let an expression read linked cards or run a query.** Rejected: the
  evaluator becomes asynchronous, every expression needs a loading state, and
  the server and the tab can disagree about what was loaded.
- **A separate registry of annotation kinds for field state**, beside
  Guides. Drafted and withdrawn: it was a second way to tell a template the
  same things a Guide tells it.
- **Compute stored values in the prerender at save**, as the Guides auto-fill
  design has it. Rejected for speed, and because a value then exists only
  after a render succeeds.
- **Detect an override at the input event.** Rejected: an agent has no input
  event.
- **A status of its own for derived fields** (a symbol on the card, a
  response header). Built first and removed: each needed its own transport
  and its own drawing.

## 4. Consequences

Three points in the earlier Guides design are settled by this ADR: an
expression does not read linked cards (§1.1); a `computeVia` value is stored
(§1.7); an override is detected at the save (§1.6).

A Guide can declare a derived value for its target type later, by the same
declaration, because a Guide is data the server can lower as it lowers a
field.

A function computed that reads a derived field is behind the field for up to
about two seconds plus the time of an index pass, and so is the card's stored
HTML. A search that filters or sorts on such a computed sees the older value
for that long. A card type that needs the value at the write declares it as
an expression (§1.7), which the server computes with the field.

A bulk load that changes many derived fields of many cards costs each card
one follow-up, and a tab is sent a second event only for the cards whose type
has a function computed of its own.

What one viewer is doing (an unsaved edit, a newer value arriving mid-edit,
presence, a diff, a field's history) is outside this ADR and outside Guides
today.

## 5. Remediation

Known gaps are listed in
[remediation/draft-bring-other-cards-data-to-a-guide-as-fields-and-tell-it-when-they-are-due.md](remediation/draft-bring-other-cards-data-to-a-guide-as-fields-and-tell-it-when-they-are-due.md).
