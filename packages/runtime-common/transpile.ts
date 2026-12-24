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

// The version of what the realm stores and serves with a compiled module.
// Compiled modules are cached, and served with validators, by their source
// alone, so a change that makes the same source give a different result must
// bump this, or results from before the change outlive it. Version 2 tags
// exported classes with their identity; version 3 tags the definitions a
// module marks with `markDefinition`, in place of the results of a fixed list
// of factories; version 4 keys the tag by `Symbol.for('cardstack-ident')`.
//
// The realm server names the code `transpileJS` runs in the module validator
// (see `TRANSPILER_SOURCE_FILES` and `TRANSPILER_PACKAGES` below), so a change
// to that code needs no bump. A bump is still needed for a change to what the
// realm builds around the compiled text: the headers and dependency keys it
// stores with it (see `Realm#compileModule`). The realm server keeps
// `module_transpile_cache` across a full reindex, so a missed bump is not
// cleared by one.
export const TRANSPILE_VERSION = 4;

// The files in this package whose code decides what `transpileJS` makes from a
// given source: this file and every file it loads, directly or not. The realm
// server hashes their contents into its transpiler identity, as it does the
// packages below. A realm-server test checks that the list is complete.
export const TRANSPILER_SOURCE_FILES = [
  'content-tag-loader.ts',
  'export-identity-plugin.ts',
  'loader-plugin.ts',
  'transpile.ts',
] as const;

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

// A compiled module: its code, and the specifier of every `import` and
// `export … from` declaration in it.
export interface CompiledModule {
  code: string;
  importSpecifiers: string[];
}

// Compiles a module's source. The realm server supplies one that runs
// `transpileModule` on a worker thread; everywhere else calls it directly.
// A compiler that queues compiles calls `hooks.onStart` when this one leaves
// the queue and starts; one that doesn't queue may not call it.
export type ModuleCompiler = (
  content: string,
  debugFilename: string,
  identity?: { moduleIdentifier: string },
  hooks?: { onStart?: () => void },
) => Promise<CompiledModule>;

// Records the specifiers of the compiled module's declarations, read off the
// finished AST so they match the generated code without parsing it again. It
// is the last plugin, and `post` runs after every plugin's traversal and
// earlier plugins' `post`, so imports the other plugins removed (type-only
// ones) or added (the template compiler's) are already settled. Declarations
// sit only at the top level of a module. `import()` is not one: the loader
// plugin rewrites every call into `import.meta.loader.import(…)`.
function importSpecifiersPlugin(specifiers: string[]) {
  return () => ({
    post(file: babel.BabelFile) {
      for (let node of file.ast.program.body) {
        if (
          (node.type === 'ImportDeclaration' ||
            node.type === 'ExportAllDeclaration' ||
            node.type === 'ExportNamedDeclaration') &&
          node.source
        ) {
          specifiers.push(node.source.value);
        }
      }
    },
  });
}

// The compiled code alone.
export async function transpileJS(
  content: string,
  debugFilename: string,
  identity?: {
    moduleIdentifier: string;
  },
): Promise<string> {
  return (await transpileModule(content, debugFilename, identity)).code;
}

// `identity.moduleIdentifier` names the module in its canonical form: the
// canonical name of the realm that serves it, followed by its path. When
// given, every exported class is tagged with it (see
// export-identity-plugin.ts).
export async function transpileModule(
  content: string,
  debugFilename: string,
  identity?: { moduleIdentifier: string },
): Promise<CompiledModule> {
  const contentIsAllWhitespace = content.match(/^\s*$/);

  if (contentIsAllWhitespace) {
    return { code: '', importSpecifiers: [] };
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
  content = processor.process(content, {
    filename: contentTagFilename,
    inline_source_map: true,
  }).code;

  const templateOptions: EmberTemplatePluginOptions = {
    compiler,
    transforms: [scopedCSSTransform],
  };

  let importSpecifiers: string[] = [];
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
      importSpecifiersPlugin(importSpecifiers),
    ],
    highlightCode: false, // Do not output ANSI color codes in error messages so that the client can display them plainly
  });
  const src = transformed?.code;
  if (!src) {
    throw new Error('bug: should never get here');
  }

  return { code: src, importSpecifiers };
}
