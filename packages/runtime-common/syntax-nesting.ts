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

// How many syntax nodes a module may have. Reading one takes about 800 bytes of
// heap a node, most of it for tracking scopes, so this is about 200 MB. The
// modules past it are bundles: a library, or a whole app, built into one file.
export const MAX_MODULE_NODES = 250_000;

// About how many nodes a module's source parses to, without parsing it: its
// words and opening brackets. Most code has 0.9 to 1.7 nodes for each, so this
// mostly errs low, and a module it lets through is counted exactly once parsed.
// Text in a long string counts too, though it is one node; `+` and `/` are taken
// as parts of words so that base64 counts as little as it can.
export function estimatedNodes(source: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < source.length; i++) {
    let c = source.charCodeAt(i);
    let isWord =
      (c >= 97 && c <= 122) || // a-z
      (c >= 65 && c <= 90) || // A-Z
      (c >= 46 && c <= 57) || // . / 0-9
      c === 95 || // _
      c === 36 || // $
      c === 43 || // +
      c > 127;
    if ((isWord && !inWord) || c === 40 || c === 91 || c === 123) {
      count++;
    }
    inWord = isWord;
  }
  return count;
}

// Whether `node` and its descendants are more than `limit` nodes.
export function hasMoreNodesThan(node: t.Node, limit: number): boolean {
  let count = 0;
  let stack: t.Node[] = [node];
  while (stack.length > 0) {
    if (++count > limit) {
      return true;
    }
    for (let child of childrenOf(stack.pop()!)) {
      stack.push(child);
    }
  }
  return false;
}

// Whether `node` has a descendant more than `limit` levels below it. It walks
// without recursing, so any depth can be measured.
export function nestsDeeperThan(node: t.Node, limit: number): boolean {
  let stack: [t.Node, number][] = [[node, 0]];
  while (stack.length > 0) {
    let [current, depth] = stack.pop()!;
    if (depth > limit) {
      return true;
    }
    for (let child of childrenOf(current)) {
      stack.push([child, depth + 1]);
    }
  }
  return false;
}

function childrenOf(node: t.Node): t.Node[] {
  let children: t.Node[] = [];
  for (let key in node) {
    if (SKIPPED.has(key)) {
      continue;
    }
    let value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (let child of value) {
        if (isNode(child)) {
          children.push(child);
        }
      }
    } else if (isNode(value)) {
      children.push(value);
    }
  }
  return children;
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
