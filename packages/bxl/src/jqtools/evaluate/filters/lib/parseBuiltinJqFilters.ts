import type { DefAst } from '../../../parser/AST.ts';
import { parse } from '../../../parser/Parser.ts';
import { JqEvaluateError } from '../../../errors.ts';

/**
 * Marks a `def` whose calls `maxDepth` doesn't count: a builtin library's
 * definitions, the helpers nested in them, and the closures the evaluator
 * makes for filter parameters. The limit bounds the program's own recursion;
 * a builtin that walks nested data, such as `walk`, would otherwise spend it
 * on the data's depth. A symbol key, so it reads through the coverage
 * recorder's proxy and stays out of anything that serializes the AST.
 */
export const UNCOUNTED_DEF: unique symbol = Symbol('bxl.uncountedDef');

function markDefs(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) markDefs(child);
    return;
  }
  if ((node as { type?: unknown }).type === 'def') {
    (node as Record<symbol, boolean>)[UNCOUNTED_DEF] = true;
  }
  for (const child of Object.values(node)) markDefs(child);
}

export function parseBuiltinJqFilters(code: string): Record<string, DefAst> {
  const out: Record<string, DefAst> = {};
  const root = parse(code).expr;
  markDefs(root);
  let ast = root;
  while (ast) {
    if (ast.type !== 'def') {
      throw new JqEvaluateError('Could not parse the built-in jq filters');
    }
    out[ast.name] = ast;

    ast = ast.next;
  }

  return out;
}
