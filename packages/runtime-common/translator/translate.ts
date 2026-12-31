import { parseExpression } from '@babel/parser';
import type * as t from '@babel/types';
import { isEqual, sortBy, uniqWith } from 'lodash-es';

import { MAX_FORMULA_NESTING, nestsDeeperThan } from '../syntax-nesting.ts';
import { getBabelOptions } from '../babel-options.ts';
import type { FieldIR, Ref, Span } from '../module-ir/types.ts';
import {
  inherits,
  isScalar,
  literalValue,
  propertiesOf,
  type ConstantValue,
} from './constants.ts';
import type { TranslatorReasonCode } from './reasons.ts';

// Translates a JavaScript `computeVia` body into a BXL formula that gives the
// value the JavaScript did. It is deterministic and runs no code: an AST
// pattern matcher over the forms the computed-fields survey found most often
// (field picks, `??`, `&&` and `||`, ternaries, `if` chains and `switch`
// over literals, local variables, module constants, lookup tables, arithmetic
// and comparisons, string building, `.length`, string methods, number
// formatting, stored dates read in UTC, list methods such as `map`, `find`,
// `reduce` and `sort`, and a `for…of` or `forEach` that builds up a value).
// Anything else is rejected with a reason code from `reasons.ts`, every reason
// the body holds, so the backlog sees all of what stands between a body and
// BXL.
//
// This file translates one function at a time. A call to a function the
// author wrote at the top of a module becomes a call to a BXL helper when
// `helpers.ts` can find that function; it also joins the helpers a body
// reaches to the body. A module constant becomes its value: a literal where
// it is read, and a list or object bound once at the start of the formula.
//
// The output is plain jq (`bxl(jq`…`)`), so a field name never resolves
// against a label. JavaScript's coercions come from the js-semantics helpers
// in `@cardstack/bxl`: `js_truthy` for every condition, `js_add` for `+`,
// `js_sub`, `js_mul`, `js_div`, `js_mod` and `js_neg` for the other
// arithmetic, `js_lt` and `js_le` for comparisons, `js_eq` for `===` without
// a literal, `js_typeof` and `js_is_date` for a test of a value's type,
// `js_number` and `js_string` for `Number()` and `String()`,
// `js_round`, `js_floor`, `js_ceil`, `js_trunc`, `js_abs`, `js_pow`, `js_max`
// and `js_min` for `Math`, `js_date` and `js_date_utc` for `new Date(value)`
// and `Date.UTC`, the builtins in `GLOBAL_FUNCTIONS`, `js_index` for a numeric
// or computed key and for each name in a list pattern, `js_length` for
// `.length`, `js_join` for `join`, `js_sort` for `sort`, `js_spread` for a
// spread, the value a list pattern takes apart and the list a `for…of` goes
// through, and the builtins in `VALUE_METHODS` for the other methods. The type
// name, `this.constructor.displayName`, is `cardDisplayName`.
//
// A body whose result is a compound value it builds, `new Money({ … })` or an
// object literal, becomes a jq object, and `as` names the class that
// `bxl(jq`…`, { as })` makes an instance of from it.
//
// Two differences from JavaScript are inherent, not choices: BXL has no
// `undefined`, so a field the card omits reads as `null`; and where the
// JavaScript would throw, reading a property of `null`, the translation reads
// `null` and goes on, since a formula can't raise an error.

export interface TranslatorReason {
  code: TranslatorReasonCode;
  // UTF-16 offsets into the source passed to `translateComputeVia`, or into
  // the source of the module `at` names.
  span: Span;
  // The JavaScript helper the reason sits in, when the body reaches it
  // through a call.
  at?: { module: string; name: string };
  // For a `free-variable` that names a table, each place that does more with
  // the table than read it, which is why its value can't be copied.
  changedAt?: ModulePlace[];
}

// UTF-16 offsets into the source of a module.
export interface ModulePlace {
  module: string;
  span: Span;
}

export type ComputeViaTranslation =
  | {
      status: 'translated';
      // `as` is the class of the compound value the body builds, or of each
      // item of the list it builds.
      formula: { mode: 'jq'; source: string; as?: Ref };
      // Every helper the formula reaches, directly or through another, by its
      // `def` name. All of them go in `bxl.with`, which puts nothing else in
      // scope for the formula or for the helpers.
      helpers: Record<string, TranslatedHelper>;
      // The constants the formula itself holds values of.
      constants: ConstantRead[];
      // How the formula's value can differ from the JavaScript's when the
      // card's JSON omits something it reads, with one of each.
      differences: ValueDifference[];
      // When the JavaScript can give the field `undefined`, which the formula
      // gives as `null`. Absent when nothing that is followed does: a property
      // read from anything but the card, such as `this.friends[0].config` or a
      // shared function's argument, may still be `undefined`.
      undefinedWhen?: UndefinedWhen;
      // Which reads of the card the code converts, to text or a number say,
      // where they may be `undefined`. Absent when it converts none, and from
      // `translateComputeVia`.
      converts?: UndefinedWhen;
      // Present when a `catch` returns something in place of which the formula
      // gives `null`.
      caught?: CaughtFallback;
    }
  | { status: 'rejected'; reasons: TranslatorReason[] };

// What the JavaScript returns when it catches an error. `text` is the text
// that every such `catch` returns, and is absent when they return different
// ones or one isn't a literal.
export interface CaughtFallback {
  text?: string;
}

// What the code does with a value that may be omitted, or that a callback may
// end without giving, which is `undefined` to the JavaScript and `null` to BXL:
// makes a date, a number, an order or a sort key of it, where JavaScript has an
// invalid date or `NaN` and BXL has 1970 or 0, or makes text, which is
// "undefined" or "null".
export type DifferenceKind = 'date' | 'number' | 'comparison' | 'sort' | 'text';

export interface ValueDifference {
  kind: DifferenceKind;
  // The module of the shared function that does it, when that isn't in the
  // body's own code.
  module?: string;
}

// `true` when nothing says what decides it, such as a `find`. Otherwise the
// paths of fields from the card, such as `friend.pets`, any one of which being
// `undefined` makes the value so. A path is one that the code reads, whatever
// its field's type, and a list field, say, never is `undefined`.
export type UndefinedWhen = true | string[];

// A constant whose value a translation was made with, so a later edit to it
// doesn't reach the BXL. `name` is its binding in the module that declares it.
export interface ConstantRead {
  module: string;
  name: string;
}

// A JavaScript helper as a BXL one: an exported `jq` literal holding a `def`.
export interface TranslatedHelper {
  // The module that declares it, and the name of both its `def` and its
  // export.
  defined: { module: string; name: string };
  // The JavaScript function it translates, by its binding in that module, or
  // `default` for a default export with no name.
  function: string;
  mode: 'jq';
  source: string;
  // The other helpers it calls.
  calls: string[];
  // The constants it holds values of itself.
  constants: ConstantRead[];
}

// A function at the top level of a module, as a call to it is translated.
export interface HelperFunction {
  module: string;
  local: string;
  // The `def` name.
  name: string;
  node: HelperNode;
}

// The field a body computes, as the module IR records it.
export type ComputedFieldType = Pick<FieldIR, 'call' | 'type' | 'thunk'>;

export type HelperNode = InlineFunction | t.FunctionDeclaration;

// The module the code being translated is written in.
export interface EnclosingModule {
  // The function an expression names, or undefined when it isn't one the
  // translator can read.
  findHelper(callee: t.Node): HelperFunction | undefined;
  // The class or import an expression names, as the module IR records it.
  refOf(callee: t.Node): Ref | undefined;
  // The value of the constant an expression names, or undefined when it isn't
  // one, or may change. With `helper`, the name is one in the helper's module.
  findConstant(
    node: t.Node,
    helper?: HelperFunction,
  ): ConstantValue | undefined;
  // Where the table that an identifier names, or that is read from the
  // namespace it names, may change, once `findConstant` has refused it.
  changesTo(node: t.Identifier): ModulePlace[] | undefined;
  // What is known of the value a helper gives.
  returnedBy(helper: HelperFunction): Held;
  // Whether the module declares or imports a name, which hides a JavaScript
  // global of that name.
  binds(name: string): boolean;
  // The module a helper is declared in.
  enclosing(helper: HelperFunction): EnclosingModule;
}

// One function's own translation, before the helpers it calls are joined to
// it. `code` means something only when no reason is found here or in them, and
// is BXL once `asBxl` or `asTrackedBxl` has written its `null`s.
export interface TranslatedFunction {
  code: string;
  reasons: TranslatorReason[];
  calls: HelperCall[];
  as?: Ref;
  // For a helper, the indexes of the parameters whose `undefined` it can tell
  // from `null`: each one it does more with than `??`, `||`, a condition or a
  // comparison with a literal.
  needs: ReadonlySet<number>;
  differences: FoundDifference[];
  // For a helper, whether it gives `undefined` on some path, other than by
  // reading one.
  mayGiveUndefined: boolean;
  returned: Held;
  // What each `catch` returns that stands for a `null` in the translation, or
  // undefined for one that isn't a literal. Only the `computeVia`'s own body has
  // any: a `try` in a helper that can throw is rejected.
  fallbacks: (string | undefined)[];
}

// A difference, and which omitted values cause it.
export interface FoundDifference extends ValueDifference {
  when: Omitted;
  // The same with the paths read from the card, where they are known.
  unset?: Unset;
}

// Part of what a call passes a helper: the argument at an index, an item of the
// list it is, or an item of a list in that list. The last stands for anything
// further in too.
export type ArgumentPart = `${number}` | `${number}[]` | `${number}[][]`;

// When a value can be the `undefined` of something the card's JSON omits:
// whatever the function is given, or when one of these parts of its arguments
// is.
export type Omitted = true | ArgumentPart[];

// A path of fields read from the card.
type FieldPath = `.${string}`;

// When a value is `undefined`: always possibly, or when what a helper was given
// at an index is, or what the card has at a path.
type Unset = true | (ArgumentPart | FieldPath)[];

export interface HelperCall {
  helper: HelperFunction;
  span: Span;
  // The call is in code the translation leaves out, such as an argument past
  // the last parameter. It must still translate, but nothing calls it.
  discarded: boolean;
  // The indexes of the parameters it leaves `undefined`.
  omitted: number[];
  // The code around it treats `undefined` and `null` alike.
  nullishAlike: boolean;
  // The parts of its arguments that may be `undefined`, each with when.
  given: ReadonlyMap<ArgumentPart, Omitted>;
}

// A translation past this many characters is rejected as `too-large`. Only a
// branch that falls through repeats the statements after it, so a real body
// stays far below this; the limit stops a pathological one from doubling at
// every branch.
const MAX_SOURCE_LENGTH = 50_000;

// `source` is the text of the `computeVia` value: a function expression, an
// arrow function, or a method (`computeVia() { … }`), TypeScript included.
// Only the body is read, so a call to any function the author wrote is
// rejected, and so is a compound value; `HelperTranslator` reads the module
// around it too.
export function translateComputeVia(source: string): ComputeViaTranslation {
  let alone: EnclosingModule = {
    findHelper: () => undefined,
    refOf: () => undefined,
    findConstant: () => undefined,
    changesTo: () => undefined,
    returnedBy: () => ({}),
    binds: () => false,
    enclosing: () => alone,
  };
  let { code, reasons, differences, returned, fallbacks } = translateBody(
    source,
    alone,
  );
  return reasons.length > 0
    ? { status: 'rejected', reasons: reasons.sort(inSourceOrder) }
    : {
        status: 'translated',
        formula: { mode: 'jq', source: asBxl(code) },
        helpers: {},
        constants: [],
        differences: distinctDifferences(differences),
        ...undefinedResult(returned),
        ...caughtFallback(fallbacks),
      };
}

export function undefinedResult({
  missing,
  unset,
}: Held): Pick<
  ComputeViaTranslation & { status: 'translated' },
  'undefinedWhen'
> {
  if (missing || unset === true) {
    return { undefinedWhen: true };
  }
  return unset
    ? { undefinedWhen: unset.map((path) => path.replace(/^\./, '')) }
    : {};
}

export function caughtFallback(
  fallbacks: readonly (string | undefined)[],
): Pick<ComputeViaTranslation & { status: 'translated' }, 'caught'> {
  if (fallbacks.length === 0) {
    return {};
  }
  let [text] = fallbacks;
  return {
    caught:
      text !== undefined && fallbacks.every((other) => other === text)
        ? { text }
        : {},
  };
}

export function translateBody(
  source: string,
  module: EnclosingModule,
  field?: ComputedFieldType,
): TranslatedFunction {
  let parsed = parseFunction(source);
  if (!parsed) {
    return {
      code: '',
      reasons: [
        { code: 'parse-error', span: { start: 0, end: source.length } },
      ],
      calls: [],
      needs: new Set(),
      differences: [],
      mayGiveUndefined: false,
      returned: {},
      fallbacks: [],
    };
  }
  let { node, offset } = parsed;
  let translate = (empty?: Out) => {
    let translator = new Translator(offset, module);
    return translator.run(node, () =>
      translator.translateFunction(node, field, empty),
    );
  };
  let translated = translate();
  // card-api gives a field its empty value where the JavaScript returns
  // `undefined`, and keeps the `null` a formula gives. Only a body that builds
  // a compound value shows that the empty value is an instance or a list.
  return translated.as
    ? translate(field!.call === 'containsMany' ? list('[]') : object([]))
    : translated;
}

// The `def` of a helper. Its spans are offsets into its module's source.
export function translateHelper(
  helper: HelperFunction,
  module: EnclosingModule,
): TranslatedFunction {
  let translator = new Translator(0, module);
  return translator.run(helper.node, () => translator.translateHelper(helper));
}

// Outer nodes before the ones inside them.
export function inSourceOrder(a: { span: Span }, b: { span: Span }): number {
  return a.span.start - b.span.start || b.span.end - a.span.end;
}

// Parses code cut out of its class. The parser refuses a private name whose
// class it can't see, so that error alone is let through, and the name gets
// its own reason.
function parseAlone(source: string): t.Expression {
  let node = parseExpression(source, {
    ...getBabelOptions(),
    tokens: false,
    errorRecovery: true,
  });
  let error = node.errors?.find(
    ({ reasonCode }) => reasonCode !== 'InvalidPrivateFieldResolution',
  );
  if (error) {
    throw error;
  }
  return node;
}

function parseFunction(
  source: string,
): { node: t.Node; offset: number } | undefined {
  try {
    return { node: parseAlone(source), offset: 0 };
  } catch {
    // A method isn't an expression on its own; read it inside an object.
  }
  try {
    let wrapped = parseAlone(`({${source}})`);
    if (
      wrapped.type === 'ObjectExpression' &&
      wrapped.properties.length === 1 &&
      wrapped.properties[0].type === 'ObjectMethod'
    ) {
      return { node: wrapped.properties[0], offset: 2 };
    }
  } catch {
    // Falls through to a parse error.
  }
  return undefined;
}

class TooLarge extends Error {}

// A translated expression. `kind` is `bool` when the value is always a
// boolean, so a condition can use it without `js_truthy`, and `string` when
// it is always a string, so a template literal can use it without
// `js_string`. `cheap` is true for a path, a variable or a literal, which can
// be repeated rather than bound. `nonNull` is true for a value of another
// kind that is never `null`, such as a list the body builds. `kind` is `date`
// when it is always a date. `hidesUndefined` is true when a value that may be
// `undefined` may have been converted to make it, which can give JavaScript
// `NaN` or an invalid date where BXL, converting `null`, has a number or 1970.
// It is also true of a list that may hold such a value. A helper is
// translated apart from its calls, so what one is given and what it gives
// always may be one.
// `primitive` is true for a value of kind `value` that is a number, a string
// or a boolean, or is `null` only where the JavaScript has `undefined`, so
// `===` never compares it by identity and never tells its `null` from that of
// another such value.
// `number` is true for a value that is always a number, never a bigint. `list`
// is true for a value that is always a list or `null`. `fresh` is true for a
// value that, when it is a list, is one the body itself just built, which no
// other name or value holds, so changing it in place changes nothing else.
// `unassigned` is true for a value that may be an `undefined` the body itself
// gives, by name or by declaring a variable without a value, which JavaScript
// converts differently from the `null` BXL has for it. `parameters` holds the
// indexes of the helper's parameters that the value may be, as its call passed
// them.
interface Out extends Held {
  code: string;
  kind: 'bool' | 'string' | 'date' | 'value';
  cheap: boolean;
  nonNull?: boolean;
  hidesUndefined?: boolean;
  primitive?: boolean;
  number?: boolean;
  list?: boolean;
  fresh?: boolean;
  unassigned?: boolean;
  parameters?: number[];
  chain?: Chain;
}

// What a scope holds for a variable the body assigns again or pushes to. Its
// value differs from one statement to the next, so `Translator.state` holds
// that, and each assignment binds a new jq variable.
interface Variable extends Out {
  name: string;
  constant: boolean;
  // The function that declares it. Only that function's own statements, and
  // the callbacks of its `forEach` calls, may change it.
  owner: object;
  declaredAt: number;
}

type State = ReadonlyMap<Variable, Out>;

// A place where control leaves a statement for the ones after it, or a loop's
// body for its next item. `token` stands in the translation for what follows,
// which is known once every such place has been found. `last` is an assignment
// just before it, kept apart so that a value which is only passed on isn't
// bound to a variable first.
interface Exit {
  token: string;
  state: State;
  present: ReadonlySet<string>;
  last?: { variable: Out; value: Out };
}

// The loop around a statement. `next` goes on to its next item, and is
// undefined in a loop that is rejected, whose `break` and `continue` are part
// of that reason. A `forEach` callback goes on with `return`.
interface Loop {
  next?: () => string;
  callback?: boolean;
}

interface Range {
  start: number;
  end: number;
}

// What is known of a value that comes from a constant.
export interface Held {
  // The values it can be, so that a computed key can only reach what the
  // constant holds. `missing` alone says that it can be `undefined`.
  among?: ConstantValue[];
  // Whether it can be the `undefined` JavaScript gives for a key a table
  // doesn't have, or for a name in a list pattern past the end of the list. BXL
  // gives `null`, which converts differently, so only code that treats the two
  // alike may use it, unless it has a `scalar`.
  missing?: boolean;
  // When it can be the `undefined` JavaScript gives for something the card's
  // JSON omits, or for a function that ends without a value. Unlike `missing`,
  // it doesn't stop the translation.
  omitted?: Omitted;
  // When it can be `undefined` for any reason. A property read by its name from
  // something other than the card says nothing here, since only its type can. It
  // changes no translation.
  unset?: Unset;
  // Where the card has it, when it is a value read from there.
  path?: FieldPath;
  // Set for a number, a string or a boolean, which is `null` only where the
  // JavaScript has `undefined`. It is `number` when it is never text or a
  // boolean. A `missing` one can be converted to a number, since its `null` then
  // stands for `NaN`.
  scalar?: 'number' | 'any';
  // What is known of a list's items.
  items?: Held;
  // How many items a list the body writes out is sure to have.
  atLeast?: number;
}

// The parts of a list method's result, kept so the next method in the chain
// extends `value` instead of testing for `null` again. When `test` is set,
// the result is `null` if `test` is, as optional chaining skips the rest of
// its chain, and `value` otherwise. `prefix` binds what `test` names.
interface Chain {
  prefix: string;
  test?: string;
  value: Out;
}

// An argument of a helper call. `rejected` is set when translating it gave a
// reason.
interface Argument {
  out: Out;
  node: t.Node;
  rejected: boolean;
}

// One compound value, or a list of them.
type Built = 'value' | 'list';

type InlineFunction = t.ArrowFunctionExpression | t.FunctionExpression;

type Scope = ReadonlyMap<string, Out>;

// The `null` that stands for JavaScript's `undefined`.
const NULL: Out = { code: 'null', kind: 'value', cheap: true };
// The `null` or `undefined` a body writes, where nothing else is possible.
const NULL_VALUE: Out = { ...NULL, among: [null] };
const UNDEFINED: Out = { ...NULL_VALUE, unassigned: true, unset: true };

// Goes before a `null` that the JavaScript wrote itself. A string's own NUL
// is always escaped, and the only other one is in an `Exit`'s token, where a
// number follows it.
const WRITTEN = '\0';
const WRITTEN_NULL: Out = { ...NULL_VALUE, code: `${WRITTEN}null` };

// Go around an argument whose parameter has a default of `null`, which
// JavaScript uses for `undefined`. So a `null` there is the JavaScript's own.
const NULL_DEFAULT_START = `${WRITTEN}(`;
const NULL_DEFAULT_END = `${WRITTEN})`;

// A translation's code as BXL.
export function asBxl(code: string): string {
  return code
    .replaceAll(NULL_DEFAULT_START, '')
    .replaceAll(NULL_DEFAULT_END, '')
    .replaceAll(WRITTEN, '');
}

// The same, for an evaluator that follows `undefined`: a `null` the JavaScript
// wrote is `js_null`, so any other stands for `undefined`.
export function asTrackedBxl(code: string): string {
  return code
    .replaceAll(NULL_DEFAULT_START, '((')
    .replaceAll(NULL_DEFAULT_END, ') | if . == null then js_null else . end)')
    .replaceAll(WRITTEN_NULL.code, 'js_null');
}

// Properties every JavaScript value of some type has, so reading one isn't
// always a field read. Only `length` translates, and not from the card itself.
const BUILTIN_PROPERTIES = new Set([
  'length',
  'constructor',
  'prototype',
  '__proto__',
]);

// Globals that are JavaScript's or the host's rather than the author's, so a
// call to one is `unsupported-builtin` rather than `helper-call`.
const JS_GLOBALS = new Set([
  'Array',
  'BigInt',
  'Boolean',
  'Date',
  'Intl',
  'JSON',
  'Math',
  'Number',
  'Object',
  'Promise',
  'Reflect',
  'RegExp',
  'String',
  'Symbol',
  'URL',
  'URLSearchParams',
  'console',
  'decodeURI',
  'decodeURIComponent',
  'document',
  'encodeURI',
  'encodeURIComponent',
  'fetch',
  'globalThis',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'structuredClone',
  'window',
]);

// The `Math` functions with a js-semantics builtin, which converts each
// argument as `Math` does. `max` and `min` take any number of arguments and
// are handled apart.
const MATH_FUNCTIONS: Record<string, { builtin: string; arity: number }> = {
  round: { builtin: 'js_round', arity: 1 },
  floor: { builtin: 'js_floor', arity: 1 },
  ceil: { builtin: 'js_ceil', arity: 1 },
  trunc: { builtin: 'js_trunc', arity: 1 },
  abs: { builtin: 'js_abs', arity: 1 },
  pow: { builtin: 'js_pow', arity: 2 },
};

// `Math.max` and `Math.min`: the builtin for two arguments, and the value for
// none.
interface Extreme {
  builtin: string;
  identity: Out;
}
const EXTREMES = new Map<unknown, Extreme>([
  ['max', { builtin: 'js_max', identity: literal('(-infinite)') }],
  ['min', { builtin: 'js_min', identity: literal('infinite') }],
]);

// The number functions with a js-semantics builtin, by the name they are
// called by. `isNaN` is true for `undefined` and false for `null`, so what it
// is given can't be either, nor be converted from either. `Number.isNaN`
// converts nothing, so only the second applies to it. The rest give a value
// ADR 069 §1.4 allows. `numeric` marks the ones that convert to a number, which
// throws for a bigint.
const GLOBAL_FUNCTIONS = new Map<
  string,
  {
    builtin: string;
    kind: Out['kind'];
    numeric?: boolean;
    rejects?: (out: Out) => boolean;
  }
>([
  [
    'isNaN',
    {
      builtin: 'js_is_nan',
      kind: 'bool',
      numeric: true,
      rejects: (out) => !isNonNull(out) || hidesUndefined(out),
    },
  ],
  ['isFinite', { builtin: 'js_is_finite', kind: 'bool', numeric: true }],
  ['parseFloat', { builtin: 'js_parse_float', kind: 'value' }],
  [
    'Number.isNaN',
    { builtin: 'js_number_is_nan', kind: 'bool', rejects: hidesUndefined },
  ],
  ['Number.isFinite', { builtin: 'js_number_is_finite', kind: 'bool' }],
  ['Number.parseFloat', { builtin: 'js_parse_float', kind: 'value' }],
]);

// The functions with a js-semantics builtin that a list method can take by
// name: each reads only its first argument.
const CALLBACK_BUILTINS = new Map([
  ['Boolean', 'js_truthy'],
  ['Number', 'js_number'],
  ['String', 'js_string'],
  ['parseFloat', 'js_parse_float'],
]);

