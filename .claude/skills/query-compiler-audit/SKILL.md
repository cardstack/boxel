---
name: query-compiler-audit
description: Run the 4-pillar Query 2.2 compiler security, semantic, SQL AST, EXPLAIN plan, and Z3 formal equivalence audit. Use before merging any PR touching packages/runtime-common/query-engine/, index-query-engine.ts, search-entry.ts, or query.ts.
---

# Query 2.2 Compiler Audit (`query-compiler-audit`)

Valid SQL is not necessarily correct SQL, and correct SQL is not necessarily secure SQL. This skill runs a 4-pillar verification harness over the entire Query 2.2 compilation pipeline (Wire JSON / BXL DSL → Parser → AST → IR / `narrow-meta-rewrite` → PostgreSQL `value_store` / `search_doc` / SQLite → Execution).

## The 4 Audit Pillars

### Pillar 1 — Surface Conformance, Differential Fuzzing & Real-CardDef Corpus

- **Live registry coverage gate** (100% of `SEARCH_ENTRY_QUERY_MEMBERS` and `FILTER_OPERATORS`):
  ```bash
  node --experimental-strip-types scripts/query-2.2-conformance.test.mjs
  ```
- **Real-Postgres differential fuzzer + algebraic laws + filter regressions** (`Oracle == value_store+card_meta == search_doc+boxel_index`, Excluded Middle, Type Partition, Facet Conservation, Collapse Bounds, Pagination Disjointness):
  ```bash
  cd packages/realm-server && TEST_FILES=query-2.2-differential-fuzz-test,query-2.2-corpus-conformance-test,query-2.2-synthetic-realm-corpus-test mise exec -- pnpm test
  ```

### Pillar 2 — Independent PostgreSQL SQL AST & Tenant-Isolation Static Gate

Parses every emitted SQL statement independently via `sql-parser-cst` (`dialect: 'postgresql'`) and enforces:

1. Valid PostgreSQL syntax and single-statement output (`statements.length === 1`).
2. Zero SQLi leakage (hostile payloads appear only in `$N` bound parameters; zero DDL/DML keywords).
3. Mandatory tenant/realm isolation on every alias referencing `card_meta`, `card_field_types`, `card_links`, `boxel_index`, `boxel_index_values`, `card_passages`, or `card_embeddings`.
4. Byte-for-byte compilation determinism.

```bash
node --experimental-strip-types scripts/query-2.2-sql-ast-audit.test.mjs
```

### Pillar 3 — Real-Postgres `EXPLAIN (FORMAT JSON)` Plan & Index Utilization Audit

Seeds 1,000 rows, runs `ANALYZE`, and asserts on live PostgreSQL plans:

1. No `Seq Scan` on `boxel_index_values` for selective numeric/text predicates.
2. `card_meta` narrow rewrite active on eligible polymorphic & text queries.
3. Bounded plan node count (`<= 60`) for facets + `collapse` + `blend`.

```bash
cd packages/realm-server && TEST_FILES=query-2.2-explain-plan-audit-test mise exec -- pnpm test
```

### Pillar 4 — Z3 SMT Formal Equivalence & Soundness Prover

Uses Z3 to formally prove (UNSAT for any counterexample) over ALL possible values, NULLs, missing fields, and plural arrays:

- `T1`: `!=` := `NOT (==)` complementarity + non-vacuous disproof of naive `EXISTS(x != v)`.
- `T2`: `is(T) <=> exact(T) ⊔ extends(T)` type partition soundness.
- `T3`: De Morgan & postfix `| not` equivalence.
- `T4`: BXL numeric range <=> JSON `range` equivalence (including NULL).
- `T5`: `narrow-meta-rewrite` equivalence under `sync_card_meta` trigger invariants.

```bash
node scripts/query-2.2-z3-audit.mjs
```

## Full Audit Checklist

Run all 4 pillars + linter/type-checker before any Query 2.2 merge:

1. `node --experimental-strip-types scripts/query-2.2-conformance.test.mjs`
2. `node --experimental-strip-types scripts/query-2.2-sql-ast-audit.test.mjs`
3. `node scripts/query-2.2-z3-audit.mjs`
4. `cd packages/realm-server && TEST_FILES=query-2.2-synthetic-realm-corpus-test,query-2.2-differential-fuzz-test,query-2.2-explain-plan-audit-test,query-2.2-corpus-conformance-test,query-2.2-retrieval-test,query-2.2-value-store-test,query-2.2-plan-operators-test,query-2.2-facets-integration-test,query-2.2-integration-test,assert-query-validation-test,search-entry-test mise exec -- pnpm test`
5. `cd packages/runtime-common && mise exec -- pnpm lint`
6. `cd packages/realm-server && mise exec -- pnpm lint`
