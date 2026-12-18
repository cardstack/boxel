---
status: proposed
date: 2026-12-18
scope:
  - packages/runtime-common/serializers/**
  - packages/runtime-common/definitions.ts
  - packages/runtime-common/definition-builder.ts
  - packages/runtime-common/definition-lookup.ts
  - packages/runtime-common/index-runner/**
  - packages/base/card-api.gts
  - packages/base/card-serialization.ts
  - packages/base/base64-image.gts
  - packages/base/big-integer.gts
  - packages/base/boolean.gts
  - packages/base/code-ref.gts
  - packages/base/commands/search-card-result.gts
  - packages/base/date.gts
  - packages/base/datetime.gts
  - packages/base/email.gts
  - packages/base/ethereum-address.gts
  - packages/base/json-field.gts
  - packages/base/path-specifier.gts
  - packages/base/phone-number.gts
  - packages/base/realm-config.gts
  - packages/base/response-field.gts
  - packages/base/rich-markdown.gts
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
browser. A new behavior MUST be added as a new named serializer in that
registry.

### 1.2. A primitive names one serializer or none

A field type is a primitive when it or an ancestor declares `[primitive]`. It
MAY choose a serializer with `static [fieldSerializer] = '<name>'`, where the
name is a string literal, or inherit its ancestor's choice. A primitive that
chooses none MUST pass its value through: the serialized, deserialized,
queryable and query values are the stored JSON value, as `BaseDef`'s defaults
make them today. A realm module MAY declare a primitive under these rules. A
composite field that names a serializer chooses it the same way.

### 1.3. Base realm primitives don't override the hooks

A primitive in the base realm MUST NOT override `[serialize]`,
`[deserialize]`, `[queryableValue]` or `[formatQuery]`. A base primitive that
needs other behavior MUST register a serializer for it.

### 1.4. Definitions record the name

A field definition MUST record its field type's serializer name as
`serializerName`, and MUST leave it out for a pass-through primitive. The Node
definition builder MUST read the name from the string literal in the field
type's source or an ancestor's. A `[fieldSerializer]` that isn't a string
literal, or a name the registry doesn't have, MUST reject the definition.

### 1.5. The Node indexer uses the registry alone

The Node indexer MUST build a primitive's stored value, search value and query
value by calling the serializer that the field's `serializerName` names, or by
passing the value through when it has none. It MUST NOT load the field type's
module to do this (ADR 064 §1.2), and MUST NOT reimplement a serializer. A
realm primitive that overrides one of the hooks §1.3 lists MUST reject every
definition that reaches it. Its cards then route to the browser, or index as
`definition-unsupported` once the browser index visit is gone.

## 2. Rationale

In the browser, primitives already work this way. `card-api.gts` and
`card-serialization.ts` look up the field type's named serializer when they
serialize, deserialize, build a queryable value and format a query value, and
fall back to pass-through when it names none [1][2]. Definitions record the
name [3]. The realm server's query engine already reads `serializerName` from
the definition and calls the registry in Node, to format query values and to
compare numbers as numbers [4]. So the serializers already run in Node, and a
definition already carries what Node needs to choose one.

What the code doesn't enforce yet is that nothing else can change a
primitive's behavior. Node can't load a realm's field module, because that is
user JavaScript [5]. A hook a realm writes can't be reproduced in Node, so the
definition has to leave Node, while a name is data the parser reads. Because
both indexers call the same serializer code, a primitive's values match
between them by construction, and row parity (spec §5.2) has no serializer
differences to explain [6]. The spec reimplements the base realm's other hooks
natively in the Node indexer [6]. For primitives the registry is already
shared, so the two base primitives that still override a hook move into it
instead of gaining a second implementation.

Realm primitives stay allowed because one is load-bearing and runs no realm
code. The catalog's `PolicyPredicateField`, the `where` condition on an
operation grant, declares `[primitive]` and names the `policy-predicate`
serializer [7]. It must stay in the catalog [8]. Pass-through needs no name,
because it runs no code. `StringField` and the realm primitives in
`packages/experiments-realm` take that path today [2].

The rule costs realms little. A scan of the compiled modules of four
production realms, the catalog among them, found one class that declares
`[primitive]`, `PolicyPredicateField`, which names a registered serializer.
No class in them overrides any of the four hooks, on a primitive or a
composite [11].

## 3. Considered options

- **Choose a primitive's behavior only by naming a registered serializer
  (chosen).** It is how primitives already work, and it gives the Node
  indexer the behavior as data.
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
  That makes two implementations of one behavior that parity must keep equal,
  where a registered serializer gives one.
- **Give pass-through a registered name as well,** so every primitive records
  a `serializerName`. That changes every tab-built definition of a
  pass-through field, and definition parity compares `serializerName` [6].
  An unnamed serializer that passes values through is enough [10].

## 4. Open questions

- Does any realm outside the four scanned declare a primitive that overrides
  a hook, or names a serializer the registry lacks? The spec's first task for
  shadow module definitions, counting definitions that rely on JavaScript
  outside computed fields, scans every realm [6]. Each one it finds is a
  backlog entry the codemod can't translate.

## 5. Sources

1. `packages/base/card-api.gts`: `deserialize` in `Contains` and
   `ContainsMany`, `BaseDef`'s `[serialize]`, `[formatQuery]` and
   `[queryableValue]`, and `formatQueryValue`.
2. `packages/base/card-serialization.ts`, `callSerializeHook`.
3. `packages/runtime-common/definitions.ts`, `getFieldDefinitions`.
4. `packages/runtime-common/index-query-engine.ts`, its reads of
   `serializerName` and its `formatQuery` calls.
5. ADR 064 §1.1, §1.2 and §1.6, proposed in #8278.
6. Indexing Speed Up spec: §2.2 and §8 (the count of definitions that rely on
   JavaScript), §3.1 (the invariant), §3.2.2 (class members), §3.6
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

## 6. Remediation

Known gaps are listed in [remediation/065.md](remediation/065.md).