// The js-semantics builtins that give a number, a string or a boolean, or
// `null` for a method called on `null`. One that can give a list or an object
// must stay out, since `===` between two of those is by identity: `js_date`,
// `js_index`, `js_slice`, `js_split`, and `js_length`, which reads an object's
// own `length`.
const PRIMITIVE_BUILTINS = new Set([
  'js_abs',
  'js_add',
  'js_ceil',
  'js_date_utc',
  'js_div',
  'js_ends_with',
  'js_eq',
  'js_floor',
  'js_get_time',
  'js_get_utc_date',
  'js_get_utc_day',
  'js_get_utc_full_year',
  'js_get_utc_hours',
  'js_get_utc_milliseconds',
  'js_get_utc_minutes',
  'js_get_utc_month',
  'js_get_utc_seconds',
  'js_includes',
  'js_index_of',
  'js_is_finite',
  'js_is_nan',
  'js_join',
  'js_le',
  'js_lower',
  'js_lt',
  'js_max',
  'js_min',
  'js_mod',
  'js_mul',
  'js_neg',
  'js_number',
  'js_number_is_finite',
  'js_number_is_nan',
  'js_pad_start',
  'js_parse_float',
  'js_pow',
  'js_replace',
  'js_round',
  'js_starts_with',
  'js_string',
  'js_sub',
  'js_substring',
  'js_to_fixed',
  'js_to_iso_string',
  'js_to_locale_string',
  'js_trim',
  'js_trunc',
  'js_truthy',
  'js_upper',
]);

// The js-semantics builtins that give a number for any arguments. The
// arithmetic operators give a bigint for bigints, so they stay out.
const NUMBER_BUILTINS = new Set([
  'js_abs',
  'js_ceil',
  'js_date_utc',
  'js_floor',
  'js_max',
  'js_min',
  'js_number',
  'js_parse_float',
  'js_pow',
  'js_round',
  'js_trunc',
]);

// What `typeof` may be compared with: the types that neither `undefined` nor
// `null` has, so a test for one is false for both. No BXL value is a function
// or a symbol, so nothing answers for those.
const TESTED_TYPES = new Set(['bigint', 'boolean', 'number', 'string']);

const ARITHMETIC_BUILTINS: Record<string, string> = {
  '+': 'js_add',
  '-': 'js_sub',
  '*': 'js_mul',
  '/': 'js_div',
  '%': 'js_mod',
};

// How many times loop bodies may be translated. A loop's body is translated
// again until what is known of each variable it changes holds for every item,
// so each level of nesting multiplies the work.
const MAX_LOOP_PASSES = 1000;

// How many levels of lists within lists are told apart where paths meet.
const MAX_HELD_DEPTH = 4;

const LIST_METHODS = new Set([
  'every',
  'filter',
  'find',
  'flatMap',
  'join',
  'map',
  'reduce',
  'reverse',
  'some',
  'sort',
]);
// The list methods that give a list.
const LIST_RESULTS = new Set<unknown>([
  'filter',
  'flat',
  'flatMap',
  'map',
  'reverse',
  'slice',
  'sort',
]);
// The list methods that take no callback, or can go without one.
const CALLBACK_OPTIONAL = new Set(['join', 'reverse', 'sort']);
// The list methods that change the list itself.
const IN_PLACE = new Set(['reverse', 'sort']);

// How `js_sort` compares two elements by one key each. The order is written
// as the comparator would be, with `a` and `b` for the keys.
type KeyOrder = 'difference' | 'order' | 'locale';
const KEY_ORDERS: Record<KeyOrder, (a: string, b: string) => string> = {
  difference: (a, b) => `${a} - ${b}`,
  order: (a, b) => `${a} < ${b}`,
  locale: (a, b) => `${a}.localeCompare(${b})`,
};

// One comparison of a comparator: the two sides and how they compare.
interface KeyComparison {
  left: t.Node;
  right: t.Node;
  by: KeyOrder;
}

interface ValueMethod {
  builtin: string;
  // The most arguments it takes, and the fewest it is translated with.
  max: number;
  min: number;
  // The positions where JavaScript tells `undefined`, which is an argument
  // left out, from `null`. Everywhere else the two convert alike or print
  // their names.
  defaulted?: number[];
  // The argument that means the same as none, when the builtin needs one.
  none?: string;
  // The positions JavaScript converts to a number, which throws for a bigint.
  numeric?: number[];
  // Whether JavaScript can throw for what it is called on, or for these
  // arguments, whatever their type. An argument that isn't a constant is
  // undefined.
  throws?(args: (ConstantValue | undefined)[]): boolean;
  // What it gives: `same` is a string or a list, as its receiver is.
  gives: 'string' | 'bool' | 'number' | 'list' | 'same';
}

// The methods with a js-semantics builtin of their own. `slice`, `includes`
// and `indexOf` are a string's and a list's, and the builtin tells which it
// was given. `flat` is a list's alone.
const VALUE_METHODS = new Map<string, ValueMethod>([
  ['trim', { builtin: 'js_trim', max: 0, min: 0, gives: 'string' }],
  ['toUpperCase', { builtin: 'js_upper', max: 0, min: 0, gives: 'string' }],
  ['toLowerCase', { builtin: 'js_lower', max: 0, min: 0, gives: 'string' }],
  [
    'slice',
    {
      builtin: 'js_slice',
      max: 2,
      min: 0,
      defaulted: [1],
      none: '0',
      numeric: [0, 1],
      gives: 'same',
    },
  ],
  [
    'substring',
    {
      builtin: 'js_substring',
      max: 2,
      min: 1,
      defaulted: [1],
      numeric: [0, 1],
      gives: 'string',
    },
  ],
  [
    'split',
    {
      builtin: 'js_split',
      max: 2,
      min: 1,
      defaulted: [0, 1],
      numeric: [1],
      gives: 'list',
    },
  ],
  [
    'includes',
    { builtin: 'js_includes', max: 2, min: 1, numeric: [1], gives: 'bool' },
  ],
  [
    'startsWith',
    { builtin: 'js_starts_with', max: 2, min: 1, numeric: [1], gives: 'bool' },
  ],
  [
    'indexOf',
    { builtin: 'js_index_of', max: 2, min: 1, numeric: [1], gives: 'number' },
  ],
  [
    'flat',
    {
      builtin: 'js_flat',
      max: 1,
      min: 0,
      defaulted: [0],
      none: '1',
      numeric: [0],
      gives: 'list',
    },
  ],
  [
    'endsWith',
    {
      builtin: 'js_ends_with',
      max: 2,
      min: 1,
      defaulted: [1],
      numeric: [1],
      gives: 'bool',
    },
  ],
  [
    'padStart',
    {
      builtin: 'js_pad_start',
      max: 2,
      min: 1,
      defaulted: [1],
      numeric: [0],
      gives: 'string',
    },
  ],
  ['replace', { builtin: 'js_replace', max: 2, min: 2, gives: 'string' }],
  [
    'toFixed',
    {
      builtin: 'js_to_fixed',
      max: 1,
      min: 0,
      none: '0',
      numeric: [0],
      // It takes 0 to 100 digits.
      throws: (args) =>
        args.length > 0 &&
        !(typeof args[0] === 'number' && args[0] >= 0 && args[0] <= 100),
      gives: 'string',
    },
  ],
  ['getTime', { builtin: 'js_get_time', max: 0, min: 0, gives: 'number' }],
  [
    'toISOString',
    {
      builtin: 'js_to_iso_string',
      max: 0,
      min: 0,
      // An invalid date has no text.
      throws: () => true,
      gives: 'string',
    },
  ],
  ...Object.entries({
    getUTCFullYear: 'js_get_utc_full_year',
    getUTCMonth: 'js_get_utc_month',
    getUTCDate: 'js_get_utc_date',
    getUTCDay: 'js_get_utc_day',
    getUTCHours: 'js_get_utc_hours',
    getUTCMinutes: 'js_get_utc_minutes',
    getUTCSeconds: 'js_get_utc_seconds',
    getUTCMilliseconds: 'js_get_utc_milliseconds',
  }).map(([method, builtin]): [string, ValueMethod] => [
    method,
    { builtin, max: 0, min: 0, gives: 'number' },
  ]),
]);

// `toLocaleString('en-US')`.
const EN_US_NUMBER: ValueMethod = {
  builtin: 'js_to_locale_string',
  max: 0,
  min: 0,
  gives: 'string',
};

// The methods whose value depends on the time zone or locale of the browser
// or process they run in.
const HOST_ZONE_METHODS = new Set([
  'getDate',
  'getDay',
  'getFullYear',
  'getHours',
  'getMilliseconds',
  'getMinutes',
  'getMonth',
  'getSeconds',
  'getTimezoneOffset',
  'toDateString',
  'toLocaleDateString',
  'toLocaleString',
  'toLocaleTimeString',
  'toTimeString',
]);

// Marks a name before its declaration: a `let` or `const`, which JavaScript
// refuses to read, or a callback's `var`, which hides an outer constant.
const UNINITIALIZED: Out = { code: '', kind: 'value', cheap: true };

// Marks the name of a JavaScript global that the module binds itself.
const MODULE_BINDING: Out = { code: '', kind: 'value', cheap: true };

const JQ_KEYWORDS = new Set([
  'and',
  'as',
  'catch',
  'def',
  'elif',
  'else',
  'end',
  'foreach',
  'if',
  'import',
  'include',
  'label',
  'not',
  'or',
  'reduce',
  'then',
  'try',
  '__loc__',
  // Not a keyword, but not a key an object can hold either.
  '__proto__',
]);

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GLOBAL_VALUES = ['undefined', 'NaN', 'Infinity'];
const JQ_LITERALS = new Set(['null', 'true', 'false']);

class Translator {
  private reasons: TranslatorReason[] = [];
  private calls: TranslatedFunction['calls'] = [];
  private module: EnclosingModule;
  // The globals the module hides, which every scope starts from.
  private moduleScope: Scope;
  // Inside code whose translation is left out.
  private discarding = false;
  private usedNames = new Set<string>();
  private offset: number;
  // An arrow function's `this` is its definition's, not the card.
  private thisIsCard = true;
  // What the function being translated can return.
  private returned: Held | undefined;
  // The helper being translated, whose parameter defaults its calls fill in.
  private helperNode: HelperNode | undefined;
  // The variable of each constant list or object the code reads, and the
  // bindings that give them their values, which go before the code.
  private constants = new Map<ConstantValue, Out>();
  private constantBindings: string[] = [];
  // Set inside a `reduce` body, where jq's `.` is the accumulator: the
  // variable that holds the card, named once a field is read through it.
  private card: { variable?: Out } | undefined;
  // The type the field declares, when a formula can name it.
  private declared: Ref | undefined;
  // The same, once the body builds a compound value of it.
  private as: Ref | undefined;
  // What the function being translated returns: one compound value or a list of
  // them. Undefined when its result isn't the field's value or an item of it.
  private builds: Built | undefined;
  // What gives all or part of the field's value: expressions that build a
  // compound value, and callbacks that return one.
  private results = new Set<t.Node>();
  // The field's value where the function being translated returns `undefined`,
  // when that isn't `null`, and the expressions that return it.
  private empty: Out | undefined;
  private empties = new Set<t.Node>();
  // The array literals whose `null` and `undefined` elements are dropped
  // before anything reads them, as in `[a, b].filter(Boolean)`.
  private truthyOnly = new Set<t.Node>();
  // The function bodies' own statements, the only place a `var` is scoped
  // the way a translated binding is.
  private topLevel = new Set<t.Statement>();
  // The innermost loop of the function being translated.
  private loop: Loop | undefined;
  // The names the function assigns again or pushes to, wherever they are
  // declared. When there are none, no `Variable` is ever made.
  private changed: ReadonlySet<string> = new Set();
  // The value of each `Variable` where translation has got to. Code that
  // translates two paths starts each from the same state.
  private state: State = new Map();
  // The function whose statements are being translated.
  private owner: object = {};
  private exits = new Map<string, Exit>();
  // How many times a statement so far has left for somewhere other than the
  // statement after it.
  private departures = 0;
  private loopPasses = 0;
  // The loops around the code being translated, in the whole source.
  private around: t.Node[] = [];
  // Where a list might be reached by something other than its variable, or is
  // being gone through, so changing it there would show elsewhere.
  private shared = new Map<Variable, Range[]>();
  private pushes = new Map<t.Node, Variable>();
  // Expressions whose place treats `undefined` and `null` alike.
  private nullishAlike = new Set<t.Node>();
  // Whose own statements are being translated: the helper's, whose value goes
  // to its caller, a function's whose `undefined` and `null` are alike, such as
  // the computeVia's or a predicate's, or another inline callback's.
  private returnsTo: 'caller' | 'alike' | 'method' = 'method';
  private needs = new Set<number>();
  private mayGiveUndefined = false;
  // Whether a value the function body being translated returns hides an
  // `undefined`.
  private returnsHidden = false;
  // Whether that body can end without a value, or return `undefined` itself.
  private endsUnset = false;
  // Inside a `try` block, the nodes where JavaScript may throw. At a read,
  // the translation gives `null` and goes on instead.
  private throwing: Set<t.Node> | undefined;
  // Inside a callback or a helper, whose result is not the field's value.
  private inCallback = false;
  private differences: FoundDifference[] = [];
  private fallbacks: (string | undefined)[] = [];
  // The code of each path that is neither `null` nor `undefined` where
  // translation has got to, because of a condition around it or a return before
  // it.
  private present: ReadonlySet<string> = new Set();
  // Expressions whose place gives the same result for `NaN` as for 0, such as a
  // condition. A product, or a comparison with a number, passes that on to its
  // operands.
  private zeroAlike = new Set<t.Node>();

  constructor(offset: number, module: EnclosingModule) {
    this.offset = offset;
    this.module = module;
    this.moduleScope = this.scopeOf(module);
  }

  private scopeOf(module: EnclosingModule): Scope {
    return new Map(
      [...JS_GLOBALS, ...GLOBAL_VALUES]
        .filter((name) => module.binds(name))
        .map((name) => [name, MODULE_BINDING]),
    );
  }

  // Runs `translate` on `node`, the function it translates.
  run(node: t.Node, translate: () => string): TranslatedFunction {
    let code: string;
    try {
      // A body nested past the limit is too large to translate, whatever the
      // stack would hold.
      if (nestsDeeperThan(node, MAX_FORMULA_NESTING)) {
        throw new TooLarge();
      }
      this.changed = changedNames(node);
      code = translate();
      this.rejectSharedPushes();
    } catch (error) {
      if (!(error instanceof TooLarge)) {
        throw error;
      }
      this.reject(node, 'too-large');
      code = '';
    }
    return {
      code,
      reasons: this.reasons,
      calls: this.calls,
      ...(this.as ? { as: this.as } : {}),
      needs: this.needs,
      differences: this.differences,
      mayGiveUndefined: this.mayGiveUndefined,
      returned: this.returned ?? {},
      fallbacks: this.fallbacks,
    };
  }

  private spanOf(node: t.Node): Span {
    return { start: node.start! - this.offset, end: node.end! - this.offset };
  }

  private reject(node: t.Node, code: TranslatorReasonCode): Out {
    this.reasons.push({ code, span: this.spanOf(node) });
    return NULL;
  }

  // Translates `nodes` only for the reasons they hold, so a rejected node's
  // children still report theirs. The body of a function that is itself a
  // `callback` reason isn't visited.
  private within(scope: Scope, ...nodes: (t.Node | null | undefined)[]): void {
    this.discard(() => this.visit(scope, nodes));
  }

  // Records what the code makes of `out`, which it converts, when that can
  // differ.
  private differs(kind: DifferenceKind, out: Out): void {
    if (out.omitted && !this.discarding && !isNonNull(out)) {
      this.differences.push({ kind, when: out.omitted, unset: out.unset });
    }
  }

  // Translates where `test` was truthy, or falsy when `truthy` is false.
  private where<T>(
    test: t.Node,
    truthy: boolean,
    scope: Scope,
    translate: () => T,
  ): T {
    let present = this.presentWhere(test, truthy, scope);
    return this.withPresent(new Set([...this.present, ...present]), translate);
  }

  private withPresent<T>(present: ReadonlySet<string>, translate: () => T): T {
    let outer = this.present;
    this.present = present;
    try {
      return translate();
    } finally {
      this.present = outer;
    }
  }

  // The paths that can't be `null` or `undefined` where `test` was truthy, or
  // falsy when `truthy` is false.
  private presentWhere(
    test: t.Node,
    truthy: boolean,
    scope: Scope,
  ): Set<string> {
    let none = new Set<string>();
    test = unwrap(test);
    if (test.type === 'UnaryExpression' && test.operator === '!') {
      return this.presentWhere(test.argument, !truthy, scope);
    }
    if (test.type === 'LogicalExpression' && test.operator !== '??') {
      let left = this.presentWhere(test.left, truthy, scope);
      let right = this.presentWhere(test.right, truthy, scope);
      return (test.operator === '&&') === truthy
        ? new Set([...left, ...right])
        : new Set([...left].filter((path) => right.has(path)));
    }
    if (test.type === 'BinaryExpression') {
      let { left, right, operator } = test;
      switch (operator) {
        case '==':
        case '!=':
          if ((operator === '!=') !== truthy) {
            return none;
          }
          return this.isNullish(left, scope)
            ? this.pathsRead(right, scope)
            : this.isNullish(right, scope)
              ? this.pathsRead(left, scope)
              : none;
        case '===':
        case '!==': {
          if ((operator === '===') !== truthy) {
            return none;
          }
          let typeTest = this.typeTest(left, right, scope);
          if (typeTest) {
            return this.pathsRead(typeTest.value, scope);
          }
          return this.isEqualityLiteral(right, scope)
            ? this.pathsRead(left, scope)
            : this.isEqualityLiteral(left, scope)
              ? this.pathsRead(right, scope)
              : none;
        }
        case 'instanceof':
          return truthy ? this.pathsRead(left, scope) : none;
        case '<':
        case '>':
        case '<=':
        case '>=':
          return truthy
            ? new Set([
                ...this.pathsRead(left, scope),
                ...this.pathsRead(right, scope),
              ])
            : none;
        default:
          return none;
      }
    }
    if (test.type === 'CallExpression' && test.arguments.length > 0) {
      let callee = unwrap(test.callee);
      if (callee.type === 'Identifier' && !scope.has(callee.name)) {
        if (callee.name === 'Boolean') {
          return this.presentWhere(test.arguments[0], truthy, scope);
        }
      } else if (
        truthy &&
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        callee.object.name === 'Number' &&
        !scope.has('Number') &&
        propertyKey(callee) === 'isFinite'
      ) {
        return this.pathsRead(test.arguments[0], scope);
      }
    }
    return truthy ? this.pathsRead(test, scope) : none;
  }

  // The path `node` reads, and each one it is read from or called on. None of
  // them is `null` or `undefined` when `node` isn't.
  private pathsRead(node: t.Node, scope: Scope): Set<string> {
    let paths = new Set<string>();
    for (;;) {
      node = unwrap(node);
      let path = this.pathOf(node, scope);
      if (path) {
        paths.add(this.pathKey(path));
      }
      if (
        node.type === 'CallExpression' ||
        node.type === 'OptionalCallExpression'
      ) {
        node = unwrap(node.callee);
        if (!isMember(node)) {
          return paths;
        }
      } else if (!isMember(node)) {
        return paths;
      }
      node = node.object;
    }
  }

  // The path that names of variables and properties read by name lead to, as
  // reading it is translated.
  private pathOf(node: t.Node, scope: Scope): Out | undefined {
    node = unwrap(node);
    if (node.type === 'Identifier') {
      let variable = this.variableNamed(node, scope);
      return variable ? this.state.get(variable) : scope.get(node.name);
    }
    let key = isMember(node) ? propertyKey(node) : undefined;
    if (!isMember(node) || key === undefined) {
      return undefined;
    }
    if (unwrap(node.object).type === 'ThisExpression') {
      return this.thisIsCard ? memberOf(undefined, key) : undefined;
    }
    let base = this.pathOf(node.object, scope);
    return base?.code ? memberOf(base, key) : undefined;
  }

  // A field of the card is read through a variable inside a `reduce`, and from
  // `.` elsewhere.
  private pathKey({ code }: Out): string {
    let card = this.card?.variable?.code;
    return card && code.startsWith(`${card}.`) ? code.slice(card.length) : code;
  }

  private isPresent(out: Out): boolean {
    return isNonNull(out) || this.present.has(this.pathKey(out));
  }

  // `out`, which can't be `undefined` when its path is `present`.
  private settled(out: Out, present = this.present): Out {
    return (out.omitted || out.unset) && present.has(this.pathKey(out))
      ? { ...out, omitted: undefined, unset: undefined }
      : out;
  }

  // When a read or a call is skipped because its `?.`, or one before it, finds
  // no `receiver`.
  private skippedWhen(node: t.Node, receiver: Out): Unset | undefined {
    return isOptional(node) && !this.isPresent(receiver)
      ? (receiver.unset ?? true)
      : undefined;
  }

  // Runs `translate`, whose result the translation leaves out.
  private discard<T>(translate: () => T): T {
    let { discarding, state } = this;
    this.discarding = true;
    try {
      return translate();
    } finally {
      this.discarding = discarding;
      this.state = state;
    }
  }

