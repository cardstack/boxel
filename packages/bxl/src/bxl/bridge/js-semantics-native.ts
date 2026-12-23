/**
 * The JavaScript-semantics builtins: `js_truthy`, `js_string`, `js_add`,
 * `js_round`, `js_number`, the arithmetic operators `js_neg`, `js_sub`,
 * `js_mul`, `js_div` and `js_mod`, the comparisons `js_lt`, `js_le` and `js_eq`,
 * `js_index` for a numeric index, and `js_join` for `Array.prototype.join`.
 *
 * They exist for computed fields translated from JavaScript `computeVia`
 * bodies. A translation has to give the value the JavaScript did, and BXL's
 * own rules differ from JavaScript's in exactly these places: jq truthiness
 * treats `0` and `""` as true, `tostring` prints arrays as JSON, `+` refuses a
 * number and a string together, and Excel's `ROUND` rounds halves away from
 * zero where `Math.round` rounds them up. jq's other operators differ too:
 * `null * 2` and `null - 1` fail where JavaScript reads `null` as `0`,
 * `"3" * 2` repeats the string, `%` truncates both sides to integers, a zero
 * divisor fails where JavaScript gives `Infinity` or `NaN`, and `<` orders
 * `null` below every number where JavaScript compares it as `0`. The
 * translator calls these instead. Hand-written formulas are not expected to
 * use them.
 *
 * Each one follows the ECMAScript operation it is named for, over the values
 * a BXL program can hold. BXL has no `undefined`, and this is the one place
 * they knowingly differ from JavaScript: a field the card's JSON omits is
 * `undefined` to the JavaScript (card-api's `emptyValue`), but the card-input
 * view hands it to every builtin as `null`, so it coerces as `null` does.
 * `this.price + this.tax` with `tax` omitted is `NaN` in JavaScript and
 * `price` here, and a template literal prints `"null"` where JavaScript
 * printed `"undefined"`. The distinction is gone before a program runs, so
 * neither these helpers nor the translator can restore it.
 *
 * - `js_truthy(v)`: `Boolean(v)`. `false`, `0`, `-0`, `NaN`, `""` and `null`
 *   are false; everything else, empty arrays and objects included, is true.
 * - `js_string(v)`: `String(v)`. An array joins its elements with `,`, with
 *   `null` elements as empty strings; an object is `"[object Object]"`.
 * - `js_add(a; b)`: `a + b`. Arrays and objects become strings first; then,
 *   if either side is a string, both are concatenated as strings, otherwise
 *   both are converted to numbers (`null` → 0, `true` → 1) and added.
 * - `js_round(v)`: `Math.round(v)`, after converting `v` to a number. Halves
 *   round toward positive infinity, so `-2.5` gives `-2`.
 * - `js_number(v)`: `Number(v)`. `null` and `""` are `0`, `true` is `1`, a
 *   numeric string is its number, a bigint is its value as a number, and
 *   anything else is `NaN`.
 * - `js_floor(v)`, `js_ceil(v)`, `js_abs(v)`, `js_pow(a; b)`, `js_max(a; b)`
 *   and `js_min(a; b)`: the `Math` functions of those names, after
 *   converting each argument to a number as `Math` does, which refuses a
 *   bigint where `Number()` converts one. `Math.max(a, b, c)` is
 *   `js_max(js_max(a; b); c)`.
 * - `js_neg(v)`, `js_sub(a; b)`, `js_mul(a; b)`, `js_div(a; b)`,
 *   `js_mod(a; b)`: `-v`, `a - b`, `a * b`, `a / b` and `a % b`.
 * - `js_index(v; n)`: `v[n]` for a non-negative integer `n`. A string gives
 *   its `n`th UTF-16 code unit, an array its `n`th element and an object its
 *   `"n"` key, and anything missing is `null`; jq refuses a string index.
 * - `js_join(v; separator)`: `v.join(separator)` on an array, with each
 *   element and the separator converted as `js_string` does and `null`
 *   elements as empty strings. A `v` that isn't an array has no `join` in
 *   JavaScript, so it throws.
 * - `js_lt(a; b)` and `js_le(a; b)`: `a < b` and `a <= b`. Two strings
 *   compare by UTF-16 code unit; otherwise both sides convert to numbers,
 *   and a `NaN` on either side makes both `false`. `a > b` is `js_lt(b; a)`.
 * - `js_eq(a; b)`: `a === b`, which converts nothing. It differs from jq's
 *   `==` in two ways: two equal bigints are equal, where `==` finds no two
 *   bigints equal, and two lists, objects or dates are an error, since
 *   JavaScript compares them by an identity a BXL value doesn't have.
 * - `js_spread(v)`: `[...v]`, the list a `for (const item of v)` goes through:
 *   an array's elements, or a string's characters by code point. Anything
 *   else is an error, as it is in JavaScript, where jq's `v[]` would go
 *   through an object's values.
 *
 * The operators and comparisons convert each side to a primitive as
 * JavaScript does and then apply JavaScript's own operator, so its numeric,
 * string and bigint rules hold by construction.
 *
 * Two kinds of field value aren't JSON, and follow JavaScript too:
 *
 * - A `Date` (`DateField`, `DateTimeField`) is truthy, and converts to a
 *   number as its epoch milliseconds, so `js_round` of one is
 *   `Math.round(date)`. Its string form depends on the host time zone, which
 *   indexing and a viewer's browser don't share, so `js_string` of one, and
 *   `js_add` with one, throw rather than give a value that varies by host.
 * - A `bigint` (`BigIntegerField`) prints as its digits and concatenates with
 *   a string, adds to another `bigint`, and throws where JavaScript throws a
 *   `TypeError`: added to a number and passed to `Math.round`.
 *
 * `js_string` and `js_join` walk arrays element by element rather than calling
 * `String()` or `join` on them, so the Date refusal reaches a Date nested inside an
 * array: `String([date])` would quietly give the host-zone string.
 */
