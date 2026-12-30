import type * as t from '@babel/types';

// The module parser, the translator and the BXL parser all recurse into what
// they read, so how deeply nested a module or a formula they accept would
// depend on the stack of the thread they run on: a pool thread has four times
// the main thread's. A limit on nesting, far below what either stack holds,
// makes the answer depend on the bytes alone (ADR 074 §1.4).

// How deeply a module may nest syntax. The deepest in the base realm and the
// catalog is under 50.
export const MAX_MODULE_NESTING = 1_000;

// How deeply a formula may nest: the syntax of a `computeVia` body, or the
// brackets of a BXL literal. The deepest `computeVia` in the base realm and
// the catalog is under 20.
export const MAX_FORMULA_NESTING = 200;

// Whether `node` has a descendant more than `limit` levels below it. It walks
// without recursing, so any depth can be measured.
export function nestsDeeperThan(node: t.Node, limit: number): boolean {
  let stack: [unknown, number][] = [[node, 0]];
  while (stack.length > 0) {
    let [current, depth] = stack.pop()!;
    if (depth > limit) {
      return true;
    }
    for (let key in current as object) {
      if (SKIPPED.has(key)) {
        continue;
      }
      let value = (current as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (let child of value) {
          if (isNode(child)) {
            stack.push([child, depth + 1]);
          }
        }
      } else if (isNode(value)) {
        stack.push([value, depth + 1]);
      }
    }
  }
  return false;
}

const SKIPPED = new Set([
  'loc',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
]);

function isNode(value: unknown): value is t.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}
