import type * as t from '@babel/types';

import type { ModuleIR } from './module-ir/types.ts';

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

export const TOO_DEEP_MESSAGE = `the module nests more than ${MAX_MODULE_NESTING} levels deep`;
export const TOO_LARGE_MESSAGE = `the module has more than ${MAX_MODULE_NODES} syntax nodes`;

// Whether `ir` is of a module past `MAX_MODULE_NESTING` or `MAX_MODULE_NODES`,
// which may be valid code that only the limit keeps from being read.
export function isPastLimit({ parseError }: ModuleIR): boolean {
  return (
    parseError?.message === TOO_DEEP_MESSAGE ||
    parseError?.message === TOO_LARGE_MESSAGE
  );
}

// About how many nodes a module's source parses to, without parsing it: its
// words and opening brackets. It mostly errs low, and a module it lets through is
// counted exactly once parsed. The words of a string or a comment count too, so a
// module with over a megabyte of prose in one is past the limit. Base64 isn't: it
// has a `+` or `/` every 32 characters or so, which code has far more often.
export function estimatedNodes(source: string): number {
  let count = 0;
  let wordStart = 0;
  let joins = 0;
  // Counts the word that ends before `end`, and each `+` and `/` in it when they
  // are too close together for base64.
  let endWord = (end: number) => {
    let length = end - wordStart;
    count += (length > joins ? 1 : 0) + (joins * 16 > length ? joins : 0);
    joins = 0;
  };
  for (let i = 0; i < source.length; i++) {
    let c = source.charCodeAt(i);
    if (c === 43 || c === 47) {
      joins++; // + /
    } else if (c === 46) {
      // The dot of a number isn't a node of its own.
      if (isLetter(source.charCodeAt(i + 1))) {
        count++;
      }
    } else if (!isLetter(c) && !(c >= 48 && c <= 57)) {
      endWord(i);
      wordStart = i + 1;
      if (c === 40 || c === 91 || c === 123) {
        count++;
      }
    }
  }
  endWord(source.length);
  return count;
}

function isLetter(c: number): boolean {
  return (
    (c >= 97 && c <= 122) || // a-z
    (c >= 65 && c <= 90) || // A-Z
    c === 95 || // _
    c === 36 || // $
    c > 127
  );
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
