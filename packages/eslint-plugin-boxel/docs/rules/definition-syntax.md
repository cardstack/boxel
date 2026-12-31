# @cardstack/boxel/definition-syntax

📝 Disallow forms in card and field definitions that the realm server cannot read without running them.

🔧 This rule is automatically fixable by the [`--fix` CLI option](https://eslint.org/docs/latest/user-guide/command-line-interface#--fix).

<!-- end auto-generated rule header -->

The realm server reads a card or field definition with a parser instead of running it, so a definition may only use the forms the parser can read. This rule runs that parser and reports each form it can't read, with its reason code and a link to the code's entry in the [card definition syntax reference](../../../../docs/card-definition-syntax.md). Each entry has an allowed example, a rejected example and the fix.

It also runs BXL's static analysis on each computed field's formula, with the helpers it passes, and reports why the formula can't be a computed field, such as `bxl-syntax`, `unknown-helper` or `derive-call-banned`. The definition resolver decides with the same code, so the rule reports no formula the resolver accepts.

Some problems take another module to find: a parent or field type that isn't a definition (`non-realm-definition`, `class-factory`), an `as` that names a class the formula can't use (`bxl-options`), a `bxl.with` key that isn't the helper's `def` name, and a fault inside an imported helper. When the realm server's `_lint` endpoint runs the rule, it first looks up what the module's definitions import, and the rule judges them by that. In an editor nothing is looked up, so the rule reports what the module's own source shows, which includes a class or helper imported from a package, but not one from a URL. Either way, it says nothing of an import it has no answer for, nor of a problem in a formula that a helper it couldn't see could explain. The reference lists [what lint can't tell](../../../../docs/card-definition-syntax.md#what-lint-cant-tell).

## Autofix

The rule fixes `bxl-string-form`: `bxl('…')`, `expression('…')` and `expr('…')` become `` bxl`…` ``, with `bxl` and `fx` imported if they need to be. It offers no fix when the formula isn't a literal in the call, when its text can't be written unchanged in a template literal (such as one with a backtick or `${`), when the fix would drop a comment, or when the name `bxl` or `fx` is already taken. No other code has a fix.

## Severity

Don't set this rule's severity yourself. Use the plugin's `definitions` config, which takes it from the indexing rollout stage (ADR 066 §1.10):

```js
import plugin from '@cardstack/eslint-plugin-boxel';

export default [
  { files: ['**/*.ts', '**/*.gts'], ...plugin.configs.definitions },
];
```

| `INDEXING_STAGE`   | Severity |
| ------------------ | -------- |
| `shadow` (default) | `off`    |
| `browser-fallback` | `warn`   |
| `node-only`        | `error`  |

The default is in `packages/runtime-common/etc/indexing-stage.cjs`, and the environment variable overrides it.

Don't use the config for the base realm, whose modules aren't held to this syntax.

## Requirements

The parser is TypeScript. When the rule is on, ESLint has to run in a Node that can load it, such as the version this repository pins. In any other Node, the rule reports one message on each file saying the syntax wasn't checked, and the other rules report as usual. When it is off, the parser is never loaded.
