import * as babel from '@babel/core';
//@ts-ignore type import requires a newer Typescript with node16 moduleResolution
import makeEmberTemplatePlugin from 'babel-plugin-ember-template-compilation/browser';
//@ts-ignore breaks esbuild for VS Code extension
import type { Options as EmberTemplatePluginOptions } from 'babel-plugin-ember-template-compilation/src/plugin';
//@ts-ignore breaks esbuild for VS Code extension
import type { ExtendedPluginBuilder } from 'babel-plugin-ember-template-compilation/src/js-utils';
import { loaderPlugin } from './loader-plugin.ts';
import { exportIdentityPlugin } from './export-identity-plugin.ts';
//@ts-ignore ironically no types are available
import typescriptPlugin from '@babel/plugin-transform-typescript';
//@ts-ignore no types are available
import emberConcurrencyAsyncPlugin from 'ember-concurrency-async-plugin';
import { generateScopedCSSPlugin } from 'glimmer-scoped-css/ast-transform';

//@ts-ignore no upstream types
import decoratorTransforms from 'decorator-transforms';

//@ts-ignore no upstream types
import * as emberCompiler from 'ember-source/ember-template-compiler/index.js';

import {
  contentTagPreprocessor,
  loadContentTag,
} from './content-tag-loader.ts';
import { lowerSchemaBlocksForRuntime } from './schema-compiler/lower.ts';

import { md5 } from 'super-fast-md5';

const scopedCSSTransform = generateScopedCSSPlugin({
  noGlobal: true,
}) as ExtendedPluginBuilder;

// ember-source's defaultId hashes the template source via node's crypto
// module, looked up through `module.require` / `globalThis.require`. Under
// the ESM compiler entry neither is defined, so defaultId falls back to
// `() => null` and the emitted template JSON contains `"id": null`. Wrap
// precompile with a deterministic id derived from super-fast-md5, which
// works identically in node and the browser.
function templateId(src: string) {
  return md5(src).substring(0, 8);
}

const compiler = {
  ...emberCompiler,
  precompile(template: string, options: Record<string, unknown> = {}) {
    return (emberCompiler as { precompile: Function }).precompile(template, {
      ...options,
      id: options.id || templateId,
    });
  },
};

// The version of what `transpileJS` makes from a given source. Compiled modules
// are cached, and served with validators, by their source alone, so a change
// that makes the same source compile differently must bump this, or output
// from before the change outlives it. Version 2 tags exported classes with
// their identity; version 3 tags the definitions a module marks with
// `markDefinition`, in place of the results of a fixed list of factories;
// `Symbol.for('cardstack-ident')`; version 5 lowers `<schema>...</schema>`
// blocks into runtime `@field` / `@operation` / `@cardstack/bxl` bindings.
//
// This covers the code in this package. A change to an installed package that
// `transpileJS` runs is covered by `TRANSPILER_PACKAGES` below instead.
export const TRANSPILE_VERSION = 5;

// The installed packages whose code decides what `transpileJS` makes from a
// given source. The realm server derives a transpiler identity from what is
// installed for each of them (see `realm-server/lib/transpiler-identity.ts`),
// so upgrading or patching one changes the module validator without a bump of
// `TRANSPILE_VERSION`. Every package that this file loads, directly or
// through the files it imports, is listed here; a realm-server test checks
// that.
export const TRANSPILER_PACKAGES = [
  '@babel/core',
  '@babel/plugin-transform-typescript',
  'babel-plugin-ember-template-compilation',
  'content-tag',
  'decorator-transforms',
  'ember-concurrency-async-plugin',
  'ember-source',
  'glimmer-scoped-css',
  'super-fast-md5',
] as const;

// `identity.moduleIdentifier` names the module in its canonical form: the
// canonical name of the realm that serves it, followed by its path. When
// given, every exported class is tagged with it (see
// export-identity-plugin.ts).
export async function transpileJS(
  content: string,
  debugFilename: string,
  identity?: {
    moduleIdentifier: string;
  },
): Promise<string> {
  const contentIsAllWhitespace = content.match(/^\s*$/);

  if (contentIsAllWhitespace) {
    return '';
  }

  await loadContentTag();
  const processor = contentTagPreprocessor();
  // content-tag surfaces this filename in user-facing "Parse Error at ..."
  // messages. The caller passes an absolute path (e.g. "/broken.gts") so
  // babel's moduleName resolution is deterministic, but for error messages
  // we want the cleaner relative form.
  let contentTagFilename = debugFilename.startsWith('/')
    ? debugFilename.slice(1)
    : debugFilename;
  // schema-lower v3: BXL // null-coalesce + bare field ref lowering
  content = lowerSchemaBlocksForRuntime(content);
  content = processor.process(content, {
    filename: contentTagFilename,
    inline_source_map: true,
  }).code;

  const templateOptions: EmberTemplatePluginOptions = {
    compiler,
    transforms: [scopedCSSTransform],
  };

  const transformed = await babel.transformAsync(content, {
    filename: debugFilename,
    compact: false, // this helps for readability when debugging
    plugins: [
      emberConcurrencyAsyncPlugin,
      [typescriptPlugin, { allowDeclareFields: true }],
      [decoratorTransforms],
      [makeEmberTemplatePlugin, templateOptions],
      loaderPlugin,
      ...(identity
        ? [
            [
              exportIdentityPlugin,
              { moduleIdentifier: identity.moduleIdentifier },
            ],
          ]
        : []),
    ],
    highlightCode: false, // Do not output ANSI color codes in error messages so that the client can display them plainly
  });
  const src = transformed?.code;
  if (!src) {
    throw new Error('bug: should never get here');
  }

  return src;
}
