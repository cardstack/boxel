# Boxel `<schema>` Specification (`@cardstack/schema-spec` v0.3 · `cardir/1`)

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHOULD**, and **MAY** in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174).

---

## 1. Purpose & 3-Zone `.gts` Trust Boundary

A Boxel `.gts` module that uses `<schema>` cleanly partitions execution into three honest zones:

1. **`<schema>...</schema>` (Compiled Data & Operations Plane):** Statically parsed and compiled without executing module JavaScript. Owned by the Boxel indexing worker and realm server (and, for experimental `ContractDef` targets, by the contract compiler).
2. **Enclosing `.gts` TypeScript (Client Plane):** Standard ES `import`/`export`, host chrome metadata (`static displayName`, `static icon`, `static headerColor`, format classes), real imported TypeScript decorators (`@tracked`, `@action`), and client-only methods (browser APIs, charts, interactive `this[invoke]` handlers). **MUST NEVER** be executed by the indexing server.
3. **`<template>` & `<style scoped>` (Presentation Plane):** Standard Glimmer UI templates and scoped CSS.

### Non-Negotiable Rules
1. **Bare `<schema>` Tag (`E_SCHEMA_ATTRIBUTES_FORBIDDEN`):** Opening `<schema>` tags **MUST NOT** carry attributes (no `<schema target={{...}}>` or `<schema uses={...}>`).
2. **Zero `@` Decorators Inside `<schema>` (`E_SCHEMA_DECORATOR_FORBIDDEN`) & Unchanged ESM Imports (`E_SCHEMA_UNRESOLVED_IDENTIFIER`):**
   - Every capitalized identifier inside `<schema>` (`StringField`, `NumberField`, `DateTimeField`, `Seller`, `BrandGuide`, `netDiscount`) **MUST** resolve to a real ESM `import` or module-local declaration in the enclosing `.gts` file. No magic globals.
   - Built-in `<schema>` keywords (`contains`, `linksTo`, `computeVia`, `searchable`, `unique`, `query`, `onCreate`, `map`, `op`, `as transform` / `as transact` / `as callApi` / `as create`, `fn`, `export fn`) are plain grammar keywords — **never `@decorators`**. If `@...` appears in a `.gts` file, it is always a real imported TypeScript decorator outside `<schema>`.
3. **Zero-Lie Class Boundary (`E_SCHEMA_MIXED_DECORATORS`, `E_JS_CONSTRUCTOR_MUTATES_SCHEMA`):**
   - A class declaring `<schema>` **MUST NOT** also declare legacy `@field` or `@operation` decorators outside `<schema>`.
   - A JS `constructor()` outside `<schema>` **MUST NOT** assign to any field declared inside `<schema>` (`this.<schemaField> = ...`). Server-enforced initialization **MUST** use `<schema>` defaults (`=` / `onCreate`) or `op create(...) as create`. Neither `constructor(...)` nor `init(...)` is allowed inside `<schema>`.
4. **Standard ESM Imports for Reusable BXL Helpers:** No custom `uses` clause and no `::` namespaces. Import `export fn` helpers with normal ESM `import { fnName } from './lib'` and call them with normal call syntax (`fnName(...)`).

---

## 2. The Three-Construct Core (`fields` + `op` + `fn`)

Every `CardDef`, `FieldDef`, `FileDef`, or BXL expression library uses **only three constructs** inside `<schema>`:

### 2.1 Fields (Boxel Primitives + `computeVia` + First-Class Defaults)

| Primitive | Syntax | Semantics |
| --- | --- | --- |
| **`contains`** | `name: contains<StringField> = "";` | Single embedded scalar or compound `FieldDef`. |
| **`containsMany`** | `items: containsMany<LineItemField> = [];` | Embedded array of scalars or compound `FieldDef`s. |
| **`linksTo`** | `account: linksTo<Account> searchable;` | Single reference to another saved `CardDef`. |
| **`linksToMany`** | `hosts: linksToMany<Person>;` | Array of references to saved `CardDef`s. |
| **`containsMap`** *(proposed)* | `featureFlags: containsMap<StringField, BooleanField> = false;` | Key-value mapping with optional missing-key default (nestable: `containsMap<K1, containsMap<K2, V>>`). |
| **`computeVia`** | `finalPrice: contains<NumberField> computeVia netDiscount(price, discountPct);`<br>`sellerName: contains<StringField> computeVia seller.cardTitle;`<br>`isOnSale: contains<BooleanField> computeVia(asOf: DateTimeField) => asOf < saleEndsAt;` | Read-only Readable BXL formula. The compiler automatically classifies local-only formulas (sync, zero I/O) vs. link-traversing formulas (`linkDependencies` extracted statically for automatic batch prefetch and fine-grained invalidation). There is **no `deriveVia`** keyword. Parameterized `computeVia(asOf: DateTimeField) => ...` evaluates on demand at render/query time and is never persisted stale. |

