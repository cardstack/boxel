# @cardstack/boxel/no-restricted-dynamic-imports

📝 Disallow loading a restricted module by dynamic `import()`, a loader's `import()` method, `require()`, `import.meta.resolve()`, or an `import()` type.

<!-- end auto-generated rule header -->

ESLint's `no-restricted-imports` checks `import` and `export … from` declarations and TypeScript's `import x = require()`. This rule checks the other places a module names another: a dynamic `import()`, a loader's `import()` method (`loader.import()`, `loader['import']()`), `require()` and `require.resolve()` (whatever `require` is bound to), `import.meta.resolve()`, and an `import()` type (`typeof import('x')`). Give it the same modules, so loading a restricted module some other way doesn't get past the restriction. `no-restricted-imports` reads a pattern such as `@example/ui` as covering the modules under it too, and this rule doesn't, so list `@example/ui/*` as well.

A specifier built from a template literal, `String.raw` or `+` is read up to its first runtime value, following a name bound to a `const` and each branch of `?:`, `??`, `||` and `&&`. It is reported when that known start names a restricted module or reaches a `/*` pattern's scope, so ``import(`@example/ui/${name}`)`` is reported. A specifier whose package name is chosen at runtime, such as ``import(`@example/${name}`)``, `import(name)` with `name` a `let` or a parameter, is not.

## Options

- `patterns` — the restricted modules. A pattern ending in `/*` names every module under that scope or path, such as `@example/ui/*`. Any other pattern names one module exactly, such as `@example/ui`. Case is ignored, as `no-restricted-imports` ignores it by default.
- `message` — text added to each report, such as what to use instead.

Pret UI configures it, with `no-restricted-imports`, to keep boxel-ui out (`packages/pretui/eslint.config.mjs`).
