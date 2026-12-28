# @cardstack/boxel/no-unused-imports

📝 Remove unused import bindings while preserving module evaluation.

🔧 This rule is automatically fixable by the [`--fix` CLI option](https://eslint.org/docs/latest/user-guide/command-line-interface#--fix).

<!-- end auto-generated rule header -->

## Rule Details

Importing a module executes its top-level code, so an import declaration whose bindings are all unused cannot simply be deleted without changing runtime behavior. This rule reports unused import bindings and fixes them without discarding module evaluation:

1. When a declaration still has used specifiers, only the unused specifiers are removed.
2. A declaration whose bindings are all unused is deleted outright only when it is type-only (type imports are erased at runtime) or when its module matches the `sideEffectFreeModules` option.
3. Any other fully-unused declaration is rewritten to a bare side-effect import (`import 'module';`), so the module's top-level code still runs.

A binding counts as used when it has any reference, including references from a `<template>` tag recorded by ember-eslint-parser.

With the `restorableImports` option, only the bindings it names are removed. Any other binding is kept and marked used, so `no-unused-vars` doesn't report it either. Use it when a rule that injects missing imports runs alongside this one and each edit to a file is linted on its own: an edit can add an import that only a later edit uses, and removing it in between would leave that usage undefined unless the injecting rule puts it back. A lint run inside the plugin's `utils.withFinalSource` ignores the option and removes every unused binding, for a module no later edit will change, such as a submission.

Examples of **incorrect** code for this rule:

```js
import { CardDef, FieldDef } from '@cardstack/base/card-api';

export class MyCard extends CardDef {} // FieldDef is never used
```

Examples of **correct** code for this rule:

```js
import { CardDef } from '@cardstack/base/card-api';

export class MyCard extends CardDef {}
```

```js
// bindingless imports are kept for their side effects
import './register';
```

## Options

```js
'@cardstack/boxel/no-unused-imports': [
  'error',
  {
    sideEffectFreeModules: ['@cardstack/base/*', 'some-exact-module'],
    restorableImports: {
      CardDef: ['CardDef', '@cardstack/base/card-api'],
      StringField: ['default', '@cardstack/base/string'],
    },
  },
],
```

- `sideEffectFreeModules` — modules whose fully-unused import declarations may be deleted outright instead of being rewritten to a side-effect import. An entry ending in `*` matches by prefix; any other entry matches exactly. Default: `[]` (nothing is ever deleted outright).
- `restorableImports` — the bindings that may be removed, each keyed by its local name and mapped to `[exportName, module]` (`'default'` for a default import): the same shape as `missing-card-api-import`'s `importMappings`. A binding is removed only when its local name, the export it imports and its module all match an entry. Default: unset, which lets every unused binding be removed.

## When Not To Use It

If unused imports should stay visible as errors for a human author to resolve — for example in hand-written application source — use `@typescript-eslint/no-unused-vars` instead and leave this rule off.