*(Experimental `ContractDef` additionally allows `containsSet<T>`.)*

#### First-Class Default Values (`=` vs. `onCreate`)
- **Pure writable defaults (`= <literal | record | array | pure BXL>`):** Evaluated both on card creation **and** when hydrating missing fields on older stored JSON cards. Pure `=` defaults **MUST NOT** call `NOW()`, `TODAY()`, `RAND()`, `actor()`, or `query` (`E_VOLATILE_IN_PURE_DEFAULT`). Unlike read-only `computeVia`, fields with `=` defaults remain **writable** once initialized (powering live-editable form suggestions like `slug` derived from `title` until touched).
- **Creation-snapshotted defaults (`onCreate <BXL or query>`):** Evaluated **authoritatively once on the Realm Server** at creation time (`POST /cards` / `create` / `transact`) and persisted into the stored card JSON — **never** re-evaluated lazily on read so historical cards never drift. Supports `actor()`, `NOW()`, `DATEADD(...)`, and `query CardType { ... }` (e.g., `theme: linksTo<Theme> onCreate query BrandGuide { filter: { eq: { isDefault: true } }, page: { size: 1 } } | .[0].theme;`), which the host UI can also preview to pre-populate "+ New Card" forms.

### 2.2 Operations (`op`) — `transform` vs. `transact` (and `name` vs. `base`)

`op` replaces `@operation`. Every operation has an invoked **name** and an optional **`as <base>`** clause (defaulting to single-card `transform`), preserving Boxel's separation between operation name and base behavior (`packages/base/operations.ts`):

- **`op name(...) { ... }` / `as transform`:** Single-card imperative mutation on `this`, written in verbatim **`@cardstack/bxl/mutation`** (`=`, `+=`, `|=`, `assert(cond, "msg")`, `[* pred]` bulk selectors, `del`, `append`, `reorder_by`, `map`/`select`/`reduce` pipes, `params("...")`, `actor()`, `realmConfig("...")`), validated directly by `prepareBxlMutation(..., { targetKind: 'card', syntax: 'readable' })`.
- **`op name(...) as transact { ... }` *(proposed)*:** Multi-card atomic transaction using structured BXL clauses (`authorize`, `let`, `assert`, `create`, `set`, `append`, `delete`, `call`, `emit`, `output`), lowered directly into Boxel's batch coordinator (`packages/runtime-common/card-operations/coordinator.ts`) for all-or-nothing multi-card commits under one lock set and one index pass.
- **`op create(...) as create { ... }`:** Specializes card creation.
- **`op name(...) as appendContainsMany { ... }`:** O(1) JSON text splice without loading the full card document.
- **`op name(...) as callApi { ... }`:** Loaderless outbound HTTP / GraphQL request routed through Boxel's key bindings and outbound guard.
- **`op name(...) as query { ... }`:** Named search query resolved from the card's lowered definition.
- **`op delete() as transform { ... }`:** Rebinds `delete` onto `transform` (soft delete).

### 2.3 Reusable BXL Helpers (`fn` / `export fn`)
1. Module-level `<schema>` blocks **MAY** export pure BXL helper functions (`export fn name(p1: Type1, ...): ReturnType => <Readable BXL>;`) and private helpers (`fn helper(...): ReturnType => ...;`).
2. **Acyclic DAG Requirement (`E_SCHEMA_CYCLIC_FN`):** The static call graph across all `fn` declarations **MUST** form a DAG (no direct or mutual recursion).
3. **Profile Inheritance (`E_VOLATILE_IN_INDEXED`):** Any `fn` called by a parameterless indexed `computeVia` **MUST** obey BXL's deterministic `derive` profile (forbidding `NOW`, `TODAY`, `RAND`, `RANDBETWEEN`).

