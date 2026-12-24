// Joins the helpers a formula passes with `bxl.with({ … })` and the formula
// into one program. `bxl()` builds a computed field from that program, and the
// static analysis (`bxl/analysis/`) reads it, so both see the same scope.

import {
  bxlAstChildNodes,
  bxlAstProgramFromNativeParsed,
  visitBxlAst,
  type BxlAstNode,
  type BxlDefNode,
} from '../ast/index.ts';
import {
  compileReadableSyntax,
  ShadowedHelperError,
  type ReadableSchema,
  type ReadableSyntaxWarning,
} from '../compiler/readable-syntax.ts';
import {
  DEFAULT_BUILTIN_LIBRARIES,
  resolveBuiltinRegistry,
  type BuiltinLibraryName,
  type ResolvedBuiltinRegistry,
} from '../registry/index.ts';
import { LAZY_BUILTIN_FILTER_SETS } from './lazy-formulas.ts';
import { parseNativeJqForRuntime, type ParsedNativeProgram } from './native.ts';

/** A helper literal's mode and text. */
export interface HelperSource {
  mode: 'fx' | 'jq';
  source: string;
}

export type HelperErrorCode =
  | 'bxl-syntax'
  | 'helper-not-one-def'
  | 'helper-shadows-builtin'
  | 'with-key-mismatch';

/** A helper `bxl.with` can't put in scope. */
export class BxlHelperError extends Error {
  readonly code: HelperErrorCode;
  /** The key the helper was passed under. */
  readonly helper: string;

  constructor(
    code: HelperErrorCode,
    helper: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BxlHelperError';
    this.code = code;
    this.helper = helper;
  }
}

export interface ParsedWithHelpers extends ParsedNativeProgram {
  /**
   * The helpers' `name/arity`, in the order the program defines them. They are
   * its outermost defs, ahead of the formula.
   */
  helperDefs: string[];
}

