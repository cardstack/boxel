# BXL syntax modes

A card's computed field takes a BXL formula in one of three forms:

1. `` bxl`…` `` — readable BXL syntax. This is the usual form.
2. ``bxl(jq`…`)`` — plain jq, readable-syntax compilation skipped.
3. ``bxl(fx`…`)`` — readable BXL, identical compilation to the tag,
   for a formula that takes `{ as }`.

A JavaScript `${…}` inside the `bxl` tag is a type error (and throws if
it runs); BXL's own `\(…)` interpolation is kept verbatim.

These are the only forms a card definition may use. The realm server
reads a definition without running it, so a plain string and the older
names `expression` and `expr` are rejected there. The
[card definition syntax](https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#computed-fields)
reference has the rules. Functions that take a source outside a
definition, such as `evaluateBxl`, take readable BXL as a plain string.

`bxl.with({ netOf })` returns the same tag and call with imported
helpers in scope, so ``bxl.with({ netOf })`netOf(Subtotal; 10)` `` and
``bxl.with({ netOf })(jq`netOf(.subtotal; 10)`)`` both call the helper,
whichever mode the helper itself was written in, as long as its name
isn't an Excel function's (`sum`, `round`, `value`), which `bxl.with`
refuses. The README's "Sharing helpers between modules" section has the
rules.

This document is the canonical reference for what each mode does,
why you'd pick one over another, and what surprises to watch for.
The rules baked into the readable-syntax compiler itself — label
resolution, the PascalCase fallback, the jq keyword guard — are
covered in [`syntax-reference.md`](./syntax-reference.md), and each is
locked down by a case in [`../tests/boxel/`](../tests/boxel/).

## Using BXL Inside Boxel

In a Boxel realm, import the platform module by its bare specifier —
the host serves it to card code, and the package root is the
card-facing entry:

```ts
import { bxl, fx, jq } from '@cardstack/bxl';
```

A card definition can't use a copy imported from anywhere else, such as a
bundle uploaded to the realm: see
[platform names](https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#platform-names).

`bxl` returns a function shaped for `computeVia`. It validates the source against
the `derive` execution profile when it is constructed, so non-deterministic
or request-scoped expressions are rejected before Boxel runs the field.

```ts
@field total = contains(NumberField, {
  computeVia: bxl`Subtotal * 2`,
});

@field subtotal = contains(NumberField, {
  computeVia: bxl`SUM([LineItems[].Amount])`,
});

@field slug = contains(StringField, {
  computeVia: bxl(jq`.title | ascii_downcase | gsub("[^a-z0-9]+"; "-")`),
});

@field tax = contains(NumberField, {
  computeVia: bxl`ROUND(Subtotal * TaxRate / 100, 2)`,
});

@field statusPanel = contains(RegularStatusField, {
  computeVia: bxl(
    jq`
      if .severity == "Critical" then { label: "ICU CARE", tone: "red" }
      elif .severity == "High" then { label: "ICU Watch", tone: "orange" }
      else { label: "ICU Monitoring", tone: "blue" }
      end
    `,
    { as: IcuStatusField },
  ),
});
```

Use the `bxl` tag or `fx` for readable BXL: labels, PascalCase fallback, and
Excel comma-call syntax are enabled. Use `jq` for plain jq: no readable
rewrite, no label fallback, and jq syntax stays exact. The `as` option
is optional for scalar values and normal declared field classes. Add it
when a structured result should be materialized as a more specific
FieldDef or subclass, such as ``contains(RegularStatusField, {
computeVia: bxl(jq`…`, { as: IcuStatusField }) })``, so Boxel uses
the subclass instance for serialization and rendering.

The derive profile applies to all three forms. It allows deterministic
record-local computation, including arrays, filters, optional access, Excel
helpers, and object shaping. It rejects volatile calls (`NOW`, `RAND`, `now`),
request/mutation context (`@User`, `$new`, `$old`), authored jq `try` /
`catch`, recursive `def` helpers, `error`, and runtime metadata helpers.

## The decision tree

```
Is the source pasted from Excel, or does it use Excel
function names (SUM, ROUND, IF, IFS)?
  └─ yes → bxl`…`
  └─ no
     │
     Does the source mention bare PascalCase identifiers?
       └─ yes → bxl`…`       (the fallback resolves them to camelCase)
       └─ no  → either bxl(jq`…`) (faster, no readable-syntax compile)
                       or bxl`…`  (still works, no-op)
```

If the formula builds a compound field, pass `{ as }` in the call form:
``bxl(fx`…`, { as })`` or ``bxl(jq`…`, { as })``.

## Mode by mode

### `` bxl`…` `` — readable BXL

```ts
bxl`Severity == "High"`;
bxl`ROUND(Subtotal * TaxRate / 100, 2)`;
bxl`if .dischargeDate then "discharged" else "active" end`;
```

The compiler:

- runs the readable-syntax pass first (PascalCase → camelCase
  fallback, Excel functions, label resolution against a `schema` if
  one is provided);
- evaluates the resulting jq.

Use when:

- You want Excel-like syntax (PascalCase identifiers, `SUM`,
  `ROUND`, `IF`, …).
- You're writing a card field's `computeVia` and want the source to
  read like a spreadsheet formula.

Watch for:

- **Quoted names**: `"Tax Rate"` is text, not the field, because a card
  definition gives the compiler no `schema`. Write `TaxRate`.
- **PascalCase inside `\(…)`**: names don't resolve there. Write the
  path, as in `"\(.firstName) \(.lastName)"`.
- **Excel `IF` vs jq `if`**: BXL's compiler is case-sensitive at
  the dispatch boundary. `IF(cond; t; f)` is the Excel function;
  `if cond then … end` is the jq construct. Don't mix them in one
  source.

### ``bxl(jq`…`)`` — plain jq

```ts
bxl(jq`"\(.bpSystolic)/\(.bpDiastolic)"`);
bxl(
  jq`if .severity == "Critical" then { tone: "red" } else { tone: "blue" } end`,
);
bxl(jq`.medications | map(.name)`);
```

The compiler:

- skips the readable-syntax pass entirely;
- hands the source straight to the jq parser.

Use when:

- You're already writing pure jq and don't want readable-syntax
  surprises (e.g. PascalCase fallback turning a jq variable name
  into a path).
- You want a small per-call performance win — skipping the
  compile step is cheaper.

Watch for:

- **PascalCase identifiers**: bare `Severity` won't resolve to
  `.severity` here. Write `.severity` directly.
- **Excel function calls**: `ROUND` and `IF` work here, but their
  arguments are separated with jq's `;`, as in `ROUND(.total; 2)`. For
  Excel's commas, use `` bxl`…` `` or ``bxl(fx`…`)``.

### ``bxl(fx`…`)`` — readable BXL in a call

```ts
bxl(fx`{ label: PatientId & " — " & LastName, tone: "blue" }`, {
  as: StatusField,
});
```

The compiler treats `` fx`…` `` exactly like the `bxl` tag:
readable-syntax compilation runs, and Excel functions and the
PascalCase fallback are in play. The tag takes no options, so this is
how a readable formula passes `{ as }`.

Use when:

- A readable formula's result is a compound field.

## Cross-cutting behaviors (all modes)

These apply regardless of the tag:

- **Excel-error tolerance.** Sentinels (`#N/A`, `#DIV/0!`,
  `#VALUE!`, etc.) raised inside evaluation are caught at the
  factory boundary and returned as `null`. The error doesn't
  propagate to the indexer.
- **`as: SomeFieldDef` materialization.** When the raw output is
  structured, ``bxl(fx`…`, { as: Cls })`` materializes it as an
  instance of `Cls`. Uses Boxel's `getFields` when reachable;
  falls back to `Object.assign` otherwise.
- **Null-tolerant arithmetic.** `null - 5`, `5 / 0`, `null * x`,
  `null | startswith("a")` all return `null` / `false` instead of
  throwing.
- **A single-argument aggregate takes a collected array.** Function
  arguments are jq streams, so `SUM(Claims[].Paid)` calls `SUM` once per
  claim and yields one output per claim rather than a total. Collect the
  iterating argument — `SUM([Claims[].Paid])` — or supply a `schema`,
  which makes implicit iteration collect on its own
  (`SUM("Line Item"."Line Total")` compiles to
  `SUM([.lineItems[].lineTotal])`). A comma list is already collected by
  the compiler (`SUM(Paid, Reserve)` → `SUM([.paid, .reserve])`), and a
  scalar parameter must not be wrapped: `ROUND([1.234], 2)` hands an
  array to a function that wants a number.

## Mixed-syntax expressions

A single readable-syntax source can have a PascalCase head and jq
nested inside, or vice versa:

```ts
// PascalCase head + jq lowercase nested
bxl`Patients | map(select(.severity == "Critical"))`;

// jq head + PascalCase nested via the readable-syntax compiler
bxl`.patients | map({ Name: .firstName, Acuity: .severity })`;
```

Both compile fine; the PascalCase fallback runs label-by-label.

## Choosing a tag — quick matrix

| Source has…                             | `` bxl`…` `` or ``bxl(fx`…`)`` |  ``bxl(jq`…`)``  |
| --------------------------------------- | :----------------------------: | :--------------: |
| `\(.path)` interpolation                |               ✓                |        ✓         |
| PascalCase bare identifier (`Severity`) |               ✓                | ✗ (not resolved) |
| Excel comma call (`ROUND(.x, 2)`)       |               ✓                | ✗ (`;` instead)  |
| Pure jq pipe (`.x \| length`)           |               ✓                |        ✓         |
| Mixed PascalCase + jq                   |               ✓                |        ✗         |
| Hot-path performance matters            |               OK               |  ✓ (no compile)  |

If in doubt: `` bxl`…` `` is the safest default. Reach for
``bxl(jq`…`)`` only when you want to opt out of readable-syntax
compilation.

## Composing FieldDefs

A separate concern from "which tag to use": when a CardDef holds raw
inputs and threads them into one or more child FieldDefs via
`{ as: SomeFieldDef }` materialization, see
[`realm-composition.md`](./realm-composition.md) for the threading
shape (object literal whose keys match the FieldDef's `@field` names)
and the multi-stage pipeline pattern.