---

## 3. Formal EBNF Grammar

```ebnf
SchemaBlock      ::= "<schema>" SchemaItem* "</schema>" ;

SchemaItem       ::= FieldDecl
                   | OperationDecl
                   | FnDecl
                   /* Experimental ContractDef-only extensions */
                   | TargetDecl
                   | SecurityDecl
                   | LifecycleDecl
                   | ConstDecl
                   | EventDecl
                   | ExternViewDecl
                   | InvariantDecl ;

FieldDecl        ::= Ident ":" FieldKindExpr Modifier* ( "=" PureDefaultExpr | "onCreate" OnCreateExpr | ComputeClause )? ";" ;

FieldKindExpr    ::= "contains" "<" TypeRef ">"
                   | "containsMany" "<" TypeRef ">"
                   | "linksTo" "<" TypeRef ">"
                   | "linksToMany" "<" TypeRef ">"
                   | "containsSet" "<" TypeRef ">"
                   | "containsMap" "<" TypeRef "," MapValueType ">" ;

MapValueType     ::= FieldKindExpr | TypeRef ;
TypeRef          ::= Ident ( "." Ident )* ;

Modifier         ::= "searchable" ( "(" ArgList? ")" )?
                   | "query" ( "{" ObjectBody "}" | "(" ArgList? ")" )
                   | "optional"
                   | ContractOnlyModifier ;

ContractOnlyModifier ::= "bits" "(" Number ")" | "immutable" | "boundedReturn"
                       | ( "seat" | "custody" | "bucket" ) ( "(" ArgList? ")" )? ;

ComputeClause    ::= "computeVia" ( "(" ParamList? ")" "=>" )? BxlExpr ;

FnDecl           ::= "export"? "fn" Ident "(" ParamList? ")" ":" ReturnTypeExpr "=>" BxlExpr ";" ;
ReturnTypeExpr   ::= FieldKindExpr | TypeRef ;
ParamList        ::= Param ( "," Param )* ;
Param            ::= Ident "?"? ":" ReturnTypeExpr Modifier* ( "=" LiteralExpr )? ;

OperationDecl    ::= "op" Ident "(" ParamList? ")" ( ":" TypeRef )? ( "as" OperationBase )? "{" OperationBody "}" ;
OperationBase    ::= "transform" | "transact" | "create" | "delete" | "update"
                   | "appendContainsMany" | "appendLine" | "read" | "query" | "callApi" ;

TargetDecl       ::= "target" Ident "{" KeyValueStmt* "}" ;
SecurityDecl     ::= "security" "{" CallStmt* "}" ;
LifecycleDecl    ::= "lifecycle" ( "(" ArgList? ")" )? "{" TransitionRule* "}" ;
TransitionRule   ::= Ident ( "," Ident )* "->" ( "terminal" | Ident ( "|" Ident )* ) ";" ;
ConstDecl        ::= "const" Ident ( ":" TypeRef )? "=" LiteralExpr ";" ;
EventDecl        ::= "event" Ident "(" EventFieldList? ")" ";" ;
ExternViewDecl   ::= "extern" "view" Ident "." Ident "(" ParamList? ")" ":" TypeRef Modifier* ";" ;
InvariantDecl    ::= "invariant" Ident "=>" BxlExpr ";" ;
```

---

## 4. `content-tag` Lowering Contract (`.gts` → TypeScript / Glint / Runtime)

A `<schema>` pre-pass runs **before** upstream `content-tag` processes `<template>`:

1. **Class-scoped `<schema>` inside `class C extends Base`:**
   - Emits typed TS member declarations on `class C` so Glint and client methods see normal properties & methods (`declare sku: InstanceType<typeof StringField>;`, `declare readonly finalPrice: InstanceType<typeof NumberField>;`, `declare isOnSale: (asOf: InstanceType<typeof DateTimeField>) => InstanceType<typeof BooleanField>;`).
   - Attaches `static readonly [Symbol.for('boxel:schema-ir')] = <compiled schema IR>;` so `getFields(C)`, client forms, and client BXL getters work identically to `@field` cards.
