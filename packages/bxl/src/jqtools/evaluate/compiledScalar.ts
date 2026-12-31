import type { ExpressionAst, NormalBinaryOperator } from '../parser/AST.ts';
import { JqEvaluateError } from '../errors.ts';
import { applyNormalBinaryOperator } from './applyBinary.ts';
import { applyFormat } from './applyFormat.ts';
import { chargeCreated, chargeStringScan } from './runtimeState.ts';
import {
  getBareNativeFilter,
  type NativeFilter,
} from './filters/lib/nativeFilter.ts';
import { access, isTrue, ownValue, type PathItem } from './utils/utils.ts';

export type CompiledScalarExpression = (input: unknown) => unknown;

const SINGLE_OUTPUT_BARE_NATIVE_FILTERS = new Set([
  'ABS/1',
  'DATE/3',
  'DATEDIF/3',
  'DATEVALUE/1',
  'DAY/1',
  'DAYS360/2',
  'DAYS360/3',
  'MONTH/1',
  'NETWORKDAYS/2',
  'NETWORKDAYS/3',
  'ROUND/1',
  'ROUND/2',
  'ROUNDDOWN/1',
  'ROUNDDOWN/2',
  'ROUNDUP/1',
  'ROUNDUP/2',
  'WEEKNUM/1',
  'WEEKNUM/2',
  'WORKDAY/2',
  'WORKDAY/3',
  'YEAR/1',
  'YEARFRAC/2',
  'YEARFRAC/3',
  'ceil/0',
  'floor/0',
  'js_abs/1',
  'js_add/2',
  'js_ceil/1',
  'js_date/1',
  'js_date_utc/1',
  'js_div/2',
  'js_ends_with/2',
  'js_ends_with/3',
  'js_eq/2',
  'js_flat/2',
  'js_floor/1',
  'js_get_time/1',
  'js_get_utc_date/1',
  'js_get_utc_day/1',
  'js_get_utc_full_year/1',
  'js_get_utc_hours/1',
  'js_get_utc_milliseconds/1',
  'js_get_utc_minutes/1',
  'js_get_utc_month/1',
  'js_get_utc_seconds/1',
  'js_includes/2',
  'js_includes/3',
  'js_index/2',
  'js_index_of/2',
  'js_index_of/3',
  'js_is_date/1',
  'js_is_finite/1',
  'js_is_nan/1',
  'js_join/2',
  'js_le/2',
  'js_length/1',
  'js_lower/1',
  'js_lt/2',
  'js_max/2',
  'js_min/2',
  'js_mod/2',
  'js_mul/2',
  'js_neg/1',
  'js_null/0',
  'js_number/1',
  'js_number_is_finite/1',
  'js_number_is_nan/1',
  'js_pad_start/2',
  'js_pad_start/3',
  'js_parse_float/1',
  'js_pow/2',
  'js_replace/3',
  'js_round/1',
  'js_slice/2',
  'js_slice/3',
  'js_sort/1',
  'js_sort/3',
  'js_split/2',
  'js_split/3',
  'js_spread/1',
  'js_starts_with/2',
  'js_starts_with/3',
  'js_string/1',
  'js_sub/2',
  'js_substring/2',
  'js_substring/3',
  'js_to_fixed/2',
  'js_to_iso_string/1',
  'js_to_locale_string/1',
  'js_trim/1',
  'js_trunc/1',
  'js_truthy/1',
  'js_typeof/1',
  'js_upper/1',
  'length/0',
  'round/0',
  'sort/0',
  'sqrt/0',
  'tostring/0',
]);

function isNormalBinaryOperator(op: string): op is NormalBinaryOperator {
  switch (op) {
    case '==':
    case '!=':
    case '<':
    case '>':
    case '<=':
    case '>=':
    case '+':
    case '-':
    case '*':
    case '/':
    case '%':
      return true;
    default:
      return false;
  }
}

function accessStaticStringPath(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (current === null) {
      continue;
    }
    if (typeof current === 'object' && !Array.isArray(current)) {
      current = ownValue(current, key);
      continue;
    }
    current = access(current, key);
  }
  return current;
}

/**
 * IF and IFS are compiled here as well as defined in the formula library's jq
 * source, because a program that compiles wholly to scalars never reaches the
 * registry — for a simple formula, these are the live implementations and the
 * definitions in `bxl/bridge/formula-contrib-jq.ts` are the dead ones. The two
 * must be kept in step by hand: registry-enumerated coverage cannot see this
 * copy, so a case has to force the builtin route to reach the other.
 *
 * Both decide a branch with jq truthiness, under which only null and false are
 * false — the number 0 takes the true branch, where Excel would take the false
 * one.
 */
