---
status: proposed
date: 2026-12-21
scope:
  - packages/bxl/src/bxl/bridge/card-input.ts
  - packages/bxl/src/bxl/bridge/js-semantics-native.ts
  - packages/bxl/src/bxl/bridge/linked-cards.ts
  - packages/bxl/src/jqtools/evaluate/undefinedReads.ts
  - packages/runtime-common/node-indexer/computed-fields.ts
  - packages/runtime-common/translator/**
  - packages/runtime-common/index-runner/compare-index-results.ts
  - packages/runtime-common/helpers/row-parity.ts
  - packages/realm-server/lib/index-rows-comparison.ts
---

# 069. Read JavaScript's `undefined` as `null` in translated computed fields

A computed field translated from a JavaScript `computeVia` reads every value
the JavaScript saw as `undefined` as `null`, because BXL has no `undefined`.
The translation then gives a different value wherever the body coerced such a
read: `price + tax` with `tax` omitted is `NaN` in JavaScript and `price` in
BXL, and a template literal prints "undefined" where BXL prints "null", or
"NaN" where BXL prints a number. This difference is accepted, not reproduced.
Row parity codes it as an allowed difference only where the Node indexer
reports such a read and only in the shapes the divergence produces, so a wrong
translation still counts as a mismatch.

## 1. Decision

### 1.1. BXL has no `undefined`

BXL MUST NOT add an `undefined` value, or a sentinel that stands for one, to
the values a formula sees. The card-input view and the Node indexer MUST give
`null` for a field the card's file omits. A path read through an empty link,
an empty compound field or an index past the end of a list MUST give `null`.

### 1.2. The translator rejects what only `undefined` can decide

The translator MUST reject a comparison whose answer depends on telling
`undefined` from `null`, such as `=== null`, `!== undefined` and
`typeof x === 'object'` or `'undefined'`, and `typeof x` used as a value. It
SHOULD translate a test that answers both alike: `== null`, `!= null`,
`x instanceof Date`, and `typeof x` compared with `'string'`, `'number'`,
`'boolean'` or `'bigint'`.

It MUST also reject a call to a shared function that leaves a parameter
`undefined`, and one whose function returns nothing on some path, unless the
code that takes the `undefined` treats it and `null` alike, or it becomes the
field's own value.

It MUST also reject a conversion of a value read from a module constant
when the constant may not hold it, such as `RATES[this.kind] * 3`.
It SHOULD translate such a read where `undefined` and `null` give the same
result, such as `RATES[this.kind] ?? 0`.

It MUST hold a name in a list pattern, such as `m` in `const [y, m] = parts`,
to the same rule, because the list may be too short. Where the list's items are
never `null`, it MAY instead translate a conversion to a number, giving the
`NaN` that `undefined` converts to.

The resolver MUST reject, with `converts-undeclared`, a definition whose
translated body converts a value that may come from a name no class of the type
declares, such as `'x' + this.gone`. It MUST NOT reject one that reads such a
name where `undefined` and `null` give the same result, such as
`this.gone ?? this.title`, or that returns it as the field's own value.

### 1.3. The Node indexer reports the reads

The Node indexer MUST report in `undefinedReads` the search-doc path, without
array indices, of each computed field translated from JavaScript when a value
the JavaScript saw as `undefined` reached its value. Such a value reaches it
when a `js_*` conversion or operator takes it, or when the body returns it,
directly or through another computed field. A value read only through `??`,
`||`, a truthiness test or a type test §1.2 translates MUST NOT be reported.

It MUST also report a computed field of any other kind, such as a formula its
author wrote in BXL, when the field reads a translated one whose value an
`undefined` changed. The browser gives such a field the JavaScript's value to
work from, and Node the translation's.

A `null` the JavaScript wrote itself MUST NOT count as an `undefined`: a body
that returns one leaves the field `null`, where one that returns `undefined`
leaves it its type's empty value. The formula the evaluator runs MUST therefore
tell the two apart. The one the codemod writes needn't, since BXL gives both
the same value.

In the evaluation that reports the reads, `new Date(value)` MUST give an
invalid date for an `undefined`, as JavaScript does, and not the date it gives
for `null`. A field that then has no value the browser could write MUST be
reported as failed.

### 1.4. Row parity codes only the divergence's shapes

`compareIndexResults` MUST code a difference `undefined-read` only at a
reported field or inside its value, and only when the browser and Node values
differ in one of these ways:

- the browser holds `null` or `NaN`, and Node a number;
- both hold text that is equal once, in the browser's text, each "undefined"
  may read "null" and each "NaN" may read a number, as `String`, `toFixed` or
  `toLocaleString('en-US')` prints one;
- the browser holds `false`, and Node `true`;
- the browser leaves the key out, and Node holds `null`.

Any other difference MUST stay a mismatch, including a comparison that changed
which branch of a condition ran.

### 1.5. Without a report, a person confirms

The browser indexer doesn't report the reads §1.3 describes. A comparison of
two rows it built MUST list the differences that have a shape in §1.4 apart
from the others, for a person to confirm. It MUST NOT count them as a match.
The row built before the change takes the browser's part in §1.4.

## 2. Rationale

A JavaScript body reads an omitted field through card-api's getter, which
returns the field type's empty value, `undefined` for every primitive but
`BooleanField` [1]. BXL's card-input view turns `undefined` into `null`,
because jq's data model has no `undefined` and treats it as an alien value
that breaks equality and `unique` [2]. The JavaScript-semantics builtins
reproduce JavaScript's coercions over BXL values, but by the time a program
runs the `undefined` is gone, so neither they nor the translator can restore
it [3].

Reproducing it would cost more than the difference is worth. A sentinel would
have to behave as `null` in every builtin, in `==`, `//` and `tojson`, in
program outputs, and in both evaluator routes, indefinitely, to keep a
quirk of code the codemod removes. For an omitted field, JavaScript's own
answer isn't stable either: saving the card through the host serializes every
field and writes `null` for an unset one [4], after which the JavaScript gives
what BXL gives. The other two reads, through an empty link or past the end of
a list, stay `undefined` after a save. They are accepted for the sentinel's
cost alone.

An argument a call leaves out, and the result of a function that returns
nothing, are different: they are `undefined` for every card and on every save,
whatever its data. Accepting them would change what a field shows everywhere,
and §1.3 wouldn't report it, since no read of the card made the value. The
call is in the code, so the translator can see it and reject it.

A name no class of a type declares is `undefined` for every card in the same way.
The translator reads one body and doesn't know what the card's type declares,
so the resolver, which does, rejects the definition.

A lookup table is different. The translator holds the whole table, so it can
tell where a key may be missing, and a key the table doesn't list is an
ordinary input rather than an unset field. Saving the card doesn't settle it
either. `PRIORITY[a] > PRIORITY[b]` would pick a plausible wrong branch, and
a `??` fallback is all the body needs.

Accepting the difference without classifying it would leave every such row a
permanent parity mismatch, which would keep its definition on the browser
indexer. Classifying it loosely would hide real translator bugs behind it, so
the code is limited to fields the Node indexer reports and to the value shapes
the divergence can produce. Without a report, one of those shapes is as
consistent with a wrong translation as with an `undefined` read, so it can't
count as a match on its own.

A date is held to JavaScript's answer because `new Date(null)` is 1970-01-01.
That is an ordinary date, so nothing in the row would show it is wrong, and a
number or a comparison worked out from it has a shape §1.4 allows. An invalid
date is a value BXL already has, not a sentinel: `new Date('soon')` gives one.

A "NaN" in text faces a number for the reason a bare `NaN` does:
`Number(this.price).toFixed(2)` with `price` omitted is "NaN" in JavaScript and
"0.00" in BXL. Like the bare shape, it can't show that the number is the right
one, only that the text around it is.

## 3. Considered options

- **Accept the difference and code its shapes (chosen).** It changes no
  formula's value model, and parity still catches a wrong translation.
- **Carry `undefined` as a sentinel the `js_*` builtins understand.**
  Rejected because every other builtin and both evaluator routes would have
  to treat it as `null` forever.
- **Reject every body that coerces a field without a nullish guard.** It
  would block string building, one of the most common body shapes in the
  computed-fields survey.
- **Reject number formatting of a value that may have been `undefined`.** It
  would keep "NaN" out of text, but it rejects bodies that already return early
  for an empty field, and a template literal prints "NaN" without any
  formatting call.
- **Code every difference at a reported field, whatever its values.** It would
  let a translation that returns the wrong value pass as a match whenever the
  body also read an omitted field.
- **Count the shapes as a match when both rows came from the browser.** It
  would pass a wrong translation that happens to give one of them, and no
  later check would catch it.

## 4. Consequences

Once the codemod commits a translation, the card shows BXL's value: "null"
where it printed "undefined", a number where it computed or printed `NaN`,
1970-01-01 where `new Date` of an unset field gave an invalid date, and, for a comparison feeding a condition, the other branch. A shadow mismatch
on a field that read an omitted field or an empty link can be this divergence
rather than a translator bug.

## 5. Sources

1. `packages/base/card-api.gts` (`emptyValue`), `packages/base/boolean.gts`.
2. `packages/bxl/src/bxl/bridge/card-input.ts` (`readChild`).
3. #8285, `packages/bxl/src/bxl/bridge/js-semantics-native.ts`.
4. `packages/base/card-serialization.ts` (`serializeCardResource`,
   `callSerializeHook`).
5. #8368 (the translator's `strict-nullish-equality` rejection), #8370 (row
   parity's `undefined-read`).

## 6. Remediation

Known gaps are listed in [remediation/069.md](remediation/069.md).
