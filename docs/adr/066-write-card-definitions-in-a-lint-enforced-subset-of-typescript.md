---
status: proposed
date: 2026-12-18
scope:
  - packages/runtime-common/module-ir/**
  - packages/runtime-common/definition-resolver/**
  - packages/runtime-common/translator/reasons.ts
  - packages/eslint-plugin-boxel/lib/rules/definition-*.js
  - packages/eslint-plugin-boxel/lib/utils/bxl-string-form.js
  - packages/eslint-plugin-boxel/lib/utils/definition-reference.js
  - packages/eslint-plugin-boxel/lib/utils/imported-targets.js
  - packages/runtime-common/tasks/lint*.ts
  - packages/runtime-common/etc/indexing-stage.cjs
  - packages/runtime-common/realm.ts
  - packages/host/app/tools/run-realm-code.ts
  - packages/host/app/utils/lint-formatting.ts
  - packages/mcp-server/src/lint-step.ts
  - packages/bxl/src/index.ts
  - packages/bxl/src/bxl/analysis/**
  - packages/bxl/src/bxl/ast/index.ts
  - packages/bxl/README.md
  - packages/ai-assistant-evals/eval-realm/**
  - docs/card-definition-syntax.md
  - docs/computed-fields.md
  - docs/card-def-field-def-relationships.md
---

# 066. Write card definitions in a lint-enforced subset of TypeScript

Card and field definitions are TypeScript modules that use the card API's
decorators, and the browser runs them as written. The Node definition builder
can't run that source (ADR 064 §1.2), so it reads it with a parser, and the
parser understands only the subset this ADR lists. Every form is read, ignored or
rejecting, and each rejecting form has one stable reason code that the parser,
the resolver, lint, the authoring reference and the codemod all use. Lint
tells authors when they leave the subset. The realm server never refuses a
write because of it.

## 1. Decision

### 1.1. The subset and its three kinds of form

These rules govern the definitions in modules that a realm other than the base
realm serves, which is user JavaScript (ADR 064 §1.1). Each form below is one
of three kinds:

- **Read:** the parser records it in the module IR.
- **Ignored:** any JavaScript is allowed, because no index row depends on it.
- **Rejecting:** a definition that reaches it can't be built in Node. Its
  cards route to the browser while a browser index visit exists, and
  otherwise index as `definition-unsupported` error rows. A JavaScript
  `computeVia` that translates to BXL is the one exception (§1.7).

The parser MUST read exactly the read forms, and MUST record each rejecting
form it meets as an `unread` marker with its code (§1.9). The parser MUST stay
tolerant: it MUST stop quietly at an expression it doesn't recognize and keep
reading the rest of the module, because that code may belong to no
definition. A form becomes rejecting for a definition only when the resolver
reaches it from that definition.

### 1.2. Platform names are recognized by their import

The parser MUST treat a local binding as a platform name only when the module
imports it from the module that exports it:

| Names                                                          | Module                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| `field`, `contains`, `containsMany`, `linksTo`, `linksToMany`  | `@cardstack/base/card-api`                                |
| `serialize`, `deserialize`, `queryableValue`, `formatQuery`    | `@cardstack/base/card-api`                                |
| `primitive`                                                    | `@cardstack/base/card-api` or `@cardstack/runtime-common` |
| `fieldSerializer`                                              | `@cardstack/runtime-common`                               |
| `operation`                                                    | `@cardstack/base/operations`                              |
| `enumField`, the default export                                | `@cardstack/base/enum`                                    |
| `markDefinition`                                               | `@cardstack/base/mark-definition`                         |
| `bxl`, `fx`, `jq`, and `bxl`'s aliases `expression` and `expr` | `@cardstack/bxl`                                          |

No other export is a platform name. The parser MUST treat any other import
from these modules as an address only. A class the base realm exports, such
as `CardDef`, `FieldDef` or `StringField`, is not a platform name: the
resolver reads it as a base realm definition (§1.4). `primitive` and
`fieldSerializer` are recognized as symbols only. `@cardstack/runtime-common`
defines `primitive` and the card API re-exports it; the parser reads nothing
else from `@cardstack/runtime-common`.

A base realm module counts under its `@cardstack/base/` prefix and under its
`https://cardstack.com/base/` URL. `markDefinition` counts only under the
prefix, as the compiler requires. In a module the base realm serves, a
relative specifier names the module it resolves to. An aliased import and
`ns.name` on a namespace import of one of these modules MUST be recognized. A local binding
that only shares a platform name, and a platform name re-exported through a
realm module, MUST be treated as ordinary code, because the parser never
follows an import. A decorated class member that such a name would make a
field or an operation MUST NOT be left out quietly: a `field` or `operation`
decorator spelled by an import's name or a local binding's own name, but not
imported from its platform module, is rejecting with
`platform-name-not-imported`, and so is a `contains`, `containsMany`, `linksTo`
or `linksToMany` call spelled that way under a platform `@field`. The browser
follows the import and gets a field, so skipping the member would build a
definition without it. Only the decorator makes a member a field, so a call
spelled like a field call under any other decorator stays ordinary code.

A platform module defines its platform names rather than importing them. When
the module parsed is one, its own top-level declaration of one of its
platform names MUST count as that name, so `card-api.gts` reads its own
`@field title = contains(StringField)`.

### 1.3. Platform functions appear only in static forms

The platform functions are `field`, `contains`, `containsMany`, `linksTo`,
`linksToMany`, `operation`, `enumField`, `markDefinition`, `bxl` and its
aliases, `fx` and `jq`. `@field` and `@operation` MUST be applied directly as
decorators through their import bindings, and the other platform functions
MUST be called or used as tags directly. Assigning a platform function to
another binding, passing it as an argument, wrapping it in a function, or
reaching it through a computed member is rejecting, with
`platform-name-not-static`.

The symbols in §1.2 MAY be used only as computed class keys (§1.6). Base
realm classes MAY be used as a field type or an `extends` target, like any
other class reference.

### 1.4. Only realm modules and the base realm export definitions

The parser MUST read only modules a realm serves, the base realm included. It
MUST NOT read an npm package or a module the host provides, such as
`@cardstack/boxel-ui` or `@cardstack/runtime-common`. The one exception is the
platform's icons: it MAY read an icon module of `@cardstack/boxel-icons` or
`@cardstack/boxel-ui`, and the `@cardstack/boxel-ui/icons` index that
re-exports them, to find an icon's markup alone (§1.6). A definition that
extends an import from one of those packages, or uses one as a field type, is
rejecting with `non-realm-definition`.

The resolver MUST decide which exports are definitions by following each
`extends` chain to a base realm card or field class. It MUST NOT need a marker
to find a definition. The parser MUST ignore `markDefinition`, and lint SHOULD
ask for it only while the compiler needs it to tag an export built by a call.

### 1.5. Module-level forms

| Form                                                                                                                                                                         | Kind                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Static `import` with named, default or namespace bindings                                                                                                                    | Read, as an address only                                                                                                              |
| `ns.Name` as a reference outside a formula (`extends ns.Base`, `contains(ns.MoneyField)`, `{ as: ns.Tag }`)                                                                  | Read, as an address only                                                                                                              |
| `export class Name extends Parent { … }`, `export default class …`                                                                                                           | Read                                                                                                                                  |
| A non-exported class that an exported definition uses as a field type or a parent                                                                                            | Read, private to the module                                                                                                           |
| `export { A, B as C }`, `export { A } from './x'`, `export * from './x'`, `export * as ns from './x'`                                                                        | Read, as aliases                                                                                                                      |
| `enumField(Base, { … })` bound at module level, exported or not, as the default export, or written as a field's `Type` (§1.6), with or without `markDefinition(…)` around it | Read; its `options` are ignored; a binding the module doesn't export, or a call written as a field's `Type`, is private to the module |
| `extends` naming anything but an identifier bound to an import, a class in the module or an `enumField` binding in the module, or `ns.Name`                                  | Rejecting: `non-literal-extends`                                                                                                      |
| A class built by any other function, a mixin or a class expression, `markDefinition` around any other call                                                                   | Rejecting: `class-factory`                                                                                                            |
| An exported BXL helper (§1.8)                                                                                                                                                | Read                                                                                                                                  |
| Anything else: functions, constants, components, templates                                                                                                                   | Ignored                                                                                                                               |

An export whose value is a call to a function that returns a class, or an
`enumField` call, directly, through a binding the function declares, in
either branch of a conditional, or wrapped in `markDefinition`, is a class
built by a function, wherever that function's module is. A returned class whose parent is a global or comes from a package,
such as a Glimmer component, can't be a definition and doesn't count, and
neither does a class the function declares without returning it. The parser MUST record each exported
call and each such function, and the resolver MUST follow the call to decide,
since the parser never follows an import. An exported call to any other
function is a constant and is ignored.

### 1.6. Class members

| Member                                                                                                                     | Kind                                          |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `@field name = contains(Type, options?)`, and the same for `containsMany`, `linksTo`, `linksToMany`                        | Read                                          |
| `@field` with any other initializer                                                                                        | Rejecting: `field-initializer`                |
| A `field` or `operation` decorator, or a field call under `@field`, that isn't imported from its platform module (§1.2)    | Rejecting: `platform-name-not-imported`       |
| A static block that applies `field` or `operation` as compiled output does, `dt7948.g(this.prototype, "name", [field], …)` | Rejecting: `compiled-decorator`               |
| `Type` as an identifier, `ns.Type`, an `enumField(Base, { … })` call (§1.5), or for links a thunk `() => Identifier`       | Read                                          |
| Any other `Type` expression                                                                                                | Rejecting: `non-reference-type`               |
| `@operation static name = { … } satisfies OperationDeclaration`, in the forms operation lowering accepts                   | Read; any other: `operation-form`             |
| `static displayName = 'literal'`                                                                                           | Read; any other: `non-literal-display-name`   |
| `static icon = Identifier`                                                                                                 | Read; any other: `non-literal-icon`           |
| `static captures = { name: { … } }`, literal in its names and in each `useAsThumbnail`                                     | Read; any other: `non-literal-captures`       |
| `[primitive]`, and `static [fieldSerializer] = 'literal'` (ADR 065 §1.2)                                                   | Read; a non-literal: `non-literal-serializer` |
| A `[fieldSerializer]` name the serializer registry doesn't have (ADR 065 §1.4)                                             | Rejecting: `unknown-serializer`               |
| Overriding `[serialize]`, `[deserialize]`, `[queryableValue]` or `[formatQuery]` (ADR 065 §1.5)                            | Rejecting: `serializer-override`              |
| Instance methods, getters and plain properties                                                                             | Only the name is read (§1.7)                  |
| Templates (`isolated`, `embedded`, `fitted`, `atom`, `edit`, `head`, `markdown` and others), other statics                 | Ignored                                       |

An `icon` in an `enumField` config is read as `static icon` is.

An `@operation` declaration MUST hold everything the browser reads of the
operation. Code elsewhere in the module that changes the declared object, or an
object or list held by a constant the declaration uses, is rejecting with
`operation-form`, marked at that code. That covers a write to a property and a
call that changes its argument or receiver, such as `Object.assign` or `push`,
through the class's name, `this` or `super` in a static member, or a variable
set to the class, the operation or a part of it.

When the operation is declared in another module, the resolver MUST reject each
definition that has it and has a class, its own or one it extends, in the module
that holds the code. Lint, which reads one module, can't report these.

These are not rejecting: reading from the operation, passing it to a function,
as cards do to derive one operation from another, and setting the class's static
to another object, which the browser ignores.

The parser can't see a change made:

- by a module that holds none of the definition's classes;
- inside a function that is passed the class or the operation;
- through an array or object that the class, the operation or the constant is
  put in;
- through `this.constructor` or `getDeclaredOperations`;
- by `Object.assign` and the like under another name, such as
  `globalThis.Object.assign`.

Of `static captures`, only the names and each `useAsThumbnail` are read, because
a card's row holds the URL of the capture that feeds its thumbnail. A capture's
other settings are ignored.

The parser MUST lift the markup of a template-literal icon that a class in the
module names, or that the module exports: a module-level `const`, or the
default export, whose value is a template holding one `<svg>` of static
markup: SVG's own elements, with no expression, component, HTML, `<style>` or
`<script>` in it. `...attributes` and template comments are left out of the
markup. An icon that names anything else isn't rejecting. It resolves later,
outside the parser.

### 1.7. Field options

The options argument MUST be an object literal with no spread, or it is
rejecting with `options-not-literal`.

| Key             | Accepted value                                                                  |
| --------------- | ------------------------------------------------------------------------------- |
| `computeVia`    | A BXL formula (§1.8); a JavaScript function is rejecting with `js-compute`      |
| `searchable`    | `true`, a string literal, or an array of string literals                        |
| `query`         | A JSON-like object literal whose strings may hold `$this.<path>` interpolations |
| `description`   | A string literal                                                                |
| `eager`         | A boolean literal                                                               |
| `configuration` | Ignored                                                                         |

Any other value for `searchable`, `query`, `description` or `eager` is
rejecting with `non-literal-option`. Any other key is rejecting with
`unknown-option`.

A JavaScript `computeVia` is outside the subset: the parser MUST mark it with
`js-compute`, and lint MUST report it, whether or not it translates. The
resolver MUST translate it to BXL with the translator the codemod uses, and
MUST NOT reject a definition for `js-compute` itself. When the function
translates, the definition is built with the formula, which MUST pass the
checks an authored one does (§1.8). Where the function read `undefined`, the
formula reads `null`, and ADR 069 governs how its value may differ. When the
function doesn't translate, the definition is rejected with the translator's
codes (§1.9).

A formula sees only a card's fields, so it reads `null` where the function read
a getter, a method or a plain property. The resolver MUST reject a definition
whose translated function reads one, on the card or through the declared types
of what it links to or contains, with `reads-getter`. It MUST NOT reject one only
because it reads a name no class of the type declares: JavaScript reads
`undefined` there and the formula `null`. ADR 069 §1.2 says when a body that
converts such a value is rejected.

A linked card or a contained value can be of a subtype that has the name after
all. The Node indexer MUST read the subtype's field. Where the subtype has a
getter, a method or a plain property by that name, a translated formula that
reads it MUST leave its field out of the row, so that the row counts as a
mismatch and not as a match on the wrong value.

### 1.8. BXL formulas and helpers

A `computeVia` formula MUST take one of two forms, both from the `bxl` export
of `@cardstack/bxl`: the tag, `` bxl`…` ``, or the call, ``bxl(fx`…`)`` or
``bxl(jq`…`)``. Either form MAY follow `bxl.with({ … })`. These rules apply:

- The call's second argument MAY be `{ as: Identifier }`, naming a definition
  that its module exports or that is the type of one of the card's fields. Any
  other second argument is rejecting with `bxl-options`.
- `bxl('…')`, `expression`, `expr` and other plain-string forms are rejecting
  with `bxl-string-form`. Lint SHOULD fix them automatically.
- A `${}` in a BXL literal, or BXL built by concatenation, is rejecting with
  `bxl-interpolation`. BXL's own `\(…)` interpolation is read.
- A helper is a BXL `def` in an exported `fx` or `jq` literal, exported under
  its `def` name; any other export name is rejecting with
  `helper-name-mismatch`. A value passed as a helper that isn't a literal holding
  one `def` is rejecting with `helper-not-one-def`, and a `def` that a
  readable call can't reach because a builtin has its name is rejecting with
  `helper-shadows-builtin`.
- A formula or helper that isn't valid BXL is rejecting with `bxl-syntax`.
- The `bxl.with` argument MUST be an object literal with no spread whose
  values are named-import bindings, `ns.name` on a namespace import, or
  exported helpers of the same module declared above the formula, or it is
  rejecting with `with-not-literal`. Each key MUST equal its helper's `def`
  name, or it is rejecting with `with-key-mismatch`.
- A helper call resolves only to a key of the `with` object or a BXL builtin.
  Any other name is rejecting with `unknown-helper`. Inside a formula,
  `ns.name` is a field path, never a helper.
- The helper call graph MUST be acyclic. A helper that calls itself, directly
  or through others, is rejecting with `recursive-helper`. A `def` written
  inside a formula or helper that recurses is rejecting with the `derive`
  profile's code.
- Every formula and every helper it reaches MUST pass BXL's `derive` profile.
  A failure is rejecting with the profile's own code.

BXL MUST support these forms before the parser reads them as allowed: the
`bxl` tag, `bxl.with`, and a `derive` profile that admits a `def` which is not
recursive and whose body passes `derive`. A formula that uses a form BXL lacks
fails in the browser like any other formula BXL rejects.

### 1.9. Each rejecting form has one stable reason code

Each rejecting form MUST have exactly one reason code, the one this ADR names
for it. The codes have these owners:

- **Parser:** the Module IR's `unread` reasons. This ADR adds
  `platform-name-not-static`, `non-literal-serializer`, `non-literal-captures`
  and `bxl-options` to them, and narrows `serializer-override` to the four hooks in §1.6, so a
  realm `[primitive]` is read (ADR 065 §1.2).
- **Resolver:** `non-realm-definition`, `unknown-serializer`,
  `helper-name-mismatch`, `helper-not-one-def`, `helper-shadows-builtin`,
  `with-key-mismatch`, `unknown-helper`, `recursive-helper`, `bxl-syntax` and
  the `derive` profile's codes, and `bxl-options` for an `as` that names no
  definition it can refer to. Lint SHOULD report them too, as far as the
  module it reads, and the modules it can look up from there, show them. It
  MUST decide what is wrong in a formula with
  the resolver's own code, and MUST NOT report one that a helper it can't
  read could make valid.
- **Translator:** why a JavaScript `computeVia`, or a function it calls,
  doesn't translate (§1.7). These codes explain a `js-compute` form rather
  than name another one, so they are listed in
  `packages/runtime-common/translator/reasons.ts`, not in this ADR or the
  authoring reference. Lint doesn't report them.

Three of the resolver's codes name no form either, so the reference has no entry
for them and lint doesn't report them. `reads-getter` and `converts-undeclared`
explain a `js-compute` form (§1.7). `missing-export` is for a field whose thunk,
as in `linksTo(() => Gone)`, names something its module doesn't export.
TypeScript reports that, and only the definitions with the field fail: the
module's others MUST build, as they do in the browser.

A code MUST NOT change meaning once it ships, because lint messages, the
authoring reference, the indexing backlog and the codemod's comments cite it.
A change that adds, removes or changes a form MUST change, in the same pull
request, this ADR's tables, the parser or resolver, the Module IR format, the
lint rule and the reference's documentation entry (§1.12).

### 1.10. Lint enforces the subset

One lint engine MUST check the subset wherever authors write code: the realm's
`_lint` endpoint, which the Boxel CLI and code mode call, and editors through
`eslint-plugin-boxel`. It MUST report each rejecting form with its reason code
and source span. A tool that doesn't save the source `_lint` returns SHOULD ask
for a check instead (`_lint?check=definitions`), whose spans are in the source
it was sent. Lint's severity MUST come from the same rollout-stage setting that
routes definitions between the Node indexer and the browser, never from a
severity written into the rule. That setting is `INDEXING_STAGE`, read through
`packages/runtime-common/etc/indexing-stage.cjs`:

| Stage                      | Lint                                                          |
| -------------------------- | ------------------------------------------------------------- |
| Shadow                     | Silent                                                        |
| Node with browser fallback | Warns                                                         |
| Node only                  | Errors in the tools; the realm server still accepts the write |

### 1.11. The realm server never refuses a write for its syntax

The realm server MUST accept a module write whatever forms it uses, and
whether or not it parses. It MUST NOT run lint or the parser on the write
path to refuse a write. A module the parser can't read takes the
broken-module path, or routes its definitions to the browser, as §1.1 says.
The `/mcp` write tools and the in-app assistant's `run-realm-code` refuse a
module they lint when it has lint errors, and MUST NOT count this rule's among
them. Tools such as the Boxel CLI MAY refuse to push a module locally when lint
errors.

### 1.12. One authoring reference changes with the subset

The authoring reference, at `docs/card-definition-syntax.md` and as a Claude
skill in cardstack/boxel-skills, MUST say what a definition may contain. It
MUST have one entry for each reason code, with an allowed example, a rejected
example, the code and the fix, at a stable anchor that lint messages link to.
Its documentation form MUST change in the same pull request as any change to
the subset, and the skill MUST follow in the next boxel-skills release this
repository pins. It MUST say which rollout stage it describes. Documentation
in this repository that shows how to write a definition MUST show only read
forms, and SHOULD link to the reference.

## 2. Rationale

The worker's index pass computes each card's row from the card's parsed
definition and its BXL, without loading the card's module [1]. ADR 064 forbids running that module in Node [4], so whatever the
builder needs from a definition has to be readable by a parser. A December 2026
spike built 75.8% of 1,759 production definitions this way from decorated
definitions [1]. Keeping the decorator syntax means authors, their agents, Glint, ESLint and code
mode's schema editor, which edits decorated fields through
`module-syntax.ts`, keep working unchanged [2], and the browser keeps running
the same source.

The subset is defined by import binding and by static forms because those are
what a parser can decide alone. A spelling rule would misread a local `field`
that isn't the platform's, and miss `import { field as f }`. A function passed
through a binding or a wrapper can only be followed by running the code [1].
The parser stops at realm modules and the base realm because a module from
npm or the host is code it can't keep up with, and in a sample of 11,925 realm
modules no such import was used as a card's parent or a field type [1].
The platform's icon modules are the exception because they are generated from
SVG files in one fixed shape, so an icon's markup can be read from its module,
reached directly or through one generated index, without following any other
code [1].
An `enumField(…)` binding the module doesn't export is read like a
non-exported class: its base and literal config are as readable either way.
A December 2026 count found 588 such bindings in production, reached by
12,315 instance rows [6]. An `enumField(…)` call written as a field's type,
`contains(enumField(StringField, { … }))`, is read the same way, named for
its field: the same count found 113 of them among 165 definitions with a
non-reference field type, which together reached 10,458 rows [6]. Primitives follow ADR 065: naming a registered
serializer is data, while a hook is code [3].

A JavaScript `computeVia` is translated because many existing definitions hold
one. Translating it lets Node build the definition before its module is converted, from the formula the
codemod would write [1]. It stays outside the subset, because whether a
function translates depends on what the translator covers, which an author
can't tell from its form.

Enforcement is lint, not write refusal, for three reasons. Realms hold
definitions outside the subset, many of them copied from the
catalog, and a refusal would block every edit to those modules, including the
partial edits that move them toward the subset [1]. The rollout needs a stage
where rejecting forms still work and authors only get warnings [1]. And a
module outside the subset has somewhere to go: its definitions route to the
browser, or index as error rows with their last good values, as a broken
module's cards do [1].

Stable reason codes tie the pieces together. The parser or resolver writes a
code, lint shows it, the reference explains it and the codemod cites it [1].
Changing the subset in one place without the others would leave authors with
a lint message that points nowhere, or a rule the parser doesn't keep, so they
change together.

## 3. Considered options

- **The card API's decorators, restricted to a subset that lint enforces
  (chosen).** One source serves authors, their tools and the browser.
- **A `<schema>` tag inside the module.** A proof of concept needed a
  compiler that lowers the tag before `content-tag`, new Glint support and a
  new code mode editor [5]. That tooling costs more than the subset, which
  reuses the tools authors use for any module [1].
- **Definitions in separate BXL files.** Each definition would be split
  between a BXL file and the module holding its templates, and editors,
  Glint and go-to-definition would lose the link between them.
- **TypeScript interfaces as schemas.** Types are erased before the browser
  runs the module, so the browser would need a second description of the same
  fields, and an interface can't carry `computeVia` or field options.
- **Refuse writes that leave the subset.** Rejected in §2.
- **Recognize platform names by spelling, parse down into `node_modules`, or
  require `markDefinition` on every definition.** Rejected in §2 and §1.4.

## 4. Sources

1. Indexing Speed Up spec: §1.2 (non-goals and the rejected syntaxes), §2.3
   (the spike), §3.1 (invariants), §3.2 and its subsections (the subset),
   §3.3 and §3.3.1 (lint and the authoring reference), §3.7 (icons), §3.10
   (error rows), §6 (the codemod), §10 (risks) and decisions 14, 20, 45, 46,
   47 and 48. The Module IR format, §1, §3 and §5. The Resolved definition
   format, §2.
2. `packages/runtime-common/module-syntax.ts`.
3. ADR 065 §1.2, §1.4 and §1.5, proposed in #8281.
4. ADR 064 §1.2 and §1.3, proposed in #8278.
5. #8193, a proof of concept of the `<schema>` tag.
6. A December 2026 count of production definitions, by
   `scripts/count-js-definitions/`.

## 5. Remediation

Known gaps are listed in [remediation/066.md](remediation/066.md).