2. **Module-level `<schema>` (expression libraries):**
   - Emits `export declare function name(...): ...` backed by `@cardstack/bxl`, plus `export const __schemaExpressionLib = ...`.
3. **Server / Indexer Path:**
   - Parses **only** ESM `import` headers + `<schema>` blocks into compiled schema definitions, canonical BXL expressions, canonical `@cardstack/bxl/mutation` programs, and batch-coordinator plans for `transact` ops — **zero module JavaScript execution**.

---

## 5. Compliance Diagnostic Catalog (Aligned with `cardstack/card-protocol`)

| Code | Severity | Meaning |
| --- | :---: | --- |
| `E_SCHEMA_ATTRIBUTES_FORBIDDEN` | error | Opening `<schema ...>` contains attributes; `<schema>` MUST be bare. |
| `E_SCHEMA_DECORATOR_FORBIDDEN` | error | `@...` decorator syntax used inside `<schema>`; use plain `<schema>` keywords (`searchable`, `unique`, `query`, `op ... as callApi`). |
| `E_SCHEMA_PARSE` | error | Syntax error inside `<schema>` block (including banned `deriveVia`, `constructor`, `init`, or top-level `callApi`). |
| `E_SCHEMA_UNRESOLVED_IDENTIFIER` | error | Type or interface identifier inside `<schema>` (field, param, `implements`, `onCreate query`, or `transact create`) is not imported or locally declared. |
| `E_DUPLICATE_FIELD` | error | Duplicate field name declared in the same `<schema>` block. |
| `E_VOLATILE_IN_INDEXED` | error | Parameterless indexed `computeVia` calls volatile builtin (`NOW`, `TODAY`, `RAND`, `RANDBETWEEN`); use parameterized `computeVia(asOf)` or `onCreate`. |
| `E_VOLATILE_IN_PURE_DEFAULT` | error | Pure `=` default calls `NOW()`, `TODAY()`, `RAND()`, `actor()`, or `query`; MUST use `onCreate ...`. |
| `E_BXL_COMPILE` | error | Readable BXL expression failed `@cardstack/bxl` compilation or AST validation. |
| `E_BXL_MUTATION_COMPILE` | error | Single-card `transform`/`create` `op` body failed real `@cardstack/bxl/mutation` (`prepareBxlMutation`) compilation or mutation-profile validation. |
| `E_SCHEMA_CYCLIC_FN` | error | Direct or mutual recursion detected in `fn` / `export fn` call graph. |
| `E_SCHEMA_MIXED_DECORATORS` | error | Class mixes `<schema>` with legacy `@field` or `@operation` decorators. |
| `E_JS_CONSTRUCTOR_MUTATES_SCHEMA` | error | JS `constructor()` outside `<schema>` assigns to a `<schema>` field (`this.<field> = ...`). |
| `E_CARD_CONTRACT_ONLY_CONSTRUCT` | error | Contract-only construct (`target`, `security`, `lifecycle`, `seat`, `custody`, `bucket`, `bits`, `immutable`) used on a non-`ContractDef` class. |
| `E_CONTRACT_INHERITANCE_FORBIDDEN` | error | Class inherits from a `ContractDef` subclass; `ContractDef` MUST extend `ContractDef` directly. |
| `E_CONTRACT_LINKS_FORBIDDEN` | error | Off-chain link container (`linksTo`/`linksToMany`) or modifier (`unique`, `searchable`, `query`) used on `ContractDef`. |
| `E_CONTRACT_UNSUPPORTED_OP_BASE` | error | `ContractDef` operation uses a base other than `as transact`. |
| `E_CONTRACT_NON_DETERMINISTIC_DEFAULT` | error | `ContractDef` field uses server-context `onCreate` default. |
| `E_CONTRACT_IMPURE_FIELDDEF` | error | `ContractDef` references a `FieldDef` containing card-only constructs (`linksTo`, `unique`, `searchable`, `onCreate`). |
| `E_INTERFACE_CONTRACT_MISMATCH` | error | Class declaring `implements SomeInterface` is missing a required field/op or has an invalid `map` block. |
