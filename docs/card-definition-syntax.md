# Card definition syntax

This is the reference for what a card or field definition may contain. A definition is TypeScript that uses the card API's decorators, but only part of TypeScript is allowed in the places that decide what a card stores and how it is searched. The realm server reads those places with a parser and never runs them, so each has to be written in a form the parser can read. Everywhere else, such as in templates and methods, any JavaScript is fine.

[ADR 066](adr/066-write-card-definitions-in-a-lint-enforced-subset-of-typescript.md) holds the rules this page explains, and the reasons for them.

## Which rollout stage this describes

> [!NOTE]
> This page describes **stage 1**. The browser still indexes every card, lint reports none of these codes yet, and a form this page calls rejected still works, unless its entry says it fails in the browser too.

| Stage               | A definition that uses a rejected form                                     | Lint             |
| ------------------- | -------------------------------------------------------------------------- | ---------------- |
| **1. Shadow (now)** | Works. The browser indexes its cards.                                      | Silent           |
| 2. Browser fallback | Works. The browser indexes its cards, and Node indexes the others.         | Warns            |
| 3. Node only        | Its cards become error rows, which keep showing their last indexed values. | Reports an error |

The realm server never refuses to save a module because of its syntax, in any stage.

One setting, `INDEXING_STAGE`, holds the stage for an environment: `shadow`, `browser-fallback` or `node-only`. Lint takes its severity from it, both in an editor and in the realm server's `_lint` endpoint, which the Boxel CLI and code mode call. When it isn't set, the stage is `shadow`.

## How to read a lint message

A lint message says what to change, then gives the reason code and a link to the code's entry on this page:

