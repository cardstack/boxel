---
status: proposed
date: 2026-12-18
scope:
  - packages/runtime-common/serializers/**
  - packages/runtime-common/definitions.ts
  - packages/runtime-common/definition-builder.ts
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/index-runner/**
  - packages/base/**/*.gts
  - packages/base/card-serialization.ts
---

# 065. Serialize and search a primitive field only through the platform's named serializers

A primitive field's value is stored, read back, searched and queried by one of
the serializers registered in `runtime-common/serializers`, which the field
type chooses by name, or passed through unchanged when it chooses none. No
other code changes that behavior, in a realm or in the base realm. The Node
indexer can then build a primitive's stored and search values from the
field's recorded `serializerName` alone, without loading the module that
declares the field, which ADR 064 forbids for realm code.

## 1. Decision

### 1.1. The registry is the closed set

The registry in `packages/runtime-common/serializers/index.ts` MUST be the
only code that decides how a primitive's value is serialized, deserialized,
turned into a queryable value or formatted for a query. Each serializer in it
MUST be platform code (ADR 064 §1.1) that behaves the same in Node and in the
browser. A serializer MUST NOT depend on the process's time zone or locale. A
new behavior MUST be added as a new named serializer in that
registry.

### 1.2. A primitive names one serializer or none

A field type is a primitive when it or an ancestor declares `[primitive]`. It
MAY choose a serializer with `static [fieldSerializer] = '<name>'`, where the
name is a string literal, or inherit its ancestor's choice. A primitive that
chooses none MUST pass its value through: the serialized, deserialized,
queryable and query values are the stored JSON value, unchanged. A realm module MAY declare a primitive under these rules. A
composite field that names a serializer chooses it the same way.

### 1.3. Base realm primitives don't override the hooks

A primitive in the base realm MUST NOT override `[serialize]`,
`[deserialize]`, `[queryableValue]` or `[formatQuery]`. A base primitive that
needs other behavior MUST register a serializer for it.

### 1.4. Definitions record the name

A field definition MUST record its field type's serializer name as
`serializerName`, and MUST leave it out for a pass-through primitive. The Node
definition builder MUST read the name from the string literal in the field
type's source or an ancestor's, with or without `as const`. A
`[fieldSerializer]` that isn't a string literal, or a name the registry doesn't have, MUST reject the definition.

### 1.5. The Node indexer uses the registry alone

The Node indexer MUST build a primitive's stored value, search value and query
value by calling the serializer that the field's `serializerName` names, or by
passing the value through when it has none. It MUST NOT load the field type's
module to do this (ADR 064 §1.2), and MUST NOT reimplement a serializer. The
Node definition builder MUST reject a definition that declares a field of, or
extends, a realm primitive that overrides one of the hooks §1.3 lists. Its
cards then route to the browser, or index as
`definition-unsupported` once the browser index visit is gone.

## 2. Rationale

The browser looks up the field type's named serializer in `card-api.gts` and
`card-serialization.ts` when it serializes, deserializes, builds a queryable
value and formats a query value, and falls back to pass-through when the type
names none [1][2]. Definitions record the name [3]. The realm server's query
engine reads `serializerName` from the definition and calls the registry in
Node, to format query values and to compare numbers as numbers [4]. So the
serializers run in Node, and a definition carries what Node needs to choose
one.

The registry is enough only if nothing else can change a primitive's
behavior. Node can't load a realm's field module, because that is
user JavaScript [5]. A hook a realm writes can't be reproduced in Node, so the
definition has to leave Node, while a name is data the parser reads. Because
both indexers call the same serializer code, a primitive's values match
between them by construction, and row parity (spec §5.2) has no serializer
differences to explain [6]. The spec reimplements the base realm's other hooks
natively in the Node indexer [6]. For primitives the registry is shared
code, so a base primitive with other behavior registers a serializer instead
of gaining a second implementation in the Node indexer.

Realm primitives stay allowed because one is load-bearing and runs no realm
code. The catalog's `PolicyPredicateField`, the `where` condition on an
operation grant, declares `[primitive]` and names the `policy-predicate`
serializer [7]. It must stay in the catalog [8]. Pass-through needs no name,
because it runs no code. `StringField` and the realm primitives in
`packages/experiments-realm` take that path [2].

The rule costs realms little. A December 2026 scan of the compiled modules of four
production realms, the catalog among them, found one class that declares
`[primitive]`, `PolicyPredicateField`, which names a registered serializer.
No class in them overrides any of the four hooks, on a primitive or a
composite [11]. We take that sample as enough, and don't wait on a scan of
every realm [12].

## 3. Considered options

- **Choose a primitive's behavior only by naming a registered serializer
  (chosen).** The browser and the query engine choose a primitive's behavior
  this way [1][4], and it gives the Node indexer the behavior as data.
- **Let a realm define its own primitive serializer in JavaScript.** That is
  user JavaScript, which no Node process runs (ADR 064 §1.2). Running it in a
  QuickJS sandbox would need its own ADR (ADR 064 §1.6) and a sandbox call
  for every value of that field in every row.
- **Declare primitives only in the base realm, and reject `[primitive]`
  elsewhere.** That would take the catalog's policy cards off the Node
  indexer and break them once the browser index visit is gone, and
  `PolicyPredicateField` can't move to the base realm [8]. A realm primitive
  that only names a serializer runs no realm code, so nothing is gained by
  rejecting it [9].
- **Reimplement the base primitives' hooks natively in the Node indexer.**
  That makes two implementations of one behavior that parity must hold equal,
  where a registered serializer gives one.
- **Give pass-through a registered name as well,** so every primitive records
  a `serializerName`. That changes every tab-built definition of a
  pass-through field, and definition parity compares `serializerName` [6].
  An unnamed serializer that passes values through is enough [10].

## 4. Sources

1. `packages/base/card-api.gts`: `deserialize` in `Contains` and
   `ContainsMany`, `BaseDef`'s `[serialize]`, `[formatQuery]` and
   `[queryableValue]`, and `formatQueryValue`.
2. `packages/base/card-serialization.ts`, `callSerializeHook`.
3. `packages/runtime-common/definitions.ts`, `getFieldDefinitions`.
4. `packages/runtime-common/index-query-engine.ts`, its reads of
   `serializerName` and its `formatQuery` calls.
5. ADR 064 §1.1, §1.2 and §1.6, proposed in #8278.
6. Indexing Speed Up spec: §3.1 (the invariant), §3.2.2 (class members), §3.6
   (`pristine_doc` through the named serializers, base realm hooks
   reimplemented natively), §5.1 and §5.2 (parity) and decision 6. The
   Resolved definition format, §1. The Module IR format, §2 and §3.
7. `fields/policy-predicate/policy-predicate.gts` in cardstack/boxel-catalog,
   at the revision `packages/catalog/test-subset.json` pins, and
   `packages/runtime-common/serializers/policy-predicate.ts`.
8. `AGENTS.md`, "Catalog-owned definitions".
9. Luke Melia, 2026-12-18: primitives may be declared outside the base realm,
   but serializers may not; `PolicyPredicateField` is a good example.
10. Luke Melia, 2026-12-18: an unnamed serializer being a pass-through is
    fine.
11. The Indexing Speed Up spike's export of compiled module bodies, scanned
    2026-12-18: the modules with a body in four production realms (1,458 in
    all), read with a syntax tree for computed class keys. It doesn't cover
    modules the export holds no body for.
12. Luke Melia, 2026-12-18: the sample is sufficient.

## 5. Remediation

Known gaps are listed in [remediation/065.md](remediation/065.md).
