// What a field's definition records for a derived field: a plain copy of the
// `rollupVia` object the field was declared with, or a sentence saying why
// it could not be copied. Nothing is judged here. The realm server lowers the
// copy (rules.ts), so a change to lowering needs no rebuild of the host and
// no re-render of the module.

// A declaration is small: a query and a transform source.
export const MAX_DERIVED_DECLARATION_BYTES = 64 * 1024;

export interface DerivedDeclaration {
  // The query, with the type it names as `{ module, name }`, the name of an
  // export of the owner's module, or `'./module/Name'`.
  query: Record<string, unknown>;
  // The program, written with the `bxl` tag of `@cardstack/base/operations`,
  // which records it as `{ $bxl }`. A plain string is recorded as written and
  // refused when the declaration is lowered.
  transform?: BxlTransform | string;
  // As the author wrote it: 0, a period such as '5s', 'with-reader' or
  // 'on-read'.
  lag?: 0 | string;
  // The queried type is restricted and the field discloses an aggregate of it.
  discloses?: true;
}

// What the `bxl` tag gives: the program's source, as written.
export interface BxlTransform {
  $bxl: string;
}

export function isBxlTransform(value: unknown): value is BxlTransform {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    typeof (value as { $bxl?: unknown }).$bxl === 'string'
  );
}

export type DerivedDefinition = DerivedDeclaration | { invalid: string };

export function isInvalidDerived(
  derived: DerivedDefinition,
): derived is { invalid: string } {
  return typeof (derived as { invalid?: unknown }).invalid === 'string';
}

// Copies a declaration as data. `refOf` names a class the query gives as its
// type, or answers undefined for one no module exports.
export function captureDerivedDeclaration(
  declared: unknown,
  refOf: (
    type: (...args: never[]) => unknown,
  ) => { module: string; name: string } | undefined,
): DerivedDefinition {
  let decl = declared as { query?: unknown } | null;
  let query = decl?.query as Record<string, unknown> | null | undefined;
  if (
    decl === null ||
    typeof decl !== 'object' ||
    Array.isArray(decl) ||
    query === null ||
    typeof query !== 'object' ||
    Array.isArray(query)
  ) {
    return { invalid: 'rollupVia needs a query object' };
  }
  if (typeof query.type === 'function') {
    let ref: { module: string; name: string } | undefined;
    try {
      ref = refOf(query.type as (...args: never[]) => unknown);
    } catch {
      ref = undefined;
    }
    if (!ref) {
      return {
        invalid: 'the queried type is a class that no module exports',
      };
    }
    query = { ...query, type: { module: ref.module, name: ref.name } };
  }
  let json: string;
  try {
    json = JSON.stringify({ ...decl, query });
  } catch (err: any) {
    return { invalid: `rollupVia is not plain data: ${err?.message ?? err}` };
  }
  if (json.length > MAX_DERIVED_DECLARATION_BYTES) {
    return {
      invalid: `rollupVia is larger than ${MAX_DERIVED_DECLARATION_BYTES} bytes`,
    };
  }
  return JSON.parse(json) as DerivedDeclaration;
}

// What a field's definition records for a same-card expression: a computed
// declared with `expression()` (or `bxl()`, `expr()`), whose compute function
// carries its program as data. `expression` is the source as the author
// wrote it, in whichever spelling (readable, `fx` or `jq`). `compiled` is the
// same program in the one spelling the evaluator runs, which is what the
// server evaluates, so it need not know which spelling the author used.
export interface ExpressionDefinition {
  expression: string;
  compiled: string;
}

export function isExpressionDefinition(
  recorded: unknown,
): recorded is ExpressionDefinition {
  return (
    recorded !== null &&
    typeof recorded === 'object' &&
    typeof (recorded as { expression?: unknown }).expression === 'string' &&
    typeof (recorded as { compiled?: unknown }).compiled === 'string'
  );
}

// The program of a compute function made by `expression()`, or undefined for
// any other function: one whose value only card code can give.
export function captureExpression(
  computeVia: unknown,
): ExpressionDefinition | undefined {
  if (typeof computeVia !== 'function') {
    return undefined;
  }
  let program = (
    computeVia as { bxl?: { source?: unknown; compiledSource?: unknown } }
  ).bxl;
  if (
    !program ||
    typeof program.source !== 'string' ||
    typeof program.compiledSource !== 'string' ||
    program.source.length + program.compiledSource.length >
      MAX_DERIVED_DECLARATION_BYTES
  ) {
    return undefined;
  }
  return { expression: program.source, compiled: program.compiledSource };
}

// The spelling this replaced, read for one release: a class's
// `static latticeRules`, an object of declarations keyed by field name. Each
// entry is read as if it were that field's `rollupVia`. Anything else on the
// static is not a declaration and is ignored.
export function legacyClassDeclarations(
  cardClass: unknown,
): Record<string, unknown> {
  let declared = (cardClass as { latticeRules?: unknown } | null)?.latticeRules;
  return declared !== null &&
    typeof declared === 'object' &&
    !Array.isArray(declared)
    ? (declared as Record<string, unknown>)
    : {};
}

// Why an entry of the older spelling fills nothing, in the words the realm
// reports a refused derived field with.
export interface LegacyRefusal {
  code: 'bad-declaration' | 'field-type' | 'use-rollupVia';
  detail: string;
}

// Why a field's own declaration fills nothing, as recorded on the field where
// its class was read (`derivedRefusal` in card-api).
export function derivedRefusal(code: string): LegacyRefusal | undefined {
  switch (code) {
    case 'use-rollupVia':
      return {
        code: 'use-rollupVia',
        detail:
          'the field gives its query to computeVia, which takes a function or an expression',
      };
    default:
      return undefined;
  }
}

export function legacyRefusal(
  why: 'undeclared' | 'link' | 'computed' | undefined,
): LegacyRefusal | undefined {
  switch (why) {
    case 'undeclared':
      return {
        code: 'bad-declaration',
        detail: 'static latticeRules names a field the card does not declare',
      };
    case 'link':
      return {
        code: 'field-type',
        detail: 'static latticeRules names a field that links to a card',
      };
    case 'computed':
      return {
        code: 'field-type',
        detail:
          'static latticeRules names a field that already has a computeVia, a rollupVia or a query',
      };
    default:
      return undefined;
  }
}