> `computeVia` must be a BXL formula written here with `bxl`, not a function, a constant or a bare `fx` or `jq` literal. (js-compute: https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#js-compute)

Messages come from the ESLint rule `@cardstack/boxel/definition-syntax`. It reports on one module at a time, and of its classes only what its exported definitions use. The `_lint` endpoint also looks up what that module's definitions import, to judge their parents, field types and helpers. An editor doesn't. Lint says nothing of an import it can't follow, so a module with no messages can still use a rejected form. [What lint can't tell](#what-lint-cant-tell) says when.

A message about what a formula says points at the word at fault, or at the whole formula or helper when lint can't tell which word that is.

Through Boxel's MCP connector, `boxel_create_files` and `boxel_edit_file` save the module and return these messages in the answer's `definitionSyntax`. A module lint skipped, as too large or for want of memory, is named in `notLinted` instead, with the reason in its `message`. `boxel_create_files` lints every file before it saves any, so it doesn't check what a file imports from another file created in the same call.

Where a message appears depends on where the problem is and on what lint can fix:

- A fault inside a helper is reported in the helper's own module when a computed field there uses it, and once however many do. When the helper comes from another module, the fault is reported at the helper's key in `bxl.with` too, and most of those messages start with `In the helper`. Fix it in the helper's module.
- What is wrong with a class in another module, such as an `extends` or a `displayName` that can't be read, is reported only in that module, though it affects each definition that uses the class. So is a helper exported under another name than its `def`.
- `bxl-string-form` is fixed in the source lint returns when the text can move into a template literal unchanged, and isn't reported then. An assistant's `run-realm-code` script saves that source, and code mode puts it in the editor when you run **Format with Boxel**. The Boxel CLI saves it only with `boxel file lint --fix`, without `--json`. Otherwise it reports the problem and marks it `[fixable]`. When the message stays after a fix, rewrite the formula by hand.

### In the Boxel CLI

`boxel lint` checks a realm, or one file in it, and `boxel file lint` checks one file, which can be a local one. Both give each problem on this page at its line in the file as it is, whether or not the file is formatted:

> warning 10:56 A BXL formula must be a tagged literal: … (bxl-string-form: https://…#bxl-string-form) (@cardstack/boxel/definition-syntax) [fixable]

- `boxel file lint --fix` repairs the problems marked `[fixable]`, and fixes and formats the rest of the file. It then lists what is left, at the lines of the file it saved. That can include a problem not listed before: what is wrong inside a formula written as a string is reported only once the formula is a tagged literal. When a problem is marked, the output ends with this command.
- Messages from other lint rules keep the lines of the text after fixing and formatting.
- A warning leaves the exit code at 0.
- With `--json`, each of these problems also has its `code`, its `url` and `fixable`, and the result has the `stage`. At `shadow` the rule is off, so no problem listed doesn't mean there is none. With neither `stage` nor `definitionsNotChecked`, the realm server doesn't have the check: the lines are those after fixing and formatting, and what a fix would repair isn't listed. (`boxel lint` also gives neither for a realm with no modules.)
- When a file can't be checked as it is, for example because it imports a name twice or doesn't import `field`, `definitionsNotChecked` in the JSON says why, and so does a note on stderr unless a listed message already does. Any of these problems listed for that file are at their lines after fixing and formatting.

`boxel realm push` checks the `.gts` and `.ts` files it is about to upload, and no others. It prints each problem on stderr at its line in the local file, then uploads as usual: a problem never stops a push or changes its exit code. `--dry-run` prints them too.

- It prints the first 20 problems and the total. `boxel lint` lists the rest once the files are uploaded. After a dry run, `boxel file lint` lists those of one local file.
- When some files can't be checked, or the check runs out of time, a line for each reason says how many files it covers and names the first, and the push goes on. The realm server has 10 seconds to give its first answer, and the whole check has 30.
- When a file it is about to upload changes on the realm during the check, the push stops before it writes anything, as for any file changed on both sides. A push with `--force` or `--changed-since`, or with no earlier pull or push to compare against, skips that comparison.
- What a file imports is judged by the modules the realm holds before the push. When both files are in the push, lint the importing one again afterwards.
- It says nothing when the rule is off or the realm server doesn't have the check.

### What lint can't tell

The `_lint` endpoint reads the modules a definition's imports lead to as they are saved in their realms. It says nothing of an import when:

- the module isn't saved yet, so save the modules a file imports from before you lint it
- you may not read the module, or one it re-exports from or extends a class from
- a module on the way doesn't parse or doesn't export the name, or a class in one leads back to itself through what it extends
- the lookup takes longer than five seconds, or a realm answers one of its reads with an error, in which case nothing that needs another realm module is reported, and `importsNotChecked` in the result says why
- the lint is part of an automation run, whose own writes are staged, so the modules the realm serves may not be the ones it would import
- it is a class of the base realm, since nearly all of those can be a parent or a field type. `contains(Component)` can't, and lint doesn't say so.

An editor looks up no realm module. It reports a class or helper that comes from a package or a module the app provides, since the import alone shows that. It says nothing of one imported from a URL, such as a CDN's, because a realm's module has a URL too.

Of a formula that passes a helper lint couldn't look up, it reports only what is wrong whatever the helper is, such as a call to `NOW()` in the formula. It doesn't report a fault inside the helper, a call to it with the wrong number of arguments, or a second helper it needs. Only a lookup that was given up on is mentioned, in `importsNotChecked`: lint again in a moment, and the imports may be checked. The Boxel CLI says so in a note, and Boxel's MCP connector names the file in its answer's `importsNotChecked`.

### Checking a file without changing it

`_lint` normally fixes and formats the source, then lints the result. The lines it reports are those of the text it returns, and it leaves out what it fixed. That suits a tool that saves the returned text. A tool that doesn't asks for a check instead, with `_lint?check=definitions`:

|                      | `_lint`                      | `_lint?check=definitions`                               |
| -------------------- | ---------------------------- | ------------------------------------------------------- |
| Changes the source   | Fixes and formats it         | Never                                                   |
| Lines and columns    | Those of the text it returns | Those of the source it was sent                         |
| Reports              | Every lint rule              | The codes on this page, or why it can't read the source |
| A problem it can fix | Fixed, and not reported      | Reported, with `fixable: true`                          |
| Reason code and link | In the message               | In the message, and as its `code` and `url`             |
| Stage                | Not given                    | `stage`, one of the values of `INDEXING_STAGE`          |

A source can't be read when it doesn't parse, or when it uses a platform name that it doesn't import and that `_lint` would import for it, such as `field` or `StringField`. `Component` and `enumConfig` are exceptions, because no definition is read from them. The check then gives only that reason, as an error with no `code`.

A check in stage 1 reports none of the codes. An answer with no `stage` came from a realm server that doesn't have the check, and holds an ordinary lint. A source too large to lint gets the same warning either way.

## How to read an entry

Each rejected form has one reason code, and each code has an entry on this page: the rule, an allowed example, a rejected example and the fix. The code is the entry's heading, so `#js-compute` links to the entry for `js-compute`. Codes never change meaning.

Every example starts with these imports, which it leaves out. Imports from anywhere else are written in the example.

```ts
import {
  CardDef,
  FieldDef,
  contains,
  containsMany,
  field,
  linksTo,
  linksToMany,
} from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { bxl, fx, jq } from '@cardstack/bxl';
```

An example that needs a second module names each one in a comment on its first line.

## At a glance

```gts
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import { Component } from '@cardstack/base/card-api';
import { Customer } from './customer';

const InvoiceIcon = <template>
  <svg viewBox='0 0 24 24' ...attributes><path d='M4 4h16v16H4z' /></svg>
</template> satisfies TemplateOnlyComponent<{ Element: SVGSVGElement }>;

const InvoiceStatus = enumField(StringField, {
  options: ['draft', 'sent', 'paid'],
});

export class Invoice extends CardDef {
  static displayName = 'Invoice';
  static icon = InvoiceIcon;

  @field customer = linksTo(() => Customer, { searchable: true });
  @field status = contains(InvoiceStatus);
  @field subtotal = contains(NumberField);
  @field taxRate = contains(NumberField, {
    description: 'A percentage, such as 8.25',
  });
  @field total = contains(NumberField, {
    computeVia: bxl`ROUND(Subtotal * (1 + TaxRate / 100), 2)`,
  });

  // Nothing below decides what is stored or searched, so any JavaScript works.
  get isLarge() {
    return this.total > 1000;
  }

  static embedded = class Embedded extends Component<typeof Invoice> {
    <template><@fields.customer /> owes <@fields.total /></template>
  };
}
```

## What may stay ordinary JavaScript

The parser skips these, so they can hold any JavaScript. A formula can't reach them.

- Templates: `static isolated`, `embedded`, `fitted`, `atom`, `edit`, `head`, `markdown` and any others.
- Methods, getters, properties without a decorator, and other statics.
- The `configuration` field option and the `options` of an `enumField`, which shape editing and display.
- Functions, constants and components at module level, unless a definition depends on one.

## Platform names

The **platform functions** are the ones a definition is built from:

| Name                                                          | Import it from                    |
| ------------------------------------------------------------- | --------------------------------- |
| `field`, `contains`, `containsMany`, `linksTo`, `linksToMany` | `@cardstack/base/card-api`        |
| `operation`                                                   | `@cardstack/base/operations`      |
| `enumField` (the default export)                              | `@cardstack/base/enum`            |
| `markDefinition`                                              | `@cardstack/base/mark-definition` |
| `bxl`, `fx`, `jq`                                             | `@cardstack/bxl`                  |

They are recognized by their import, not by their spelling. An alias or a namespace import works, and a function of your own called `contains` is just a function:

```ts
import { field as f, contains as has } from '@cardstack/base/card-api';
import * as cardApi from '@cardstack/base/card-api';

export class Note extends cardApi.CardDef {
  @f title = has(StringField);
  @cardApi.field body = cardApi.contains(StringField);
}
```

Import each one directly from the module in the table. The parser never follows an import, so it doesn't recognize a platform function that another realm module re-exports. A `@field` or `@operation`, or a field call under `@field`, imported that way is rejected (`platform-name-not-imported`). For the base realm's modules, the `https://cardstack.com/base/` URL works too, except for `markDefinition`.

### `platform-name-not-static`

Use a platform function only where it does its work: `@field` and `@operation` as decorators, the field functions and `enumField` called where the field or class is defined, and `bxl`, `fx` and `jq` as tags or calls. Don't assign one to another name, pass it to a function, wrap it in a function of your own, or reach it with a computed key such as `cardApi['field']`.

**Allowed**

```ts
export class Contact extends CardDef {
  @field email = contains(StringField);
}
```

**Rejected**

```ts
const stored = field;

export class Contact extends CardDef {
  @stored email = contains(StringField);
}
```

**Fix:** write the platform function out at each place you use it. To give it a shorter name, rename it in the import: `import { field as stored }`.

### `platform-name-not-imported`

Import `field`, `operation` and the field functions straight from the module in the table above. A member whose `@field` or `@operation` decorator comes from any other module is rejected, and so is a `@field` whose `contains`, `containsMany`, `linksTo` or `linksToMany` call does, even when that module re-exports the card API's own function. The browser follows the re-export and gets a field, but the parser can't see that, so it would leave the field out.

**Allowed**

```ts
export class Contact extends CardDef {
  @field email = contains(StringField);
}
```

**Rejected**

```ts
import { field as stored, contains as has } from './card-api-helpers';

export class Contact extends CardDef {
  @stored email = has(StringField);
}
```

**Fix:** import each one from `@cardstack/base/card-api`, or `@cardstack/base/operations` for `operation`.

### `compiled-decorator`

A file that holds compiled output, such as one saved back from the transpiled module, applies each field in a `static { … }` block instead of declaring it with `@field`. The browser runs it and gets the fields, but the parser reads only the source form, so the definition is rejected.

**Allowed**

```ts
export class Contact extends CardDef {
  @field email = contains(StringField);
}
```

**Rejected**

```ts
export class Contact extends CardDef {
  static {
    dt7948.g(this.prototype, 'email', [field], function () {
      return contains(StringField);
    });
  }
}
```

**Fix:** replace the file with its source, where each field is written as `@field name = contains(Type)`.

## Classes

A module may export any number of definitions, and a class doesn't have to be exported to be used as a field type or a parent in the same module. `export { A, B as C }`, `export { A } from './a'` and `export *` all work.

The realm server finds the definitions itself, by following each `extends` until it reaches a card or field class of the base realm. `markDefinition` doesn't affect that. An exported `enumField(…)` doesn't need it, and the compiler refuses it around a call that isn't exported.

The second argument of `enumField` is an object literal with no spread. Its `displayName` and `icon` follow the same rules as a class's, and its `options` may be any JavaScript.

```ts
export const Priority = enumField(StringField, {
  displayName: 'Priority',
  options: ['low', 'high'],
});

const Size = enumField(StringField, { options: ['S', 'M', 'L'] });

export class Shirt extends CardDef {
  @field priority = contains(Priority);
  @field size = contains(Size);
  @field fit = contains(enumField(StringField, { options: ['slim', 'loose'] }));
}
```

### `non-literal-extends`

`extends` names a class: one you import, one in the same module, or a member of a namespace import such as `base.CardDef`. It can't be a call or any other expression, or a constant that holds a class, as in `const Base = withTimestamps(CardDef)`. The first argument of an `enumField` follows the same rule and gets this code too.

**Allowed**

```ts
import { Timestamped } from './timestamped';

export class Ticket extends Timestamped {
  @field title = contains(StringField);
}
```

**Rejected**

```ts
import { withTimestamps } from './mixins';

export class Ticket extends withTimestamps(CardDef) {
  @field title = contains(StringField);
}
```

**Fix:** write what the mixin adds as a class of its own that extends `CardDef`, and extend that class. When a card needs fields from two places, put each set in a `FieldDef` and contain it.

### `class-factory`

A definition is a class declaration or an `enumField(…)` call. A class that any other function returns can't be read, and neither can a class expression assigned to a name. An export whose value is a call to a function that declares a class or calls `enumField` is rejected, with or without `markDefinition` around the call. A parent or a field's type follows the same rule, so it can't be a function, a constant that holds a class, or a class that extends no card or field class.

**Allowed**

```ts
export const Status = enumField(StringField, { options: ['open', 'closed'] });
```

**Rejected**

```ts
// status-field.gts
export function statusField(options: string[]) {
  return class Status extends FieldDef {
    static options = options;
  };
}
```

```ts
// example.gts
import { statusField } from './status-field';

export const Status = statusField(['open', 'closed']);
```

**Rejected**

```ts
class Dimensions {
  width = 0;
}

export class Parcel extends CardDef {
  @field size = contains(Dimensions);
}
```

**Fix:** if the function calls `enumField`, call `enumField` directly instead. Otherwise write the class out as `export class Status extends FieldDef { … }`. If a parent or field type is a class that extends no card or field class, make it extend `FieldDef` or `CardDef` and declare its properties with `@field`. If it is a constant or a function, name the class itself.

### `non-realm-definition`

Definitions come only from modules that a realm serves, including the base realm and the catalog. A class from an npm package, a CDN or a module the app provides, such as `@cardstack/boxel-ui`, can't be a parent or a field type. You can still use such modules in templates and methods.

**Allowed**

```ts
import { MoneyField } from './money-field';

export class Order extends CardDef {
  @field price = contains(MoneyField);
}
```

**Rejected**

```ts
import { MoneyField } from 'https://cdn.example.com/money-field.js';

export class Order extends CardDef {
  @field price = contains(MoneyField);
}
```

**Fix:** copy the definition into a realm and import it from there.

### `non-literal-display-name`

`static displayName`, and the `displayName` of an `enumField`, is a string literal. A definition without one inherits its parent's. One that extends a class with this code gets it too, even when it declares its own, because the index stores the name of every ancestor. An `enumField` whose second argument is a variable or holds a spread gets this code too, because the parser can't tell whether it sets a `displayName` or an `icon`.

**Allowed**

```ts
export class Invoice extends CardDef {
  static displayName = 'Invoice';
}
```

**Rejected**

```ts
const PREFIX = 'Acme';

export class Invoice extends CardDef {
  static displayName = `${PREFIX} Invoice`;
}
```

**Fix:** write the whole name as one string. For an `enumField`, write its second argument out as an object literal. Its `options` can still be a variable. If the code comes from a parent class, fix the parent's name.

### `non-literal-icon`

`static icon`, and the `icon` of an `enumField`, is the name of a component. The best custom icon is a constant that holds a template with one `<svg>` of fixed markup, because its markup can be read without rendering it. That means only SVG elements, with no `{{…}}`, component, HTML, `<style>` or `<script>` inside. Any other component is allowed too, but has to be rendered. Icons imported from `@cardstack/boxel-icons` are already in the fixed form. A template written inline or a call isn't a name, so it is rejected. So is a string, which doesn't work as an icon in the browser either.

**Allowed**

```gts
import type { TemplateOnlyComponent } from '@ember/component/template-only';

const TicketIcon = <template>
  <svg viewBox='0 0 24 24' ...attributes><path d='M3 7h18v10H3z' /></svg>
</template> satisfies TemplateOnlyComponent<{ Element: SVGSVGElement }>;

export class Ticket extends CardDef {
  static icon = TicketIcon;
}
```

**Rejected**

```gts
export class Ticket extends CardDef {
  static icon = <template>
    <svg viewBox='0 0 24 24' ...attributes><path d='M3 7h18v10H3z' /></svg>
  </template>;
}
```

**Fix:** assign the `<template>` to a constant, with `...attributes` on its `<svg>`, and set `static icon` to the constant's name. The `satisfies` in the example is for TypeScript, which otherwise refuses `...attributes`.

### `non-literal-captures`

`static captures` is an object literal with one named object literal for each capture, and no spread or computed key in either. A capture's `useAsThumbnail` is `true` or `false`, because the index stores the URL of the capture that feeds the card's thumbnail. Its other settings, such as `width` or `render`, may be any JavaScript.

**Allowed**

```ts
import type { CaptureSpec } from '@cardstack/base/card-api';

const WIDTH = 600;

export class Invoice extends CardDef {
  static captures: Record<string, CaptureSpec> = {
    preview: {
      format: 'isolated',
      width: WIDTH,
      height: 400,
      useAsThumbnail: true,
    },
  };
}
```

**Rejected**

```ts
const CAPTURES = {
  preview: {
    format: 'isolated',
    width: 600,
    height: 400,
    useAsThumbnail: true,
  },
};

export class Invoice extends CardDef {
  static captures = CAPTURES;
}
```

**Fix:** write the captures out in the class. To share them between cards, declare them on a parent class: a card inherits its parent's captures.

## Fields

A field is `@field name = contains(Type, options)`, or the same with `containsMany`, `linksTo` or `linksToMany`. The options may be left out.

### `field-initializer`

The value of a `@field` is a call to `contains`, `containsMany`, `linksTo` or `linksToMany`, written there by name. `cardApi.contains(…)` works, and `cardApi['contains'](…)` doesn't.

**Allowed**

```ts
export class Person extends CardDef {
  @field nickname = contains(StringField);
}
```

**Rejected**

```ts
import { optionalText } from './field-helpers';

export class Person extends CardDef {
  @field nickname = optionalText();
}
```

**Fix:** write the field call itself in place of the function that returns it.

### `non-reference-type`

A field's type is the name of a class, a member of a namespace import such as `money.MoneyField`, or an `enumField(…)` call. `linksTo` and `linksToMany` also take an arrow function with no braces, `() => Name`, for a card that links to itself or to a card declared later. A constant is a class's name only when its value is an `enumField(…)` call: `const Text = StringField` and `const Status = statusField([…])` can't be field types.

**Allowed**

```ts
export class Employee extends CardDef {
  @field name = contains(StringField);
  @field manager = linksTo(() => Employee);
  @field reports = linksToMany(() => Employee);
}
```

**Rejected**

```ts
import { fieldTypes } from './field-types';

export class Employee extends CardDef {
  @field name = contains(fieldTypes['name']);
}
```

**Fix:** import the class and use its own name, not a constant that holds it. Change `() => { return Name; }` to `() => Name`. For a choice between values, use `enumField`.

### `options-not-literal`

A field's options are an object literal, written there, with no spread.

**Allowed**

```ts
export class Product extends CardDef {
  @field sku = contains(StringField, { description: 'The stock code' });
}
```

**Rejected**

```ts
const shared = { description: 'The stock code' };

export class Product extends CardDef {
  @field sku = contains(StringField, { ...shared });
}
```

**Fix:** write the options out on each field.

### `unknown-option`

A field takes these options and no others:

| Option          | Value                                                                    |
| --------------- | ------------------------------------------------------------------------ |
| `computeVia`    | A [BXL formula](#computed-fields)                                        |
| `searchable`    | `true`, a string literal or an array of string literals                  |
| `query`         | An object literal of plain values, whose strings may hold `$this.<path>` |
| `description`   | A string literal                                                         |
| `eager`         | `true` or `false`                                                        |
| `ownRealm`      | `true`, on a `linksTo` with no `computeVia` or `query`                   |
| `configuration` | Any JavaScript                                                           |

**Allowed**

```ts
export class Product extends CardDef {
  @field name = contains(StringField, {
    description: 'Required',
    configuration: { placeholder: 'Product name' },
  });
}
```

**Rejected**

```ts
export class Product extends CardDef {
  @field name = contains(StringField, { required: true });
}
```

**Fix:** remove the option, which has no effect. Settings for how a field is edited or shown go in `configuration`.

#### Own-realm links

`ownRealm: true` links a card to the `realm.json` of the realm it is in, so that a formula can read the realm's settings:

```ts
import { RealmConfig } from '@cardstack/base/realm-config';

export class Office extends CardDef {
  @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
  @field sign = contains(StringField, {
    computeVia: bxl(
      jq`"Welcome to " + (.realmConfig.cardInfo.name // "Unnamed Workspace")`,
    ),
  });
}
```

The realm decides the target, so the link is a computed one: nobody sets it, and the card's file doesn't hold it. The card depends on `realm.json`, so a change to any setting there indexes the card again. A realm with no `realm.json`, or whose config gives no name, reads as `null`, and the formula says what to show then. A person who can see the card only through the realm's policy isn't sent `realm.json`, so a formula computed in their browser reads `null` too. Through a link to a card in another realm, `.customer.realmConfig` is that realm's config, and a change to it doesn't index this card again, as no change in another realm does.

### `non-literal-option`

The values of `searchable`, `query`, `description`, `eager` and `ownRealm` are written out as literals. A constant, a call or a `${…}` is rejected. In a `query`, a string such as `'$this.city'` reads the card's own field. `searchable` says which linked cards are searched along with this one. To leave one out, leave the option out: `false` is rejected.

**Allowed**

```ts
import { Venue } from './venue';