  private visit(scope: Scope, nodes: (t.Node | null | undefined)[]): void {
    for (let node of nodes) {
      if (!node) {
        continue;
      }
      if (node.type === 'SpreadElement' || node.type === 'RestElement') {
        this.within(scope, node.argument);
      } else if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration'
      ) {
        this.reject(node, 'callback');
      } else if (
        node.type.endsWith('Statement') ||
        node.type === 'VariableDeclaration'
      ) {
        this.statements([node as t.Statement], 0, scope, () => 'null');
      } else if (node.type !== 'ArgumentPlaceholder') {
        this.expression(node, scope);
      }
    }
  }

  // `scope` with `names` bound, for visiting code whose own bindings don't
  // translate, such as a loop variable.
  private bound(scope: Scope, names: string[]): Scope {
    let inner = new Map(scope);
    for (let name of names) {
      inner.set(name, this.variable(name));
    }
    return inner;
  }

  // A field of the card.
  private field(key: string): Out {
    if (!this.card) {
      return memberOf(undefined, key);
    }
    this.card.variable ??= this.variable('card');
    return {
      ...memberOf(this.card.variable, key),
      path: `.${key}`,
      unset: [`.${key}`],
    };
  }

  // Whether `node` is `this.constructor`, the card's class.
  private isCardClass(node: t.Node): boolean {
    return (
      this.thisIsCard &&
      (node.type === 'MemberExpression' ||
        node.type === 'OptionalMemberExpression') &&
      unwrap(node.object).type === 'ThisExpression' &&
      propertyKey(node) === 'constructor'
    );
  }

  // The display name of the card's type. The builtin reads the card from `.`.
  // Every definition has one, since it inherits its parent's.
  private typeName(): Out {
    if (!this.card) {
      return text('cardDisplayName');
    }
    this.card.variable ??= this.variable('card');
    return text(`(${this.card.variable.code} | cardDisplayName)`);
  }

  translateFunction(
    node: t.Node,
    field?: ComputedFieldType,
    empty?: Out,
  ): string {
    if (field?.call === 'contains' || field?.call === 'containsMany') {
      this.builds = field.call === 'contains' ? 'value' : 'list';
      // A base realm module may declare a contained type through a thunk, whose
      // class may not be initialized yet when the formula is made.
      this.declared =
        'reason' in field.type || field.thunk ? undefined : field.type;
      this.empty = empty;
    }
    let fn = unwrap(node);
    if (
      fn.type !== 'FunctionExpression' &&
      fn.type !== 'ArrowFunctionExpression' &&
      fn.type !== 'ObjectMethod'
    ) {
      this.reject(fn, 'not-a-function');
      return '';
    }
    if (fn.type === 'ObjectMethod' && fn.kind !== 'method') {
      // A getter's value is what it returns, not a function.
      this.reject(fn, 'not-a-function');
      return '';
    }
    this.thisIsCard = fn.type !== 'ArrowFunctionExpression';
    if (fn.async || fn.generator) {
      this.reject(fn, 'async-or-generator');
    }
    for (let param of fn.params) {
      // `this: Invoice` is a TypeScript annotation, not a parameter.
      if (param.type !== 'Identifier' || param.name !== 'this') {
        this.reject(param, 'has-parameters');
      }
    }
    let scope =
      fn.type === 'FunctionExpression' && fn.id
        ? new Map(this.moduleScope).set(fn.id.name, UNINITIALIZED)
        : this.moduleScope;
    this.returnsTo = 'alike';
    let code: string;
    if (fn.body.type !== 'BlockStatement') {
      code = this.returns(this.returnValue(fn.body, scope));
    } else {
      this.topLevel = new Set(fn.body.body);
      code = this.statements(
        fn.body.body,
        0,
        this.enterBlock(fn.body.body, scope),
        () => this.end().code,
      );
    }
    this.returned = this.withEnd(this.returned);
    return checked(bound(this.constantBindings, code));
  }

  // A helper's parameters are `$` parameters, which hold a value, so each
  // argument is evaluated once, where the call is, as JavaScript does. Its
  // body never reads jq's `.`: that is whatever the caller's is.
  translateHelper(helper: HelperFunction): string {
    let { name, node } = helper;
    this.thisIsCard = false;
    this.helperNode = node;
    let params = parameters(node);
    for (let param of params) {
      if (
        param.type === 'AssignmentPattern' &&
        param.left.type === 'Identifier' &&
        !isEqualityLiteral(param.right, this.moduleScope) &&
        !isScalar(this.defaultConstant(helper, param.right))
      ) {
        this.reject(param, 'parameter-default');
      }
    }
    let values = params.map((param) =>
      this.parameter(
        param.type === 'AssignmentPattern' ? param.left : param,
        'value',
        true,
      ),
    );
    params.forEach((param, index) => {
      values[index].parameters = [index];
      // A default takes the place of `undefined`.
      if (param.type !== 'AssignmentPattern') {
        values[index].omitted = [`${index}`];
        values[index].unset = [`${index}`];
      }
      values[index].items = {
        omitted: [`${index}[]`],
        items: { omitted: [`${index}[][]`] },
      };
      if (param.type === 'ObjectPattern' || param.type === 'ArrayPattern') {
        // JavaScript can't destructure `undefined`.
        this.needs.add(index);
      }
    });
    let body = this.callback(node, values, this.moduleScope);
    this.returned = heldOf(body);
    let head = values.length
      ? `${name}(${values.map((value) => value.code).join('; ')})`
      : name;
    return checked(`def ${head}: ${bound(this.constantBindings, body.code)};`);
  }

  // The constant a parameter's default names in the helper's module, unless
  // it names another parameter.
  private defaultConstant(
    helper: HelperFunction,
    node: t.Node,
  ): ConstantValue | undefined {
    let name = unwrap(node);
    let root = name.type === 'MemberExpression' ? name.object : name;
    let names = parameters(helper.node).flatMap((param) =>
      this.patternNames(param),
    );
    return root.type === 'Identifier' && !names.includes(root.name)
      ? this.module.findConstant(name, helper)
      : undefined;
  }

  // The scope at the start of a block: its `let` and `const` names are
  // uninitialized until their declarations, so an earlier read of one is
  // rejected rather than reaching a binding of the same name outside. So is
  // a read of a function or class the block declares anywhere.
  private enterBlock(list: t.Statement[], scope: Scope): Scope {
    let names = list.flatMap((statement) =>
      statement.type === 'VariableDeclaration' && statement.kind !== 'var'
        ? statement.declarations.flatMap((declarator) =>
            this.patternNames(declarator.id),
          )
        : (statement.type === 'FunctionDeclaration' ||
              statement.type === 'ClassDeclaration') &&
            statement.id
          ? [statement.id.name]
          : [],
    );
    if (names.length === 0) {
      return scope;
    }
    let inner = new Map(scope);
    for (let name of names) {
      inner.set(name, UNINITIALIZED);
    }
    return inner;
  }

  // The value a function returns. Nothing in the function runs after it, so it
  // may be an assignment to a variable of the function's own, or a list the
  // function goes on to change on another path. A field that has an empty value
  // takes it for `undefined` and not for `null`; any other holds both as `null`.
  private returnValue(node: t.Node, scope: Scope): Out {
    node = unwrap(node);
    if (this.builds) {
      this.markResult(node, this.builds, scope, this.empty !== undefined);
    }
    if (this.returnsTo === 'alike' && !this.empty) {
      this.nullishAlike.add(node);
    }
    let out =
      node.type === 'AssignmentExpression'
        ? (this.assignment(node, scope)?.value ?? NULL)
        : this.ownVariable(node, scope)
          ? this.receiver(node, scope)
          : this.expression(node, scope);
    if (out.unassigned && this.returnsTo === 'caller') {
      this.end();
    } else if (
      out.unassigned &&
      (this.empty || (this.returnsTo === 'method' && !this.builds))
    ) {
      // The code that gets a callback's result can't tell that it may be
      // `undefined`, and neither can a field that has an empty value. A list
      // the field is given holds `undefined` and `null` alike.
      this.reject(node, 'unassigned-variable');
    }
    // The field is `null` or its empty value, depending on whether a lookup
    // that finds nothing gives `null` or `undefined`.
    return this.empty && out.missing
      ? this.reject(node, 'computed-member')
      : out;
  }

  // What a function gives when it ends without a value, or with `undefined`.
  private end(): Out {
    if (this.returnsTo === 'caller' && !this.discarding) {
      this.mayGiveUndefined = true;
    }
    if (!this.empty && !this.discarding) {
      this.endsUnset = true;
    }
    return this.empty ?? NULL;
  }

  // What is known of what a body gives, with what ending without a value adds
  // to `returned`.
  private withEnd(returned: Held | undefined): Held | undefined {
    return this.endsUnset
      ? { ...returned, omitted: true, unset: true }
      : returned;
  }

  // Translates an expression whose place treats `undefined` and `null` alike.
  private nullish(node: t.Node, scope: Scope): Out {
    this.nullishAlike.add(unwrap(node));
    return this.expression(node, scope);
  }

  // The scope where `test` was truthy, so a name it tests isn't `undefined`. A
  // variable the function changes is left as it is.
  private whereTruthy(test: t.Node, scope: Scope): Scope {
    test = unwrap(test);
    if (test.type === 'LogicalExpression' && test.operator === '&&') {
      return this.whereTruthy(test.right, this.whereTruthy(test.left, scope));
    }
    let bound = test.type === 'Identifier' ? scope.get(test.name) : undefined;
    return test.type === 'Identifier' && bound?.unassigned
      ? new Map(scope).set(test.name, { ...bound, unassigned: false })
      : scope;
  }

  // Translates `list[index…]`, then `rest` when control reaches the end of
  // the list without returning. `rest` is the translation of whatever
  // follows, already bound in its own scope; a function's end is `null`,
  // which is what falling off it returns.
  private statements(
    list: t.Statement[],
    index: number,
    scope: Scope,
    rest: () => string,
  ): string {
    if (index === list.length) {
      return rest();
    }
    let statement = list[index];
    let next = (nextScope: Scope = scope) =>
      this.statements(list, index + 1, nextScope, rest);
    switch (statement.type) {
      case 'ReturnStatement': {
        let { loop } = this;
        this.departures++;
        if (!loop?.next) {
          return this.returns(
            statement.argument
              ? this.returnValue(statement.argument, scope)
              : this.end(),
          );
        }
        if (!loop.callback) {
          this.reject(statement, 'loop');
          this.within(scope, statement.argument);
          return loop.next();
        }
        return statement.argument
          ? this.effect(statement.argument, scope, loop.next)
          : loop.next();
      }
      case 'EmptyStatement':
        return next();
      case 'ExpressionStatement':
        return this.effect(statement.expression, scope, next);
      case 'TSTypeAliasDeclaration':
      case 'TSInterfaceDeclaration':
        return next();
      case 'VariableDeclaration': {
        let built = this.builds === 'value' && filledIn(list, index);
        return built
          ? this.statements([built], 0, scope, rest)
          : this.declaration(statement, scope, next);
      }
      case 'BlockStatement':
        return this.statements(
          statement.body,
          0,
          this.enterBlock(statement.body, scope),
          once(() => next()),
        );
      case 'IfStatement':
        return this.branches(
          next,
          (rest) => this.ifStatement(statement, scope, rest),
          this.presentAfter(statement, scope),
        );
      case 'SwitchStatement':
        return this.branches(next, (rest) =>
          this.switchStatement(statement, scope, rest),
        );
      case 'ForOfStatement':
        return this.forOf(statement, scope, next);
      case 'ForStatement':
      case 'ForInStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        this.rejectLoop(statement, scope);
        return next();
      case 'BreakStatement':
      case 'ContinueStatement':
        if (
          statement.type === 'ContinueStatement' &&
          !statement.label &&
          this.loop?.next
        ) {
          this.departures++;
          return this.loop.next();
        }
        if (!this.loop || this.loop.next) {
          this.reject(statement, 'loop');
        }
        return next();
      case 'TryStatement':
        return this.branches(next, (rest) =>
          this.tryStatement(statement, scope, rest),
        );
      case 'ThrowStatement':
        this.reject(statement, 'throw');
        this.within(scope, statement.argument);
        return next();
      case 'FunctionDeclaration':
        this.reject(statement, 'callback');
        return next();
      default:
        this.reject(statement, 'unsupported-statement');
        return next();
    }
  }

  private returns(out: Out): string {
    this.returnsHidden ||= hidesUndefined(out);
    let held = heldOf(isNonNull(out) ? { ...out, unset: undefined } : out);
    this.returned = this.returned ? either(this.returned, held) : held;
    return out.code;
  }

  // A `try` whose `catch` only returns a value translates to its block. That
  // is exact when nothing in the block can throw. Where something can, the
  // field must become `null`, which row parity allows in place of the text
  // the `catch` returned (`fallback-null`), so the `null` the translation
  // reads there has to be what the function returns: `'Hi ' + this.a.b` would
  // give "Hi null".
  private tryStatement(
    statement: t.TryStatement,
    scope: Scope,
    rest: () => string,
  ): string {
    let { block, handler, finalizer } = statement;
    let { state } = this;
    let outer = this.throwing;
    let throwing = (this.throwing = new Set<t.Node>());
    let code: string;
    try {
      code = this.statements([block], 0, scope, () => {
        // The statements after the `try` are outside it.
        this.throwing = outer;
        try {
          return rest();
        } finally {
          this.throwing = throwing;
        }
      });
    } finally {
      this.throwing = outer;
    }
    let canThrow = throwing.size > 0;
    if (!this.inCallback) {
      forgetReturnedReads(block, throwing);
    }
    // Nothing is known of a variable the block changes, since it may have
    // stopped before or after any change.
    let changed = changedNames(block);
    this.state = new Map(
      [...state].map(([variable, value]) => [
        variable,
        changed.has(variable.name) ? this.variable(variable.name) : value,
      ]),
    );
    let fallback = handler && this.catchValue(handler, scope);
    this.within(scope, finalizer);
    this.state = state;
    if (
      !fallback ||
      finalizer ||
      throwing.size > 0 ||
      // Whether the field is then `null` or its empty value depends on what
      // threw and on what the `catch` returned.
      (canThrow && this.empty) ||
      (canThrow &&
        fallback.code !== 'null' &&
        fallback.code !== WRITTEN_NULL.code &&
        fallback.kind !== 'string')
    ) {
      this.reject(statement, 'try-catch');
      return rest();
    }
    if (canThrow && fallback.unset) {
      this.endsUnset = true;
    }
    if (canThrow && fallback.kind === 'string') {
      this.fallbacks.push(literalText(fallback.code));
    }
    return code;
  }

  // The value a `catch` returns, or undefined when it does anything else.
  // Logging is dropped here as it is everywhere.
  private catchValue(handler: t.CatchClause, scope: Scope): Out | undefined {
    let inner = handler.param
      ? this.bound(scope, this.patternNames(handler.param))
      : scope;
    let statements = handler.body.body;
    let last = statements[statements.length - 1];
    if (
      last?.type !== 'ReturnStatement' ||
      !statements
        .slice(0, -1)
        .every(
          (statement) =>
            statement.type === 'ExpressionStatement' &&
            isConsoleCall(statement.expression, inner),
        )
    ) {
      this.within(inner, handler.body);
      return undefined;
    }
    this.within(inner, ...statements.slice(0, -1));
    let { argument } = last;
    return argument
      ? this.discard(() => this.returnValue(argument, inner))
      : { ...NULL, unset: true };
  }

  // Translates a statement whose paths meet again at `next`, the statements
  // after it. Paths that leave variables with different values bind the value
  // each one ends with to one variable, which the statements after read. When
  // a path returns or goes on to a loop's next item instead, there is no one
  // value to bind before those statements, so each path that reaches them
  // repeats them.
  //
  // `present` is what those statements can rely on, since a path that reaches
  // them may be in a branch where more is.
  private branches(
    after: () => string,
    translate: (rest: () => string) => string,
    present = this.present,
  ): string {
    let next = () => this.withPresent(present, after);
    if (this.changed.size === 0) {
      return translate(once(next));
    }
    let { state, departures } = this;
    let callCount = this.calls.length;
    let differenceCount = this.differences.length;
    let exits: Exit[] = [];
    let code = translate(() => this.exit(exits));
    if (exits.length === 0) {
      return code;
    }
    if (exits.length === 1) {
      let [exit] = exits;
      this.state = exit.state;
      let after = next();
      if (exit.last) {
        after = this.bind(exit.last.value, exit.last.variable, after);
      }
      return checked(code.replaceAll(exit.token, () => after));
    }
    let changed = [...state.keys()].filter((variable) =>
      exits.some(
        (exit) => exit.state.get(variable) !== exits[0].state.get(variable),
      ),
    );
    let merged = changed.map((variable) =>
      this.version(
        variable.name,
        meet(
          exits.map(({ state, present }) =>
            this.settled(state.get(variable)!, present),
          ),
        ),
      ),
    );
    this.state = new Map([
      ...exits[0].state,
      ...changed.map((variable, index) => [variable, merged[index]] as const),
    ]);
    if (this.departures !== departures) {
      let after = next();
      let atom = /^[^\s-]\S*$/;
      for (let exit of exits) {
        let values = this.values(exit, changed, merged);
        code = checked(
          code.replaceAll(exit.token, () =>
            changed.length === 0
              ? after
              : changed.length === 1 && after === merged[0].code
                ? values
                : `${atom.test(values) ? values : `(${values})`} as ${pattern(merged)} | ${after}`,
          ),
        );
      }
      return code;
    }
    if (changed.length === 0) {
      // Whichever path runs, nothing after it can tell.
      this.dropCalls(callCount);
      this.differences.length = differenceCount;
      return next();
    }
    for (let exit of exits) {
      let values = this.values(exit, changed, merged);
      code = checked(code.replaceAll(exit.token, () => values));
    }
    return this.bindAll(code, merged, merged, next());
  }

  // Leaves a statement for whatever follows it.
  private exit(exits: Exit[]): string {
    let { state, present } = this;
    let exit: Exit = { token: `\0${this.exits.size}\0`, state, present };
    this.exits.set(exit.token, exit);
    exits.push(exit);
    return exit.token;
  }

  // The values `variables` have at `exit`: the one value, or an object of them
  // keyed by the jq variables in `names`. An object keeps apart what each
  // variable reads from the card, for the analysis of a formula's reads.
  private values(exit: Exit, variables: Variable[], names: Out[]): string {
    let code = valuesIn(exit.state, variables, names);
    return exit.last
      ? this.bind(exit.last.value, exit.last.variable, code)
      : code;
  }

  // Calls in a part of the translation that turned out to have no effect.
  private dropCalls(from: number): void {
    for (let call of this.calls.slice(from)) {
      call.discarded = true;
    }
  }

  // Binds `value` to `variable` for the code `after` it, unless that code is
  // only the variable.
  private bind(value: Out, variable: Out, after: string): string {
    if (after === variable.code) {
      return value.code;
    }
    let exit = this.exits.get(after);
    if (exit && !exit.last) {
      exit.last = { variable, value };
      return after;
    }
    return `${term(value)} as ${variable.code} | ${after}`;
  }

  // Binds the values `code` gives, as `values` writes them for `names`.
  private bindAll(
    code: string,
    names: Out[],
    variables: Out[],
    after: string,
  ): string {
    return checked(
      variables.length === 1
        ? this.bind({ code, kind: 'value', cheap: false }, variables[0], after)
        : `(${code}) as ${pattern(variables, names)} | ${after}`,
    );
  }

  // A statement that is an expression. Its value is discarded, so one with no
  // effect is dropped, and so is logging, which changes no value. An
  // assignment, a `push` and a `forEach` change what the statements after
  // read. Anything else is rejected by what it does.
  private effect(node: t.Node, scope: Scope, next: () => string): string {
    let expression = unwrap(node);
    if (isConsoleCall(expression, scope)) {
      this.within(scope, ...expression.arguments);
      return next();
    }
    if (
      expression.type === 'AssignmentExpression' ||
      expression.type === 'UpdateExpression'
    ) {
      let assigned = this.assignment(expression, scope);
      return assigned
        ? this.assign(assigned.variable, assigned.value, next)
        : next();
    }
    let method = methodCall(expression);
    if (method?.name === 'push') {
      return this.push(expression, method, scope, next);
    }
    if (
      method?.name === 'forEach' &&
      method.args.length > 0 &&
      isInlineFunction(unwrap(method.args[0]))
    ) {
      return this.forEach(expression, method, scope, next);
    }
    this.within(scope, node);
    return next();
  }

  // The variable an assignment changes and its new value, or undefined when
  // the assignment is rejected.
  private assignment(
    node: t.AssignmentExpression | t.UpdateExpression,
    scope: Scope,
  ): { variable: Variable; value: Out } | undefined {
    let target = unwrap(
      node.type === 'UpdateExpression' ? node.argument : node.left,
    );
    let variable = this.ownVariable(target, scope);
    if (!variable || variable.constant) {
      if (node.type === 'AssignmentExpression') {
        this.within(scope, node.right);
      }
      this.reject(node, 'mutation');
      return undefined;
    }
    if (node.type === 'UpdateExpression') {
      let current = this.state.get(variable)!;
      if (!current.number) {
        // `++` converts text to a number, and keeps a bigint, which no
        // builtin does both of.
        this.reject(node, 'mutation');
        return undefined;
      }
      let builtin = node.operator === '++' ? 'js_add' : 'js_sub';
      return { variable, value: call(builtin, current, literal('1')) };
    }
    if (node.operator === '=') {
      return { variable, value: this.expression(node.right, scope) };
    }
    let operator = node.operator.slice(0, -1);
    if (operator in ARITHMETIC_BUILTINS) {
      return {
        variable,
        value: this.arithmetic(node, operator, target, node.right, scope),
      };
    }
    if (operator === '??' || operator === '||' || operator === '&&') {
      let left =
        operator === '&&'
          ? this.expression(target, scope)
          : this.nullish(target, scope);
      let right = this.expression(node.right, scope);
      return { variable, value: this.choose(operator, left, right) };
    }
    this.within(scope, node.right);
    this.reject(node, 'unsupported-operator');
    return undefined;
  }

  // Gives `variable` a value for the statements after. One that reads nothing
  // is written where the variable is read, rather than bound.
  private assign(variable: Variable, value: Out, next: () => string): string {
    let current = isConstant(value)
      ? value
      : this.version(variable.name, value);
    this.state = new Map(this.state).set(variable, current);
    let after = next();
    return current === value
      ? after
      : checked(this.bind(value, current, after));
  }

  // `list.push(…)` on a list the body built is the list with the values added.
  // On any other it would change what something else holds.
  private push(
    node: t.Node,
    { object, args }: MethodCall,
    scope: Scope,
    next: () => string,
  ): string {
    if (object.type === 'ThisExpression' || !args.every(isPlainArgument)) {
      this.within(scope, node);
      return next();
    }
    let variable = this.ownVariable(object, scope);
    let current = variable && this.state.get(variable)!;
    if (!variable || !current?.fresh || !isList(current)) {
      this.within(scope, object, ...args);
      this.pushes.delete(node);
      this.reject(node, 'mutation');
      return next();
    }
    this.pushes.set(node, variable);
    let values = args.map((arg) => this.assigned(arg, scope));
    if (values.length === 0) {
      return next();
    }
    let added = `[${values.map((value) => value.code).join(', ')}]`;
    let hides = [current, ...values].some(hidesUndefined);
    return this.assign(
      variable,
      {
        ...list(
          current.code === '[]' ? added : `${current.code} + ${added}`,
          hides,
        ),
        items: values.map(heldOf).reduce(either, itemsOf(current) ?? {}),
      },
      next,
    );
  }

  // Rejects a `push` that something other than the list's own variable would
  // show: another name for the list, a list that holds it, or a loop over it.
  private rejectSharedPushes(): void {
    for (let [node, variable] of this.pushes) {
      let isShared = this.shared
        .get(variable)
        ?.some(({ start, end }) => start < node.end! && node.start! < end);
      if (isShared) {
        this.reject(node, 'mutation');
      }
    }
  }

  // Records that something other than `variable` may hold its list from `node`
  // on. In a loop that is from the loop's start, since the next item runs the
  // code before `node` again.
  private share(variable: Variable, node: t.Node): void {
    let ranges = this.shared.get(variable) ?? [];
    this.shared.set(variable, ranges);
    ranges.push({ start: node.start!, end: Infinity });
    for (let { start, end } of this.around) {
      if (variable.declaredAt < start! || variable.declaredAt >= end!) {
        ranges.push({ start: start!, end: end! });
      }
    }
  }

  // `for (const item of list) { … }`, with `continue` but no other way out.
  private forOf(
    statement: t.ForOfStatement,
    scope: Scope,
    next: () => string,
  ): string {
    let { left, right, body } = statement;
    if (
      left.type !== 'VariableDeclaration' ||
      left.kind === 'var' ||
      statement.await
    ) {
      this.rejectLoop(statement, scope);
      return next();
    }
    let { id } = left.declarations[0];
    let headScope = new Map(scope);
    for (let name of this.patternNames(id)) {
      headScope.set(name, UNINITIALIZED);
    }
    let listCalls = this.calls.length;
    let source = this.receiver(right, headScope);
    this.throwsOnNull(statement, source);
    this.goThrough(right, statement, scope);
    return this.iterate(
      statement,
      isList(source) ? term(source) : `js_spread(${source.code})`,
      { ...elementsOf(source), hidesUndefined: hidesUndefined(source) },
      listCalls,
      {},
      { item: id },
      ([item], end) => {
        let inner = new Map(scope);
        let bindings: string[] = [];
        let constant = left.kind === 'const';
        if (id.type === 'Identifier') {
          this.bindName(inner, id, item, constant);
        } else if (id.type === 'ObjectPattern' || id.type === 'ArrayPattern') {
          bindings = this.destructure(id, item, inner, constant);
        } else {
          this.reject(id, 'destructuring');
          for (let name of this.patternNames(id)) {
            inner.set(name, this.variable(name));
          }
        }
        return bound(bindings, this.statements([body], 0, inner, end));
      },
      next,
    );
  }

  // `list.forEach((item) => { … })`, whose callback is the loop's body and
  // goes on to the next item with `return`.
  private forEach(
    node: t.Node,
    { callee, object, args }: MethodCall,
    scope: Scope,
    next: () => string,
  ): string {
    if (
      object.type === 'ThisExpression' ||
      !args.every(isPlainArgument) ||
      (object.type === 'Identifier' &&
        (!scope.has(object.name) ||
          scope.get(object.name) === MODULE_BINDING) &&
        this.constant(object, scope) === undefined)
    ) {
      this.within(scope, node);
      return next();
    }
    let [argument, ...rest] = args;
    let fn = unwrap(argument) as InlineFunction;
    let [itemParam, indexParam, listParam] = parameters(fn);
    let listCalls = this.calls.length;
    let source = listParam
      ? this.expression(object, scope)
      : this.receiver(object, scope);
    this.goThrough(object, node, scope);
    this.within(scope, ...rest);
    if (callee.type === 'OptionalMemberExpression' && !isNonNull(source)) {
      // Optional chaining skips the call.
      source = this.choose('??', source, { ...list('[]'), among: [[]] });
    }
    if (!callee.optional) {
      this.throwsOnNull(node, source);
    }
    let bindings: string[] = [];
    if (listParam) {
      source = this.bindList(source, bindings);
    }
    return bound(
      bindings,
      this.iterate(
        node,
        term(source),
        { ...itemsOf(source), hidesUndefined: hidesUndefined(source) },
        listCalls,
        { callback: true },
        { item: itemParam, index: indexParam },
        ([item, index], end) =>
          this.callback(fn, [item, index, source], scope, end).code,
        next,
      ),
    );
  }

  // A loop over the list `source` as a jq `reduce` over the variables its body
  // changes. `translate` gives the body for one item; its `end` goes on to the
  // next. The body is translated again until what is known of each variable at
  // the start of the body holds after every item, not only the first. `held` is
  // what is known of the list's items. `listCalls` is how many calls were made before the list was translated, so
  // a dropped loop drops the list's calls too.
  private iterate(
    node: t.Node,
    source: string,
    held: Partial<Out>,
    listCalls: number,
    loop: Loop,
    params: { item: t.Node | undefined; index?: t.Node },
    translate: (values: Out[], end: () => string) => string,
    next: () => string,
  ): string {
    let { state, card: outerCard, loop: outerLoop, departures } = this;
    let callCount = this.calls.length;
    let constants = new Map(this.constants);
    let constantCount = this.constantBindings.length;
    let known = new Map<Variable, Out>();
    let result: { code: string; names: Out[]; card?: Out };
    this.around.push(node);
    for (;;) {
      if (++this.loopPasses > MAX_LOOP_PASSES) {
        throw new TooLarge();
      }
      let reasonCount = this.reasons.length;
      let usedNames = new Set(this.usedNames);
      let card = (this.card = outerCard ?? {});
      let cardVariable = card.variable;
      let variables = [...known.keys()];
      let heads = variables.map((variable) =>
        this.version(variable.name, known.get(variable)!),
      );
      this.state = new Map([
        ...state,
        ...variables.map(
          (variable, index) => [variable, heads[index]] as const,
        ),
      ]);
      let start = this.state;
      let item = { ...this.parameter(params.item, 'item'), ...held };
      let index = this.parameter(params.index, 'index');
      index.nonNull = index.primitive = index.number = true;
      let exits: Exit[] = [];
      let end = () => this.exit(exits);
      this.loop = { ...loop, next: end };
      let code = translate([item, index], end);
      let settled = true;
      for (let variable of state.keys()) {
        let ends = exits.map((exit) => exit.state.get(variable)!);
        if (ends.every((value) => value === start.get(variable))) {
          continue;
        }
        let before = known.get(variable);
        let after = meet([before ?? state.get(variable)!, ...ends]);
        if (!before || !sameClaims(before, after)) {
          known.set(variable, after);
          settled = false;
        }
      }
      if (settled) {
        for (let exit of exits) {
          let values =
            variables.length > 0 ? this.values(exit, variables, heads) : 'null';
          code = checked(code.replaceAll(exit.token, () => values));
        }
        let itemSource = `${source}[] as ${item.code}`;
        let bindings = [`. as ${pattern(heads)}`];
        if (params.index) {
          // jq's `reduce` binds one variable, not a pattern.
          let entry = this.variable('entry');
          itemSource = `(${source} | to_entries[]) as ${entry.code}`;
          bindings.push(
            `${entry.code}.key as ${index.code}`,
            `${entry.code}.value as ${item.code}`,
          );
        }
        let initial = valuesIn(state, variables, heads);
        result = {
          code: `reduce ${itemSource} (${initial}; ${bound(bindings, code)})`,
          names: heads,
          card: outerCard ? undefined : card.variable,
        };
        break;
      }
      this.reasons.length = reasonCount;
      this.calls.length = callCount;
      this.usedNames = usedNames;
      this.constants = new Map(constants);
      this.constantBindings.length = constantCount;
      card.variable = cardVariable;
    }
    this.around.pop();
    this.card = outerCard;
    this.loop = outerLoop;
    this.departures = departures;
    if (known.size === 0) {
      this.dropCalls(listCalls);
      this.state = state;
      return next();
    }
    let after = [...known].map(([variable, claims]) =>
      this.version(variable.name, claims),
    );
    this.state = new Map([
      ...state,
      ...[...known.keys()].map(
        (variable, index) => [variable, after[index]] as const,
      ),
    ]);
    return this.bindAll(
      result.card ? `. as ${result.card.code} | ${result.code}` : result.code,
      result.names,
      after,
      next(),
    );
  }

  // Records that `loop` goes through the list `node` names, so a `push` onto it
  // in the loop would give the loop more items.
  private goThrough(node: t.Node, loop: t.Node, scope: Scope): void {
    let variable = this.variableNamed(node, scope);
    if (variable) {
      let ranges = this.shared.get(variable) ?? [];
      this.shared.set(variable, ranges);
      ranges.push({ start: loop.start!, end: loop.end! });
    }
  }

  // Binds a declared name to `value`, as a `Variable` when the function may
  // change it.
  private bindName(
    scope: Map<string, Out>,
    id: t.Identifier,
    value: Out,
    constant = false,
  ): void {
    if (!this.changed.has(id.name)) {
      scope.set(id.name, value);
      return;
    }
    let variable: Variable = {
      code: '',
      kind: 'value',
      cheap: true,
      name: id.name,
      constant,
      owner: this.owner,
      declaredAt: id.start!,
    };
    scope.set(id.name, variable);
    this.state = new Map(this.state).set(variable, value);
  }

  private variableNamed(node: t.Node, scope: Scope): Variable | undefined {
    node = unwrap(node);
    let held =
      node.type === 'Identifier'
        ? (scope.get(node.name) as Variable | undefined)
        : undefined;
    return held && this.state.has(held) ? held : undefined;
  }

  // The variable `node` names, when the code being translated may change it.
  private ownVariable(node: t.Node, scope: Scope): Variable | undefined {
    let variable = this.variableNamed(node, scope);
    return variable?.owner === this.owner ? variable : undefined;
  }

  // A value whose parts are read, or whose elements are gone through, which
  // gives nothing else hold of a list.
  private receiver(node: t.Node, scope: Scope): Out {
    let variable = this.variableNamed(node, scope);
    if (!variable) {
      return this.expression(node, scope);
    }
    let value = this.state.get(variable)!;
    this.recordNeeds(node, value);
    return value;
  }

  // Records that the helper does more with the parameters `node` may read than
  // treat `undefined` and `null` alike.
  private recordNeeds(node: t.Node, { parameters = [] }: Out): void {
    if (!this.discarding && !this.nullishAlike.has(unwrap(node))) {
      parameters.forEach((index) => this.needs.add(index));
    }
  }

  // A value JavaScript converts, to text unless `kind` says otherwise.
  private converted(node: t.Node, scope: Scope, kind?: DifferenceKind): Out {
    let out = this.assigned(node, scope);
    return this.found(node, out, kind !== undefined && kind !== 'text');
  }

  // `out`, which JavaScript converts. It converts `undefined`, which a lookup
  // that found nothing gives, differently from `null`, and BXL holds both as
  // `null`. With `asNumber`, for a number, a date or a comparison, `undefined`
  // is `NaN`, so a `null` that always stands for `undefined` becomes that.
  private found(node: t.Node, out: Out, asNumber: boolean): Out {
    if (!out.missing) {
      return out;
    }
    if (!asNumber || !out.scalar) {
      return this.reject(node, 'computed-member');
    }
    return {
      ...this.choose('??', out, literal('nan')),
      primitive: true,
      number: out.scalar === 'number',
    };
  }

  // A value that is converted or goes into a list, whose elements may be
  // converted later. `Held` keeps track of an element that may be missing, but
  // nothing does of one that may be unassigned.
  private assigned(node: t.Node, scope: Scope): Out {
    let out = this.expression(node, scope);
    if (out.unassigned) {
      this.reject(node, 'unassigned-variable');
    }
    return out;
  }

  private arithmetic(
    node: t.Node,
    operator: string,
    leftNode: t.Node,
    rightNode: t.Node,
    scope: Scope,
  ): Out {
    // `NaN` or 0 times anything finite is itself, and so is either one divided.
    let isAlike =
      this.zeroAlike.has(node) && ['*', '/', '%'].includes(operator);
    if (isAlike) {
      this.zeroAlike.add(unwrap(leftNode));
      if (operator === '*') {
        this.zeroAlike.add(unwrap(rightNode));
      }
    }
    let left = this.assigned(leftNode, scope);
    let right = this.assigned(rightNode, scope);
    let concatenates =
      operator === '+' && (left.kind === 'string' || right.kind === 'string');
    // `+` adds only when neither side is text.
    let adds = (other: Out) => operator !== '+' || scalarOf(other) === 'number';
    [left, right] = [
      this.found(leftNode, left, adds(right)),
      this.found(rightNode, right, adds(left)),
    ];
    if (!concatenates) {
      this.throwsOnBigInt(node);
    }
    let kind: DifferenceKind = concatenates ? 'text' : 'number';
    if (!isAlike) {
      this.differs(kind, left);
    }
    // A remainder by 0 is `NaN` too.
    if (!(isAlike && operator === '*') && operator !== '%') {
      this.differs(kind, right);
    }
    return {
      ...call(ARITHMETIC_BUILTINS[operator], left, right),
      kind: concatenates ? 'string' : 'value',
    };
  }

  // A loop the translator doesn't map, with the reasons its head and body
  // hold. Its own counter and the `break`s that end it are part of the loop,
  // so they add none.
  private rejectLoop(
    statement:
      | t.ForStatement
      | t.ForInStatement
      | t.ForOfStatement
      | t.WhileStatement
      | t.DoWhileStatement,
    scope: Scope,
  ): void {
    this.reject(statement, 'loop');
    let head =
      statement.type === 'ForStatement'
        ? statement.init
        : statement.type === 'ForInStatement' ||
            statement.type === 'ForOfStatement'
          ? statement.left
          : undefined;
    let inner = scope;
    if (head?.type === 'VariableDeclaration') {
      for (let declarator of head.declarations) {
        this.within(scope, declarator.init);
      }
      inner = this.bound(
        scope,
        head.declarations.flatMap((declarator) =>
          this.patternNames(declarator.id),
        ),
      );
    } else if (head && statement.type === 'ForStatement') {
      this.within(scope, head);
    }
    this.within(
      inner,
      statement.type === 'ForInStatement' || statement.type === 'ForOfStatement'
        ? statement.right
        : undefined,
      'test' in statement ? statement.test : undefined,
    );
    let { loop, departures } = this;
    this.loop = {};
    this.within(inner, statement.body);
    this.loop = loop;
    this.departures = departures;
    // The loop may have assigned any variable, so none reads as unassigned.
    this.state = new Map(
      [...this.state].map(([variable, value]) => [
        variable,
        value.unassigned ? { ...value, unassigned: false } : value,
      ]),
    );
  }

  private declaration(
    statement: t.VariableDeclaration,
    scope: Scope,
    next: (scope: Scope) => string,
  ): string {
    if (statement.kind === 'var' && !this.topLevel.has(statement)) {
      // A `var` in a block belongs to the whole function, so declaring it
      // there assigns to any `var` of the same name outside the block.
      this.reject(statement, 'mutation');
    }
    let bindings: string[] = [];
    let inner = new Map(scope);
    for (let declarator of statement.declarations) {
      let id = declarator.id;
      if (id.type === 'Identifier') {
        let existing = inner.get(id.name);
        if (
          statement.kind === 'var' &&
          !declarator.init &&
          existing &&
          existing !== UNINITIALIZED
        ) {
          // Redeclaring a `var` without a value leaves its value alone.
          continue;
        }
        // Nothing changes a lookup table the body declares: the code that
        // would is a reason of its own.
        let init = declarator.init
          ? (tableOf(declarator.init) ??
            this.expression(declarator.init, inner))
          : UNDEFINED;
        if (this.changed.has(id.name) && isConstant(init)) {
          this.bindName(inner, id, init, statement.kind === 'const');
          continue;
        }
        let variable = this.version(id.name, init);
        bindings.push(`${term(init)} as ${variable.code}`);
        this.bindName(inner, id, variable, statement.kind === 'const');
      } else if (id.type === 'ObjectPattern' && declarator.init) {
        // `const { a, b } = this` reads fields of the card.
        let fromCard =
          this.thisIsCard && unwrap(declarator.init).type === 'ThisExpression';
        let base: Out | undefined = fromCard
          ? undefined
          : this.expression(declarator.init, inner);
        if (base && !base.cheap) {
          let temp = this.variable('value', base);
          bindings.push(`${term(base)} as ${temp.code}`);
          base = temp;
        }
        bindings.push(
          ...this.destructure(id, base, inner, statement.kind === 'const'),
        );
      } else if (id.type === 'ArrayPattern' && declarator.init) {
        bindings.push(
          ...this.destructure(
            id,
            this.receiver(declarator.init, inner),
            inner,
            statement.kind === 'const',
          ),
        );
      } else {
        this.reject(id, 'destructuring');
        this.within(inner, declarator.init);
        for (let name of this.patternNames(id)) {
          inner.set(name, this.variable(name));
        }
      }
    }
    return bound(bindings, next(inner));
  }

  // Binds each name in `pattern` to its property of `base`, or to a field of
  // the card when `base` is undefined, and returns the jq bindings. Without
  // `bind`, each name stands for the read itself.
  private destructure(
    pattern: t.ObjectPattern | t.ArrayPattern,
    base: Out | undefined,
    inner: Map<string, Out>,
    constant = false,
    bind = true,
  ): string[] {
    if (base) {
      this.throwsOnNull(pattern, base);
    }
    if (pattern.type === 'ArrayPattern') {
      return this.destructureList(pattern, base!, inner, constant, bind);
    }
    let bindings: string[] = [];
    for (let property of pattern.properties) {
      if (
        property.type !== 'ObjectProperty' ||
        property.computed ||
        property.value.type !== 'Identifier' ||
        (property.key.type !== 'Identifier' &&
          property.key.type !== 'StringLiteral')
      ) {
        this.reject(property, 'destructuring');
        this.within(
          inner,
          property.type === 'ObjectProperty' && property.computed
            ? property.key
            : undefined,
        );
        for (let name of this.patternNames(property)) {
          inner.set(name, this.variable(name));
        }
        continue;
      }
      let key =
        property.key.type === 'Identifier'
          ? property.key.name
          : property.key.value;
      let variable = this.variable(property.value.name);
      this.bindName(inner, property.value, variable, constant);
      if (BUILTIN_PROPERTIES.has(key) && !(base && key === 'length')) {
        this.reject(property, base ? 'builtin-property' : 'this-escape');
        continue;
      }
      let value = base ? this.property(base, key, property) : this.field(key);
      if (!bind) {
        inner.set(property.value.name, value);
        continue;
      }
      Object.assign(variable, heldOf(value));
      bindings.push(`${term(value)} as ${variable.code}`);
    }
    return bindings;
  }

  // The same for a list pattern, whose names are the items of a list, or the
  // characters of a string, by place.
  private destructureList(
    pattern: t.ArrayPattern,
    base: Out,
    inner: Map<string, Out>,
    constant: boolean,
    bind: boolean,
  ): string[] {
    let bindings: string[] = [];
    let source = base;
    if (!bind) {
      source = call('js_spread', base);
    } else if (!isList(base) || !base.cheap) {
      source = this.variable('list', base);
      bindings.push(
        isList(base)
          ? `${term(base)} as ${source.code}`
          : `(js_spread(${base.code})) as ${source.code}`,
      );
    }
    pattern.elements.forEach((element, index) => {
      if (!element) {
        return;
      }
      if (element.type !== 'Identifier') {
        this.reject(element, 'destructuring');
        for (let name of this.patternNames(element)) {
          inner.set(name, this.variable(name));
        }
        return;
      }
      let value: Out = {
        ...call('js_index', source, literal(String(index))),
        hidesUndefined: hidesUndefined(base),
        ...heldAt(base, index),
      };
      value.primitive = value.scalar !== undefined;
      if (!bind) {
        inner.set(element.name, value);
        return;
      }
      let variable = this.variable(element.name, value);
      this.bindName(inner, element, variable, constant);
      bindings.push(`${term(value)} as ${variable.code}`);
    });
    return bindings;
  }

  // The paths that are `present` after an `if`, because it returns where they
  // may not be.
  private presentAfter(
    { test, consequent, alternate }: t.IfStatement,
    scope: Scope,
  ): Set<string> {
    return new Set([
      ...this.present,
      ...(alwaysReturns([consequent])
        ? [
            ...this.presentWhere(test, false, scope),
            ...(alternate?.type === 'IfStatement'
              ? this.presentAfter(alternate, scope)
              : []),
          ]
        : []),
      ...(alternate && alwaysReturns([alternate])
        ? this.presentWhere(test, true, scope)
        : []),
    ]);
  }

  private ifStatement(
    statement: t.IfStatement,
    scope: Scope,
    rest: () => string,
  ): string {
    this.zeroAlike.add(unwrap(statement.test));
    let test = condition(this.nullish(statement.test, scope));
    let { state } = this;
    let consequent = this.where(statement.test, true, scope, () =>
      this.statements(
        [statement.consequent],
        0,
        this.whereTruthy(statement.test, scope),
        rest,
      ),
    );
    this.state = state;
    let { alternate: otherwise } = statement;
    let alternate = this.where(statement.test, false, scope, () =>
      otherwise ? this.statements([otherwise], 0, scope, rest) : rest(),
    );
    return checked(`if ${test} then ${consequent} else ${alternate} end`);
  }

  // A `switch` whose cases are literals, each group of cases either
  // returning on every path or ending in `break`, and `default` last if it
  // is there at all.
  private switchStatement(
    statement: t.SwitchStatement,
    scope: Scope,
    rest: () => string,
  ): string {
    let groups: { tests: (t.Expression | null)[]; body: t.Statement[] }[] = [];
    let pending: (t.Expression | null)[] = [];
    for (let switchCase of statement.cases) {
      pending.push(switchCase.test ?? null);
      if (switchCase.consequent.length > 0) {
        groups.push({ tests: pending, body: switchCase.consequent });
        pending = [];
      }
    }
    if (pending.length > 0) {
      groups.push({ tests: pending, body: [] });
    }
    let switchScope = this.enterBlock(
      statement.cases.flatMap((switchCase) => switchCase.consequent),
      scope,
    );
    let defaultIndex = groups.findIndex((group) => group.tests.includes(null));
    if (defaultIndex !== -1 && defaultIndex !== groups.length - 1) {
      // Still translated, for any other reasons they hold.
      for (let group of groups) {
        for (let test of group.tests) {
          if (test) {
            this.expression(test, switchScope);
          }
        }
        this.statements(withoutBreak(group.body), 0, switchScope, () => 'null');
      }
      this.reject(statement, 'unsupported-statement');
      return 'null';
    }

    let discriminant = this.nullish(statement.discriminant, scope);
    let prefix = '';
    if (!discriminant.cheap) {
      let temp = this.variable('value', discriminant);
      prefix = `${term(discriminant)} as ${temp.code} | `;
      discriminant = temp;
    }

    let translateBody = (body: t.Statement[], isLast: boolean) => {
      let statements = withoutBreak(body);
      if (statements !== body) {
        return this.statements(statements, 0, switchScope, rest);
      }
      if (!isLast && !alwaysReturns(body)) {
        // Falls through into the next case's statements.
        this.statements(body, 0, switchScope, () => 'null');
        this.reject(statement, 'unsupported-statement');
        return 'null';
      }
      return this.statements(body, 0, switchScope, rest);
    };

    let { state } = this;
    let otherwise = defaultIndex === -1 ? rest() : undefined;
    let code = otherwise ?? '';
    for (let index = groups.length - 1; index >= 0; index--) {
      let group = groups[index];
      this.state = state;
      let body = translateBody(group.body, index === groups.length - 1);
      this.state = state;
      if (group.tests.includes(null)) {
        code = body;
        continue;
      }
      let matches = group.tests.map((test) => {
        if (
          this.isNullish(test!, switchScope) ||
          this.isNullish(statement.discriminant, scope)
        ) {
          this.within(switchScope, test);
          this.reject(test!, 'strict-nullish-equality');
          return 'false';
        }
        let value = this.isEqualityLiteral(statement.discriminant, scope)
          ? this.nullish(test!, switchScope)
          : this.expression(test!, switchScope);
        if (
          this.isEqualityLiteral(test!, switchScope) ||
          this.isEqualityLiteral(statement.discriminant, scope)
        ) {
          return `${discriminant.code} == ${value.code}`;
        }
        if (!areComparable(discriminant, value)) {
          this.reject(test!, 'equality-without-literal');
          return 'false';
        }
        return call('js_eq', discriminant, value).code;
      });
      code = checked(
        `if ${matches.join(' or ')} then ${body} else ${code} end`,
      );
    }
    return checked(prefix + code);
  }

  // Marks the parts of `node` whose value becomes all or part of the field's
  // as it is, which is where the body may build a compound value. Anywhere
  // else the JavaScript would go on to read an instance, and the translation
  // an object with only the keys it was given. The right of `&&` isn't one:
  // the left may be `undefined`, which gives the field its empty value, or
  // `null`, which doesn't, and BXL holds both as `null`.
  //
  // `isWhole` is whether an `undefined` here would be the field's own value,
  // not an item of its list or the left of an operator that goes on to its
  // right.
  private markResult(
    node: t.Node,
    built: Built,
    scope: Scope,
    isWhole: boolean,
  ): void {
    node = unwrap(node);
    if (node.type === 'ConditionalExpression') {
      this.markResult(node.consequent, built, scope, isWhole);
      this.markResult(node.alternate, built, scope, isWhole);
    } else if (node.type === 'LogicalExpression' && node.operator !== '&&') {
      this.markResult(node.left, built, scope, false);
      this.markResult(node.right, built, scope, isWhole);
    } else if (built === 'list' && node.type === 'ArrayExpression') {
      for (let element of node.elements) {
        if (element) {
          this.markResult(element, 'value', scope, false);
        }
      }
    } else if (built === 'list' && isInlineMap(node)) {
      this.results.add(unwrap(node.arguments[0]));
      this.markEmpty(node, built, scope, isWhole);
    } else if (
      built === 'value' &&
      (node.type === 'NewExpression' || node.type === 'ObjectExpression')
    ) {
      this.results.add(node);
    } else {
      this.markEmpty(node, built, scope, isWhole);
    }
  }

  // Marks a whole result that is `undefined` where its translation is `null`:
  // `undefined` itself, a `find` that finds nothing, or `list?.map(…)` and the
  // other methods that give a list, when there is no list.
  private markEmpty(
    node: t.Node,
    built: Built,
    scope: Scope,
    isWhole: boolean,
  ): void {
    let method = calledMethod(node);
    if (
      isWhole &&
      (isUndefined(node, scope) ||
        method === 'find' ||
        (built === 'list' &&
          node.type === 'OptionalCallExpression' &&
          LIST_RESULTS.has(method)))
    ) {
      this.empties.add(node);
    }
  }

  // A compound value the body builds, as a jq object, or undefined when a
  // formula can't build it.
  private compound(
    node: t.NewExpression | t.ObjectExpression,
    scope: Scope,
  ): Out | undefined {
    if (!this.results.has(node)) {
      return undefined;
    }
    let fields: t.Node | undefined = node;
    if (node.type === 'NewExpression') {
      let callee = unwrap(node.callee);
      let root = callee.type === 'MemberExpression' ? callee.object : callee;
      if (
        root.type !== 'Identifier' ||
        !this.isModules(root.name, scope) ||
        !isEqual(this.module.refOf(callee), this.declared) ||
        node.arguments.length > 1
      ) {
        return undefined;
      }
      fields = node.arguments[0] && unwrap(node.arguments[0]);
    }
    if (!this.declared || (fields && fields.type !== 'ObjectExpression')) {
      return undefined;
    }
    let entries: { key: string; value: t.Node }[] = [];
    for (let property of fields?.properties ?? []) {
      let key =
        property.type === 'ObjectProperty' && !property.computed
          ? property.key.type === 'Identifier'
            ? property.key.name
            : property.key.type === 'StringLiteral'
              ? property.key.value
              : undefined
          : undefined;
      if (key === undefined || key === '__proto__') {
        return undefined;
      }
      entries.push({ key, value: (property as t.ObjectProperty).value });
    }
    this.as = this.declared;
    return object(
      // The search doc tells a field given `undefined` from one given `null`.
      entries.map(({ key, value }) => [key, this.converted(value, scope)]),
    );
  }

  private expression(node: t.Node, scope: Scope): Out {
    node = unwrap(node);
    if (this.empties.delete(node)) {
      let empty = this.empty!;
      let out = this.expression(node, scope);
      return isNonNull(out)
        ? out
        : out.code === 'null'
          ? empty
          : { ...empty, code: `(${out.code}) // ${empty.code}` };
    }
    switch (node.type) {
      case 'NumericLiteral':
        return literal(numberLiteral(node.value));
      case 'StringLiteral':
        return text(stringLiteral(node.value));
      case 'BooleanLiteral':
        return { code: String(node.value), kind: 'bool', cheap: true };
      case 'NullLiteral':
        return WRITTEN_NULL;
      case 'BigIntLiteral':
        return this.reject(node, 'unsupported-literal');
      case 'RegExpLiteral':
        return this.reject(node, 'regex-literal');
      case 'TemplateLiteral':
        return this.template(node, scope);
      case 'Identifier':
        return this.settled(this.identifier(node, scope));
      case 'ThisExpression':
        return this.reject(node, 'this-escape');
      case 'MemberExpression':
      case 'OptionalMemberExpression':
        return this.settled(this.member(node, scope));
      case 'CallExpression':
      case 'OptionalCallExpression':
        return this.call(node, scope);
      case 'NewExpression':
        return this.compound(node, scope) ?? this.newExpression(node, scope);
      case 'UnaryExpression':
        return this.unary(node, scope);
      case 'BinaryExpression':
        return this.binary(node, scope);
      case 'LogicalExpression':
        return this.logical(node, scope);
      case 'ConditionalExpression': {
        this.zeroAlike.add(unwrap(node.test));
        if (this.zeroAlike.has(node)) {
          this.zeroAlike.add(unwrap(node.consequent));
          this.zeroAlike.add(unwrap(node.alternate));
        }
        let test = condition(this.nullish(node.test, scope));
        if (this.nullishAlike.has(node)) {
          this.nullishAlike.add(unwrap(node.consequent));
          this.nullishAlike.add(unwrap(node.alternate));
        }
        let { test: tested, consequent: whenTrue, alternate: whenFalse } = node;
        let consequent = this.where(tested, true, scope, () =>
          this.expression(whenTrue, this.whereTruthy(tested, scope)),
        );
        let alternate = this.where(tested, false, scope, () =>
          this.expression(whenFalse, scope),
        );
        return {
          code: `if ${test} then ${consequent.code} else ${alternate.code} end`,
          kind: sharedKind(consequent, alternate),
          cheap: false,
          nonNull: isNonNull(consequent) && isNonNull(alternate),
          hidesUndefined:
            hidesUndefined(consequent) || hidesUndefined(alternate),
          primitive: isPrimitive(consequent) && isPrimitive(alternate),
          number: consequent.number && alternate.number,
          list: consequent.list && alternate.list,
          fresh: consequent.fresh && alternate.fresh,
          unassigned: consequent.unassigned || alternate.unassigned,
          ...either(consequent, alternate),
        };
      }
      case 'ArrayExpression': {
        if (node.elements.includes(null)) {
          this.within(scope, ...node.elements);
          return this.reject(node, 'array-literal');
        }
        let value = literalValue(node);
        return {
          ...this.arrayLiteral(
            node.elements as t.Node[],
            scope,
            this.truthyOnly.has(node),
          ),
          among: value === undefined ? undefined : [value],
        };
      }
      case 'ObjectExpression':
        return this.compound(node, scope) ?? this.rejectObject(node, scope);
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return this.reject(node, 'callback');
      case 'AssignmentExpression':
        this.within(scope, node.right);
        return this.reject(node, 'mutation');
      case 'UpdateExpression':
        return this.reject(node, 'mutation');
      case 'SequenceExpression':
        this.within(scope, ...node.expressions);
        return this.reject(node, 'unsupported-operator');
      default:
        return this.reject(node, 'unsupported-expression');
    }
  }

  private rejectObject(node: t.ObjectExpression, scope: Scope): Out {
    for (let property of node.properties) {
      if (property.type === 'ObjectProperty') {
        this.within(
          scope,
          property.computed ? property.key : undefined,
          property.value,
        );
      } else if (property.type === 'SpreadElement') {
        this.within(scope, property.argument);
      }
    }
    return this.reject(node, 'object-literal');
  }

  // `truthyOnly` is whether nothing reads an element that is `null` or
  // `undefined`.
  private arrayLiteral(
    elements: t.Node[],
    scope: Scope,
    truthyOnly = false,
  ): Out {
    let spread = (element: t.SpreadElement): Out => {
      let value = this.receiver(element.argument, scope);
      this.throwsOnNull(element, value);
      return {
        ...call('js_spread', value),
        hidesUndefined: hidesUndefined(value),
        items: elementsOf(value),
      };
    };
    let [first] = elements;
    if (elements.length === 1 && first.type === 'SpreadElement') {
      let out = spread(first);
      return { ...list(out.code, hidesUndefined(out)), items: out.items };
    }
    let items: Held[] = [];
    let hides = false;
    let codes = elements.map((element) => {
      if (element.type === 'SpreadElement') {
        let out = spread(element);
        hides ||= hidesUndefined(out);
        items.push(out.items ?? {});
        return `${out.code}[]`;
      }
      let out = truthyOnly
        ? this.nullish(element, scope)
        : this.assigned(element, scope);
      hides ||= hidesUndefined(out);
      items.push(heldOf(out));
      return out.code;
    });
    return {
      ...list(`[${codes.join(', ')}]`, hides),
      items: items.length > 0 ? items.reduce(either) : undefined,
      atLeast: elements.filter(({ type }) => type !== 'SpreadElement').length,
    };
  }

  private identifier(node: t.Identifier, scope: Scope): Out {
    let constant = this.constant(node, scope);
    if (constant !== undefined) {
      return this.constantOut(constant, node.name);
    }
    let bound = scope.get(node.name);
    if (bound === UNINITIALIZED) {
      return this.reject(node, 'free-variable');
    }
    if (bound === MODULE_BINDING) {
      return this.freeVariable(node);
    }
    let variable = this.variableNamed(node, scope);
    if (variable) {
      let value = this.state.get(variable)!;
      this.recordNeeds(node, value);
      if (value.fresh) {
        this.share(variable, node);
      }
      return { ...value, fresh: false };
    }
    if (bound) {
      this.recordNeeds(node, bound);
      return bound.fresh ? { ...bound, fresh: false } : bound;
    }
    switch (node.name) {
      case 'undefined':
        return UNDEFINED;
      case 'NaN':
        return literal('nan');
      case 'Infinity':
        return literal('infinite');
    }
    return JS_GLOBALS.has(node.name)
      ? this.reject(node, 'unsupported-builtin')
      : this.freeVariable(node);
  }

  private freeVariable(node: t.Identifier): Out {
    let changedAt = this.module.changesTo(node);
    this.reasons.push({
      code: 'free-variable',
      span: this.spanOf(node),
      ...(changedAt ? { changedAt } : {}),
    });
    return NULL;
  }

  private member(
    node: t.MemberExpression | t.OptionalMemberExpression,
    scope: Scope,
  ): Out {
    let object = unwrap(node.object);
    let key = this.key(node, scope);
    let constant = this.constant(node, scope);
    if (constant !== undefined) {
      return this.constantOut(constant, typeof key === 'string' ? key : 'item');
    }
    if (object.type === 'ThisExpression') {
      if (
        !this.thisIsCard ||
        typeof key !== 'string' ||
        BUILTIN_PROPERTIES.has(key)
      ) {
        return this.reject(node, 'this-escape');
      }
      return this.field(key);
    }
    if (key === 'displayName' && this.isCardClass(object)) {
      return this.typeName();
    }
    if (key === undefined) {
      return this.lookup(node, scope);
    }
    let table = this.constant(object, scope);
    if (
      (typeof key === 'string' &&
        key !== 'length' &&
        BUILTIN_PROPERTIES.has(key)) ||
      (table !== undefined && inherits(table, key))
    ) {
      this.within(scope, object);
      return this.reject(node.property, 'builtin-property');
    }
    if (table !== undefined) {
      if (table === null && !node.optional) {
        this.throwing?.add(node);
      }
      return { ...NULL, missing: true };
    }
    let base = this.receiver(object, scope);
    if (!node.optional) {
      this.throwsOnNull(node, base);
    }
    let value = this.property(
      base,
      key,
      node.property,
      node.optional,
      isOptional(node),
    );
    let skipped = this.skippedWhen(node, base);
    return {
      ...value,
      // Unlike a field, only `?.` gives `undefined` for a length.
      ...(key === 'length' && skipped ? { omitted: true as const } : {}),
      unset: anyWhen(skipped, value.unset),
    };
  }

  // The property of a value that `node` names. JavaScript gives `undefined` for
  // one of `null` only when the read is `optional`, or `skippable` by a `?.`
  // before it, and throws otherwise.
  private property(
    value: Out,
    key: string | number,
    node: t.Node,
    optional: boolean | null = false,
    skippable = false,
  ): Out {
    if (!value.among) {
      let item = typeof key === 'number' ? value.items : undefined;
      return {
        ...memberOf(value, key),
        ...item,
        // The list may end before the index.
        ...(typeof key === 'number'
          ? { omitted: true, unset: true, path: undefined }
          : {}),
        missing: (skippable && value.missing) || item?.missing || !!item?.among,
      };
    }
    if (value.among.some((held) => inherits(held, key))) {
      return this.reject(node, 'builtin-property');
    }
    // jq reads a named property only of an object or `null`.
    let out =
      key === 'length' ||
      value.among.every((held) => held === null || isPlainObject(held))
        ? memberOf(value, key)
        : {
            ...call('js_index', value, keyOut(key)),
            hidesUndefined: hidesUndefined(value),
          };
    return {
      ...out,
      among: propertiesOf(value.among, key),
      omitted: undefined,
      unset: undefined,
      path: undefined,
      missing:
        value.missing ||
        value.among.some((held) =>
          held === null ? optional : !Object.hasOwn(Object(held), key),
        ),
    };
  }

  // A property read by a computed key. Only a constant's are read: a key into
  // a card's value could name a method, or a field the resolver can't check.
  private lookup(
    node: t.MemberExpression | t.OptionalMemberExpression,
    scope: Scope,
  ): Out {
    let table = this.receiver(node.object, scope);
    if (!node.optional) {
      this.throwsOnNull(node, table);
    }
    let key = this.argument(node.property, scope);
    if (
      !table.among ||
      // JavaScript looks up "null" for `null` and "undefined" for
      // `undefined`, and BXL holds both as `null`.
      (!isNonNull(key.out) &&
        !key.rejected &&
        ['null', 'undefined'].some(
          (name) => propertiesOf(table.among!, name).length > 0,
        ))
    ) {
      return this.reject(node.property, 'computed-member');
    }
    let among = propertiesOf(table.among);
    if (isNonNull(table) || key.out.cheap) {
      return {
        ...call('js_index', table, key.out),
        hidesUndefined: hidesUndefined(table),
        among,
        missing: true,
      };
    }
    // `?.` doesn't evaluate a key it has no use for, which may fail.
    let value = this.variable('table');
    let read = call('js_index', value, key.out).code;
    return {
      code: `(${term(table)} as ${value.code} | if ${value.code} == null then null else ${read} end)`,
      kind: 'value',
      cheap: false,
      hidesUndefined: hidesUndefined(table),
      among,
      missing: true,
    };
  }

  // The key a member expression reads: one written out, or a constant.
  private key(
    node: t.MemberExpression | t.OptionalMemberExpression,
    scope: Scope,
  ): string | number | undefined {
    let key = propertyKey(node);
    if (key !== undefined || !node.computed) {
      return key;
    }
    let constant = this.constant(node.property, scope);
    return typeof constant === 'string' ||
      (Number.isInteger(constant) && (constant as number) >= 0)
      ? (constant as string | number)
      : undefined;
  }

  // The value of a module constant, or of a property it holds, that `node`
  // reads, or undefined for any other expression.
  private constant(node: t.Node, scope: Scope): ConstantValue | undefined {
    node = unwrap(node);
    if (node.type === 'Identifier') {
      return isModuleName(node.name, scope)
        ? this.module.findConstant(node)
        : undefined;
    }
    if (
      node.type !== 'MemberExpression' &&
      node.type !== 'OptionalMemberExpression'
    ) {
      return undefined;
    }
    if (
      node.object.type === 'Identifier' &&
      isModuleName(node.object.name, scope)
    ) {
      // One a namespace import holds.
      let member = this.module.findConstant(node);
      if (member !== undefined) {
        return member;
      }
    }
    let object = this.constant(node.object, scope);
    if (object === undefined || object === null) {
      return undefined;
    }
    let key = this.key(node, scope);
    return key === undefined ? undefined : propertiesOf([object], key)[0];
  }

  // A constant's value. A list or object is a variable bound at the start of
  // the code, named for what it is read as.
  private constantOut(value: ConstantValue, name: string): Out {
    if (isScalar(value)) {
      return { ...primitive(value), among: [value] };
    }
    if (this.discarding) {
      return { ...NULL, nonNull: true, among: [value] };
    }
    let out = this.constants.get(value);
    if (!out) {
      out = {
        ...this.variable(name),
        nonNull: true,
        list: Array.isArray(value),
        among: [value],
      };
      this.constants.set(value, out);
      this.constantBindings.push(`${jqLiteral(value)} as ${out.code}`);
    }
    return out;
  }

  private literalOrConstant(
    node: t.Node,
    scope: Scope,
  ): ConstantValue | undefined {
    return literalValue(node) ?? this.constant(node, scope);
  }

  private isEqualityLiteral(node: t.Node, scope: Scope): boolean {
    return (
      isEqualityLiteral(node, scope) || isScalar(this.constant(node, scope))
    );
  }

  private isNullish(node: t.Node, scope: Scope): boolean {
    return isNullish(node, scope) || this.constant(node, scope) === null;
  }

  // The value and the type that `left === right` compares, when one side is
  // `typeof value` and the other names a type that neither `undefined` nor
  // `null` has.
  private typeTest(
    left: t.Node,
    right: t.Node,
    scope: Scope,
  ): { value: t.Expression; type: string } | undefined {
    for (let [side, other] of [
      [unwrap(left), right],
      [unwrap(right), left],
    ]) {
      if (side.type === 'UnaryExpression' && side.operator === 'typeof') {
        let type = this.literalOrConstant(other, scope);
        return typeof type === 'string' && TESTED_TYPES.has(type)
          ? { value: side.argument, type }
          : undefined;
      }
    }
    return undefined;
  }

  // The operand of a type test, which answers the same for `undefined` as for
  // `null`, and for `NaN` as for 0.
  private typeTested(node: t.Node, scope: Scope): Out {
    this.zeroAlike.add(unwrap(node));
    return this.nullish(node, scope);
  }

  // Records that JavaScript throws at `node` when `base` is `null`.
  private throwsOnNull(node: t.Node, base: Out): void {
    if (!isNonNull(base)) {
      this.throwing?.add(node);
    }
  }

  // Records that JavaScript throws at `node` for a bigint, which any field may
  // hold: `Math`, `isNaN`, `isFinite`, `new Date` and `Date.UTC` refuse one, so
  // does a method's position or length, and an operator refuses one beside a
  // number.
  // BXL throws there too, but only where the formula evaluates it.
  private throwsOnBigInt(node: t.Node): void {
    this.throwing?.add(node);
  }

  private newExpression(node: t.NewExpression, scope: Scope): Out {
    let { callee, arguments: args } = node;
    if (
      callee.type === 'Identifier' &&
      callee.name === 'Date' &&
      !scope.has('Date')
    ) {
      if (args.length === 0) {
        return this.reject(node, 'reads-clock');
      }
      if (args.length === 1 && args[0].type !== 'SpreadElement') {
        this.throwsOnBigInt(node);
        let given = this.converted(args[0], scope, 'date');
        this.differs('date', given);
        return {
          ...call('js_date', given),
          kind: 'date',
        };
      }
      if (args.every((arg) => arg.type !== 'SpreadElement')) {
        // A year, a month and so on, in the host's time zone.
        this.within(scope, ...args);
        return this.reject(node, 'reads-zone-or-locale');
      }
    }
    this.within(scope, ...args);
    return this.reject(node, 'new-expression');
  }

  // What `Math.max` or `Math.min` becomes, and what it gives for no arguments,
  // when `callee` is one of them.
  private extremeOf(callee: t.Node, scope: Scope): Extreme | undefined {
    if (
      callee.type !== 'MemberExpression' &&
      callee.type !== 'OptionalMemberExpression'
    ) {
      return undefined;
    }
    let object = unwrap(callee.object);
    return object.type === 'Identifier' &&
      object.name === 'Math' &&
      !scope.has('Math')
      ? EXTREMES.get(propertyKey(callee))
      : undefined;
  }

  // `Math.max(...list, a)`, which goes through the items of `[...list, a]`.
  private extremeItem(
    node: t.CallExpression | t.OptionalCallExpression,
    { builtin, identity }: Extreme,
    scope: Scope,
  ): Out {
    this.throwsOnBigInt(node);
    let value = this.arrayLiteral(node.arguments, scope);
    let held = itemsOf(value);
    if (held?.missing) {
      return this.reject(node, 'computed-member');
    }
    let item = {
      ...this.parameter(undefined, 'item', hidesUndefined(value)),
      ...held,
    };
    this.differs('number', item);
    let current: Out = { ...identity, code: '.' };
    let next = call(builtin, current, item);
    return {
      ...next,
      code: `reduce ${term(value)}[] as ${item.code} (${identity.code}; ${next.code})`,
    };
  }

  // A function in `GLOBAL_FUNCTIONS`, or undefined when `name` isn't one or
  // is given nothing.
  private globalFunction(
    node: t.Node,
    name: string,
    args: t.Expression[],
    scope: Scope,
  ): Out | undefined {
    let fn = GLOBAL_FUNCTIONS.get(name);
    if (!fn || args.length === 0) {
      return undefined;
    }
    let { out, rejected } = this.argument(args[0], scope);
    if (fn.numeric && out.scalar) {
      out = this.found(args[0], out, true);
    }
    if (fn.rejects?.(out) && !rejected) {
      this.reject(args[0], 'nullable-argument');
    } else if (fn.numeric && out.missing) {
      this.reject(args[0], 'computed-member');
    } else if (fn.numeric && out.unassigned && !rejected) {
      this.reject(args[0], 'unassigned-variable');
    }
    if (fn.numeric) {
      this.throwsOnBigInt(node);
      this.differs('number', out);
    }
    this.within(scope, ...args.slice(1));
    return { ...call(fn.builtin, out), kind: fn.kind };
  }

  private call(
    node: t.CallExpression | t.OptionalCallExpression,
    scope: Scope,
  ): Out {
    let callee = unwrap(node.callee);
    // Rejects the call, still visiting its arguments and, for a method, the
    // value it is called on.
    let rejectCall = (code: TranslatorReasonCode, receiver?: t.Node) => {
      this.within(scope, receiver, ...node.arguments);
      return this.reject(node, code);
    };
    let extreme = this.extremeOf(callee, scope);
    if (extreme && node.arguments.some((arg) => arg.type === 'SpreadElement')) {
      return this.extremeItem(node, extreme, scope);
    }
    if (
      node.arguments.some(
        (arg) =>
          arg.type === 'SpreadElement' || arg.type === 'ArgumentPlaceholder',
      )
    ) {
      return rejectCall('unsupported-expression');
    }
    let args = node.arguments as t.Expression[];
    // The first `count` arguments, which are converted to `kind`. JavaScript
    // evaluates any further ones and ignores their values, so they are
    // translated only for the reasons they hold.
    let leading = (count: number, kind: DifferenceKind) => {
      let outs = args.slice(0, count).map((arg) => {
        let out = this.converted(arg, scope, kind);
        this.differs(kind, out);
        return out;
      });
      this.within(scope, ...args.slice(count));
      return outs;
    };
    // The one argument, converted to a number that is `NaN` or 0 when it is.
    let number = () => {
      if (!this.zeroAlike.has(node)) {
        return leading(1, 'number');
      }
      this.zeroAlike.add(unwrap(args[0]));
      let out = this.converted(args[0], scope, 'number');
      this.within(scope, ...args.slice(1));
      return [out];
    };

    let helper = this.helper(callee, scope);
    if (helper) {
      let count = parameters(helper.node).length;
      let outs = args
        .slice(0, count)
        .map((arg) =>
          isUndefined(arg, scope) ? undefined : this.argument(arg, scope),
        );
      this.within(scope, ...args.slice(count));
      return this.helperCall(helper, node, outs);
    }

    if (callee.type === 'Identifier' && !scope.has(callee.name)) {
      switch (callee.name) {
        case 'Number':
          return args.length === 0
            ? literal('0')
            : call('js_number', ...number());
        case 'String':
          return args.length === 0
            ? text('""')
            : { ...call('js_string', ...leading(1, 'text')), kind: 'string' };
        case 'Boolean': {
          if (args.length === 0) {
            return { code: 'false', kind: 'bool', cheap: true };
          }
          this.zeroAlike.add(unwrap(args[0]));
          let value = this.expression(args[0], scope);
          this.within(scope, ...args.slice(1));
          return { ...call('js_truthy', value), kind: 'bool' };
        }
      }
      return (
        this.globalFunction(node, callee.name, args, scope) ??
        rejectCall(
          JS_GLOBALS.has(callee.name) ? 'unsupported-builtin' : 'helper-call',
        )
      );
    }

    if (
      (callee.type === 'MemberExpression' ||
        callee.type === 'OptionalMemberExpression') &&
      typeof propertyKey(callee) === 'string'
    ) {
      let object = unwrap(callee.object);
      let method = propertyKey(callee) as string;
      if (object.type === 'ThisExpression') {
        return rejectCall('helper-call');
      }
      let isConstant = this.constant(object, scope) !== undefined;
      if (
        object.type === 'Identifier' &&
        !scope.has(object.name) &&
        !isConstant
      ) {
        if (object.name === 'Math') {
          if (method === 'random') {
            return rejectCall('reads-random');
          }
          let math = MATH_FUNCTIONS[method];
          if (args.length > 0) {
            this.throwsOnBigInt(node);
          }
          if (math && args.length >= math.arity) {
            return call(
              math.builtin,
              ...(math.arity === 1 ? number() : leading(math.arity, 'number')),
            );
          }
          if (extreme) {
            // `Math.max(a, b, c)` is `max(max(a, b), c)`, and with one
            // argument it is that argument against `-Infinity`.
            let { builtin, identity } = extreme;
            let outs = leading(args.length, 'number');
            if (outs.length < 2) {
              return outs.length === 0
                ? identity
                : call(builtin, outs[0], identity);
            }
            return outs.reduce((left, right) => call(builtin, left, right));
          }
          return rejectCall('unsupported-builtin');
        }
        if (
          object.name === 'Array' &&
          method === 'isArray' &&
          args.length > 0
        ) {
          // `undefined` and `null` are alike in not being one.
          this.nullishAlike.add(unwrap(args[0]));
          let value = this.receiver(args[0], scope);
          this.within(scope, ...args.slice(1));
          return {
            code: `((${value.code} | type) == "array")`,
            kind: 'bool',
            cheap: false,
          };
        }
        if (object.name === 'Date' && method === 'now') {
          return rejectCall('reads-clock');
        }
        if (object.name === 'Date' && method === 'UTC' && args.length > 0) {
          let parts = leading(7, 'date');
          this.throwsOnBigInt(node);
          return {
            ...call(
              'js_date_utc',
              list(`[${parts.map((part) => part.code).join(', ')}]`),
            ),
            hidesUndefined: parts.some(convertsUndefined),
          };
        }
        return (
          this.globalFunction(node, `${object.name}.${method}`, args, scope) ??
          rejectCall(
            JS_GLOBALS.has(object.name) ? 'unsupported-builtin' : 'helper-call',
          )
        );
      }
      if (
        object.type === 'Identifier' &&
        scope.get(object.name) === MODULE_BINDING &&
        !isConstant
      ) {
        return rejectCall('helper-call');
      }
      // `list.map?.(…)` asks whether the value has the method, which the
      // translation can't.
      if (
        LIST_METHODS.has(method) &&
        !node.optional &&
        (CALLBACK_OPTIONAL.has(method) || args.length > 0)
      ) {
        return this.listMethod(method, node, callee, args, scope);
      }
      let valueMethod = VALUE_METHODS.get(method);
      if (valueMethod && !node.optional && args.length >= valueMethod.min) {
        let searches = method === 'includes' || method === 'indexOf';
        if (searches && this.isNullish(args[0], scope)) {
          // A list tells `null` from `undefined`, as `===` does.
          return rejectCall('strict-nullish-equality', object);
        }
        let list = this.constant(object, scope);
        if (searches && Array.isArray(list) && !list.every(isScalar)) {
          // JavaScript looks for an object by identity.
          return rejectCall('method-call', object);
        }
        return this.valueMethod(valueMethod, node, callee, args, scope);
      }
      if (HOST_ZONE_METHODS.has(method) && !node.optional) {
        // The one locale whose number format is pinned, and no options.
        return method === 'toLocaleString' &&
          args.length === 1 &&
          this.literalOrConstant(args[0], scope) === 'en-US'
          ? this.valueMethod(EN_US_NUMBER, node, callee, [], scope)
          : rejectCall('reads-zone-or-locale', object);
      }
      return rejectCall('method-call', object);
    }
    if (callee.type === 'Identifier') {
      let bound = scope.get(callee.name);
      if (bound === UNINITIALIZED || bound === MODULE_BINDING) {
        // A function the body or the module declares.
        return rejectCall('helper-call');
      }
    }
    return rejectCall('method-call', callee);
  }

  // The helper `callee` names, unless a name in the function hides it.
  private helper(callee: t.Node, scope: Scope): HelperFunction | undefined {
    let root = callee.type === 'MemberExpression' ? callee.object : callee;
    return root.type === 'Identifier' && this.isModules(root.name, scope)
      ? this.module.findHelper(callee)
      : undefined;
  }

  // Whether no binding in the function hides the module's own of that name.
  private isModules(name: string, scope: Scope): boolean {
    let bound = scope.get(name);
    return !bound || bound === MODULE_BINDING;
  }

  // An argument and what a `nullable-argument` reason would point at, which
  // an argument already rejected doesn't need.
  private argument(node: t.Node, scope: Scope): Argument {
    let reasonCount = this.reasons.length;
    let out = this.expression(node, scope);
    return { out, node, rejected: this.reasons.length > reasonCount };
  }

  // A call to a helper, with undefined for an argument that isn't passed.
  private helperCall(
    helper: HelperFunction,
    node: t.Node,
    args: (Argument | undefined)[],
  ): Out {
    let params = parameters(helper.node);
    let given = new Map<ArgumentPart, Omitted>();
    let unset = new Map<ArgumentPart, Unset>();
    params.forEach((_param, index) => {
      let arg = args[index]?.out;
      let whole = arg ? !isNonNull(arg) && arg.omitted : true;
      let item = arg && itemsOf(arg);
      let inner = item && omittedWithin(item);
      if (whole) {
        given.set(`${index}`, whole);
      }
      if (!arg || !isNonNull(arg)) {
        let when = arg ? unsetWhenTested(arg) : true;
        if (when) {
          unset.set(`${index}`, when);
        }
      }
      if (item?.omitted) {
        given.set(`${index}[]`, item.omitted);
      }
      if (inner) {
        given.set(`${index}[][]`, inner);
      }
    });
    // A helper's own reads can throw, and its result can be used in any way.
    this.throwing?.add(node);
    this.calls.push({
      helper,
      span: this.spanOf(node),
      discarded: this.discarding,
      omitted: params.flatMap((param, index) =>
        (!args[index] || args[index].out.unassigned) &&
        (param.type !== 'AssignmentPattern' ||
          isUndefined(param.right, this.moduleScope))
          ? [index]
          : [],
      ),
      nullishAlike: this.nullishAlike.has(node),
      given,
    });
    let values = params.map((param, index) => {
      let arg = args[index];
      // A default that isn't a literal is a reason of the helper's own, and
      // one of `null` is what BXL reads for no argument.
      let value =
        param.type === 'AssignmentPattern'
          ? unwrap(param.right).type === 'NullLiteral'
            ? null
            : (literalValue(param.right) ??
              this.defaultConstant(helper, param.right))
          : undefined;
      let fallback =
        isScalar(value) && value !== null ? primitive(value) : undefined;
      if (!arg) {
        return fallback ?? (value === null ? WRITTEN_NULL : NULL);
      }
      if (fallback && !isNonNull(arg.out) && !arg.rejected) {
        // JavaScript uses the default for `undefined` and not for `null`,
        // and BXL holds both as `null`.
        this.reject(arg.node, 'nullable-argument');
      } else if (holdsMissing(arg.out)) {
        // The helper may convert it, or an item of it.
        this.reject(arg.node, 'computed-member');
      }
      return value === null && !isNonNull(arg.out)
        ? {
            ...arg.out,
            code: NULL_DEFAULT_START + arg.out.code + NULL_DEFAULT_END,
          }
        : arg.out;
    });
    return {
      ...(values.length > 0
        ? call(helper.name, ...values)
        : ({ code: helper.name, kind: 'value', cheap: false } as const)),
      hidesUndefined: true,
      ...heldByCaller(this.module.returnedBy(helper), given, unset),
    };
  }

  // A template literal is a jq string with an interpolation for each value.
  private template(node: t.TemplateLiteral, scope: Scope): Out {
    let hides = false;
    let parts = node.quasis.map((quasi, index) => {
      let chunk = stringLiteral(quasi.value.cooked ?? '').slice(1, -1);
      if (index === node.expressions.length) {
        return chunk;
      }
      let constant = this.constant(node.expressions[index], scope);
      if (typeof constant === 'string') {
        return chunk + stringLiteral(constant).slice(1, -1);
      }
      let value = this.converted(node.expressions[index], scope);
      this.differs('text', value);
      hides ||= hidesUndefined(value);
      let code =
        value.kind === 'string' ? value.code : `js_string(${value.code})`;
      return `${chunk}\\(${code})`;
    });
    return {
      ...text(`"${parts.join('')}"`),
      cheap: parts.length === 1,
      hidesUndefined: hides,
    };
  }

  // A method in `VALUE_METHODS`. Each builtin gives `null` for `null`, so an
  // optional chain needs no test of its own.
  private valueMethod(
    {
      builtin,
      max,
      min,
      defaulted = [],
      none,
      numeric = [],
      throws,
      gives,
    }: ValueMethod,
    node: t.Node,
    callee: t.MemberExpression | t.OptionalMemberExpression,
    args: t.Expression[],
    scope: Scope,
  ): Out {
    let receiver = this.receiver(callee.object, scope);
    if (builtin === 'js_to_locale_string' && receiver.kind === 'date') {
      return this.reject(node, 'reads-zone-or-locale');
    }
    if (!callee.optional) {
      this.throwsOnNull(callee, receiver);
    }
    if (throws?.(args.map((arg) => this.literalOrConstant(arg, scope)))) {
      this.throwing?.add(node);
    }
    let given = args.slice(0, max);
    while (
      given.length > min &&
      defaulted.includes(given.length - 1) &&
      isUndefined(given[given.length - 1], scope)
    ) {
      given.pop();
    }
    let outs = given.map((arg, index) => {
      let { out, rejected } = this.argument(arg, scope);
      if (defaulted.includes(index) && !isNonNull(out) && !rejected) {
        // JavaScript uses the default for `undefined` and not for `null`,
        // and BXL holds both as `null`.
        this.reject(arg, 'nullable-argument');
      } else if (out.missing) {
        this.reject(arg, 'computed-member');
      } else if (out.unassigned && !numeric.includes(index) && !rejected) {
        // It is searched for or printed, not converted to a number, which
        // gives 0 for both.
        this.reject(arg, 'unassigned-variable');
      }
      if (
        numeric.includes(index) &&
        out.kind === 'value' &&
        !this.isEqualityLiteral(arg, scope)
      ) {
        this.throwsOnBigInt(node);
      }
      if (builtin === 'js_replace' && index === 1) {
        this.differs('text', out);
      }
      return out;
    });
    this.within(scope, ...args.slice(max));
    if (outs.length === 0 && none) {
      outs.push(literal(none));
    }
    // Outside an optional chain, JavaScript throws where the receiver is
    // `null`, so a date's number is never `null` or `undefined`.
    let nonNull =
      isNonNull(receiver) ||
      (gives === 'number' && node.type === 'CallExpression');
    let kind = gives === 'same' ? receiver.kind : gives;
    return {
      ...call(builtin, receiver, ...outs),
      kind: nonNull && (kind === 'string' || kind === 'bool') ? kind : 'value',
      nonNull,
      list: gives === 'list' || (gives === 'same' && receiver.list),
      hidesUndefined: hidesUndefined(receiver) || outs.some(convertsUndefined),
      fresh: gives === 'list' || gives === 'same',
      missing: receiver.missing,
      omitted: isOptional(node) && !this.isPresent(receiver) ? true : undefined,
      unset: this.skippedWhen(node, receiver),
      items:
        gives === 'same'
          ? itemsOf(receiver)
          : builtin === 'js_flat'
            ? this.flatItems(node, receiver, given[0], scope)
            : builtin === 'js_split'
              ? { scalar: 'any' }
              : undefined,
    };
  }

  // What is known of the items `flat` gives.
  private flatItems(
    node: t.Node,
    list: Out,
    depth: t.Expression | undefined,
    scope: Scope,
  ): Held | undefined {
    let known = itemsOf(list);
    if (!known) {
      return undefined;
    }
    let levels = depth ? this.literalOrConstant(depth, scope) : 1;
    if (depth && isInfinity(depth, scope)) {
      levels = Infinity;
    }
    if (typeof levels !== 'number' && (known.among || known.missing)) {
      this.reject(node, 'method-call');
    }
    return typeof levels === 'number' ? flattened(list, levels) : undefined;
  }

  // A method in `LIST_METHODS`. An object with a method of that name of its
  // own can't be told from a list here, but no card value holds one: a method
  // of the card itself is a `helper-call`.
  private listMethod(
    method: string,
    node: t.Node,
    callee: t.MemberExpression | t.OptionalMemberExpression,
    args: t.Expression[],
    scope: Scope,
  ): Out {
    let reasonCount = this.reasons.length;
    let list = unwrap(callee.object);
    if (
      method === 'filter' &&
      list.type === 'ArrayExpression' &&
      this.isBuiltinBoolean(args[0], scope)
    ) {
      this.truthyOnly.add(list);
    }
    // A method that changes the list itself needs one nothing else holds, and
    // a callback that takes the list may give it to something else.
    let receiver =
      IN_PLACE.has(method) || this.takesList(method, args[0], scope)
        ? this.expression(callee.object, scope)
        : this.receiver(callee.object, scope);
    if (!callee.optional) {
      this.throwsOnNull(callee, receiver);
    }
    if (
      IN_PLACE.has(method) &&
      !receiver.fresh &&
      this.reasons.length === reasonCount
    ) {
      // A list with a name, or one the card holds, can be read again. A card's
      // own list is also saved in its index row, in the order it is left in.
      this.reject(node, 'mutation');
    } else if (method === 'sort' && itemsOf(receiver)?.missing) {
      // JavaScript puts an `undefined` element last without comparing it.
      this.reject(node, 'computed-member');
    }
    let chain = receiver.chain;
    // A `reduce` can give `null` itself, so what follows it tests again.
    if (!chain || !isNonNull(chain.value)) {
      if (isNonNull(receiver)) {
        chain = { prefix: '', value: receiver };
      } else if (receiver.cheap) {
        chain = { prefix: '', test: receiver.code, value: receiver };
      } else {
        let variable = {
          ...this.variable('list'),
          ...heldOf(receiver),
          hidesUndefined: receiver.hidesUndefined,
        };
        chain = {
          prefix: `${term(receiver)} as ${variable.code} | `,
          test: variable.code,
          value: variable,
        };
      }
    }
    let value =
      method === 'join'
        ? this.join(chain.value, args, scope)
        : method === 'reduce'
          ? this.reduce(chain.value, args, scope)
          : method === 'sort'
            ? this.sort(chain.value, args, scope)
            : method === 'reverse'
              ? this.reverse(chain.value, args, scope)
              : this.eachElement(method, chain.value, args, scope);
    if (!chain.test) {
      return value;
    }
    let code = `if ${chain.test} == null then null else ${value.code} end`;
    return {
      code: chain.prefix ? `(${chain.prefix}${code})` : code,
      kind: 'value',
      cheap: false,
      hidesUndefined: hidesUndefined(value),
      primitive: isPrimitive(value),
      list: value.list,
      fresh: value.fresh,
      among: value.among,
      missing: receiver.missing || value.missing,
      omitted:
        isOptional(node) && !this.isPresent(receiver) ? true : value.omitted,
      unset: anyWhen(this.skippedWhen(node, receiver), value.unset),
      items: value.items,
      chain: { ...chain, value },
    };
  }

  private takesList(
    method: string,
    argument: t.Node | undefined,
    scope: Scope,
  ): boolean {
    if (method === 'join' || method === 'reverse' || !argument) {
      return false;
    }
    let fn = unwrap(argument);
    let callback = this.helper(fn, scope)?.node ?? fn;
    return (
      'params' in callback &&
      parameters(callback).length > (method === 'reduce' ? 3 : 2)
    );
  }

  private join(value: Out, args: t.Expression[], scope: Scope): Out {
    let [separator, ...rest] = args;
    let reasonCount = this.reasons.length;
    let out =
      separator && !isUndefined(separator, scope)
        ? this.expression(separator, scope)
        : text('","');
    if (separator && !isNonNull(out) && this.reasons.length === reasonCount) {
      // JavaScript joins with a comma for `undefined` and with "null" for
      // `null`, and BXL holds both as `null`.
      this.reject(separator, 'nullable-separator');
    }
    this.within(scope, ...rest);
    return { ...call('js_join', value, out), kind: 'string' };
  }

  private reverse(value: Out, args: t.Expression[], scope: Scope): Out {
    this.within(scope, ...args);
    return {
      ...list(`(${value.code} | reverse)`, hidesUndefined(value)),
      items: itemsOf(value),
    };
  }

  // Whether `node` is JavaScript's own `Boolean`, passed by name.
  private isBuiltinBoolean(node: t.Node, scope: Scope): boolean {
    let fn = unwrap(node);
    return (
      fn.type === 'Identifier' &&
      fn.name === 'Boolean' &&
      !scope.has(fn.name) &&
      !this.helper(fn, scope)
    );
  }

  // The methods that call a function of one element: `map`, `filter`,
  // `flatMap`, `find`, `some` and `every`. The last three stop at the element
  // that decides them, as JavaScript does.
  private eachElement(
    method: string,
    value: Out,
    args: t.Expression[],
    scope: Scope,
  ): Out {
    let [argument, ...rest] = args;
    let fn = unwrap(argument);
    let source: string;
    let item: Out;
    let result: Out;
    let held = itemsOf(value);
    let helper = this.helper(fn, scope);
    let builtin =
      !helper && fn.type === 'Identifier' && !scope.has(fn.name)
        ? CALLBACK_BUILTINS.get(fn.name)
        : undefined;
    if (builtin) {
      item = this.parameter(undefined, 'item', hidesUndefined(value));
      source = `${term(value)}[] as ${item.code}`;
      if (held?.missing && builtin !== 'js_truthy') {
        this.reject(fn, 'computed-member');
      }
      if (
        (method === 'map' || method === 'flatMap') &&
        (builtin === 'js_number' || builtin === 'js_string')
      ) {
        // The other methods only ask whether what it gives is truthy, and
        // `parseFloat` gives `NaN` for `null` too.
        this.differs(builtin === 'js_number' ? 'number' : 'text', {
          ...item,
          ...held,
        });
      }
      result = call(builtin, item);
      if (builtin === 'js_truthy') {
        result.kind = 'bool';
      }
    } else if (isInlineFunction(fn) || helper) {
      let [itemParam, indexParam, listParam] = parameters(helper?.node ?? fn);
      let bindings: string[] = [];
      if (listParam) {
        value = this.bindList(value, bindings);
      }
      item = {
        ...this.parameter(itemParam, 'item', hidesUndefined(value)),
        ...held,
      };
      let index = this.parameter(indexParam, 'index');
      index.nonNull = index.primitive = index.number = true;
      source = indexParam
        ? `(${value.code} | to_entries[]) as {key: ${index.code}, value: ${item.code}}`
        : `${term(value)}[] as ${item.code}`;
      source = bound(bindings, source);
      if (method !== 'map' && method !== 'flatMap') {
        // The others only ask whether what it gives is truthy.
        this.nullishAlike.add(fn);
      }
      result = this.applyCallback(fn, helper, [item, index, value], scope);
    } else {
      this.rejectCallback(fn, scope);
      this.within(scope, ...rest);
      return NULL;
    }
    this.within(scope, ...rest);
    let matching = () =>
      `${source} | if ${condition(result)} then ${item.code} else empty end`;
    let matched =
      builtin || result.code === item.code
        ? { ...held, missing: false, omitted: undefined }
        : held;
    let decide = (name: string): Out => ({
      code: `${name}(${source} | ${condition(result)}; .)`,
      kind: 'bool',
      cheap: false,
    });
    switch (method) {
      case 'map':
        return {
          ...list(`[${source} | ${result.code}]`, hidesUndefined(result)),
          items: heldOf(result),
        };
      case 'flatMap':
        return {
          ...list(
            call('js_flat', list(`[${source} | ${result.code}]`), literal('1'))
              .code,
            hidesUndefined(result),
          ),
          items: flattened({ items: heldOf(result) }, 1),
        };
      case 'find':
        return {
          code: `first((${matching()}), null)`,
          kind: 'value',
          cheap: false,
          hidesUndefined: hidesUndefined(item),
          ...matched,
          // A constant's list may hold no match.
          missing: matched?.missing || !!matched?.among,
          omitted: true,
          unset: true,
          path: undefined,
        };
      case 'some':
        return decide('any');
      case 'every':
        return decide('all');
      default:
        return {
          ...list(`[${matching()}]`, hidesUndefined(item)),
          items: matched,
        };
    }
  }

  // Without a comparator, elements compare as text. A comparator becomes the
  // keys it compares, worked out once for each element, and the order it puts
  // them in, so it has to compare the same thing of both its elements.
  private sort(value: Out, args: t.Expression[], scope: Scope): Out {
    let items = itemsOf(value);
    let sorted = (code: string): Out => ({
      ...list(code, hidesUndefined(value)),
      items,
    });
    let [argument, ...rest] = args;
    let fn = argument && unwrap(argument);
    if (!fn || isUndefined(fn, scope)) {
      this.within(scope, ...rest);
      if (items) {
        // JavaScript puts `undefined` last, and BXL sorts it as "null".
        this.differs('sort', { ...NULL, ...items });
      }
      return sorted(call('js_sort', value).code);
    }
    let helper = this.helper(fn, scope);
    if (!isInlineFunction(fn) && !helper) {
      this.rejectCallback(fn, scope);
      this.within(scope, ...rest);
      return NULL;
    }
    let bindings: string[] = [];
    if (!value.cheap) {
      value = this.bindList(value, bindings);
    }
    let params = parameters(helper?.node ?? fn);
    let [first] = params;
    let item = {
      ...this.parameter(first, 'item', hidesUndefined(value)),
      ...items,
    };
    let comparator = helper
      ? this.helperComparator(helper, fn, item)
      : this.comparator(fn as InlineFunction, item, scope);
    this.within(scope, ...rest);
    if (!comparator) {
      return NULL;
    }
    let { keys, order } = comparator;
    let ordered = `js_sort(${value.code}; [${term(value)}[] as ${item.code} | [${keys.join(', ')}]]; ${stringLiteral(order)})`;
    if (params.some(({ type }) => type === 'ArrayPattern')) {
      // JavaScript never calls the comparator for fewer than two items, so one
      // that isn't a list is no error.
      ordered = `if (${value.code} | length) < 2 then ${value.code} else ${ordered} end`;
    }
    let code = bound(bindings, ordered);
    return sorted(bindings.length > 0 ? `(${code})` : code);
  }

  // The keys a comparator compares, read from `item`, and their order, or
  // undefined once it is rejected.
  private comparator(
    fn: HelperNode,
    item: Out,
    scope: Scope,
  ): { keys: string[]; order: string } | undefined {
    let reasonCount = this.reasons.length;
    // Rejects the comparator, with the reasons its body holds.
    let reject = () => {
      this.reasons.length = reasonCount;
      let elements = params.map((param) => ({
        ...this.parameter(param, 'item'),
        ...heldOf(item),
      }));
      this.discard(() => this.callback(fn, elements, scope));
      this.reject(fn, 'comparator');
      return undefined;
    };
    let comparisons = keyComparisons(fn);
    let params = parameters(fn);
    if (!comparisons || params.length !== 2 || fn.async || fn.generator) {
      return reject();
    }
    let names = params.map((param) => new Set(this.patternNames(param)));
    let inner = new Map(scope);
    if (fn.type === 'FunctionExpression' && fn.id) {
      inner.set(fn.id.name, UNINITIALIZED);
    }
    for (let param of params) {
      if (param.type === 'Identifier') {
        inner.set(param.name, item);
      } else if (
        param.type === 'ObjectPattern' ||
        param.type === 'ArrayPattern'
      ) {
        this.destructure(param, item, inner, false, false);
      } else {
        return reject();
      }
    }
    let { thisIsCard } = this;
    this.thisIsCard = thisIsCard && fn.type === 'ArrowFunctionExpression';
    let keys: string[] = [];
    let orders: string[] = [];
    let plain = true;
    try {
      for (let { left, right, by } of comparisons) {
        // Which of the two elements a side reads.
        let [leftReads, rightReads] = [left, right].map((side) =>
          names.map((of) => mentions(side, of)),
        );
        let ascending = leftReads[0] && rightReads[1];
        if (
          leftReads[0] === leftReads[1] ||
          rightReads[0] === rightReads[1] ||
          leftReads[0] === rightReads[0]
        ) {
          plain = false;
        }
        // Both sides name their variables alike when they are the same key.
        let { usedNames } = this;
        this.usedNames = new Set(usedNames);
        let out = this.converted(left, inner);
        if (by !== 'locale') {
          this.differs('sort', out);
        }
        let key = out.code;
        if (by === 'difference') {
          this.throwsOnBigInt(fn);
        } else if (by === 'locale') {
          this.throwsOnNull(fn, out);
        }
        let afterLeft = this.usedNames;
        this.usedNames = new Set(usedNames);
        plain = this.converted(right, inner).code === key && plain;
        this.usedNames = new Set([...afterLeft, ...this.usedNames]);
        keys.push(key);
        orders.push(
          ascending ? KEY_ORDERS[by]('a', 'b') : KEY_ORDERS[by]('b', 'a'),
        );
      }
    } finally {
      this.thisIsCard = thisIsCard;
    }
    if (this.reasons.length > reasonCount) {
      return undefined;
    }
    return plain ? { keys, order: orders.join(' || ') } : reject();
  }

  // The keys of a comparator that is a helper, read where the helper is
  // declared. The formula holds the keys, so it doesn't call the helper.
  private helperComparator(
    helper: HelperFunction,
    fn: t.Node,
    item: Out,
  ): { keys: string[]; order: string } | undefined {
    let { module, moduleScope, thisIsCard, reasons, calls, differences } = this;
    this.module = module.enclosing(helper);
    this.moduleScope = this.scopeOf(this.module);
    this.thisIsCard = false;
    this.reasons = [];
    this.calls = [];
    this.differences = [];
    let comparator: { keys: string[]; order: string } | undefined;
    let keyCalls: HelperCall[];
    let keyDifferences: FoundDifference[];
    try {
      comparator = this.comparator(helper.node, item, this.moduleScope);
    } finally {
      keyCalls = this.calls;
      keyDifferences = this.differences;
      Object.assign(this, { module, moduleScope, thisIsCard, reasons, calls });
      this.differences = differences;
    }
    let span = this.spanOf(fn);
    if (!comparator) {
      // The helper's own translation gives the reasons in it.
      this.calls.push({
        helper,
        span,
        discarded: true,
        omitted: [],
        nullishAlike: false,
        given: new Map(),
      });
      this.reject(fn, 'comparator');
      return undefined;
    }
    this.differences.push(
      ...keyDifferences.map((found) => ({ module: helper.module, ...found })),
    );
    let { discarding } = this;
    this.calls.push(
      ...keyCalls.map((call) => ({
        ...call,
        span,
        discarded: call.discarded || discarding,
      })),
    );
    return comparator;
  }

  // jq's `reduce` runs its body on the accumulator, so the body binds that
  // to a variable and reads the card's fields through another.
  private reduce(value: Out, args: t.Expression[], scope: Scope): Out {
    let [argument, initial, ...rest] = args;
    let fn = unwrap(argument);
    let start = initial ? this.converted(initial, scope) : NULL;
    this.within(scope, ...rest);
    let helper = this.helper(fn, scope);
    if (!isInlineFunction(fn) && !helper) {
      this.rejectCallback(fn, scope);
      return NULL;
    }
    if (!initial) {
      this.reject(fn, 'reduce-without-initial-value');
    }
    let [accumulatorParam, itemParam, indexParam, listParam] = parameters(
      helper?.node ?? fn,
    );
    let bindings: string[] = [];
    if (listParam) {
      value = this.bindList(value, bindings);
    }
    // What an earlier item gave isn't known until the body is translated.
    let accumulator = this.parameter(accumulatorParam, 'result', true);
    let item = {
      ...this.parameter(itemParam, 'item', hidesUndefined(value)),
      ...itemsOf(value),
    };
    let index = this.parameter(indexParam, 'index');
    index.nonNull = index.primitive = index.number = true;
    let outerCard = this.card;
    let card = (this.card ??= {});
    let cardVariable = card.variable;
    let body: Out;
    let callCount = this.calls.length;
    let reasonCount = this.reasons.length;
    let constantCount = this.constantBindings.length;
    let constants = new Map(this.constants);
    let usedNames = new Set(this.usedNames);
    // When the accumulator is `undefined`, from the initial value and what the
    // callback gives. The callback is translated again until that holds for
    // every item, as a loop's body is in `iterate`.
    let known = omissionsOf(start);
    try {
      for (;;) {
        if (++this.loopPasses > MAX_LOOP_PASSES) {
          throw new TooLarge();
        }
        body = this.applyCallback(
          fn,
          helper,
          [{ ...accumulator, ...known }, item, index, value],
          scope,
        );
        let after = omissionsOf(shallow(either(known, body), MAX_HELD_DEPTH));
        if (isEqual(after, known)) {
          break;
        }
        known = after;
        this.calls.length = callCount;
        this.reasons.length = reasonCount;
        this.constantBindings.length = constantCount;
        this.constants = new Map(constants);
        this.usedNames = new Set(usedNames);
        card.variable = cardVariable;
      }
      if (body.missing) {
        // The next call may convert it.
        this.reject(fn, 'computed-member');
      }
    } finally {
      this.card = outerCard;
    }
    let source = `${term(value)}[] as ${item.code}`;
    let inner = [`. as ${accumulator.code}`];
    if (indexParam) {
      // jq's `reduce` binds one variable, not a pattern.
      let entry = this.variable('entry');
      source = `(${value.code} | to_entries[]) as ${entry.code}`;
      inner.push(
        `${entry.code}.key as ${index.code}`,
        `${entry.code}.value as ${item.code}`,
      );
    }
    if (!outerCard && card.variable) {
      bindings.push(`. as ${card.variable.code}`);
    }
    let code = bound(
      bindings,
      `reduce ${source} (${start.code}; ${bound(inner, body.code)})`,
    );
    return {
      code: bindings.length > 0 ? `(${code})` : code,
      kind: 'value',
      cheap: false,
      hidesUndefined: hidesUndefined(start) || hidesUndefined(body),
      ...known,
    };
  }

  // The list as a variable, for a callback that takes it as a parameter: a
  // path would read the accumulator inside a `reduce` body.
  private bindList(value: Out, bindings: string[]): Out {
    let variable = { ...this.variable('list'), ...heldOf(value) };
    variable.nonNull = true;
    variable.hidesUndefined = value.hidesUndefined;
    bindings.push(`${term(value)} as ${variable.code}`);
    return variable;
  }

  // The variable passed for `param`, named for it when it is a plain name.
  private parameter(
    param: t.Node | undefined,
    fallback: string,
    hidesUndefined = false,
  ): Out {
    let name = param?.type === 'Identifier' ? param.name : fallback;
    return { ...this.variable(name), hidesUndefined };
  }

  // What a list method's callback gives for `values`: a call to the helper it
  // names, or an inline function's body.
  private applyCallback(
    fn: t.Node,
    helper: HelperFunction | undefined,
    values: Out[],
    scope: Scope,
  ): Out {
    return helper
      ? this.helperCall(
          helper,
          fn,
          values.map((out) => ({ out, node: fn, rejected: false })),
        )
      : this.callback(fn as InlineFunction, values, scope);
  }

  // Translates the body of an inline callback or a helper with its parameters
  // bound to `values`, which are variables or paths.
  // For a `forEach`, `end` goes on to the next item, and the body's changes
  // to the function's variables stand after it.
  private callback(
    fn: HelperNode,
    values: Out[],
    scope: Scope,
    end?: () => string,
  ): Out {
    if (fn.async || fn.generator) {
      this.reject(fn, 'async-or-generator');
    }
    let block = fn.body.type === 'BlockStatement' ? fn.body.body : [];
    let inner = new Map(scope);
    // A `var` is the callback's from its start, `undefined` until assigned.
    for (let statement of block) {
      for (let name of this.varNames(statement)) {
        inner.set(name, UNINITIALIZED);
      }
      this.topLevel.add(statement);
    }
    if (fn.type === 'FunctionExpression' && fn.id) {
      inner.set(fn.id.name, UNINITIALIZED);
    }
    let { thisIsCard, loop, inCallback, returnsHidden, returned } = this;
    let { owner, state, departures, returnsTo, builds, empty, endsUnset } =
      this;
    if (!end) {
      this.owner = {};
      this.loop = undefined;
    }
    let bindings: string[] = [];
    parameters(fn).forEach((param, index) => {
      let value = values[index] ?? NULL;
      if (
        fn === this.helperNode &&
        param.type === 'AssignmentPattern' &&
        param.left.type === 'Identifier'
      ) {
        // The call passes the default.
        param = param.left;
      }
      if (param.type === 'Identifier') {
        this.bindName(inner, param, value);
      } else if (
        param.type === 'ObjectPattern' ||
        param.type === 'ArrayPattern'
      ) {
        bindings.push(...this.destructure(param, value, inner));
      } else {
        this.reject(param, 'destructuring');
        for (let name of this.patternNames(param)) {
          inner.set(name, this.variable(name));
        }
      }
    });
    this.returnsTo =
      fn === this.helperNode
        ? 'caller'
        : this.nullishAlike.has(fn)
          ? 'alike'
          : 'method';
    // A `function`'s `this` is not the card's; an arrow function keeps it.
    this.thisIsCard = thisIsCard && fn.type === 'ArrowFunctionExpression';
    this.inCallback = true;
    this.builds = this.results.has(fn) ? 'value' : undefined;
    this.empty = undefined;
    this.returnsHidden = false;
    this.returned = undefined;
    this.endsUnset = false;
    try {
      if (fn.body.type !== 'BlockStatement') {
        let body = end
          ? list(this.effect(fn.body, inner, end))
          : this.returnValue(fn.body, inner);
        return { ...body, code: bound(bindings, body.code) };
      }
      let code = this.statements(
        block,
        0,
        this.enterBlock(block, inner),
        end ?? (() => this.end().code),
      );
      return {
        code: bound(bindings, code),
        kind: 'value',
        cheap: false,
        hidesUndefined: this.returnsHidden,
        ...this.withEnd(this.returned),
      };
    } finally {
      this.thisIsCard = thisIsCard;
      this.returnsTo = returnsTo;
      this.returnsHidden = returnsHidden;
      this.inCallback = inCallback;
      this.builds = builds;
      this.empty = empty;
      this.returned = returned;
      this.endsUnset = endsUnset;
      if (!end) {
        this.owner = owner;
        this.loop = loop;
        this.state = state;
        this.departures = departures;
      }
    }
  }

  // A callback that isn't written where it is passed.
  private rejectCallback(node: t.Node, scope: Scope): void {
    let root = node;
    while (root.type === 'MemberExpression') {
      root = unwrap(root.object);
    }
    if (
      root.type === 'Identifier' &&
      JS_GLOBALS.has(root.name) &&
      !scope.has(root.name)
    ) {
      this.reject(node, 'unsupported-builtin');
      return;
    }
    if (node.type !== 'Identifier' && node.type !== 'MemberExpression') {
      this.within(scope, node);
    } else if (root.type !== 'Identifier' && root.type !== 'ThisExpression') {
      this.within(scope, root);
    }
    this.reject(node, 'callback-reference');
  }

  private unary(node: t.UnaryExpression, scope: Scope): Out {
    switch (node.operator) {
      case '!': {
        this.zeroAlike.add(unwrap(node.argument));
        let argument = this.nullish(node.argument, scope);
        return {
          code: `(${condition(argument)} | not)`,
          kind: 'bool',
          cheap: false,
        };
      }
      case '-': {
        let argument = unwrap(node.argument);
        if (argument.type === 'NumericLiteral') {
          return literal(numberLiteral(-argument.value));
        }
        let isAlike = this.zeroAlike.has(node);
        if (isAlike) {
          this.zeroAlike.add(argument);
        }
        let negated = this.converted(argument, scope, 'number');
        if (!isAlike) {
          this.differs('number', negated);
        }
        return call('js_neg', negated);
      }
      case 'delete':
        return this.reject(node, 'mutation');
      default:
        this.within(scope, node.argument);
        return this.reject(node, 'unsupported-operator');
    }
  }

  private binary(node: t.BinaryExpression, scope: Scope): Out {
    if (node.left.type === 'PrivateName') {
      this.within(scope, node.right);
      return this.reject(node, 'unsupported-operator');
    }
    let rejectBinary = (code: TranslatorReasonCode) => {
      this.within(scope, node.left, node.right);
      return this.reject(node, code);
    };
    let operands = () => {
      // A comparison with `NaN` is false, so one that is false for 0 too gives
      // the same for both.
      let isAlike = isFalseForZero(
        node.operator,
        this.literalOrConstant(node.left, scope),
        this.literalOrConstant(node.right, scope),
      );
      if (isAlike) {
        this.zeroAlike.add(unwrap(node.left));
        this.zeroAlike.add(unwrap(node.right));
      }
      let left = this.converted(node.left, scope, 'comparison');
      let right = this.converted(node.right, scope, 'comparison');
      if (!isAlike) {
        this.differs('comparison', left);
        this.differs('comparison', right);
      }
      return [left, right];
    };
    switch (node.operator) {
      case '+':
      case '-':
      case '*':
      case '/':
      case '%':
        return this.arithmetic(
          node,
          node.operator,
          node.left,
          node.right,
          scope,
        );
      case '<': {
        let [left, right] = operands();
        return { ...call('js_lt', left, right), kind: 'bool' };
      }
      case '>': {
        let [left, right] = operands();
        return { ...call('js_lt', right, left), kind: 'bool' };
      }
      case '<=': {
        let [left, right] = operands();
        return { ...call('js_le', left, right), kind: 'bool' };
      }
      case '>=': {
        let [left, right] = operands();
        return { ...call('js_le', right, left), kind: 'bool' };
      }
      case '===':
      case '!==': {
        // jq's `==` agrees with `===` whenever one side is a literal: a
        // different type is unequal in both, and two numbers or two strings
        // compare by value. Two non-literals could be objects, which
        // JavaScript compares by identity. `null` and `undefined` are the
        // exception: JavaScript tells an omitted field from a stored `null`,
        // and BXL holds both as `null`. Without a literal, `js_eq` compares
        // two values that `areComparable`.
        if (
          this.isNullish(node.left, scope) ||
          this.isNullish(node.right, scope)
        ) {
          return rejectBinary('strict-nullish-equality');
        }
        let typeTest = this.typeTest(node.left, node.right, scope);
        if (typeTest) {
          let operator = node.operator === '===' ? '==' : '!=';
          let type = call('js_typeof', this.typeTested(typeTest.value, scope));
          return {
            code: `(${type.code} ${operator} ${stringLiteral(typeTest.type)})`,
            kind: 'bool',
            cheap: false,
          };
        }
        let hasLiteral =
          this.isEqualityLiteral(node.left, scope) ||
          this.isEqualityLiteral(node.right, scope);
        if (hasLiteral) {
          // Neither `undefined` nor `null` is equal to any other literal.
          this.nullishAlike.add(unwrap(node.left));
          this.nullishAlike.add(unwrap(node.right));
        }
        let left = this.expression(node.left, scope);
        let right = this.expression(node.right, scope);
        if (!hasLiteral) {
          if (!areComparable(left, right)) {
            return this.reject(node, 'equality-without-literal');
          }
          let equal: Out = { ...call('js_eq', left, right), kind: 'bool' };
          return node.operator === '==='
            ? equal
            : { ...equal, code: `(${equal.code} | not)` };
        }
        let operator = node.operator === '===' ? '==' : '!=';
        return {
          code: `(${left.code} ${operator} ${right.code})`,
          kind: 'bool',
          cheap: false,
        };
      }
      case '==':
      case '!=': {
        // Loose equality with `null` or `undefined` is true for exactly
        // those two, and BXL holds both as `null`.
        let other = this.isNullish(node.left, scope)
          ? node.right
          : this.isNullish(node.right, scope)
            ? node.left
            : undefined;
        if (!other) {
          return rejectBinary('loose-equality');
        }
        let operator = node.operator === '==' ? '==' : '!=';
        return {
          code: `(${this.nullish(other, scope).code} ${operator} null)`,
          kind: 'bool',
          cheap: false,
        };
      }
      case 'instanceof': {
        let type = unwrap(node.right);
        if (
          type.type !== 'Identifier' ||
          type.name !== 'Date' ||
          scope.has('Date')
        ) {
          return rejectBinary('unsupported-operator');
        }
        return {
          ...call('js_is_date', this.typeTested(node.left, scope)),
          kind: 'bool',
        };
      }
      default:
        return rejectBinary('unsupported-operator');
    }
  }

  private logical(node: t.LogicalExpression, scope: Scope): Out {
    let isAlike = this.nullishAlike.has(node);
    if (isAlike || node.operator !== '&&') {
      this.nullishAlike.add(unwrap(node.left));
    }
    if (isAlike) {
      this.nullishAlike.add(unwrap(node.right));
    }
    let isZeroAlike = this.zeroAlike.has(node);
    if (node.operator === '||' || (node.operator === '&&' && isZeroAlike)) {
      this.zeroAlike.add(unwrap(node.left));
    }
    if (isZeroAlike) {
      this.zeroAlike.add(unwrap(node.right));
    }
    let left = this.expression(node.left, scope);
    let right =
      node.operator === '??'
        ? this.expression(node.right, scope)
        : this.where(node.left, node.operator === '&&', scope, () =>
            this.expression(
              node.right,
              node.operator === '&&'
                ? this.whereTruthy(node.left, scope)
                : scope,
            ),
          );
    return this.choose(node.operator, left, right);
  }

  // `&&` and `||` give one of their operands, not a boolean, so the left
  // operand is bound once and returned as is when it decides the result.
  private choose(
    logicalOperator: t.LogicalExpression['operator'],
    left: Out,
    right: Out,
  ): Out {
    if (
      (logicalOperator === '&&' || logicalOperator === '||') &&
      left.kind === 'bool' &&
      right.kind === 'bool'
    ) {
      let operator = logicalOperator === '&&' ? 'and' : 'or';
      return {
        code: `(${left.code} ${operator} ${right.code})`,
        kind: 'bool',
        cheap: false,
      };
    }
    let prefix = '';
    let value = left;
    if (!left.cheap) {
      value = this.variable('value', left);
      prefix = `${term(left)} as ${value.code} | `;
    }
    let test =
      logicalOperator === '??' ? `${value.code} == null` : condition(value);
    let [whenTrue, whenFalse] =
      logicalOperator === '||'
        ? [value.code, right.code]
        : logicalOperator === '&&'
          ? [right.code, value.code]
          : [right.code, value.code];
    let code = `if ${test} then ${whenTrue} else ${whenFalse} end`;
    return {
      code: prefix ? `(${prefix}${code})` : code,
      kind: sharedKind(left, right),
      cheap: false,
      // `??` and `||` never give a `null` left operand.
      nonNull:
        isNonNull(right) && (logicalOperator !== '&&' || isNonNull(left)),
      hidesUndefined: hidesUndefined(left) || hidesUndefined(right),
      primitive: isPrimitive(left) && isPrimitive(right),
      number: left.number && right.number,
      list: left.list && right.list,
      // `&&` gives its left operand only when that is falsy, so not a list.
      fresh: right.fresh && (logicalOperator === '&&' || left.fresh),
      unassigned:
        right.unassigned || (logicalOperator === '&&' && left.unassigned),
      ...either(
        logicalOperator === '&&'
          ? { ...left, unset: unsetWhenTested(left) }
          : {
              ...left,
              among: left.among?.filter((value) => value !== null),
              missing: false,
              omitted: undefined,
              unset: undefined,
            },
        right,
      ),
    };
  }

  // Every name a destructuring pattern binds, at any depth, so a rejected
  // pattern's names don't read as free variables after it.
  private patternNames(node: t.Node | null | undefined): string[] {
    if (!node) {
      return [];
    }
    switch (node.type) {
      case 'Identifier':
        return [node.name];
      case 'ObjectPattern':
        return node.properties.flatMap((property) =>
          this.patternNames(property),
        );
      case 'ObjectProperty':
        return this.patternNames(node.value);
      case 'ArrayPattern':
        return node.elements.flatMap((element) => this.patternNames(element));
      case 'AssignmentPattern':
        return this.patternNames(node.left);
      case 'RestElement':
        return this.patternNames(node.argument);
      default:
        return [];
    }
  }

  // The names a statement declares with `var` at any depth, all of which
  // belong to the function around it. Only statements hold statements of the
  // same function, so expressions aren't searched.
  private varNames(node: t.Node): string[] {
    if (node.type === 'VariableDeclaration') {
      return node.kind === 'var'
        ? node.declarations.flatMap(({ id }) => this.patternNames(id))
        : [];
    }
    if (!/Statement$|^SwitchCase$|^CatchClause$/.test(node.type)) {
      return [];
    }
    return Object.values(node)
      .flat()
      .flatMap((child) =>
        typeof child?.type === 'string' ? this.varNames(child) : [],
      );
  }

  // A jq variable for `name`, holding `value` when it is known.
  private variable(name: string, value?: Out): Out {
    return {
      code: this.fresh(name),
      kind: value?.kind ?? 'value',
      cheap: true,
      nonNull: value?.nonNull,
      hidesUndefined: value?.hidesUndefined,
      primitive: value?.primitive,
      number: value?.number,
      list: value?.list,
      unassigned: value?.unassigned,
      ...(value && heldOf(value)),
    };
  }

  // A jq variable for the value a JavaScript variable goes on with, which is
  // still the only thing to refer to a list the body just built.
  private version(name: string, value: Out): Out {
    return {
      ...this.variable(name, value),
      fresh: value.fresh,
      parameters: value.parameters,
    };
  }

  // A jq variable name for a JavaScript binding, unique across the whole body
  // so a block's constants never shadow the statements spliced in after it.
  private fresh(name: string): string {
    let base = name.replace(/[^A-Za-z0-9_]/g, '_');
    if (!/^[A-Za-z_]/.test(base) || JQ_KEYWORDS.has(base)) {
      base = `v_${base}`;
    }
    let candidate = base;
    for (let suffix = 2; this.usedNames.has(candidate); suffix++) {
      candidate = `${base}_${suffix}`;
    }
    this.usedNames.add(candidate);
    return `$${candidate}`;
  }
}

