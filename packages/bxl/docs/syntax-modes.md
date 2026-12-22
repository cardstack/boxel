# BXL syntax modes

BXL accepts three forms at the call site of `bxl()` / `expression()`:

1. A plain string — readable BXL syntax (default).
2. `` jq`…` `` — plain jq, readable-syntax compilation skipped.
3. `` fx`…` `` — Excel-like readable BXL, identical compilation to a
   plain string but explicit at the call site.

`bxl` is also a tag: `` bxl`Subtotal * 2` `` is the same formula as
``bxl(fx`Subtotal * 2`)``, for readable BXL that needs no options.
A JavaScript `${…}` inside it is a type error (and throws if it runs);
BXL's own `\(…)` interpolation is kept verbatim. Plain jq and
`{ as }` use the call form.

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
import { bxl, expression, fx, jq } from '@cardstack/bxl';
```

A realm that carries its own uploaded bundle imports that bundle by
relative path instead (`from '../bxl'`); everything below applies the
same either way.

`expression` is the same compute factory as `bxl` / `expr`; it returns
a function shaped for `computeVia`. The factory validates the source against
the `derive` execution profile when it is constructed, so non-deterministic
or request-scoped expressions are rejected before Boxel runs the field.

```ts
@field total = contains(NumberField, {
  computeVia: bxl`Subtotal * 2`,
});

@field subtotal = contains(NumberField, {
  computeVia: expression(fx`SUM([LineItems[].Amount])`),
});

@field slug = contains(StringField, {
  computeVia: expression(jq`.title | ascii_downcase | gsub("[^a-z0-9]+"; "-")`),
});

@field tax = contains(NumberField, {
  computeVia: expression('ROUND(Subtotal * TaxRate / 100, 2)'),
});

@field statusPanel = contains(RegularStatusField, {
  computeVia: expression(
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

Use no tag or `fx` for readable BXL: labels, PascalCase fallback, and
Excel comma-call syntax are enabled. Use `jq` for plain jq: no readable
rewrite, no label fallback, and jq syntax stays exact. The `as` option
is optional for scalar values and normal declared field classes. Add it
when a structured result should be materialized as a more specific
FieldDef or subclass, such as `contains(RegularStatusField, {
computeVia: expression(..., { as: IcuStatusField }) })`, so Boxel uses
the subclass instance for serialization and rendering.

The derive profile applies to all three source forms. It allows deterministic
record-local computation, including arrays, filters, optional access, Excel
helpers, and object shaping. It rejects volatile calls (`NOW`, `RAND`, `now`),
request/mutation context (`@User`, `$new`, `$old`), authored jq `try` /
`catch`, recursive `def` helpers, `error`, and runtime metadata helpers.

## The decision tree

```
Is the source pasted from Excel, or does it use Excel
function names (SUM, ROUND, IF, IFS)?
  └─ yes → plain string, or fx`…` for clarity
  └─ no
     │
     Does the source use `\(…)` jq interpolation?
       └─ yes → jq`…`        (preserves the backslash through JS escape)
       └─ no
          │
          Does the source mention bare PascalCase identifiers?
            └─ yes → plain string  (the fallback resolves them to camelCase)
            └─ no  → either jq`…` (faster, no readable-syntax compile)
                            or plain string (still works, no-op)
```

## Mode by mode

### Plain string — readable BXL

```ts
expression('Severity == "High"');
expression('ROUND(Subtotal * "Tax Rate" / 100, 2)');
expression('if .dischargeDate then "discharged" else "active" end');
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

- **`\(…)` interpolation**: a regular JS string literal silently
  drops the backslash. Use `` jq`…` `` instead.
- **Excel `IF` vs jq `if`**: BXL's compiler is case-sensitive at
  the dispatch boundary. `IF(cond; t; f)` is the Excel function;
  `if cond then … end` is the jq construct. Don't mix them in one
  source.

### `` jq`…` `` — plain jq

```ts
expression(jq`"\(.bpSystolic)/\(.bpDiastolic)"`);
expression(
  jq`if .severity == "Critical" then { tone: "red" } else { tone: "blue" } end`,
);
expression(jq`.medications | map(.name)`);
```

The compiler:

- skips the readable-syntax pass entirely;
- hands the source straight to the jq parser.

Use when:

- The source uses `\(…)` interpolation. Backticks preserve the
  backslash through JS string escaping; a regular string literal
  would silently drop it.
- You're already writing pure jq and don't want readable-syntax
  surprises (e.g. PascalCase fallback turning a jq variable name
  into a path).
- You want a small per-call performance win — skipping the
  compile step is cheaper.

Watch for:

- **PascalCase identifiers**: bare `Severity` won't resolve to
  `.severity` here. Write `.severity` directly.
- **Excel function names**: `SUM`, `ROUND`, `IF` aren't jq builtins.
  If you need them, use a plain string or `` fx`…` ``.

### `` fx`…` `` — explicit Excel-like BXL

```ts
expression(fx`ROUND(Salary / 2080, 2)`);
expression(fx`PatientId & " — " & FirstName & " " & LastName`);
expression(fx`SUM([Patients[].Billing.RoomCharge])`);
```

The compiler treats `` fx`…` `` exactly like a plain string —
readable-syntax compilation runs, Excel functions and PascalCase
fallback are in play. The only difference is that the tag makes the
intent obvious at the call site.

Use when:

- The same .gts file mixes `jq` and `fx` sources and you want the
  casing/PascalCase intent to be explicit.
- You're reaching for the spreadsheet `fx` mental model.

## Cross-cutting behaviors (all modes)

These apply regardless of the tag:

- **Excel-error tolerance.** Sentinels (`#N/A`, `#DIV/0!`,
  `#VALUE!`, etc.) raised inside evaluation are caught at the
  factory boundary and returned as `null`. The error doesn't
  propagate to the indexer.
- **`as: SomeFieldDef` materialization.** When the raw output is
  structured, `expression(..., { as: Cls })` materializes it as an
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
expression(fx`Patients[Severity = "Critical"][.icuAdmissionDate != null]`);

// jq head + PascalCase nested via the readable-syntax compiler
expression(fx`.patients | map({ Name: .firstName, Acuity: .severity })`);
```

Both compile fine; the PascalCase fallback runs label-by-label.

## Choosing a tag — quick matrix

| Source has…                             |   Plain string    |   `` jq`…` ``    |    `` fx`…` ``    |
| --------------------------------------- | :---------------: | :--------------: | :---------------: |
| `\(…)` interpolation                    | ✗ (escape gotcha) |        ✓         | ✗ (escape gotcha) |
| PascalCase bare identifier (`Severity`) |         ✓         | ✗ (not resolved) |         ✓         |
| Excel function (`ROUND`, `IFS`)         |         ✓         |        ✗         |         ✓         |
| Pure jq pipe (`.x \| length`)           |         ✓         |        ✓         |         ✓         |
| Mixed PascalCase + jq                   |         ✓         |        ✗         |         ✓         |
| Hot-path performance matters            |        OK         |  ✓ (no compile)  |        OK         |

If in doubt: **plain string** is the safest default. Reach for
`` jq`…` `` only when you need the backslash preserved or you want
to opt out of readable-syntax compilation.

## Composing FieldDefs

A separate concern from "which tag to use": when a CardDef holds raw
inputs and threads them into one or more child FieldDefs via
`{ as: SomeFieldDef }` materialization, see
[`realm-composition.md`](./realm-composition.md) for the threading
shape (object literal whose keys match the FieldDef's `@field` names)
and the multi-stage pipeline pattern.