export class Event extends CardDef {
  @field city = contains(StringField);
  @field nearby = linksToMany(() => Venue, {
    query: {
      filter: { eq: { city: '$this.city' } },
      page: { size: 10, number: 0 },
    },
  });
}
```

**Rejected**

```ts
import { Venue } from './venue';

const nearbyVenues = { filter: { eq: { city: '$this.city' } } };

export class Event extends CardDef {
  @field city = contains(StringField);
  @field nearby = linksToMany(() => Venue, { query: nearbyVenues });
}
```

**Fix:** write the value where the option is. In a query, replace a value computed from the card with a `$this.<path>` string. Leave out a computed `on` or `type` that names the field's own type, such as `codeRef(here, './venue', 'Venue')` on a field that links to `Venue`: the query uses the field's type when it names none.

## Computed fields

A computed field's `computeVia` is a formula in [BXL](../packages/bxl/README.md), Boxel's expression language. It takes one of two forms:

- The tag, `` bxl`…` ``, for a readable formula. This is the usual form.
- The call, ``bxl(jq`…`)`` or ``bxl(fx`…`)``, for a formula in jq, or one whose result is a compound field. For that, `{ as: SomeField }` names the field class to build.

In a readable formula, name a field in PascalCase: `TaxRate` reads the field `taxRate`. A name in quotes is text, so `"Tax Rate"` is those words and not the field. In jq, write `.taxRate`.

The dot form works in a readable formula too, and some names need it. `End`, `Then`, `Else`, `As` and other jq keywords are syntax errors, `X`, `Q1` and `URL` are read as function calls, and `Not` gives `false` with no error. For fields with those names, write `.end`, `.x`, `.q1`, `.URL` and `.not`.

```ts
export class BadgeField extends FieldDef {
  @field label = contains(StringField);
  @field tone = contains(StringField);
}