function unwrap(node: t.Node): t.Node {
  while (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSInstantiationExpression' ||
    node.type === 'ParenthesizedExpression'
  ) {
    node = node.expression;
  }
  return node;
}

// Whether `name` is the module's own there, not a variable of the function's.
function isModuleName(name: string, scope: Scope): boolean {
  return !scope.has(name) || scope.get(name) === MODULE_BINDING;
}

// The key a member expression reads: a name, an array index, or undefined
// when it is computed from anything but a literal.
function propertyKey(
  node: t.MemberExpression | t.OptionalMemberExpression,
): string | number | undefined {
  let property = node.property;
  if (!node.computed) {
    return property.type === 'Identifier' ? property.name : undefined;
  }
  property = unwrap(property) as typeof property;
  if (property.type === 'StringLiteral') {
    return property.value;
  }
  if (
    property.type === 'NumericLiteral' &&
    Number.isInteger(property.value) &&
    property.value >= 0
  ) {
    return property.value;
  }
  return undefined;
}

// Reads `key` from `base`, or from the card when `base` is undefined. jq
// gives `null` for a key of `null`, as optional chaining does. `length` goes
// through `js_length`, since `base` may be a string or a list. A keyword is
// a valid key after `.`, except the literals `null`, `true` and `false`, so
// those and names that aren't identifiers are quoted. A numeric key goes
// through `js_index`, since jq refuses to index a string, where JavaScript
// gives one of its characters. An item may be a number the body converted, as
// the list's `hidesUndefined` says. A length never is, nor is a property,
// since the only objects a body has are the card's.
function memberOf(base: Out | undefined, key: string | number): Out {
  if (typeof key === 'number') {
    return {
      ...call('js_index', base ?? literal('.'), keyOut(key)),
      hidesUndefined: base?.hidesUndefined,
      omitted: true,
      unset: true,
    };
  }
  if (base && key === 'length') {
    // A value that isn't a string or a list may have no length.
    let isKnown = base.kind === 'string' || isList(base);
    return {
      ...call('js_length', base),
      nonNull: isKnown,
      primitive: isKnown,
      number: isKnown,
      hidesUndefined: false,
    };
  }
  let suffix =
    IDENTIFIER.test(key) && !JQ_LITERALS.has(key)
      ? `.${key}`
      : `.${stringLiteral(key)}`;
  let path: FieldPath | undefined;
  if (!base || base.path) {
    path = `${base?.path ?? ''}.${key}`;
  }
  let held: Held = { omitted: true, path, unset: path && [path] };
  if (!base) {
    return { code: suffix, kind: 'value', cheap: true, ...held };
  }
  if (/^[.$]/.test(base.code)) {
    return {
      code: `${base.code}${suffix}`,
      kind: 'value',
      cheap: true,
      ...held,
    };
  }
  return {
    code: `(${base.code})${suffix}`,
    kind: 'value',
    cheap: false,
    ...held,
  };
}