import {
  type BareNativeFilter,
  wrapBareNativeFilters,
} from '../../jqtools/evaluate/filters/lib/nativeFilter.ts';
import { JqEvaluateError } from '../../jqtools/errors.ts';
import {
  chargeAllocation,
  chargeWork,
  sizeOfArraySlots,
  sizeOfString,
  sizeOfStringArray,
} from '../../jqtools/evaluate/runtimeState.ts';

// By brand rather than `instanceof`, so a Date from another realm counts.
function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

/**
 * Array.prototype.join: null and undefined elements print as "". The result
 * is charged against the allocation limit each time its length doubles, so a
 * long separator repeated over a long array stops at the limit instead of
 * growing past what a string can hold.
 */
function jsJoin(values: unknown[], separator: string): string {
  let out = '';
  let nextCharge = 64 * 1024;
  for (let index = 0; index < values.length; index++) {
    if (index > 0) {
      out += separator;
    }
    const element = values[index];
    if (element !== null && element !== undefined) {
      out += jsString(element);
    }
    if (out.length >= nextCharge) {
      chargeAllocation(sizeOfString(out.length));
      nextCharge = out.length * 2;
    }
  }
  return out;
}

/** ECMAScript ToString over BXL values. */
function jsString(value: unknown): string {
  if (isDate(value)) {
    throw new JqEvaluateError(
      "a Date's JavaScript string form depends on the host time zone, so it " +
        'has no reproducible value',
    );
  }
  if (Array.isArray(value)) {
    return jsJoin(value, ',');
  }
  if (value !== null && typeof value === 'object') {
    return '[object Object]';
  }
  return String(value);
}

/**
 * ECMAScript ToPrimitive: arrays and objects via toString, and a Date via
 * valueOf under the number hint, via toString otherwise.
 */
function jsPrimitive(value: unknown, hint: 'default' | 'number'): unknown {
  if (hint === 'number' && isDate(value)) {
    return value.getTime();
  }
  return value !== null && typeof value === 'object' ? jsString(value) : value;
}

/** ECMAScript ToNumber over BXL values, which refuses a bigint. */
function jsNumber(value: unknown): number {
  const primitive = jsPrimitive(value, 'number');
  if (typeof primitive === 'bigint') {
    throw new JqEvaluateError('Cannot convert a BigInt value to a number');
  }
  return Number(primitive);
}

/**
 * Applies one of JavaScript's own operators to two values after ECMAScript
 * ToPrimitive, so the operator does the rest exactly as JavaScript does:
 * ToNumeric, the bigint rules, string comparison by code unit, and the
 * `TypeError` and `RangeError` it throws, reported as evaluation errors.
 */