// Leading whitespace and `#` comments, then `def name`, then `(` when the
// helper takes parameters.
const HELPER_HEAD =
  /^(?:\s|#[^\n]*(?:\n|$))*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\()?/;

const ROOT_BINDING = /^\s*\. as \$root \|\s*/;

interface PreparedHelper {
  key: string;
  jq: string;
  defines: string;
  calls: Set<string>;
  warnings: ReadableSyntaxWarning[];
}

// Compiles each helper and the formula to jq separately, since a helper and
// the formula that calls it may use different modes, then joins them into
// one program with every helper defined ahead of the helpers and the formula
// that call it. The derive check then runs on that program as it does on a
// `def` written in the formula, which refuses a cycle among the helpers.
export function parseWithHelpers(
  source: string,
  helpers: Record<string, HelperSource>,
  options: {
    schema?: ReadableSchema;
    readableSyntax?: boolean;
    /** The keys of helpers the program calls that aren't in `helpers`. */
    unreadHelpers?: readonly string[];
  },
): ParsedWithHelpers {
  const heads = Object.entries(helpers).map(([key, helper]) => {
    const head = HELPER_HEAD.exec(helper.source);
    if (!head) {
      throw new BxlHelperError(
        'helper-not-one-def',
        key,
        `bxl.with: helper ${key} must hold one def, as in fx\`def ${key}(x): …;\``,
      );
    }
    if (head[1] !== key) {
      throw new BxlHelperError(
        'with-key-mismatch',
        key,
        `bxl.with: key ${key} must equal its helper's def name, ${head[1]}; pass the helper under the key ${head[1]}, or rename its def to ${key}`,
      );
    }
    return { key, helper, zeroArity: !head[2] };
  });
  const boundHelpers = [
    ...heads.filter((head) => head.zeroArity).map((head) => head.key),
    // Any of these may take no parameters.
    ...(options.unreadHelpers ?? []),
  ];

  // A readable call that names an Excel function in any case is dispatched
  // to it (`sum(a; b)` becomes `SUM([a, b])`), and an fx `def round(x; n)`
  // is spelled `ROUND`. Inline, the readable compiler refuses such a def;
  // across modes nothing would, so the formula would quietly run the builtin
  // or miss the helper. Refuse the name instead.
  const assertNameReachable = (key: string, arity: number) => {
    if (arity === 0) {
      return;
    }
    const args = Array.from({ length: arity }, (_, i) => `a${i}`).join('; ');
    const call = compileReadableSyntax(`${key}(${args})`).source;
    if (call.replace(/\s+/g, '') !== `${key}(${args})`.replace(/\s+/g, '')) {
      throw new BxlHelperError(
        'helper-shadows-builtin',
        key,
        `bxl.with: helper ${key} shares its name with a builtin, so a readable formula's call ${key}(…) compiles to ${call}; rename the helper`,
      );
    }
  };

  let needsRoot = false;
  const withoutRoot = (jq: string) => {
    if (!ROOT_BINDING.test(jq)) {
      return jq;
    }
    needsRoot = true;
    return jq.replace(ROOT_BINDING, '');
  };

  const prepared = new Map<string, PreparedHelper>();
  for (const { key, helper } of heads) {
    let compiled: { source: string; warnings: ReadableSyntaxWarning[] };
    let jq: string;
    let body: BxlAstNode | null;
    try {
      compiled =
        helper.mode === 'fx'
          ? compileReadableSyntax(helper.source, {
              schema: options.schema,
              boundHelpers,
            })
          : { source: helper.source, warnings: [] };
      jq = withoutRoot(compiled.source);
      // The newline keeps a trailing `#` comment from swallowing the probe.
      body = bxlAstProgramFromNativeParsed(
        parseNativeJqForRuntime(`${jq}\n.`, { readableSyntax: false }),
      ).body;
    } catch (error) {
      const { message } = error as Error;
      throw error instanceof ShadowedHelperError
        ? new BxlHelperError(
            'helper-shadows-builtin',
            key,
            `bxl.with: ${message}`,
            { cause: error },
          )
        : new BxlHelperError(
            'bxl-syntax',
            key,
            `bxl.with: helper ${key} doesn't parse: ${message}`,
            { cause: error },
          );
    }
    const next = body?.type === 'def' ? body.next : undefined;
    if (
      body?.type !== 'def' ||
      next?.type !== 'path' ||
      next.root !== 'current' ||
      next.parts.length > 0
    ) {
      throw new BxlHelperError(
        'helper-not-one-def',
        key,
        `bxl.with: helper ${key} must hold exactly one def and nothing else`,
      );
    }
    const arity = body.args.length;
    if (body.name !== `${key}/${arity}`) {
      throw new BxlHelperError(
        'helper-shadows-builtin',
        key,
        `bxl.with: helper ${key} compiles to def ${body.name}, which shares its name with a builtin; rename the helper`,
      );
    }
    assertNameReachable(key, arity);
    const calls = new Set<string>();
    visitBxlAst(body.body, (node) => {
      if (node.type === 'call') {
        calls.add(`${node.name}/${node.arity}`);
      }
    });
    prepared.set(key, {
      key,
      jq,
      defines: body.name,
      calls,
      warnings: compiled.warnings,
    });
  }

  // jq resolves a call only to a def that comes before it, so each helper
  // goes after the helpers it calls. A back edge is a cycle; the derive
  // check reports it, so the order there doesn't matter.
  const ordered: PreparedHelper[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const place = (helper: PreparedHelper) => {
    if (placed.has(helper.key) || visiting.has(helper.key)) {
      return;
    }
    visiting.add(helper.key);
    for (const callee of prepared.values()) {
      if (callee !== helper && helper.calls.has(callee.defines)) {
        place(callee);
      }
    }
    visiting.delete(helper.key);
    placed.add(helper.key);
    ordered.push(helper);
  };
  for (const helper of prepared.values()) {
    place(helper);
  }

  const formula = options.readableSyntax
    ? compileReadableSyntax(source, { schema: options.schema, boundHelpers })
    : { source, warnings: [] };
  const formulaJq = withoutRoot(formula.source);
  // A readable body that reads a root field from inside a pipe binds `$root`
  // at its head; one binding at the head of the joined program serves the
  // helpers and the formula alike, since `.` there is the card.
  const program = [
    ...(needsRoot ? ['. as $root |'] : []),
    ...ordered.map((helper) => helper.jq),
    formulaJq,
  ].join('\n');
  return {
    ...parseNativeJqForRuntime(program, { readableSyntax: false }),
    source,
    helperDefs: ordered.map((helper) => helper.defines),
    readableWarnings: [
      ...ordered.flatMap((helper) => helper.warnings),
      ...formula.warnings,
    ],
  };
}

export interface ProgramUnits {
  /** Each helper `bxl.with` passed, its def cut from the program around it. */
  helpers: { name: string; def: BxlDefNode }[];
  /** The formula itself; absent when it is empty. */
  formula?: BxlAstNode;
}

/** Splits a joined program back into its helpers and the formula. */
export function programUnits(parsed: ParsedWithHelpers): ProgramUnits {
  let node: BxlAstNode | undefined =
    bxlAstProgramFromNativeParsed(parsed).body ?? undefined;
  // With helpers, the binding of `$root` that parseWithHelpers may add sits
  // ahead of the first def.
  if (parsed.helperDefs.length > 0 && node?.type === 'binding') {
    node = node.next;
  }
  const helpers: ProgramUnits['helpers'] = [];
  for (const name of parsed.helperDefs) {
    const def = node as BxlDefNode;
    helpers.push({ name, def: { ...def, next: undefined } });
    node = def.next;
  }
  return { helpers, formula: node };
}

/** A call the program makes, and what it resolves to. */
export interface ScopedCall {
  /** `name/arity`, as called. */
  name: string;
  /** The `name/arity` of the helper that makes the call; absent when the formula does. */
  helper?: string;
  /**
   * `helper` for one `bxl.with` passed, `local` for a def or parameter around
   * the call. Absent for a builtin, or a name nothing in scope defines.
   */
  target?: 'helper' | 'local';
  /** Every def and parameter the call could name. */
  scope: ReadonlyMap<string, 'helper' | 'local'>;
}

/**
 * Every call in the program. Scope is jq's: a def's name is visible in its own
 * body and after it, and its parameters only in its body.
 */
export function callsIn({ helpers, formula }: ProgramUnits): ScopedCall[] {
  const calls: ScopedCall[] = [];
  const visit = (
    node: BxlAstNode,
    scope: ScopedCall['scope'],
    helper?: string,
  ) => {
    if (node.type === 'def') {
      const named = new Map(scope).set(node.name, 'local');
      visitBody(node, named, helper);
      if (node.next) {
        visit(node.next, named, helper);
      }
      return;
    }
    if (node.type === 'call') {
      const name = `${node.name}/${node.arity}`;
      calls.push({ name, helper, target: scope.get(name), scope });
    }
    for (const child of bxlAstChildNodes(node)) {
      visit(child, scope, helper);
    }
  };
  const visitBody = (
    def: BxlDefNode,
    scope: ScopedCall['scope'],
    helper?: string,
  ) => {
    const inBody = new Map(scope);
    for (const arg of def.args) {
      if (arg.type === 'filter') {
        inBody.set(arg.name, 'local');
      }
    }
    visit(def.body, inBody, helper);
  };
  const scope = new Map<string, 'helper' | 'local'>();
  for (const { name, def } of helpers) {
    scope.set(name, 'helper');
    visitBody(def, new Map(scope), name);
  }
  if (formula) {
    visit(formula, scope);
  }
  return calls;
}

export interface CallOutOfScope {
  /** `name/arity`, as called. */
  name: string;
  /** The `name/arity` of the helper that makes the call; absent when the formula does. */
  helper?: string;
  message: string;
}

// Only the helpers passed to `bxl.with` are in scope, so a call is out of
// scope when it names neither a builtin, a lazily loaded builtin, nor a def or
// parameter in scope where it is made.
export function callsOutOfScope(
  units: ProgramUnits,
  libraries: BuiltinLibraryName[] = DEFAULT_BUILTIN_LIBRARIES,
): CallOutOfScope[] {
  const registry = resolveBuiltinRegistry(libraries);
  return callsIn(units)
    .filter(({ name, target }) => !target && !isBuiltin(name, registry))
    .map(({ name, helper, scope }) => ({
      name,
      helper,
      message: unknownCallMessage(name, scope.keys(), registry),
    }));
}

/** Whether a `name/arity` is a builtin, loaded or not. */
export function isBuiltin(
  name: string,
  registry: ResolvedBuiltinRegistry,
): boolean {
  return (
    Object.hasOwn(registry.jq, name) ||
    Object.hasOwn(registry.native, name) ||
    LAZY_BUILTIN_FILTER_SETS.some((filters) => filters.has(name))
  );
}

function unknownCallMessage(
  call: string,
  scope: Iterable<string>,
  registry: ResolvedBuiltinRegistry,
): string {
  const [name, arity] = call.split('/');
  const aritiesIn = (names: Iterable<string>) => [
    ...new Set(
      [...names]
        .filter((defined) => defined.startsWith(`${name}/`))
        .map((defined) => defined.slice(name.length + 1)),
    ),
  ];
  const helperArities = aritiesIn(scope);
  if (helperArities.length > 0) {
    return `bxl.with: ${name} takes ${helperArities.join(' or ')} arguments, but a call passes ${arity}; separate a helper's arguments with ";"`;
  }
  const builtinArities = aritiesIn([
    ...Object.keys(registry.jq),
    ...Object.keys(registry.native),
  ]);
  if (builtinArities.length > 0) {
    return `bxl.with: the builtin ${name} takes ${builtinArities.join(' or ')} arguments, but a call passes ${arity}`;
  }
  return `bxl.with: ${name}/${arity} is not a builtin or a helper in scope; only the helpers passed to bxl.with are, as in bxl.with({ ${name} })`;
}