function keyOut(key: string | number): Out {
  return typeof key === 'number'
    ? literal(String(key))
    : text(stringLiteral(key));
}

function isConsoleCall(
  node: t.Node,
  scope: Scope,
): node is t.CallExpression | t.OptionalCallExpression {
  return (
    (node.type === 'CallExpression' ||
      node.type === 'OptionalCallExpression') &&
    (node.callee.type === 'MemberExpression' ||
      node.callee.type === 'OptionalMemberExpression') &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'console' &&
    !scope.has('console')
  );
}

// The statements of a `switch` case without the `break` that ends them, or
// the same array when there is none.
function withoutBreak(body: t.Statement[]): t.Statement[] {
  let last = body[body.length - 1];
  return last?.type === 'BreakStatement' && !last.label
    ? body.slice(0, -1)
    : body;
}

function isInlineFunction(node: t.Node): node is InlineFunction {
  return (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression'
  );
}

// `list.map(…)` with its callback written inline.
function isInlineMap(
  node: t.Node,
): node is t.CallExpression | t.OptionalCallExpression {
  return (
    calledMethod(node) === 'map' &&
    (node as t.CallExpression).arguments.length > 0 &&
    isInlineFunction(unwrap((node as t.CallExpression).arguments[0]))
  );
}

// The name of the method that a call calls, or undefined for any other node.
function calledMethod(node: t.Node): string | number | undefined {
  return (node.type === 'CallExpression' ||
    node.type === 'OptionalCallExpression') &&
    (node.callee.type === 'MemberExpression' ||
      node.callee.type === 'OptionalMemberExpression')
    ? propertyKey(node.callee)
    : undefined;
}

