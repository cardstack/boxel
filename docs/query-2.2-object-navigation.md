# Query 2.2: Pure-jq BXL Object-Database Queries, Field-Type Polymorphism & Semver Search

Query 2.2 extends Query V2 with pure-jq / BXL object-database filtering (`filter: { expression }`) paired with compile-time type aliases (`types: { ... }`), backed by 67 machine-checked Lean 4 proofs (`0 sorryAx`) in `packages/query-verification/lean/QueryV2/ObjectModel.lean`.

## 1. Compile-Time Type Aliases (`types`) & Semver Resolution

Every type alias in `types` resolves once at the request boundary through `resolveTypeReferences` (`packages/runtime-common/query-v2/type-reference.ts`) into canonical `internalKeyFor` RRI/URL strings:

- **Mapped/system realms:** `@cardstack/base/card-api/CardDef`
- **User/org realms:** `https://example.test/sample-user/museum/visual-art/VisualArt`
- **Four universal roots built in:** `BaseDef`, `CardDef`, `FileDef`, `FieldDef` (no alias needed).
- **Strict collision prevention:** Undeclared bare type names in `is(...)`, `exact(...)`, `extends(...)`, or `fields(...)` are refused (`invalid-type`), preventing cross-realm or cross-version collisions.
- **Two-phase semver range expansion:** Versioned ranges (`"@cardstack/contracts@^2.0.0/money#MoneyField"`, `"@openkit/controls@<1.4.1/dropdown#DropdownField"`) resolve at compile time via `semver.satisfies` over the indexed package-version catalog into the exact finite concrete set $S$ of immutable versioned type IDs (zero semver parsing in Postgres).
  - Unsatisfied ranges ($S = \emptyset$) compile deterministically to `FALSE` and report `meta.warnings` (`unsatisfied-version-range` / `prerelease-excluded`).
  - `meta.resolvedTypes` stamps the exact concrete version IDs that answered the query.
  - Prerelease opt-in uses `{ "ref": "...", "includePrerelease": true }`.

## 2. Pure-jq BXL Object-Predicate Syntax (`filter: { expression }`)

Canonical expressions are **valid jq** (double-quoted strings, `==`, `| not`, `contains(...)`, `[] | select(...)`) with zero SQL leakage (`LIKE` / `%` are never required). Readable BXL (`fx`) sugar (`[pred]`, `not ...`) lowers to the exact same AST and SQL.

| Primitive                  | Canonical Pure-jq Form                                                                          | Postgres Index Lowering                                             |
| :------------------------- | :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------ |
| Polymorphic (`<= T`)       | `is(T)` / `is(T1, T2)`                                                                          | `card_meta.types && ARRAY[...]::text[]`                             |
| Exact (`= T`)              | `exact(T)` / `exact(T1, T2)`                                                                    | `card_meta.primary_type = ANY(ARRAY[...]::text[])`                  |
| Strict subclasses (`< T`)  | `extends(T)`                                                                                    | `card_meta.types && $S AND NOT (card_meta.primary_type = ANY($S))`  |
| Substring match            | `.department.name \| contains("Ancient")`                                                       | `ILIKE` / trigram index                                             |
| Negation                   | `(is(Jewelry) \| not)`                                                                          | `NOT (...)`                                                         |
| Cross-module `FieldDef`    | `fields(Engine)[] \| select(.horsepower >= 300)`                                                | `card_field_types` seek + cross-type `boxel_index_values`           |
| Breaking semver evolution  | `(fields(Money1)[] \| select(.value >= 1000)) or (fields(Money2)[] \| select(.amount >= 1000))` | Union of `card_field_types` seeks                                   |
| Multi-field tag search     | `(.tags, .keywords, .categories)[] \| select(. == "q4-audit")`                                  | `boxel_index_values` cross-type `(realm_id, path_id, txt, card_id)` |
| Single/multi-hop `linksTo` | `.artist.nationality == "Japanese"`                                                             | Bottom-up reverse semi-join on `card_links_reverse_idx`             |
| Polymorphic `linksToMany`  | `.attachments[] \| select(is(VideoFile, Pdf) and (._title \| contains("Q4")))`                  | `card_links` + `card_meta.types` semi-join                          |

## 3. Physical Index Tables (Fixed Schema, Zero Per-Type DDL)

1. **`card_meta`** (`types TEXT[]`, `primary_type TEXT`, `field_types TEXT[]`, plus compact covering B-trees and partial GIN indexes)
2. **`card_field_types (realm_url, field_type, field_path, url, type)`**
3. **`card_links (realm_url, src_url, src_type, field_path, dst_url)`** + **`card_links_reverse_idx`**
4. **`boxel_index_values`** cross-type indexes `(realm_id, path_id, txt, card_id)` and `(realm_id, path_id, num, card_id)`