export class Order extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  @field prices = containsMany(NumberField);

  @field buyer = contains(StringField, {
    computeVia: bxl`TEXTJOIN(" ", TRUE, FirstName, LastName)`,
  });
  @field total = contains(NumberField, {
    computeVia: bxl`SUM(Prices)`,
  });
  @field badge = contains(BadgeField, {
    computeVia: bxl(
      jq`if (.prices | length) > 10 then { label: "Bulk", tone: "green" } else { label: "Standard", tone: "gray" } end`,
      { as: BadgeField },
    ),
  });
}
```

### `js-compute`

`computeVia` is a BXL formula. A JavaScript function is rejected, and so is the name of a function or of a formula kept in a constant.

Where lint checks definition syntax, it reports every JavaScript function, even one the realm server can translate to BXL. Don't rely on the translation: many functions don't translate, and a small edit can turn one that does into one that doesn't.

**Allowed**

```ts
export class Person extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  @field fullName = contains(StringField, {
    computeVia: bxl`TEXTJOIN(" ", TRUE, FirstName, LastName)`,
  });
}
```

**Rejected**

```ts
export class Person extends CardDef {
  @field firstName = contains(StringField);
  @field lastName = contains(StringField);
  @field fullName = contains(StringField, {
    computeVia: function (this: Person) {
      return `${this.firstName ?? ''} ${this.lastName ?? ''}`.trim();
    },
  });
}
```

**Fix:** rewrite the function as a formula. Joining text with `&` writes an empty field as `null`, so use `TEXTJOIN` or `CONCAT` when a field may be empty. If the value is only displayed, never searched or read by another field, compute it in a getter or a template instead. If the value is already a formula, write it here, with its `bxl`: `` fx`…` `` alone isn't one.

### `bxl-string-form`

A formula is a template literal with a tag. A plain string is rejected, and so are the older names `expression` and `expr`, and a literal kept in a constant, as in `bxl(formula)`.

**Allowed**

```ts
export class Line extends CardDef {
  @field price = contains(NumberField);
  @field double = contains(NumberField, { computeVia: bxl`Price * 2` });
  @field triple = contains(NumberField, { computeVia: bxl(jq`.price * 3`) });
}
```

**Rejected**

```ts
import { expression } from '@cardstack/bxl';