// For `let price = new Money(); price.amount = 1; return price;`, starting at
// `index` of `list`, the `return new Money({ amount: 1 })` it amounts to.
// Undefined for anything else, such as an assignment on some path only, or one
// that reads the value being filled in.
function filledIn(
  list: t.Statement[],
  index: number,
): t.ReturnStatement | undefined {
  let declaration = list[index];
  if (
    declaration.type !== 'VariableDeclaration' ||
    declaration.declarations.length !== 1
  ) {
    return undefined;
  }
  let [{ id, init }] = declaration.declarations;
  let value = init && unwrap(init);
  if (id.type !== 'Identifier' || value?.type !== 'NewExpression') {
    return undefined;
  }
  let isName = (node: t.Node) => {
    let target = unwrap(node);
    return target.type === 'Identifier' && target.name === id.name;
  };
  let [argument, ...rest] = value.arguments;
  let given = argument && unwrap(argument);
  if (rest.length > 0 || (given && given.type !== 'ObjectExpression')) {
    return undefined;
  }
  let properties = given ? [...given.properties] : [];
  for (let statement of list.slice(index + 1)) {
    if (statement.type === 'ReturnStatement') {
      return statement.argument && isName(statement.argument)
        ? {
            ...statement,
            argument: {
              ...value,
              arguments: [{ ...value, type: 'ObjectExpression', properties }],
            } as t.NewExpression,
          }
        : undefined;
    }
    let assignment =
      statement.type === 'ExpressionStatement'
        ? unwrap(statement.expression)
        : undefined;
    if (
      assignment?.type !== 'AssignmentExpression' ||
      assignment.operator !== '=' ||
      assignment.left.type !== 'MemberExpression' ||
      !isName(assignment.left.object)
    ) {
      return undefined;
    }
    let key = propertyKey(assignment.left);
    if (
      typeof key !== 'string' ||
      mentions(assignment.right, new Set([id.name]))
    ) {
      return undefined;
    }
    properties.push({
      ...assignment,
      type: 'ObjectProperty',
      key: { ...assignment.left, type: 'StringLiteral', value: key },
      value: assignment.right,
      computed: false,
      shorthand: false,
    } as unknown as t.ObjectProperty);
  }
  return undefined;
}

