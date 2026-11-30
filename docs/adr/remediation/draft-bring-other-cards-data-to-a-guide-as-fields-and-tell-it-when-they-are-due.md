# Remediation: bring other cards' data to a Guide as fields, and tell it when they are due

Places where the code does not meet
[the draft ADR](../draft-bring-other-cards-data-to-a-guide-as-fields-and-tell-it-when-they-are-due.md)
yet (ADR 001 §1.6). Each entry names a file by its path from the repository
root, in backticks, and the requirement it breaks.

`packages/runtime-common/invalidation/expressions.ts`:

- A same-card expression is computed at the write only when its field is a
  plain string, number or boolean, and every field it reads is named in the
  program and is a stored plain field, a derived plain field or another such
  expression. An expression on any other field type, or one that reads a
  link, a compound field, a list, a date or the card whole, is still first
  computed by a render, and a derived field that reads it is refused
  (`reads-js-computed`). Breaks §1.7.
- An expression whose result is an empty number or boolean is left out of
  the row patch at a write and filled by the card's index pass, because the
  index's form for one is the render's to decide. Breaks §1.7.
- The server evaluates the program the compute function carries, with the
  default formula libraries. An expression declared with libraries of its
  own, or with `as`, is not recognised as such from the definition; one the
  evaluator cannot prepare is left to the render. Breaks §1.7.

`packages/runtime-common/invalidation/rules.ts`:

- A derived field with lag `'with-reader'` that is read only through a
  same-card expression is refused (`downstream-unread`): the check that
  something reads it does not look through expressions. Breaks §1.7.

`packages/realm-server/tests/lattice-expressions-test.ts`:

- "A value a render computes MUST agree" is tested against the compute
  functions `expression()` makes, run on the document a render is handed,
  and in `packages/host/tests/integration/components/derived-field-test.gts`
  against what a card instance computes for itself. Neither is a prerender
  of a card in a realm with the switch on. Leaves §1.7 unproven there.

`packages/runtime-common/invalidation/write.ts`:

- The computeds every card type has from `CardDef` (`cardTitle`,
  `cardDescription`, `cardThumbnailURL`, `cardTheme`, the names in
  `cardDefComputedFields`) are not counted as a type's own function
  computeds, also when the type overrides one: a definition does not say
  which class declared a field. A type whose override of one of them reads
  a derived field gets the HTML-only follow-up, so the override is right in
  the card's stored HTML after the follow-up and in its index row (the
  field, and the title a search matches on) only after the card's next index
  pass. Breaks §1.7 for such an override.
- The follow-up window is kept in the memory of the process that stored the
  value. A process that stops inside the window asks for no follow-up. The
  card's HTML then stays behind until the hourly sweep for stale HTML, and
  its function computeds until its next index pass. Breaks §1.7.
- Auto-fill expressions are not evaluated. No `autoFill` field option exists
  yet. Breaks §1.7.
- A value for a derived field reaches the override rule only from a write
  the realm serializes (a card `PATCH` or `POST`, an atomic operation). A
  card file written as raw bytes with such a value in it is not compared.
  Breaks §1.6.
- A host that knows a derived field only by the older class-level spelling,
  and has not read the card from a realm with the switch on, sends the value
  it holds in an ordinary save, and that save now counts as writing the
  field. Breaks §1.6 ("leaves the field out, changes nothing") for that
  spelling.

`packages/host/app/services/store.ts`:

- A card read after its row is patched and before its at-once fields'
  watch state is cleared carries the new row's generation with those fields
  still `pending`. The realm settles them without moving the row, so the
  event that follows is at that same generation and names no state. The
  store reads such a card again whenever it holds one of its derived fields
  as due, which costs a read the realm could save by naming the settled
  state in that event, as it does for a field it announced as due. Breaks
  §1.3 for a host that trusts the generation alone.
- Nothing gives a derived field's state to an expression evaluator as
  `.@derived`. Breaks §1.3. No Guide resolver exists in the host yet. The
  object one would hand over is `derivedContext(card)` of
  `packages/base/card-api.gts`, and nothing calls it.

`packages/runtime-common/derived-guide.ts`:

- `derivedGuideEntries` and `pendingWhereDue` produce the pill, the `#CALC!`
  and `#N/A` entries and the `pending` mark of §1.4, and nothing calls them:
  no field's evaluated guide exists to put them in. Breaks §1.4.
- A field a save wrote over gets no pill. §1.4 lists `updating` and the
  cadence, and such a field has neither.