export class Line extends CardDef {
  @field price = contains(NumberField);
  @field double = contains(NumberField, { computeVia: bxl('Price * 2') });
  @field triple = contains(NumberField, {
    computeVia: expression(jq`.price * 3`),
  });
}
```

**Fix:** from stage 2 on, `run-realm-code` and `boxel file lint --fix` fix most of these when they save, and so does **Format with Boxel** in code mode. By hand, change `bxl('…')` and `expression('…')` to `` bxl`…` ``, and ``expression(jq`…`)`` to ``bxl(jq`…`)``. If the call has `{ as }`, write ``bxl(fx`…`, { as: SomeField })``. If the literal is in a constant, move it into the call. In a string BXL's interpolation is written `\\(…)`. In a template literal it has one backslash, `\(…)`.

### `bxl-interpolation`

A formula is fixed text. A JavaScript `${…}` inside it, or a formula joined together with `+`, is rejected. BXL has its own interpolation, `\(…)`, which is fine. In the browser, a `${…}` in the `` bxl`…` `` tag fails too, and its module doesn't load.

**Allowed**

```ts
export class Line extends CardDef {
  @field price = contains(NumberField);
  @field label = contains(StringField, { computeVia: bxl`"Costs \(.price)"` });
  @field withTax = contains(NumberField, { computeVia: bxl`Price * 1.0825` });
}
```

**Rejected**

```ts
const TAX = 1.0825;

export class Line extends CardDef {
  @field price = contains(NumberField);
  @field withTax = contains(NumberField, {
    computeVia: bxl(fx`Price * ${TAX}`),
  });
}
```

**Fix:** write the value into the formula. To share a value between formulas, put it in a [helper](#sharing-formulas-with-helpers).

### `bxl-options`

The only option a formula takes is `{ as: SomeField }`, where `SomeField` is a field definition that its module exports, or the type of one of the card's own fields.

**Allowed**

```ts
export class RangeField extends FieldDef {
  @field low = contains(NumberField);
  @field high = contains(NumberField);
}