// The parameters of a callback or helper, without a TypeScript `this:`
// annotation. `fn` is any other node only when it is rejected as one.
export function parameters(fn: t.Node): t.Node[] {
  return ((fn as HelperNode).params as t.Node[]).filter(
    (param) => param.type !== 'Identifier' || param.name !== 'this',
  );
}

// A literal on one side of `===` makes jq's `==` agree with JavaScript.
function isEqualityLiteral(node: t.Node, scope: Scope): boolean {
  node = unwrap(node);
  switch (node.type) {
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
      return true;
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'UnaryExpression':
      return (
        node.operator === '-' && unwrap(node.argument).type === 'NumericLiteral'
      );
    case 'Identifier':
      return node.name === 'undefined' && !scope.has('undefined');
    default:
      return false;
  }
}

function isNullish(node: t.Node, scope: Scope): boolean {
  return unwrap(node).type === 'NullLiteral' || isUndefined(node, scope);
}

function isInfinity(node: t.Node, scope: Scope): boolean {
  node = unwrap(node);
  return (
    node.type === 'Identifier' &&
    node.name === 'Infinity' &&
    !scope.has(node.name)
  );
}

function isUndefined(node: t.Node, scope: Scope): boolean {
  node = unwrap(node);
  return (
    node.type === 'Identifier' &&
    node.name === 'undefined' &&
    !scope.has('undefined')
  );
}

// The comparisons a comparator makes, first to last, each deciding when the
// ones before it find no difference. Undefined when it isn't made of plain
// ones: a difference, `localeCompare` with only the text to compare, or `<`
// and `>` giving a negative, a positive and `0`. A side, or the whole result,
// can be a variable the comparator declares first.
function keyComparisons(fn: HelperNode): KeyComparison[] | undefined {
  if (fn.body.type !== 'BlockStatement') {
    return comparisonsOf(fn.body);
  }
  let declared = new Map<string, t.Node>();
  let used = new Set<string>();
  let valueOf = (node: t.Node): t.Node => {
    let plain = unwrap(node);
    let value =
      plain.type === 'Identifier' ? declared.get(plain.name) : undefined;
    if (!value) {
      return node;
    }
    used.add((plain as t.Identifier).name);
    return value;
  };
  let body = [...fn.body.body];
  while (body[0]?.type === 'VariableDeclaration') {
    for (let { id, init } of (body.shift() as t.VariableDeclaration)
      .declarations) {
      if (id.type !== 'Identifier' || !init) {
        return undefined;
      }
      declared.set(id.name, valueOf(init));
    }
  }
  let names = new Set(declared.keys());
  let value = returned(body);
  let comparisons =
    value && comparisonsOf(value.type === 'Choice' ? value : valueOf(value));
  let resolved = comparisons?.map(({ left, right, by }) => ({
    left: valueOf(left),
    right: valueOf(right),
    by,
  }));
  // One that no key is would be lost, with anything it changes.
  return used.size === names.size &&
    !resolved?.some(({ left, right }) =>
      [left, right].some((side) => mentions(side, names)),
    )
    ? resolved
    : undefined;
}

function comparisonsOf(node: t.Node | Choice): KeyComparison[] | undefined {
  node = node.type === 'Choice' ? node : unwrap(node);
  if (node.type === 'LogicalExpression' && node.operator === '||') {
    let left = comparisonsOf(node.left);
    let right = comparisonsOf(node.right);
    return left && right && [...left, ...right];
  }
  if (node.type === 'BinaryExpression' && node.operator === '-') {
    return [{ left: node.left, right: node.right, by: 'difference' }];
  }
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    propertyKey(node.callee) === 'localeCompare' &&
    node.arguments.length === 1 &&
    node.arguments[0].type !== 'SpreadElement'
  ) {
    return [
      { left: node.callee.object, right: node.arguments[0], by: 'locale' },
    ];
  }
  let comparison = threeWay(node);
  return comparison && [comparison];
}

