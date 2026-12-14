# `@cardstack/schema-spec`

Normative specification, static compliance suite, legacy `@field` → `<schema>` codemod, `content-tag` TypeScript/Glint lowerer, and legacy-vs-`<schema>` parity suite for Boxel `.gts` modules (`CardDef`, `FieldDef`, `FileDef`, reusable BXL `export fn` expression libraries, and experimental `ContractDef` targets).

## Quickstart (Node >= 24)

```bash
# Run full compliance, codemod, and parity test suite
node --test packages/schema-spec/tests/*.test.ts

# Check compliance on any .gts files or directories
node packages/schema-spec/bin/schema-check.ts packages/schema-spec/fixtures/positive

# Dry-run legacy @field -> <schema> codemod on real Boxel cards
node packages/schema-spec/bin/schema-codemod.ts --dry-run packages/experiments-realm/crm/contact.gts

# Run legacy-vs-<schema> schema & BXL evaluation parity suite
node packages/schema-spec/bin/schema-parity.ts
```

## Package Layout

- [`SPEC.md`](./SPEC.md) — Normative specification (BCP 14), full EBNF grammar, zero-`@` 3-construct core (`fields` + `op` + `fn`), first-class `=` / `onCreate` defaults, `transform` vs. `transact`, and diagnostic catalog.
- `src/scanner.ts` — Parse-only `.gts` `<schema>` extractor and ESM import binder (zero JS execution).
- `src/parser.ts` — Recursive-descent parser for bare `<schema>` blocks (zero `@` decorators, `computeVia`, `=` / `onCreate` defaults, `op ... as <base>`, `export fn`, plus experimental `ContractDef` extensions).
- `src/compliance.ts` — Static compliance checker (bare `<schema>`, zero `@` inside `<schema>`, ESM import hygiene, automatic `linkDependencies`, pure vs. `onCreate` default safety, acyclic `fn` DAG, `@cardstack/bxl` expression + `@cardstack/bxl/mutation` `prepareBxlMutation` validation, `transact` create type-checking, and zero-lie class checks).
- `src/lower-ts.ts` — `content-tag` pre-pass lowering `<schema>` to Glint TS `declare` stubs, runtime `[SCHEMA_IR]` descriptors, and loaderless `Definition` JSON.
- `src/codemod.ts` — Automated legacy `@field` `.gts` → zero-`@` `<schema>` codemod (preserving ESM imports, `<template>`, `<style scoped>`, and client methods).
- `src/parity.ts` — Parity harness comparing legacy `@field` AST extraction + JS reference outputs against `<schema>`-compiled `Definition` JSON + live `@cardstack/bxl` evaluation.