export class Survey extends CardDef {
  @field scores = containsMany(NumberField);
  @field range = contains(RangeField, {
    computeVia: bxl(jq`{ low: (.scores | min), high: (.scores | max) }`, {
      as: RangeField,
    }),
  });
}
```

**Rejected**

```ts
export class Survey extends CardDef {
  @field scores = containsMany(NumberField);
  @field best = contains(NumberField, {
    computeVia: bxl(jq`.scores | max`, { memoize: false }),
  });
}
```

**Fix:** remove every option but `as`, and export the class that `as` names. If you remove `schema`, first change each quoted field name to PascalCase, since without `schema` a quoted name is text.

### `bxl-syntax`

A formula, and every helper it uses, is valid BXL. This fails in the browser too: the module doesn't load.

**Allowed**

```ts
export class Line extends CardDef {
  @field price = contains(NumberField);
  @field quantity = contains(NumberField);
  @field total = contains(NumberField, { computeVia: bxl`Price * Quantity` });
}
```

**Rejected**

```ts
export class Line extends CardDef {
  @field price = contains(NumberField);
  @field quantity = contains(NumberField);
  @field total = contains(NumberField, { computeVia: bxl`Price * (Quantity` });
}
```

**Fix:** correct the error the message describes. If it is an unexpected keyword and the name is a field, such as `End`, write it with a dot, as in `.end`.

## Sharing formulas with helpers

A helper is a BXL `def`, alone in an exported `fx` or `jq` literal. Any module can import it, and a card declared below it in the same module can use it too. A formula that calls a helper names it in `bxl.with({ … })`, before the tag or the call. Separate a helper's arguments with `;`.

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
export const atLeast = fx`def atLeast(amount; least): IF(amount < least, least, amount);`;
```

```ts
// invoice.gts
import { netOf } from './money';
import * as money from './money';

export class Invoice extends CardDef {
  @field subtotal = contains(NumberField);
  @field discount = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf })`netOf(Subtotal; Discount)`,
  });
  @field due = contains(NumberField, {
    computeVia: bxl.with({ netOf, atLeast: money.atLeast })(
      jq`atLeast(netOf(.subtotal; .discount); 0)`,
    ),
  });
}
```

The codes in this section fail in the browser too, except `with-not-literal` and `helper-name-mismatch`.

### `with-not-literal`

`bxl.with` takes an object literal with no spread. Each value is a helper imported by name, a member of a namespace import such as `money.netOf`, or a helper from the card's own module. A helper from the same module has to be exported and declared above the card. One declared below the card fails in the browser too, because the class reads it before it has a value. A default import is rejected.

**Allowed**

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

```ts
// order.gts
import { netOf } from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf })`netOf(Price; 10)`,
  });
}
```

**Allowed**

```ts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf })`netOf(Price; 10)`,
  });
}
```

**Rejected**

```ts
import * as money from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ ...money })`netOf(Price; 10)`,
  });
}
```

**Rejected**

```ts
export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf })`netOf(Price; 10)`,
  });
}

export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

**Fix:** name each helper the formula uses. If the helper is in the same module as the card, export it and move it above the card.

### `unknown-helper`

A formula can call BXL's built-in functions and the helpers passed to `bxl.with`, and nothing else. Importing a helper, or defining it in the same module, isn't enough. In a readable formula, a field written in lowercase, such as `price`, looks like a call and gets this code too. When one helper calls another, pass both.

**Allowed**

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

```ts
// order.gts
import { netOf } from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf })`netOf(Price; 10)`,
  });
}
```

**Rejected**

```ts
export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl`netOf(Price; 10)`,
  });
}
```

**Fix:** add the helper to `bxl.with({ … })`, importing it first if it is in another module, or correct the function's name or its number of arguments. If the name is a field, write it in PascalCase, as in `Price`, or with a dot, as in `.price`.

### `with-key-mismatch`

Each key in `bxl.with({ … })` is the name after `def` in the helper.

**Allowed**

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

```ts
// order.gts
import { netOf as net } from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field discounted = contains(NumberField, {
    computeVia: bxl.with({ netOf: net })`netOf(Price; 10)`,
  });
}
```

**Rejected**

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

```ts
// order.gts
import { netOf } from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field discounted = contains(NumberField, {
    computeVia: bxl.with({ net: netOf })`net(Price; 10)`,
  });
}
```

**Fix:** use the `def`'s name as the key, and call it by that name in the formula.

### `helper-name-mismatch`

A helper is exported under the name after its `def`.

**Allowed**

```ts
// money.gts
export const netOf = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

**Rejected**

```ts
// money.gts
export const discount = fx`def netOf(amount; pct): amount - amount * pct / 100;`;
```

```ts
// order.gts
import { discount } from './money';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field net = contains(NumberField, {
    computeVia: bxl.with({ netOf: discount })`netOf(Price; 10)`,
  });
}
```

**Fix:** give the export and the `def` the same name.

### `helper-not-one-def`

A helper literal holds one `def` and nothing after it. Anything else imported by name and passed as a helper, such as a function or a value from an npm package, gets this code too. A function written in the card's own module gets `with-not-literal`, and fails in the browser too, because it isn't a BXL helper.

**Allowed**

```ts
// text.gts
export const initial = jq`def initial(s): s[0:1];`;
export const initials = jq`def initials(a; b): initial(a) + initial(b);`;
```

```ts
// person.gts
import { initial, initials } from './text';

export class Person extends CardDef {
  @field first = contains(StringField);
  @field last = contains(StringField);
  @field monogram = contains(StringField, {
    computeVia: bxl.with({ initial, initials })`initials(First; Last)`,
  });
}
```

**Rejected**

```ts
// text.gts
export const initials = jq`def initials(a; b): initial(a) + initial(b); def initial(s): s[0:1];`;
```

```ts
// person.gts
import { initials } from './text';

export class Person extends CardDef {
  @field first = contains(StringField);
  @field last = contains(StringField);
  @field monogram = contains(StringField, {
    computeVia: bxl.with({ initials })`initials(First; Last)`,
  });
}
```

**Fix:** export each `def` as a helper of its own, and pass every one the formula needs.

### `helper-shadows-builtin`

A helper can't have the name of a built-in function that a readable formula would call instead. Capital letters don't tell them apart, so `sum` is taken by `SUM`.

**Allowed**

```ts
// math.gts
export const addUp = fx`def addUp(a; b): a + b;`;
```

```ts
// trip.gts
import { addUp } from './math';

export class Trip extends CardDef {
  @field out = contains(NumberField);
  @field back = contains(NumberField);
  @field miles = contains(NumberField, {
    computeVia: bxl.with({ addUp })`addUp(Out; Back)`,
  });
}
```

