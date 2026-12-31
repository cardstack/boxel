import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

// The modules the compiler adds an import of to a module that has a template,
// and those to one that has a template in expression position.
const TEMPLATE_MODULES = ['@ember/component', '@ember/template-factory'];
export const TEMPLATE_EXPRESSION_MODULES = [
  ...TEMPLATE_MODULES,
  '@ember/component/template-only',
];
// What it adds for an ember-concurrency task written as an async arrow
// function.
const ASYNC_ARROW_RUNTIME = 'ember-concurrency/-private/async-arrow-runtime';

// The specifier of every module a module can load, in source order, then those
// the compiler adds. It includes an import the compiler drops because only
// types use it: telling one apart would take reading the names every template
// uses.
export function readLoads(
  program: NodePath<t.Program>,
  templates: { any: boolean; expression: boolean },
): string[] {
  let loads = new Set<string>();
  program.traverse({
    ImportDeclaration({ node }) {
      if (
        node.importKind !== 'type' &&
        !allTypes(node.specifiers.map((s) => 'importKind' in s && s.importKind))
      ) {
        loads.add(node.source.value);
      }
    },
    ExportNamedDeclaration({ node }) {
      if (
        node.source &&
        node.exportKind !== 'type' &&
        !allTypes(node.specifiers.map((s) => 'exportKind' in s && s.exportKind))
      ) {
        loads.add(node.source.value);
      }
    },
    ExportAllDeclaration({ node }) {
      if (node.exportKind !== 'type') {
        loads.add(node.source.value);
      }
    },
    CallExpression({ node }) {
      let [target] = node.arguments;
      if (node.callee.type === 'Import' && target?.type === 'StringLiteral') {
        loads.add(target.value);
      }
    },
  });
  if (templates.any) {
    TEMPLATE_MODULES.forEach((module) => loads.add(module));
  }
  if (templates.expression) {
    TEMPLATE_EXPRESSION_MODULES.forEach((module) => loads.add(module));
  }
  if (loads.has('ember-concurrency')) {
    loads.add(ASYNC_ARROW_RUNTIME);
  }
  return [...loads];
}

// The specifiers in the source of a module that is too large to parse. It takes
// text that only looks like an import, such as one in a string, for one too: a
// dependency too many re-indexes a card for nothing, and one missing leaves it
// stale. It leaves out only what could never be resolved.
export function scanLoads(source: string, hasTemplates: boolean): string[] {
  let loads = new Set<string>();
  for (let [, , specifier] of source.matchAll(IMPORT_TEXT)) {
    if (URL.canParse(specifier, 'https://realm/')) {
      loads.add(specifier);
    }
  }
  if (hasTemplates) {
    TEMPLATE_EXPRESSION_MODULES.forEach((module) => loads.add(module));
  }
  if (loads.has('ember-concurrency')) {
    loads.add(ASYNC_ARROW_RUNTIME);
  }
  return [...loads];
}

// White space and comments. Their number and length are bounded, so that text
// with thousands of unclosed comments isn't read to its end for each.
const GAP = String.raw`\s*(?:(?:\/\/[^\n]{0,500}\n|\/\*(?:[^*]|\*(?!\/)){0,500}\*\/)\s*){0,8}`;

// `import './x'`, `import('./x')`, and the `from './x'` of an import or export.
const IMPORT_TEXT = new RegExp(
  String.raw`(?<![\w$])(?:from|import)${GAP}(?:\(${GAP})?(["'])([^"'\\\n]+)\1`,
  'g',
);

// Whether a declaration names something and all of it is types, so compiling
// removes the whole declaration. `import {} from './x'` still loads './x'.
function allTypes(kinds: unknown[]): boolean {
  return kinds.length > 0 && kinds.every((kind) => kind === 'type');
}
