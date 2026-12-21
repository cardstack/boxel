/**
 * The JavaScript-semantics builtins: `js_truthy`, `js_string`, `js_add` and
 * `js_round`.
 *
 * They exist for computed fields translated from JavaScript `computeVia`
 * bodies. A translation has to give the value the JavaScript did, and BXL's
 * own rules differ from JavaScript's in exactly these places: jq truthiness
 * treats `0` and `""` as true, `tostring` prints arrays as JSON, `+` refuses a
 * number and a string together, and Excel's `ROUND` rounds halves away from
 * zero where `Math.round` rounds them up. The translator calls these instead.
 * Hand-written formulas are not expected to use them.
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
 * `js_string` walks arrays element by element rather than calling
 * `String()` on them, so the Date refusal reaches a Date nested inside an
 * array: `String([date])` would quietly give the host-zone string.
 */
import {
  type BareNativeFilter,
  wrapBareNativeFilters,
} from '../../jqtools/evaluate/filters/lib/nativeFilter.ts';
import { JqEvaluateError } from '../../jqtools/errors.ts';

// By brand rather than `instanceof`, so a Date from another realm counts.
function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]';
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
    // Array.prototype.join: null and undefined elements print as "".
    let out = '';
    for (let index = 0; index < value.length; index++) {
      if (index > 0) {
        out += ',';
      }
      const element = value[index];
      if (element !== null && element !== undefined) {
        out += jsString(element);
      }
    }
    return out;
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
};

export const jsSemanticsNativeFilters =
  wrapBareNativeFilters(bareNativeFilters);