function compileExcelIf(
  args: ExpressionAst[],
): CompiledScalarExpression | undefined {
  const cond = compileScalarExpression(args[0]);
  const thenExpr = compileScalarExpression(args[1]);
  const elseExpr = args[2] ? compileScalarExpression(args[2]) : () => false;
  if (!cond || !thenExpr || !elseExpr) {
    return undefined;
  }
  return (input) => (isTrue(cond(input)) ? thenExpr(input) : elseExpr(input));
}

function compileExcelIfs(
  args: ExpressionAst[],
): CompiledScalarExpression | undefined {
  if (args.length < 2 || args.length % 2 !== 0) {
    return undefined;
  }
  const pairs: [CompiledScalarExpression, CompiledScalarExpression][] = [];
  for (let i = 0; i < args.length; i += 2) {
    const cond = compileScalarExpression(args[i]);
    const value = compileScalarExpression(args[i + 1]);
    if (!cond || !value) {
      return undefined;
    }
    pairs.push([cond, value]);
  }
  return (input) => {
    for (const [cond, value] of pairs) {
      if (isTrue(cond(input))) {
        return value(input);
      }
    }
    throw new JqEvaluateError('#N/A');
  };
}

function compileBareNativeFilter(
  node: Extract<ExpressionAst, { type: 'filter' }>,
): CompiledScalarExpression | undefined {
  if (!SINGLE_OUTPUT_BARE_NATIVE_FILTERS.has(node.name)) {
    return undefined;
  }
  const resolvedNative = node.resolvedNative;
  if (typeof resolvedNative !== 'function') {
    return undefined;
  }
  const bareFilter = getBareNativeFilter(resolvedNative as NativeFilter);
  if (!bareFilter) {
    return undefined;
  }
  const args: CompiledScalarExpression[] = [];
  for (const arg of node.args) {
    const compiledArg = compileScalarExpression(arg);
    if (!compiledArg) {
      return undefined;
    }
    args.push(compiledArg);
  }
  return (input) => {
    const values = args.map((compiledArg) => compiledArg(input));
    chargeStringScan(input);
    for (const value of values) chargeStringScan(value);
    const iterator = bareFilter(input, ...values);
    const next = iterator.next();
    return next.done ? undefined : chargeCreated(next.value);
  };
}

export function compileScalarExpression(
  node: ExpressionAst | undefined,
): CompiledScalarExpression | undefined {
  if (!node) {
    return undefined;
  }

  switch (node.type) {
    case 'identity':
      return (input) => input;
    case 'num':
    case 'bool':
    case 'null':
      return () => node.value;
    case 'str':
      return node.interpolated ? undefined : () => node.value;
    case 'format':
      return (input) => chargeCreated(applyFormat(node, input));
    case 'index': {
      if (node.staticPath) {
        const path = node.staticPath;
        return (input) => accessStaticStringPath(input, path);
      }
      const target = compileScalarExpression(node.expr);
      if (!target) return undefined;
      if (typeof node.index === 'string') {
        const key = node.index;
        return (input) => access(target(input), key);
      }
      const index = compileScalarExpression(node.index);
      if (!index) return undefined;
      return (input) => access(target(input), index(input) as PathItem | any[]);
    }
    case 'unary': {
      if (node.operator !== '-') return undefined;
      const expr = compileScalarExpression(node.expr);
      return expr ? (input) => -(expr(input) as number) : undefined;
    }
    case 'filter':
      if (node.name === 'IF/2' || node.name === 'IF/3') {
        return compileExcelIf(node.args);
      }
      if (node.name.startsWith('IFS/')) {
        return compileExcelIfs(node.args);
      }
      return compileBareNativeFilter(node);
    case 'binary': {
      const operator = node.operator;
      if (operator === '|') {
        const left = compileScalarExpression(node.left);
        const right = compileScalarExpression(node.right);
        if (!left || !right) {
          return undefined;
        }
        return (input) => right(left(input));
      }
      if (operator === 'and' || operator === 'or') {
        const left = compileScalarExpression(node.left);
        const right = compileScalarExpression(node.right);
        if (!left || !right) {
          return undefined;
        }
        return operator === 'and'
          ? (input) => (isTrue(left(input)) ? isTrue(right(input)) : false)
          : (input) => (isTrue(left(input)) ? true : isTrue(right(input)));
      }
      if (!isNormalBinaryOperator(operator)) {
        return undefined;
      }
      const left = compileScalarExpression(node.left);
      const right = compileScalarExpression(node.right);
      if (!left || !right) {
        return undefined;
      }
      return (input) =>
        applyNormalBinaryOperator(operator, left(input), right(input));
    }
    default:
      return undefined;
  }
}