// An `if` as the conditional expression it amounts to.
interface Choice {
  type: 'Choice';
  test: t.Node;
  consequent: t.Node | Choice;
  alternate: t.Node | Choice;
}

// What a block of `if`s and `return`s returns, or undefined for any other.
function returned(body: t.Statement[]): t.Node | Choice | undefined {
  let [statement, ...rest] = body;
  switch (statement?.type) {
    case 'ReturnStatement':
      return statement.argument ?? undefined;
    case 'BlockStatement':
      return returned([...statement.body, ...rest]);
    case 'IfStatement': {
      let consequent = returned([statement.consequent]);
      let alternate = returned(
        statement.alternate ? [statement.alternate, ...rest] : rest,
      );
      return (
        consequent &&
        alternate && {
          type: 'Choice',
          test: statement.test,
          consequent,
          alternate,
        }
      );
    }
    default:
      return undefined;
  }
}

// `x < y ? -1 : x > y ? 1 : 0`, in any order and with any numbers of those
// signs, as the comparison it makes.
function threeWay(node: t.Node | Choice): KeyComparison | undefined {
  let outer = branches(node);
  let inner = outer && branches(outer.alternate);
  if (!outer || !inner) {
    return undefined;
  }
  let signs = [outer.consequent, inner.consequent, inner.alternate].map(signOf);
  // Written with the smaller side first, the second test is the first one's
  // sides swapped.
  let [low, high] = lowFirst(outer.test) ?? [];
  let [otherLow, otherHigh] = lowFirst(inner.test) ?? [];
  if (
    !low ||
    !high ||
    !otherLow ||
    !otherHigh ||
    !sameCode(low, otherHigh) ||
    !sameCode(high, otherLow) ||
    !signs[0] ||
    signs[1] !== -signs[0] ||
    signs[2] !== 0
  ) {
    return undefined;
  }
  return signs[0] < 0
    ? { left: low, right: high, by: 'order' }
    : { left: high, right: low, by: 'order' };
}

function branches(node: t.Node | Choice): Omit<Choice, 'type'> | undefined {
  node = node.type === 'Choice' ? node : unwrap(node);
  return node.type === 'Choice' || node.type === 'ConditionalExpression'
    ? node
    : undefined;
}

// The sides of a `<` or `>`, the one it takes to be smaller first.
function lowFirst(node: t.Node): [t.Node, t.Node] | undefined {
  node = unwrap(node);
  if (node.type !== 'BinaryExpression') {
    return undefined;
  }
  return node.operator === '<'
    ? [node.left, node.right]
    : node.operator === '>'
      ? [node.right, node.left]
      : undefined;
}

function signOf(node: t.Node | Choice): number | undefined {
  node = node.type === 'Choice' ? node : unwrap(node);
  if (node.type === 'NumericLiteral') {
    return Math.sign(node.value);
  }
  if (node.type === 'UnaryExpression' && node.operator === '-') {
    let argument = unwrap(node.argument);
    return argument.type === 'NumericLiteral'
      ? 0 - Math.sign(argument.value)
      : undefined;
  }
  return undefined;
}

// Whether two expressions are written alike, up to parentheses and types.
function sameCode(a: t.Node, b: t.Node): boolean {
  let shape = (node: t.Node) =>
    JSON.stringify(node, (key, value) =>
      POSITION_KEYS.has(key)
        ? undefined
        : typeof value?.type === 'string'
          ? unwrap(value)
          : value,
    );
  return shape(a) === shape(b);
}

const POSITION_KEYS = new Set([
  'start',
  'end',
  'loc',
  'range',
  'extra',
  'leadingComments',
  'innerComments',
  'trailingComments',
]);

// Whether an expression reads any of `names`, or binds one of its own.
function mentions(node: t.Node, names: ReadonlySet<string>): boolean {
  if (node.type === 'Identifier') {
    return names.has(node.name);
  }
  return Object.entries(node).some(
    ([key, value]) =>
      // A property's name isn't a variable's.
      !((key === 'property' || key === 'key') && !(node as any).computed) &&
      [value]
        .flat()
        .some(
          (child) => typeof child?.type === 'string' && mentions(child, names),
        ),
  );
}

// Takes out of `reads` those whose `null` is what a `return` in `node` gives:
// the value itself, a property of it, a list method on it, or the operand or
// branch that decides the result.
function forgetReturnedReads(
  node: t.Node | null | undefined,
  reads: Set<t.Node>,
): void {
  if (!node) {
    return;
  }
  node = unwrap(node);
  switch (node.type) {
    case 'BlockStatement':
      node.body.forEach((child) => forgetReturnedReads(child, reads));
      break;
    case 'IfStatement':
    case 'ConditionalExpression':
      forgetReturnedReads(node.consequent, reads);
      forgetReturnedReads(node.alternate, reads);
      break;
    case 'SwitchStatement':
      node.cases
        .flatMap((switchCase) => switchCase.consequent)
        .forEach((child) => forgetReturnedReads(child, reads));
      break;
    case 'ReturnStatement':
      forgetReturnedReads(node.argument, reads);
      break;
    case 'LogicalExpression':
      if (node.operator === '&&') {
        forgetReturnedReads(node.left, reads);
      }
      forgetReturnedReads(node.right, reads);
      break;
    case 'CallExpression':
    case 'OptionalCallExpression':
      forgetReturnedReads(node.callee, reads);
      break;
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      reads.delete(node);
      forgetReturnedReads(node.object, reads);
      break;
  }
}

// Whether every path through `body` returns or goes on to a loop's next item,
// so nothing after it runs.
function alwaysReturns(body: t.Statement[]): boolean {
  return body.some((statement) => {
    switch (statement.type) {
      case 'ReturnStatement':
      case 'ContinueStatement':
        return true;
      case 'BlockStatement':
        return alwaysReturns(statement.body);
      case 'IfStatement':
        return (
          statement.alternate !== null &&
          statement.alternate !== undefined &&
          alwaysReturns([statement.consequent]) &&
          alwaysReturns([statement.alternate])
        );
      case 'TryStatement':
        return (
          alwaysReturns([statement.block]) &&
          !!statement.handler &&
          alwaysReturns([statement.handler.body])
        );
      default:
        return false;
    }
  });
}

// An object of literals, which a body may declare as a lookup table.
function tableOf(node: t.Node): Out | undefined {
  let value = literalValue(node);
  return value !== undefined && isPlainObject(value)
    ? {
        code: jqLiteral(value),
        kind: 'value',
        cheap: false,
        nonNull: true,
        among: [value],
      }
    : undefined;
}

// When a value is `undefined` that is one of several.
function anyOmitted(...all: (Omitted | undefined)[]): Omitted | undefined {
  if (all.includes(true)) {
    return true;
  }
  let parts = new Set(
    all.flatMap((when) => (when as ArgumentPart[] | undefined) ?? []),
  );
  return parts.size > 0 ? [...parts].sort() : undefined;
}

// The same for `Held.unset`.
function anyWhen(...all: (Unset | undefined)[]): Unset | undefined {
  if (all.includes(true)) {
    return true;
  }
  let parts = new Set(
    all.flatMap((when) => (when === true ? [] : (when ?? []))),
  );
  return parts.size > 0 ? [...parts].sort() : undefined;
}

// When `out` is `undefined`, for code that asks whether it is. That the author
// asks is taken to mean that it may be, where nothing else is known.
function unsetWhenTested(out: Out): Unset | undefined {
  return out.unset ?? (out.omitted ? true : undefined);
}

// When something in a list, or in a list it holds, is `undefined`.
function omittedWithin(list: Held): Omitted | undefined {
  let items = itemsOf(list);
  return items && anyOmitted(items.omitted, omittedWithin(items));
}

// What is known of when `held` and its items are `undefined`, and nothing else.
function omissionsOf({ omitted, unset, items }: Held): Held {
  return { omitted, unset, items: items && omissionsOf(items) };
}

// When a value in a helper is `undefined`, for a call that gives it `given`.
export function omittedGiven(
  omitted: Omitted | undefined,
  given: ReadonlyMap<ArgumentPart, Omitted>,
): Omitted | undefined {
  return omitted === true || !omitted
    ? omitted
    : anyOmitted(...omitted.map((part) => given.get(part)));
}

// What is known of a value a helper gives, for a call that gives it `given`,
// where the arguments are `undefined` when `argumentsUnset` says.
function heldByCaller(
  { items, omitted, unset, ...held }: Held,
  given: ReadonlyMap<ArgumentPart, Omitted>,
  argumentsUnset: ReadonlyMap<ArgumentPart, Unset>,
): Held {
  return {
    ...held,
    omitted: omittedGiven(omitted, given),
    // A helper can't read the card, so it holds no path.
    unset:
      unset === true
        ? true
        : anyWhen(
            ...(unset ?? []).map((part) =>
              argumentsUnset.get(part as ArgumentPart),
            ),
          ),
    items: items && heldByCaller(items, given, argumentsUnset),
  };
}

// One of each difference, sorted.
export function distinctDifferences(
  differences: ValueDifference[],
): ValueDifference[] {
  let one = differences.map(({ kind, module }) => ({
    kind,
    ...(module === undefined ? {} : { module }),
  }));
  return sortBy(uniqWith(one, isEqual), ['kind', 'module']);
}

// Whether a comparison with a number, or with text JavaScript converts to one,
// is false for 0, given what is known of its operands.
function isFalseForZero(
  operator: string,
  left: unknown,
  right: unknown,
): boolean {
  let isKnown = (value: unknown) =>
    typeof value === 'number' || typeof value === 'string';
  if (!isKnown(left) && !isKnown(right)) {
    return false;
  }
  let a = isKnown(left) ? Number(left) : 0;
  let b = isKnown(right) ? Number(right) : 0;
  switch (operator) {
    case '<':
      return !(a < b);
    case '>':
      return !(a > b);
    case '<=':
      return !(a <= b);
    default:
      return !(a >= b);
  }
}

function isMember(
  node: t.Node,
): node is t.MemberExpression | t.OptionalMemberExpression {
  return (
    node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression'
  );
}

// Whether a read or a call is skipped, giving `undefined`, where a `?.` before
// it finds nothing.
function isOptional(node: t.Node): boolean {
  return (
    node.type === 'OptionalMemberExpression' ||
    node.type === 'OptionalCallExpression'
  );
}

function heldOf(value: Held | Out): Held {
  let { among, missing, omitted, unset, path, items, atLeast } = value;
  let scalar = scalarOf(value);
  return { among, missing, omitted, unset, path, scalar, items, atLeast };
}

// `Held.scalar` of a value. A lookup in a constant that may find nothing has
// none, so converting it stays rejected.
function scalarOf(value: Held & Partial<Out>): Held['scalar'] {
  let { scalar, missing, among, kind = 'value' } = value;
  if (scalar || missing) {
    return scalar;
  }
  if (value.number || among?.every((held) => typeof held === 'number')) {
    return 'number';
  }
  return kind === 'string' ||
    kind === 'bool' ||
    value.primitive ||
    among?.every((held) => isScalar(held) && held !== null)
    ? 'any'
    : undefined;
}

// What is known of a value that is one of two.
function either(a: Held, b: Held): Held {
  let [items, others] = [itemsOf(a), itemsOf(b)];
  let scalars = [scalarOf(a), scalarOf(b)];
  return {
    among: a.among && b.among && distinct([...a.among, ...b.among]),
    missing: a.missing || b.missing || undefined,
    omitted: anyOmitted(a.omitted, b.omitted),
    unset: anyWhen(a.unset, b.unset),
    path: a.path === b.path ? a.path : undefined,
    scalar: scalars.every((scalar) => scalar === 'number')
      ? 'number'
      : scalars.every(Boolean)
        ? 'any'
        : undefined,
    items: items || others ? either(items ?? {}, others ?? {}) : undefined,
    atLeast: Math.min(a.atLeast ?? 0, b.atLeast ?? 0) || undefined,
  };
}

// `held` with `depth` levels of lists within lists. Any value further in may be
// missing. A loop that puts a list into itself adds a level for each item, so
// what is known of it would never settle.
function shallow(held: Held, depth: number): Held {
  if (!held.items) {
    return held;
  }
  return {
    ...held,
    items: depth === 0 ? { missing: true } : shallow(held.items, depth - 1),
  };
}

// `values` with one of each, so that what is known of a variable stops growing
// once a loop has given it every value it can have. `JSON.stringify` would take
// `Infinity` for `null`.
function distinct(values: ConstantValue[]): ConstantValue[] {
  return [
    ...new Map(values.map((value) => [jqLiteral(value), value])).values(),
  ];
}

// What is known of the items of a list.
function itemsOf({ among, items }: Held): Held | undefined {
  let lists = among?.filter((value) => Array.isArray(value)) ?? [];
  return items ?? (lists.length > 0 ? { among: lists.flat() } : undefined);
}

// Whether a value, or an item at any level of a list, may be missing.
function holdsMissing(held: Held): boolean {
  let items = itemsOf(held);
  return !!held.missing || (!!items && holdsMissing(items));
}

// What is known of the elements a spread or a `for…of` gives, which are a
// string's characters or a list's items.
function elementsOf({ among, items }: Held): Held | undefined {
  let elements = among?.flatMap((value) =>
    typeof value === 'string' || Array.isArray(value) ? [...value] : [],
  );
  return items ?? (elements && { among: elements });
}

// What is known of the item a list pattern takes from a place in `list`, which
// may be past the end unless `list` is a constant or the body writes it out.
function heldAt(list: Out, index: number): Held {
  if (!list.among) {
    let items = elementsOf(list);
    if (index < (list.atLeast ?? 0)) {
      return { ...items, path: undefined };
    }
    return {
      ...(list.kind === 'string' ? { scalar: 'any' } : items),
      missing: true,
      omitted: true,
      unset: true,
      path: undefined,
    };
  }
  let lists = list.among.flatMap((value) =>
    typeof value === 'string' || Array.isArray(value)
      ? [[...value] as ConstantValue[]]
      : [],
  );
  return {
    among: propertiesOf(lists, index),
    missing: lists.some(({ length }) => index >= length),
  };
}

// What is known of the items of a list flattened by `depth` levels.
function flattened(held: Held, depth: number): Held {
  let items = itemsOf(held) ?? {};
  if (!(depth >= 1)) {
    return items;
  }
  let missing = items.missing || itemsOf(items)?.missing;
  if (items.among) {
    return {
      among: (items.among as unknown[]).flat(depth) as ConstantValue[],
      missing,
    };
  }
  if (!items.items) {
    return { missing, omitted: items.omitted };
  }
  let inner = flattened(items, depth - 1);
  return {
    ...inner,
    missing: missing || inner.missing,
    omitted: anyOmitted(items.omitted, inner.omitted),
  };
}

function isPlainObject(value: ConstantValue): boolean {
  return !isScalar(value) && !Array.isArray(value);
}

function primitive(value: string | number | boolean | null): Out {
  switch (typeof value) {
    case 'string':
      return text(stringLiteral(value));
    case 'number':
      return literal(numberLiteral(value));
    case 'boolean':
      return { code: String(value), kind: 'bool', cheap: true };
    default:
      return WRITTEN_NULL;
  }
}

function jqLiteral(value: ConstantValue): string {
  if (isScalar(value)) {
    return primitive(value).code;
  }
  return Array.isArray(value)
    ? `[${value.map(jqLiteral).join(', ')}]`
    : `{${Object.entries(value)
        .map(([key, item]) => `${stringLiteral(key)}: ${jqLiteral(item)}`)
        .join(', ')}}`;
}

function condition(out: Out): string {
  return out.kind === 'bool' ? out.code : `js_truthy(${out.code})`;
}

function call(name: string, ...args: Out[]): Out {
  return {
    code: `${name}(${args.map((arg) => arg.code).join('; ')})`,
    kind: 'value',
    cheap: false,
    // The conversions and operators always give a number, a string or a
    // boolean. An index that isn't there gives `null`, and `.length` and the
    // methods in `VALUE_METHODS` may, so their callers say when they can't.
    nonNull: name.startsWith('js_') && name !== 'js_index',
    hidesUndefined: args.some(
      NAN_FOR_NULL.has(name) ? hidesUndefined : convertsUndefined,
    ),
    primitive: PRIMITIVE_BUILTINS.has(name),
    number: givesNumber(name, args),
  };
}

// Whether a builtin always gives a number for `args`. JavaScript refuses a
// bigint beside a number in arithmetic, so one number is enough, except that
// `+` joins text.
function givesNumber(name: string, args: Out[]): boolean {
  switch (name) {
    case 'js_add':
      return args.every((arg) => arg.number);
    case 'js_sub':
    case 'js_mul':
    case 'js_div':
    case 'js_mod':
    case 'js_neg':
      return args.some((arg) => arg.number);
    default:
      return NUMBER_BUILTINS.has(name);
  }
}

// The conversions that never give a number for `null`: `parseFloat(null)` is
// `NaN`, and `String(null)` is text no number starts with.
const NAN_FOR_NULL = new Set(['js_parse_float', 'js_string']);

// A boolean is never `NaN`, whatever it was worked out from.
function hidesUndefined(out: Out): boolean {
  return out.kind !== 'bool' && out.hidesUndefined === true;
}

// Whether converting `out` to a number or a date hides an `undefined`.
function convertsUndefined(out: Out): boolean {
  return !isNonNull(out) || hidesUndefined(out);
}

function literal(code: string): Out {
  return {
    code,
    kind: 'value',
    cheap: true,
    nonNull: true,
    primitive: true,
    number: true,
  };
}

function text(code: string): Out {
  return { code, kind: 'string', cheap: true };
}

function list(code: string, hides = false): Out {
  return {
    code,
    kind: 'value',
    cheap: false,
    nonNull: true,
    list: true,
    fresh: true,
    hidesUndefined: hides,
  };
}

// The text a string's code stands for, or undefined when the code computes it.
// A BXL string literal is a JSON one, unless it interpolates.
function literalText(code: string): string | undefined {
  try {
    let text: unknown = JSON.parse(code);
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

// A value the formula can repeat anywhere, since it reads nothing: not a path,
// a variable or the card's type name.
function isConstant(out: Out): boolean {
  return (
    out.code === '[]' ||
    (out.cheap && !/^(?:[.$]|\(\$|cardDisplayName)/.test(out.code))
  );
}

// What is known of a value that may be any of `outs`.
function meet(outs: Out[]): Out {
  return {
    code: '',
    kind: outs.every((out) => out.kind === outs[0].kind)
      ? outs[0].kind
      : 'value',
    cheap: true,
    nonNull: outs.every(isNonNull),
    primitive: outs.every(isPrimitive),
    number: outs.every((out) => out.number),
    list: outs.every((out) => out.list),
    fresh: outs.every((out) => out.fresh),
    hidesUndefined: outs.some(hidesUndefined),
    unassigned: outs.some((out) => out.unassigned),
    parameters: [...new Set(outs.flatMap((out) => out.parameters ?? []))],
    ...shallow(outs.map(heldOf).reduce(either), MAX_HELD_DEPTH),
  };
}

function sameClaims(a: Out, b: Out): boolean {
  return (
    a.kind === b.kind &&
    a.nonNull === b.nonNull &&
    a.primitive === b.primitive &&
    a.number === b.number &&
    a.list === b.list &&
    a.fresh === b.fresh &&
    a.hidesUndefined === b.hidesUndefined &&
    a.unassigned === b.unassigned &&
    String(a.parameters) === String(b.parameters) &&
    JSON.stringify(heldOf(a)) === JSON.stringify(heldOf(b))
  );
}

// The values of `variables` in `state`, and the pattern that binds them. One
// is bound as itself, and more as an object whose keys are the names in
// `names`.
function valuesIn(state: State, variables: Variable[], names: Out[]): string {
  let codes = variables.map((variable) => state.get(variable)!.code);
  return codes.length === 1
    ? codes[0]
    : `{${names
        .map(({ code }, index) => {
          let value = codes[index];
          return `${code.slice(1)}: ${value.startsWith('-') ? `(${value})` : value}`;
        })
        .join(', ')}}`;
}

function pattern(variables: Out[], names = variables): string {
  return variables.length === 1
    ? variables[0].code
    : `{${variables
        .map(({ code }, index) => `${names[index].code.slice(1)}: ${code}`)
        .join(', ')}}`;
}

interface MethodCall {
  callee: t.MemberExpression | t.OptionalMemberExpression;
  object: t.Node;
  name: string;
  args: t.Node[];
}

// A call of a method by name, or undefined for any other node. An optional
// call, `list.push?.(…)`, asks whether the value has the method, which the
// translation can't.
function methodCall(node: t.Node): MethodCall | undefined {
  if (
    (node.type !== 'CallExpression' &&
      node.type !== 'OptionalCallExpression') ||
    node.optional
  ) {
    return undefined;
  }
  let callee = unwrap(node.callee);
  if (
    callee.type !== 'MemberExpression' &&
    callee.type !== 'OptionalMemberExpression'
  ) {
    return undefined;
  }
  let name = propertyKey(callee);
  return typeof name === 'string'
    ? { callee, object: unwrap(callee.object), name, args: node.arguments }
    : undefined;
}

function isPlainArgument(node: t.Node): boolean {
  return node.type !== 'SpreadElement' && node.type !== 'ArgumentPlaceholder';
}

// The names `node` assigns, increments or pushes to, at any depth. Two
// variables of one name count as one, which costs nothing but a longer
// translation.
function changedNames(node: t.Node, names = new Set<string>()): Set<string> {
  let method = methodCall(node);
  let target =
    node.type === 'AssignmentExpression'
      ? node.left
      : node.type === 'UpdateExpression'
        ? node.argument
        : method?.name === 'push'
          ? method.object
          : undefined;
  let changed = target && unwrap(target);
  if (changed?.type === 'Identifier') {
    names.add(changed.name);
  }
  for (let child of Object.values(node).flat()) {
    if (typeof child?.type === 'string') {
      changedNames(child, names);
    }
  }
  return names;
}

// A jq object. A key is quoted unless jq reads it as a name, and a value that
// isn't a single term goes in parentheses.
function object(entries: [string, Out][]): Out {
  let body = entries.map(([key, value]) => {
    let name =
      IDENTIFIER.test(key) && !JQ_KEYWORDS.has(key) ? key : stringLiteral(key);
    return `${name}: ${term(value)}`;
  });
  return {
    code: body.length > 0 ? `{ ${body.join(', ')} }` : '{}',
    kind: 'value',
    cheap: false,
    nonNull: true,
  };
}

function isNonNull(out: Out): boolean {
  return out.kind !== 'value' || out.nonNull === true;
}

function isList(out: Out): boolean {
  return out.list === true && isNonNull(out);
}

function isPrimitive(out: Out): boolean {
  return (
    out.kind === 'string' ||
    out.kind === 'bool' ||
    out.primitive === true ||
    // A key the table lacks is `undefined` in JavaScript.
    (out.among?.every((value) => isScalar(value) && value !== null) ?? false)
  );
}

// Whether `===` between two values gives the same in BXL. Identity decides it
// only for two objects, so one side that never is one is enough. A `null` on
// each side is equal in BXL, where JavaScript may have `null` on one and
// `undefined` on the other, unless both have it only for `undefined`.
function areComparable(a: Out, b: Out): boolean {
  let [isA, isB] = [isPrimitive(a), isPrimitive(b)];
  return (isA && isB) || ((isA || isB) && (isNeverNull(a) || isNeverNull(b)));
}

// Whether a value can't be `null`, going by the constants it can be as well. A
// callback that may end without a value gives one that is only `omitted`.
function isNeverNull(out: Out): boolean {
  return (
    isNonNull(out) ||
    (!out.missing &&
      !out.omitted &&
      (out.among?.every((value) => value !== null) ?? false))
  );
}

function sharedKind(a: Out, b: Out): Out['kind'] {
  return a.kind === b.kind ? a.kind : 'value';
}

function bound(bindings: string[], body: string): string {
  return bindings.map((binding) => `${binding} | `).join('') + body;
}

// The expression as a jq term, for the left of `as`: a path, a variable, a
// list or a non-negative literal as is, anything else in parentheses.
function term(out: Out): string {
  return (out.cheap && !out.code.startsWith('-')) || out.code.startsWith('[')
    ? out.code
    : `(${out.code})`;
}

function checked(code: string): string {
  if (code.length > MAX_SOURCE_LENGTH) {
    throw new TooLarge();
  }
  return code;
}

function numberLiteral(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'infinite' : '(-infinite)';
  }
  return Object.is(value, -0) ? '-0' : String(value);
}

// A JSON string is a jq string. A backtick and `$` are escaped too, so the
// formula can always sit inside the `jq` tagged template unchanged.
function stringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/`/g, '\\u0060')
    .replace(/\$/g, '\\u0024');
}

// Memoizes a continuation, so the statements after a branch are translated
// once, and only if some path falls through to them.
function once(fn: () => string): () => string {
  let result: string | undefined;
  return () => (result ??= fn());
}
