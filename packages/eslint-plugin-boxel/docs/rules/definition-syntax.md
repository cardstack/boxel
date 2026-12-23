# @cardstack/boxel/definition-syntax

📝 Disallow forms in card and field definitions that the realm server cannot read without running them.

<!-- end auto-generated rule header -->

The realm server reads a card or field definition with a parser instead of running it, so a definition may only use the forms the parser can read. This rule runs that parser and reports each form it can't read, with its reason code and a link to the code's entry in the [card definition syntax reference](../../../../docs/card-definition-syntax.md). Each entry has an allowed example, a rejected example and the fix.

It reports only what one module's own source shows. A problem that takes another module or an analysis of a BXL formula to find, such as `non-realm-definition` or `derive-call-banned`, isn't reported.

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