**Rejected**

```ts
// math.gts
export const sum = jq`def sum(a; b): a + b;`;
```

```ts
// trip.gts
import { sum } from './math';

export class Trip extends CardDef {
  @field out = contains(NumberField);
  @field back = contains(NumberField);
  @field miles = contains(NumberField, {
    computeVia: bxl.with({ sum })`sum(Out; Back)`,
  });
}
```

**Fix:** use the built-in function, or rename the helper.

### `recursive-helper`

A helper can't call itself, directly or through other helpers.

**Allowed**

```ts
// math.gts
export const factorial = jq`def factorial(n): reduce range(1; n + 1) as $i (1; . * $i);`;
```

```ts
// puzzle.gts
import { factorial } from './math';

export class Puzzle extends CardDef {
  @field pieces = contains(NumberField);
  @field orders = contains(NumberField, {
    computeVia: bxl.with({ factorial })(jq`factorial(.pieces)`),
  });
}
```

**Rejected**

```ts
// math.gts
export const factorial = jq`def factorial(n): if n <= 1 then 1 else n * factorial(n - 1) end;`;
```

```ts
// puzzle.gts
import { factorial } from './math';

export class Puzzle extends CardDef {
  @field pieces = contains(NumberField);
  @field orders = contains(NumberField, {
    computeVia: bxl.with({ factorial })(jq`factorial(.pieces)`),
  });
}
```

**Fix:** use `reduce`, `map` or a built-in function over a list or a `range`.

## What a formula may do

A formula's value is stored when the card is indexed, so it can depend only on the card and the cards it links to: `Customer.Name` reads through a link. It can't read the clock, a random number or who is looking, and it can't change data. These rules are BXL's `derive` profile. They apply to every formula and to every helper it reaches, and they fail in the browser too: the module doesn't load.

### `derive-call-banned`

A formula can't call a function whose answer changes from one run to the next, such as `NOW()`, `TODAY()` or `RAND()`. That includes `isAfter` and others that use the current time when you leave out a date, even if you pass both. It also can't call one that reads or acts outside the card, such as `env`, `input` or `error`.

**Allowed**

```ts
export class Person extends CardDef {
  @field birthYear = contains(NumberField);
  @field turns18 = contains(NumberField, { computeVia: bxl`BirthYear + 18` });
}
```

**Allowed**

```ts
import BooleanField from '@cardstack/base/boolean';
import DateField from '@cardstack/base/date';

export class Delivery extends CardDef {
  @field due = contains(DateField);
  @field arrived = contains(DateField);
  @field late = contains(BooleanField, {
    computeVia: bxl`.due != null and .arrived != null and (.arrived | tojson) > (.due | tojson)`,
  });
}
```

**Rejected**

```ts
export class Person extends CardDef {
  @field birthYear = contains(NumberField);
  @field age = contains(NumberField, {
    computeVia: bxl`YEAR(TODAY()) - BirthYear`,
  });
}
```

**Fix:** store the date itself, and work out an age or "3 days ago" in the template that shows it. To compare two dates or date-times, compare their `tojson` text and check that both are set, as `late` does above. On two date fields that are set, `<` and `>` are always false and `=` is always true, with no error. For a random value, set a field when the card is created and read that. In place of `error`, return `null`.

### `derive-context-banned`

A formula can't read who is making a request, or the card before and after a change: `@User`, `$new`, `$old` and the like.

**Allowed**

```ts
export class Task extends CardDef {
  @field owner = contains(StringField);
  @field label = contains(StringField, {
    computeVia: bxl`CONCAT("For ", Owner)`,
  });
}
```

**Rejected**

```ts
export class Task extends CardDef {
  @field label = contains(StringField, {
    computeVia: bxl`"For " & @User.name`,
  });
}
```

**Fix:** save the value in a field of the card and read that field.

### `derive-try-banned`

A formula can't use jq's `try` or `try … catch`. The short form, `?`, is allowed.

**Allowed**

```ts
export class Reading extends CardDef {
  @field raw = contains(StringField);
  @field value = contains(NumberField, {
    computeVia: bxl(jq`(.raw | tonumber?) // 0`),
  });
}
```

**Rejected**

```ts
export class Reading extends CardDef {
  @field raw = contains(StringField);
  @field value = contains(NumberField, {
    computeVia: bxl(jq`try (.raw | tonumber) catch 0`),
  });
}
```

**Fix:** use `?` with `//` for a default, or test the value first with `if` or `IF`.

### `derive-assignment-banned`

A formula returns a value and can't change one, so jq's `=`, `|=`, `+=` and the other assignments are rejected. In a readable formula `=` compares two values, which is fine.

**Allowed**

```ts
export class Article extends CardDef {
  @field tags = containsMany(StringField);
  @field sortedTags = containsMany(StringField, {
    computeVia: bxl(jq`.tags | sort`),
  });
}
```

**Rejected**

```ts
export class Article extends CardDef {
  @field tags = containsMany(StringField);
  @field sortedTags = containsMany(StringField, {
    computeVia: bxl(jq`(.tags |= sort) | .tags`),
  });
}
```

**Fix:** return the new value with a pipe or `map`.

### `derive-recursive-descent-banned`

A formula can't use jq's `..`, which visits every value in the card and in the cards it links to.

**Allowed**

```ts
export class Budget extends CardDef {
  @field amounts = containsMany(NumberField);
  @field total = contains(NumberField, {
    computeVia: bxl(jq`.amounts | add`),
  });
}
```

**Rejected**

```ts
export class Budget extends CardDef {
  @field amounts = containsMany(NumberField);
  @field total = contains(NumberField, {
    computeVia: bxl(jq`[.. | numbers] | add`),
  });
}
```

**Fix:** name the fields the formula reads.

### `derive-control-flow-banned`

A formula can't use jq's `label` and `break`.

**Allowed**

```ts
export class Course extends CardDef {
  @field scores = containsMany(NumberField);
  @field firstPass = contains(NumberField, {
    computeVia: bxl(jq`[.scores[] | select(. >= 60)][0]`),
  });
}
```

**Rejected**

