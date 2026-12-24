# Computed Fields

When any field consumed by the computed field changes, the value will [rerender](./card-rendering.md#re-rendering-process).

Computed fields are evaluated on demand when they are accessed. Until the next microtask checkpoint, repeated reads share a single evaluation, so a template that reads a computed in several places runs its formula once:

- A computed re-evaluates when a tracked input changes. This includes a read right after the write (`card.firstName = 'Ada'` followed by `card.fullName`).
- An input read without tracking, such as a plain object property, can be served from the first read until the next microtask checkpoint.
- Every reader in that window gets the same value. Copy it before mutating it in place, for example `[...this.args.model.days].sort(...)` rather than `this.args.model.days.sort(...)`.

## Supported Field Types

Computed fields can be applied to `contains`, `containsMany`, `linksTo`, and `linksToMany` field types. In addition to linking to or containing card fields, a card can have a “computed” field. Its `computeVia` is a formula in [BXL](../packages/bxl/README.md), Boxel's expression language, and its value updates when its constituent fields change. [Card definition syntax](card-definition-syntax.md#computed-fields) says which forms a formula may take.

```typescript
import { bxl } from '@cardstack/bxl';

export class Person extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);

  @field fullName = contains(StringField, {
    computeVia: bxl`CONCAT(FirstName, " ", LastName)`,
  });
}
```

For a person whose `firstName` is `Ada` and `lastName` is `Lovelace`, `fullName` is `Ada Lovelace`. A formula names a field in PascalCase, and `CONCAT` leaves out an empty one.

The field can be used in a template like any other:

```handlebars
<template>
  <h1><@fields.fullName /></h1>
</template>
```

When any field consumed by the computed field changes, the value will [rerender](./card-rendering.md#re-rendering-process).

Computed fields are eagerly evaluated, they do not need to be consumed for `computeVia` to run.

## Computed `linksTo` and `linksToMany`

While `computeVia` can currently only be applied to `contains`/`containsMany` fields, there’s a plan to let it work for `linksTo` and `linksToMany` in the future.
