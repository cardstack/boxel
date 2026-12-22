# @cardstack/boxel/no-stale-import-exemptions

📝 Disallow a line exemption from `no-restricted-imports` on a line that imports no restricted module.

<!-- end auto-generated rule header -->

A package that restricts a module but still needs a few of its imports exempts each one on its own line:

```ts
// eslint-disable-next-line no-restricted-imports -- no counterpart yet
import { Select } from '@example/ui/components';
```

When the import moves off the restricted module, a comment left behind exempts whatever import lands on that line later. This rule reports it. ESLint's unused-directive report would find it too, but that report covers every rule at once, so a config whose files keep directives for rules it doesn't run can't turn it on.

The rule reads `eslint-disable-line` and `eslint-disable-next-line` comments, line or block, that name `no-restricted-imports`. It doesn't read `eslint-disable` … `eslint-enable` ranges.

## Options

- `patterns` — the restricted modules, written as for `no-restricted-dynamic-imports`. This rule ignores a group's `message`. Give it the modules `no-restricted-imports` restricts. `no-restricted-imports` reads a pattern such as `@example/ui` as covering the modules under it too, and this rule doesn't, so list `@example/ui/*` as well.