```ts
export class Course extends CardDef {
  @field scores = containsMany(NumberField);
  @field firstPass = contains(NumberField, {
    computeVia: bxl(
      jq`label $found | .scores[] | select(. >= 60) | (., break $found)`,
    ),
  });
}
```

**Fix:** collect the matches in a list and take the first, as above.

### `derive-format-banned`

A formula can't use jq's format filters, such as `@json`, `@csv` and `@uri`.

**Allowed**

```ts
export class Report extends CardDef {
  @field rows = containsMany(StringField);
  @field line = contains(StringField, {
    computeVia: bxl(jq`.rows | join(",")`),
  });
}
```

**Rejected**

```ts
export class Report extends CardDef {
  @field rows = containsMany(StringField);
  @field line = contains(StringField, {
    computeVia: bxl(jq`.rows | @csv`),
  });
}
```

**Fix:** use a function instead, such as `join` for a list or `tojson` for `@json`.

### `derive-def-recursive`

A `def` written inside a formula, or inside a helper, can't call itself. This is the same rule as [`recursive-helper`](#recursive-helper), for a `def` that isn't passed with `bxl.with`.

**Allowed**

```ts
export class Countdown extends CardDef {
  @field start = contains(NumberField);
  @field steps = containsMany(NumberField, {
    computeVia: bxl(jq`def down(n): [range(0; n)] | reverse; down(.start)`),
  });
}
```

**Rejected**

```ts
export class Countdown extends CardDef {
  @field start = contains(NumberField);
  @field steps = containsMany(NumberField, {
    computeVia: bxl(
      jq`def down(n): if n <= 0 then [] else [n - 1] + down(n - 1) end; down(.start)`,
    ),
  });
}
```

**Fix:** use `range`, `reduce` or `map`.

## Primitive fields

A primitive field holds one value and no fields of its own. Most cards only need the base realm's, such as `StringField` and `NumberField`. A realm may declare its own with `static [primitive]`. Its value is then stored and searched as it is, or through one of the platform's serializers when `static [fieldSerializer]` names one. [ADR 065](adr/065-serialize-and-search-a-primitive-field-only-through-the-platforms-named-serializers.md) has the reasons.

```ts
import { primitive } from '@cardstack/base/card-api';

export class SkuField extends FieldDef {
  static displayName = 'SKU';
  static [primitive]: string;
}
```

### `non-literal-serializer`

`static [fieldSerializer]` is a string literal. `as const` after it is fine.

**Allowed**

```ts
import { primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

export class DueDateField extends FieldDef {
  static [primitive]: Date;
  static [fieldSerializer] = 'date';
}
```

**Rejected**

```ts
import { primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

const SERIALIZER = 'date';

export class DueDateField extends FieldDef {
  static [primitive]: Date;
  static [fieldSerializer] = SERIALIZER;
}
```

**Fix:** write the serializer's name as a string.

### `unknown-serializer`

`static [fieldSerializer]` names a serializer the platform has. They are `absolute-code-ref`, `big-integer`, `boolean`, `code-ref`, `date`, `datetime`, `email`, `ethereum-address`, `image-size`, `json`, `number`, `path-specifier`, `phone`, `policy-predicate`, `route-json` and `string-to-content`. This fails in the browser too, when a card with the field is loaded or saved.

**Allowed**

```ts
import { primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

export class WeightField extends FieldDef {
  static [primitive]: number;
  static [fieldSerializer] = 'number';
}
```

**Rejected**

```ts
import { primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

export class WeightField extends FieldDef {
  static [primitive]: number;
  static [fieldSerializer] = 'kilograms';
}
```

**Fix:** use a name from the list, or remove the line to store the value as it is.

### `serializer-override`

A realm's class can't define `[serialize]`, `[deserialize]`, `[queryableValue]` or `[formatQuery]`. Only the base realm may.

**Allowed**

```ts
import { primitive } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';

export class WorkEmailField extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = 'email';
}
```

**Rejected**

```ts
import { primitive, queryableValue } from '@cardstack/base/card-api';

export class WorkEmailField extends FieldDef {
  static [primitive]: string;
  static [queryableValue](value: string) {
    return value.toLowerCase();
  }
}
```

**Fix:** name a serializer that does what you need. To search or sort by a changed value, add a computed field that holds it.

## Operations

`@operation static name = { … }` declares an operation as data.

### `operation-form`

A declaration is an object literal on a static property. Its values are literals, class names, `params(…)`, `actor()`, `instance(…)`, `realmConfig(…)`, `card(…)`, `linkTo(…)` and the `bxl` tag, all imported from `@cardstack/base/operations`. Where a class name goes, `() => Name` works too, and an operation needs it to name its own class or one declared later in the module. It may use a constant that the module declares above it, if that constant's value follows the same rules. Any other call or expression is rejected.

The declaration has to say everything about the operation. Code elsewhere in the module that changes it is rejected, whether it is in a static block or after the class: a property set on it, or `Object.assign(Ticket.reset, …)`. So is code that changes an object or a list a constant holds, when the declaration uses that constant. A subclass that changes an operation it inherits is rejected too: declare the operation again in the subclass instead. Reading a value from an operation is fine.

**Allowed**

```ts
import {
  operation,
  params,
  type OperationDeclaration,
} from '@cardstack/base/operations';

export class Ticket extends CardDef {
  @field status = contains(StringField);

  @operation static setStatus = {
    base: 'transform',
    params: { status: StringField },
    set: { status: params('status') },
  } satisfies OperationDeclaration;

  @operation static withStatus = {
    base: 'query',
    params: { status: StringField },
    query: { filter: { on: () => Ticket, eq: { status: params('status') } } },
  } satisfies OperationDeclaration;
}
```

**Rejected**

```ts
import {
  operation,
  type OperationDeclaration,
} from '@cardstack/base/operations';
import { defaultStatus } from './defaults';

export class Ticket extends CardDef {
  @field status = contains(StringField);

  @operation static reset = {
    base: 'transform',
    set: { status: defaultStatus() },
  } satisfies OperationDeclaration;

  @operation static archive = {
    base: 'transform',
    set: { status: 'archived' },
  } satisfies OperationDeclaration;
}

Object.assign(Ticket.archive, { nonGrantable: true });
```

**Fix:** write the value out, or take it as a parameter. Move what other code sets into the declaration, as in `nonGrantable: true`.
