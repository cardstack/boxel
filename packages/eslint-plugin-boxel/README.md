# eslint-plugin-boxel

ESLint plugin for Boxel-specific rules

## Installation

This is currently only for use within the Boxel monorepo. In the future, we expect to publish an installable package for use elsewhere.

## Usage

The plugin exports flat configs. Use its `recommended` config in your `eslint.config.mjs`:

```js
import plugin from '@cardstack/eslint-plugin-boxel';

export default [plugin.configs.recommended];
```

or register the plugin and configure the rules you want:

```js
import plugin from '@cardstack/eslint-plugin-boxel';

export default [
  {
    plugins: { '@cardstack/boxel': plugin },
    rules: {
      '@cardstack/boxel/rule-name': 'error',
    },
  },
];
```

## Rules

<!-- begin auto-generated rules list -->

💼 Configurations enabled in.\
✅ Set in the `recommended` configuration.\
🔧 Automatically fixable by the [`--fix` CLI option](https://eslint.org/docs/user-guide/command-line-interface#--fix).

| Name                                                                                     | Description                                                                                                                                                                      | 💼  | 🔧  |
| :--------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-- | :-- |
| [definition-syntax](docs/rules/definition-syntax.md)                                     | disallow forms in card and field definitions that the realm server cannot read without running them                                                                              |     |     |
| [missing-card-api-import](docs/rules/missing-card-api-import.md)                         | disallow usage of card-api with missing imports with auto-fix                                                                                                                    | ✅  | 🔧  |
| [no-cloud-provider-sdk](docs/rules/no-cloud-provider-sdk.md)                             | Disallow loading a cloud provider SDK outside the modules that adapt it, by static import, re-export, dynamic `import()`, or `require()`                                         |     |     |
| [no-css-position-fixed](docs/rules/no-css-position-fixed.md)                             | disallow `position: fixed` in card CSS because cards should not break out of their bounding box                                                                                  |     |     |
| [no-duplicate-imports](docs/rules/no-duplicate-imports.md)                               | Prevent duplicate imports from the same module                                                                                                                                   | ✅  | 🔧  |
| [no-forbidden-head-tags](docs/rules/no-forbidden-head-tags.md)                           | disallow forbidden HTML elements in `static head` templates — only `<title>`, `<meta>`, and `<link>` are permitted                                                               | ✅  |     |
| [no-literal-realm-urls](docs/rules/no-literal-realm-urls.md)                             | Disallow environment-specific realm URLs in code; use the registered prefixes like @cardstack/catalog/ instead                                                                   |     | 🔧  |
| [no-raf-for-state](docs/rules/no-raf-for-state.md)                                       | disallow `requestAnimationFrame` in Ember component files — use `scheduleOnce("afterRender", ...)` from `@ember/runloop` instead so that `settled()` in tests can track the work |     |     |
| [no-reserved-field-names](docs/rules/no-reserved-field-names.md)                         | disallow `@field` declarations under names the system reserves for its own getters (e.g. `captureURLs`)                                                                          | ✅  |     |
| [no-restricted-dynamic-imports](docs/rules/no-restricted-dynamic-imports.md)             | Disallow loading a restricted module by dynamic `import()`, a loader's `import()` method, `require()`, `import.meta.resolve()`, or an `import()` type                            |     |     |
| [no-stale-import-exemptions](docs/rules/no-stale-import-exemptions.md)                   | Disallow a line exemption from `no-restricted-imports` on a line that imports no restricted module                                                                               |     |     |
| [no-unused-imports](docs/rules/no-unused-imports.md)                                     | Remove unused import bindings while preserving module evaluation                                                                                                                 |     | 🔧  |
| [no-url-form-base-imports](docs/rules/no-url-form-base-imports.md)                       | disallow the https://cardstack.com/base/ alias outside the positions that define or recognize it; auto-fix import specifiers to @cardstack/base/                                 | ✅  | 🔧  |
| [no-url-from-realm-identifier](docs/rules/no-url-from-realm-identifier.md)               | Disallow passing a realm identifier to a URL constructor or parse probe, which mishandles the canonical prefix form                                                              |     |     |
| [realm-server-test-template-database](docs/rules/realm-server-test-template-database.md) | Disallow a realm-server test module that brings up realms before every test without a template database, which indexes them from scratch each time                               |     |     |
| [template-missing-invokable](docs/rules/template-missing-invokable.md)                   | disallow missing helpers, modifiers, or components in \<template\> with auto-fix to import them                                                                                  | ✅  | 🔧  |

<!-- end auto-generated rules list -->

Development note: after adding a new rule, run `pnpm update` to re-generate docs and recommended-rules list