function jsOperator(
  left: unknown,
  right: unknown,
  operator: (a: any, b: any) => unknown,
): unknown {
  const a = jsPrimitive(left, 'number');
  const b = jsPrimitive(right, 'number');
  try {
    return operator(a, b);
  } catch (error) {
    throw new JqEvaluateError((error as Error).message);
  }
}

const bareNativeFilters: Record<string, BareNativeFilter> = {
  *'js_truthy/1'(_input, value) {
    yield Boolean(value);
  },
  *'js_string/1'(_input, value) {
    yield jsString(value);
  },
  *'js_add/2'(_input, left, right) {
    const a = jsPrimitive(left, 'default');
    const b = jsPrimitive(right, 'default');
    if (typeof a === 'string' || typeof b === 'string') {
      yield jsString(a) + jsString(b);
    } else if (typeof a === 'bigint' && typeof b === 'bigint') {
      yield a + b;
    } else if (typeof a === 'bigint' || typeof b === 'bigint') {
      throw new JqEvaluateError(
        'Cannot mix BigInt and other types, use explicit conversions',
      );
    } else {
      yield jsNumber(a) + jsNumber(b);
    }
  },
  *'js_round/1'(_input, value) {
    yield Math.round(jsNumber(value));
  },
  *'js_number/1'(_input, value) {
    yield Number(jsPrimitive(value, 'number'));
  },
  *'js_neg/1'(_input, value) {
    yield jsOperator(value, null, (a) => -a);
  },
  *'js_sub/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a - b);
  },
  *'js_mul/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a * b);
  },
  *'js_div/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a / b);
  },
  *'js_mod/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a % b);
  },
  *'js_floor/1'(_input, value) {
    yield Math.floor(jsNumber(value));
  },
  *'js_ceil/1'(_input, value) {
    yield Math.ceil(jsNumber(value));
  },
  *'js_abs/1'(_input, value) {
    yield Math.abs(jsNumber(value));
  },
  *'js_pow/2'(_input, base, exponent) {
    yield Math.pow(jsNumber(base), jsNumber(exponent));
  },
  *'js_max/2'(_input, left, right) {
    yield Math.max(jsNumber(left), jsNumber(right));
  },
  *'js_min/2'(_input, left, right) {
    yield Math.min(jsNumber(left), jsNumber(right));
  },
  *'js_index/2'(_input, value, index) {
    // A string, an array and an object all index as JavaScript does, so
    // `name[0]` is the first UTF-16 code unit of a string. A missing
    // element, or an index into `null`, is `null`. Only an own property is
    // read, as jq paths do, so no index reaches a prototype or a getter.
    if (!Number.isInteger(index) || (index as number) < 0) {
      throw new JqEvaluateError('js_index takes a non-negative integer index');
    }
    if (value == null) {
      yield null;
      return;
    }
    const target = Object(value);
    yield Object.hasOwn(target, index as number)
      ? (target[index as number] ?? null)
      : null;
  },
  *'js_spread/1'(_input, value) {
    if (Array.isArray(value)) {
      chargeAllocation(sizeOfArraySlots(value.length));
    } else if (typeof value === 'string') {
      // One string for each character, many times the size of the text.
      chargeAllocation(sizeOfStringArray(value.length, value.length));
    } else {
      throw new JqEvaluateError('js_spread takes an array or a string');
    }
    chargeWork(value.length);
    yield [...value];
  },
  *'js_join/2'(_input, value, separator) {
    if (!Array.isArray(value)) {
      throw new JqEvaluateError('js_join takes an array');
    }
    yield jsJoin(value, jsString(separator));
  },
  *'js_lt/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a < b);
  },
  *'js_le/2'(_input, left, right) {
    yield jsOperator(left, right, (a, b) => a <= b);
  },
  *'js_eq/2'(_input, left, right) {
    if (isObject(left) && isObject(right)) {
      throw new JqEvaluateError(
        'js_eq cannot compare two objects, which JavaScript compares by identity',
      );
    }
    yield left === right;
  },
};

export const jsSemanticsNativeFilters =
  wrapBareNativeFilters(bareNativeFilters);
