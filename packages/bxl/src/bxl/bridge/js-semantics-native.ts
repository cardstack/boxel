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
 * a BXL program can hold. BXL has no `undefined`: a field the JavaScript read
 * as `undefined` reads as `null` here, so it coerces as `null` does.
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
 * The values arrive through the card-input view, whose arrays and objects are
 * proxies, so the conversions read elements explicitly instead of handing the
 * value to `String()` and trusting the proxy to answer `toString`.
 */
import {
  type BareNativeFilter,
  wrapBareNativeFilters,
} from '../../jqtools/evaluate/filters/lib/nativeFilter.ts';

/** ECMAScript ToString over BXL values. */
function jsString(value: unknown): string {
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

/** ECMAScript ToPrimitive with no hint: arrays and objects via toString. */
function jsPrimitive(value: unknown): unknown {
  return value !== null && typeof value === 'object' ? jsString(value) : value;
}

/** ECMAScript ToNumber over BXL values. */
function jsNumber(value: unknown): number {
  return Number(jsPrimitive(value));
}

const bareNativeFilters: Record<string, BareNativeFilter> = {
  *'js_truthy/1'(_input, value) {
    yield Boolean(value);
  },
  *'js_string/1'(_input, value) {
    yield jsString(value);
  },
  *'js_add/2'(_input, left, right) {
    const a = jsPrimitive(left);
    const b = jsPrimitive(right);
    yield typeof a === 'string' || typeof b === 'string'
      ? jsString(a) + jsString(b)
      : jsNumber(a) + jsNumber(b);
  },
  *'js_round/1'(_input, value) {
    yield Math.round(jsNumber(value));
  },
};

export const jsSemanticsNativeFilters =
  wrapBareNativeFilters(bareNativeFilters);
