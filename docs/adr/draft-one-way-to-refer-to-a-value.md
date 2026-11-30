---
status: proposed
date: 2026-11-29
scope:
  - packages/bxl/**
  - packages/base/operations.ts
  - packages/runtime-common/query-grammar.ts
  - packages/runtime-common/query-syntax.ts
  - packages/runtime-common/binding-reference.ts
  - packages/runtime-common/invalidation/**
---

# Draft. Refer to a value one way in every declaration: `.field` for the subject, `$name` for a binding

Draft, unnumbered. Of its scope, `query-grammar.ts`, `query-syntax.ts` and `binding-reference.ts` are Query V2's and do not exist on main's query engine yet; the live-query parameters in `packages/runtime-common/invalidation/live-queries.ts` follow it.

A declaration that is data (a derived field, a query, a card operation, a contract operation, a policy predicate) has to say where its values come from. Boxel has grown three spellings for that. They agree more than they look, and this records the one rule under them so the next surface, starting with parameters on queries, does not add a fourth.

## 1. Decision

### 1.1. The subject is `.field`

A program MUST read the value it is evaluated over as `.path`. In BXL's formula dialect a bare field label is the same thing: it compiles to `.path`.

The subject depends on the declaration and each surface MUST state it: a row for a query's expression and for a derived field's transform, the contract for a contract operation, the card for a same-card computed.

### 1.2. A binding is `$name`

A value bound by name MUST be read as `$name`, and a path on it as `$name.path`. Parameters, `let` bindings and reserved names share one namespace. A declaration that binds one name twice MUST be refused.

### 1.3. `$this` is the holder, where the holder is not the subject

`$this` MUST mean the card that holds the declaration, and is available only where that card is not the subject: a query-backed field, a derived field's query. A surface whose holder is its subject has no `$this`.

### 1.4. Parameters are declared with field types

A declaration that takes parameters MUST declare them as `params: { name: FieldType }`, with field classes or link types, and read each as `$name`.

### 1.5. Values are bound, never spliced

Substitution MUST bind a value to a name. It MUST NOT build a program or a query by inserting text. The `bxl` tag takes no interpolations for this reason, and a declaration stays the same data whatever it is bound to.

### 1.6. In a JSON value, only a declared name is a reference

Inside a query's JSON, a string is a reference only when it is `"$name"` or `"$name.path"` and that name is declared or reserved. Every other string is text. `{ "$literal": … }` writes text that would otherwise read as a reference.

### 1.7. The caller is `actor()`

The invoking user MUST be read as `actor()`.

### 1.8. Older spellings stay readable

`params('name')` and `instance('field')` in card operations MUST keep working and SHOULD lower to the same references as `$name` and `.field`. A new surface MUST NOT introduce another spelling.

## 2. Rationale

Queries are about to take parameters so that two tabs asking for the same thing hold one query. The first sketch invented `$param.p1`. Contract operations already had the answer: `params` typed by fields, `$name` for a parameter or a `let` binding, `.field` for state, no interpolation. Query V2's `let` bindings are already `$name`, and its expressions are BXL formulas whose bare labels compile to `.field`. A derived field's transform is already `map(.seats) | add`, with `$today` as a reserved binding. Written down, the rule turns out to be what three of the four surfaces do.

One rule also serves the aim of the Lattice add-on series: one lowering and one matcher for every declaration that names what it reads.

## 3. Considered options

- **`.field` and `$name`, with `$this` for a separate holder.** Chosen. It is jq's own convention, BXL already implements it, and it needs no change to contracts, queries or derived fields.
- **A function for each kind of reference (`params('x')`, `instance('f')`).** What card operations do. It needs an import per kind and cannot be written inside a JSON query or a formula string.
- **A prefix per source (`$param.x`, `$let.x`, `$this.x`).** Says where a value came from at every use. Rejected: the declaration already says it once, and it makes a shape depend on how a value was supplied.
- **`$this.field` everywhere, no `.field`.** Uniform, but wrong for a transform over rows, where the row and the holder are different cards and both are needed.

## 4. Consequences

A query can be lifted into a shape and its arguments without new syntax. A named query, a lifted ad-hoc query and a derived field's query are the same form. Card operations carry two spellings until the older one is retired, which this does not require.

## 5. Sources

- `contract-api.gts` and `samples/certified/01-milestone-bounty-escrow-v2.gts` in the staging realm `ctse/contractdef`: `params`, `$name`, `.field`, `actor()`, and the `bxl` tag's refusal of interpolations.
- `docs/search.md` on the Query V2 work, sections "Bindings", "Query-backed fields" and "Ranking by an expression": `let` as `$name`, `$this`, `$literal`, expressions in BXL's score profile.
- The `bxl-authoring` skill: a bare label in the formula dialect resolves to `.field`.
- The `card-operations-authoring` skill: `params()`, `instance()`, `actor()`.
- Chris Tse, 2026-11-29: a query's parameters must share ContractDef's BXL substitution.

## 6. Open questions

- The reserved names. `$this`, `$literal` and `$today` exist. Is the set closed, and who may add to it?
- Whether a parameter may shadow a `let` binding of the same name, or is refused as §1.2 says. Contract operations were not checked for this.
- Whether a server-lifted ad-hoc query names its parameters from field paths (`$channel_id`), and what it does when two clauses read one path.
- Policy predicates and realm policy `where` clauses were not read for this draft.

## 7. Remediation

- `packages/base` card operations: `params()` and `instance()` are a second spelling (§1.8). Leave, or accept `$name` and `.field` beside them.
- Query grammar: no `params` member yet (§1.4). To be added with named and lifted queries.
- Not surveyed: `packages/bxl` profiles, policy predicates.
