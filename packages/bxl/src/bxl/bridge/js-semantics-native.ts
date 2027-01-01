/**
 * The JavaScript-semantics builtins: `js_truthy`, `js_string`, `js_add`,
 * `js_round`, `js_number`, the arithmetic operators `js_neg`, `js_sub`,
 * `js_mul`, `js_div` and `js_mod`, the comparisons `js_lt`, `js_le` and
 * `js_eq`, `js_index` for a computed key, `js_length` for `.length`,
 * `js_spread` for a spread or a `for…of`, the type tests `js_typeof` and
 * `js_is_date`, the list methods `js_join`,
 * `js_flat` and `js_sort`, `js_slice`, `js_includes`, `js_index_of` and the
 * string methods, the number tests and formats, and `js_date` with the date
 * methods.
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
 * - `js_null`: `null`. Every other `null` in a formula an evaluator follows
 *   `undefined` through (`UndefinedReads`) stands for `undefined`.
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
 * - `js_floor(v)`, `js_ceil(v)`, `js_trunc(v)`, `js_abs(v)`, `js_pow(a; b)`,
 *   `js_max(a; b)` and `js_min(a; b)`: the `Math` functions of those names,
 *   after converting each argument to a number as `Math` does, which refuses a
 *   bigint where `Number()` converts one. `Math.max(a, b, c)` is
 *   `js_max(js_max(a; b); c)`.
 * - `js_parse_float(v)`: `parseFloat(v)`, the number at the start of `v`'s
 *   string form.
 * - `js_is_nan(v)` and `js_is_finite(v)`: the global `isNaN` and `isFinite`,
 *   which convert `v` to a number first. `js_number_is_nan(v)` and
 *   `js_number_is_finite(v)`: `Number.isNaN` and `Number.isFinite`, which are
 *   false for anything that isn't a number.
 * - `js_typeof(v)`: `typeof v`. It is "object" for `null`, which may stand for
 *   an `undefined`, so the translator compares it only with the types neither
 *   of them has.
 * - `js_is_date(v)`: `v instanceof Date`, which is true for an invalid date.
 * - `js_neg(v)`, `js_sub(a; b)`, `js_mul(a; b)`, `js_div(a; b)`,
 *   `js_mod(a; b)`: `-v`, `a - b`, `a * b`, `a / b` and `a % b`.
 * - `js_index(v; key)`: `v[key]`, with the key converted as `js_string` does.
 *   A string gives its `n`th UTF-16 code unit, an array its `n`th element and
 *   an object its `"n"` key; jq refuses a string index and a key of another
 *   type. Only a property of the value's own is read, so a missing key, and
 *   an inherited name such as `toString`, is `null`.
 * - `js_join(v; separator)`: `v.join(separator)` on an array, with each
 *   element and the separator converted as `js_string` does and `null`
 *   elements as empty strings. A `v` that isn't an array has no `join` in
 *   JavaScript, so it throws.
 * - `js_spread(v)`: `[...v]`, the list a `for (const item of v)` goes through.
 *   An array gives its elements and a string its code points. Anything else,
 *   `null` included, can't be spread, so it throws, where jq's `v[]` would go
 *   through an object's values.
 * - `js_flat(v; depth)`: `v.flat(depth)` on an array.
 * - `js_sort(v)`: `v.sort()` on a copy of an array, which compares elements as
 *   `js_string` converts them, by UTF-16 code unit. A `null` element sorts as
 *   the text "null".
 * - `js_sort(v; keys; order)`: `v.sort(comparator)` on a copy of an array, for
 *   a comparator that compares keys. `keys` holds a list of keys for each
 *   element, and `order` says how to compare them, as the comparator would
 *   with `a` and `b` for the keys: `"a - b"`, `"a < b"`, for the `-1`, `1` or
 *   `0` that `<` and `>` give, or `"a.localeCompare(b)"`. Swapping `a` and `b`
 *   reverses one, and `" || "` joins one for each key. `localeCompare` is
 *   en-US's, wherever the formula runs, and throws unless `a` is a string.
 * - `js_length(v)`: `v.length`. A string gives its UTF-16 length and an array
 *   its number of elements. An object gives its own `length` field, and
 *   anything else has none, so it is `null`.
 * - `js_slice(v; start; end)`, `js_includes(v; search; from)` and
 *   `js_index_of(v; search; from)`, whose last argument may be left out: the
 *   methods strings and arrays both have, by the kind of `v`. JavaScript looks
 *   for an object in an array by identity, which BXL doesn't keep, so the last
 *   two refuse to look for one in an array that holds any. They also refuse to
 *   look for `null` in an array that holds one, since the `null` may stand for
 *   an omitted field, whose `undefined` JavaScript wouldn't find there.
 * - `js_trim(v)`, `js_upper(v)`, `js_lower(v)`, `js_substring(v; start; end)`,
 *   `js_split(v; separator; limit)`, `js_starts_with(v; search; position)`,
 *   `js_ends_with(v; search; end)`, `js_pad_start(v; length; fill)` and
 *   `js_replace(v; search; replacement)`: `trim`, `toUpperCase`,
 *   `toLowerCase`, `substring`, `split`, `startsWith`, `endsWith`, `padStart`
 *   and `replace` on a string. The last argument may be left out, except
 *   `js_replace`'s. A search is always text, never a regular expression.
 * - `js_to_fixed(v; digits)`: `v.toFixed(digits)` on a number, and
 *   `js_to_locale_string(v)`: `v.toLocaleString('en-US')` on a number, a
 *   bigint or a string. Any other locale would have to be the host's.
 * - `js_date(v)`: `new Date(v)`, as a `Date`. See `jsDate` for the text it
 *   takes.
 * - `js_date_utc([year, month, …])`: `Date.UTC(year, month, …)`.
 * - `js_get_time(v)`, `js_to_iso_string(v)` and `js_get_utc_full_year(v)`,
 *   `_month`, `_date`, `_day`, `_hours`, `_minutes`, `_seconds` and
 *   `_milliseconds`: `getTime`, `toISOString` and the `getUTC…` methods on a
 *   date. An invalid date gives `NaN`, and `js_to_iso_string` throws, as
 *   JavaScript does. The methods that read the host's time zone have no
 *   builtin.
 * - `js_lt(a; b)` and `js_le(a; b)`: `a < b` and `a <= b`. Two strings
 *   compare by UTF-16 code unit; otherwise both sides convert to numbers,
 *   and a `NaN` on either side makes both `false`. `a > b` is `js_lt(b; a)`.
 * - `js_eq(a; b)`: `a === b`, which converts nothing. It differs from jq's
 *   `==` in two ways: two equal bigints are equal, where `==` finds no two
 *   bigints equal, and two lists, objects or dates are an error, since
 *   JavaScript compares them by an identity a BXL value doesn't have.
 *
 * A method converts its arguments as JavaScript does and then calls
 * JavaScript's own. Called on `null` it gives `null`, as optional chaining
 * does. A value of any other kind without the method throws. A `null` argument
 * is JavaScript's `null`, never one left out: `js_slice(v; 0; null)` is empty,
 * as `v.slice(0, null)` is.
 *
 * The operators and comparisons convert each side to a primitive as
 * JavaScript does and then apply JavaScript's own operator, so its numeric,
 * string and bigint rules hold by construction.
 *
 * Two kinds of field value aren't JSON, and follow JavaScript too:
 *
 * - A `Date` (`DateField`, `DateTimeField`) is truthy, and converts to a
 *   number as its epoch milliseconds, so `js_round` of one is
 *   `Math.round(date)`. Its string form is JavaScript's, in the host's time
 *   zone, as the body this stands for gives. A stored date is midnight in that
 *   zone, so in any other the text could name the day before.
 * - A `bigint` (`BigIntegerField`) prints as its digits and concatenates with
 *   a string, adds to another `bigint`, and throws where JavaScript throws a
 *   `TypeError`: added to a number and passed to `Math.round`.
 *
 * `js_string` and `js_join` walk arrays element by element rather than calling
 * `String()` or `join` on them, so a long result is charged as it is built.
 */
import {
  type BareNativeFilter,
  wrapBareNativeFilters,
} from '../../jqtools/evaluate/filters/lib/nativeFilter.ts';
import { JqEvaluateError } from '../../jqtools/errors.ts';
import {
  chargeAllocation,
  chargeCaseMapping,
  chargeSort,
  chargeStringScan,
  chargeWork,
  sizeOfArraySlots,
  sizeOfString,
  sizeOfStringArray,
} from '../../jqtools/evaluate/runtimeState.ts';
import { countSplitPieces } from '../../jqtools/evaluate/utils/utils.ts';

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
 * growing past what a string can hold. Each element is charged as work, since
 * one builtin can convert the same array many times.
 */
function jsJoin(values: unknown[], separator: string): string {
  chargeWork(values.length);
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
    return Date.prototype.toString.call(value);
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

// The date strings ECMAScript defines whose instant doesn't depend on the
// host's time zone: a date alone, which is midnight UTC, and a date and time
// with `Z` or an offset. ECMAScript has no year `-000000`, which engines read
// by rules of their own. Each part has a fixed or capped length, so a match
// takes constant time however long the text is.
const ZONED_DATE =
  /^(?!-0{6})(\d{4}|[+-]\d{6})(?:-(\d\d)(?:-(\d\d))?)?(?:T\d\d:\d\d(?::(\d\d)(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d))?$/;

/**
 * Whether `text`, in `ZONED_DATE`'s form, names a day its month doesn't have,
 * such as `2026-02-30`, a second past 59, or a fraction of a second past
 * `24:00:00`. ECMAScript defines none of them, so one engine gives an invalid
 * date and another the time that far on.
 */
function enginesDisagreeOn(text: string): boolean {
  const [match, year, month, day, second] = ZONED_DATE.exec(text) ?? [];
  if (match === undefined) {
    return false;
  }
  if (Number(second) > 59 || /T24:00:00\.0*[1-9]/.test(match)) {
    return true;
  }
  // Day 0 of the next month is this month's last.
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(Number(year), Number(month), 0);
  // Every engine finds a day past 31 invalid.
  return Number(day) <= 31 && Number(day) > lastDay.getUTCDate();
}

// The text `String(date)` prints, for a year of four digits that JavaScript
// reads back as itself. The offset fixes the instant.
const PRINTED_DATE =
  /^([A-Z][a-z]{2}) ([A-Z][a-z]{2}) (\d\d) ([1-9]\d{3}) (\d\d:\d\d:\d\d) GMT([+-])(\d\d)(\d\d) \([^()]*\)$/;

/**
 * Whether `text` is what a date at the instant `date` prints in the zone the
 * text names, so not a day its month doesn't have, or the wrong day's name.
 */
function isPrintedDate(text: string, date: Date): boolean {
  const [match, weekday, month, day, year, time, sign, hours, minutes] =
    PRINTED_DATE.exec(text) ?? [];
  if (match === undefined) {
    return false;
  }
  const offset = (Number(hours) * 60 + Number(minutes)) * 60_000;
  const local = new Date(date.getTime() + (sign === '-' ? -offset : offset));
  return (
    local.toUTCString() === `${weekday}, ${day} ${month} ${year} ${time} GMT`
  );
}

/**
 * `new Date(value)`. Text in any other form than `ZONED_DATE`'s, or the one a
 * date prints as, is read in the host's time zone, or by rules each JavaScript
 * engine sets for itself, so it throws unless JavaScript finds no date in it, which gives an invalid date.
 * So does text that `enginesDisagreeOn`.
 */
function jsDate(value: unknown): Date {
  const primitive = jsPrimitive(value, 'number');
  if (typeof primitive !== 'string') {
    return new Date(jsNumber(primitive));
  }
  chargeWork(primitive.length);
  if (enginesDisagreeOn(primitive)) {
    throw new JqEvaluateError(
      'JavaScript engines read a day its month does not have, a second past ' +
        '59, or a time past 24:00:00 differently, so the date has no ' +
        'reproducible value',
    );
  }
  const date = new Date(primitive);
  if (
    !Number.isNaN(date.getTime()) &&
    !ZONED_DATE.test(primitive) &&
    !isPrintedDate(primitive, date)
  ) {
    throw new JqEvaluateError(
      'a date written without a time zone depends on the host time zone, so ' +
        'it has no reproducible value; write it as 2026-01-31 or ' +
        '2026-01-31T09:00:00Z',
    );
  }
  return date;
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

// The kinds of value a method is called on.
const RECEIVERS = {
  string: {
    is: (value: unknown) => typeof value === 'string',
    named: 'a string',
  },
  number: {
    is: (value: unknown) => typeof value === 'number',
    named: 'a number',
  },
  date: { is: isDate, named: 'a date' },
};

// The methods with a builtin, on a string unless `on` says otherwise, some of
// which an array has too, and how each converts its arguments. The arguments
// past `required` may be left out, and each number of arguments is a builtin
// of its own.
const METHODS: Record<
  string,
  {
    method: string;
    on?: keyof typeof RECEIVERS;
    args?: ((value: unknown) => unknown)[];
    required?: number;
    // How to convert the arguments when the value is an array. Without it, an
    // array doesn't have the method.
    arrayArgs?: ((value: unknown, array: unknown[]) => unknown)[];
    // Charges for what the method builds from a string, before it runs, when
    // the result can be larger than the string and its arguments.
    charge?: (text: string, ...converted: any[]) => void;
  }
> = {
  js_trim: { method: 'trim' },
  js_upper: { method: 'toUpperCase', charge: chargeCaseMapping },
  js_lower: { method: 'toLowerCase', charge: chargeCaseMapping },
  js_slice: {
    method: 'slice',
    args: [jsNumber, jsNumber],
    required: 1,
    arrayArgs: [jsNumber, jsNumber],
  },
  js_substring: {
    method: 'substring',
    args: [jsNumber, jsNumber],
    required: 1,
  },
  js_split: {
    method: 'split',
    args: [jsString, jsNumber],
    required: 1,
    charge: (text, separator: string, limit?: number) =>
      chargeAllocation(
        sizeOfStringArray(
          Math.min(
            countSplitPieces(text, separator),
            limit === undefined ? Infinity : limit >>> 0,
          ),
          text.length,
        ),
      ),
  },
  js_includes: {
    method: 'includes',
    args: [jsString, jsNumber],
    required: 1,
    arrayArgs: [searchable, jsNumber],
  },
  js_index_of: {
    method: 'indexOf',
    args: [jsString, jsNumber],
    required: 1,
    arrayArgs: [searchable, jsNumber],
  },
  js_starts_with: {
    method: 'startsWith',
    args: [jsString, jsNumber],
    required: 1,
  },
  js_ends_with: {
    method: 'endsWith',
    args: [jsString, jsNumber],
    required: 1,
  },
  js_pad_start: {
    method: 'padStart',
    args: [jsNumber, jsString],
    required: 1,
    charge: (text, length: number, fill?: string) => {
      if (length > text.length && fill !== '') {
        chargeAllocation(sizeOfString(length));
      }
    },
  },
  js_replace: {
    method: 'replace',
    args: [jsString, jsString],
    required: 2,
    charge: (text, search: string, replacement: string) =>
      chargeAllocation(sizeOfString(replacedLength(text, search, replacement))),
  },
  // At most 100 decimals after 22 digits, so there is nothing to charge.
  js_to_fixed: {
    method: 'toFixed',
    on: 'number',
    args: [jsNumber],
    required: 1,
  },
  js_get_time: { method: 'getTime', on: 'date' },
  js_to_iso_string: { method: 'toISOString', on: 'date' },
  js_get_utc_full_year: { method: 'getUTCFullYear', on: 'date' },
  js_get_utc_month: { method: 'getUTCMonth', on: 'date' },
  js_get_utc_date: { method: 'getUTCDate', on: 'date' },
  js_get_utc_day: { method: 'getUTCDay', on: 'date' },
  js_get_utc_hours: { method: 'getUTCHours', on: 'date' },
  js_get_utc_minutes: { method: 'getUTCMinutes', on: 'date' },
  js_get_utc_seconds: { method: 'getUTCSeconds', on: 'date' },
  js_get_utc_milliseconds: { method: 'getUTCMilliseconds', on: 'date' },
};

/**
 * The length of `text.replace(search, replacement)`. A replacement can hold
 * any number of `$&`, `` $` `` and `$'`, each standing for part of `text`.
 */
function replacedLength(
  text: string,
  search: string,
  replacement: string,
): number {
  const at = text.indexOf(search);
  if (at === -1) return text.length;
  const patterns: Record<string, number> = {
    $: 1,
    '&': search.length,
    '`': at,
    "'": text.length - at - search.length,
  };
  let length = text.length - search.length + replacement.length;
  for (
    let i = replacement.indexOf('$');
    i !== -1;
    i = replacement.indexOf('$', i + 2)
  ) {
    const inserted = patterns[replacement[i + 1]];
    if (inserted !== undefined) length += inserted - 2;
  }
  return length;
}

/** A value to look for in an array. No object equals a primitive. */
function searchable(value: unknown, array: unknown[]): unknown {
  if (isObject(value) && array.some(isObject)) {
    throw new JqEvaluateError(
      'JavaScript looks for an object in an array by identity, which BXL ' +
        "doesn't keep",
    );
  }
  if (value === null && array.includes(null)) {
    throw new JqEvaluateError(
      'JavaScript tells `undefined` from `null` in an array, which BXL ' +
        "doesn't",
    );
  }
  return value;
}

function methodFilters(): Record<string, BareNativeFilter> {
  const filters: Record<string, BareNativeFilter> = {};
  for (const [
    name,
    { method, on = 'string', args = [], required = 0, arrayArgs, charge },
  ] of Object.entries(METHODS)) {
    const receiver = RECEIVERS[on];
    for (let count = required; count <= args.length; count++) {
      filters[`${name}/${count + 1}`] = function* (_input, value, ...given) {
        if (value == null) {
          yield null;
          return;
        }
        let converted: unknown[];
        if (receiver.is(value)) {
          converted = given.map((arg, i) => args[i](arg));
          charge?.(value as string, ...converted);
        } else if (arrayArgs && Array.isArray(value)) {
          chargeWork(value.length);
          converted = given.map((arg, i) => arrayArgs[i](arg, value));
        } else {
          throw new JqEvaluateError(
            `${name} takes ${receiver.named}${arrayArgs ? ' or an array' : ''}`,
          );
        }
        try {
          yield (value as any)[method](...converted);
        } catch (error) {
          // Padding past the longest string JavaScript holds, more decimals
          // than `toFixed` takes, or `toISOString` on an invalid date.
          throw new JqEvaluateError((error as Error).message);
        }
      };
    }
  }
  return filters;
}

// What `toLocaleString('en-US')` formats a number with. Building one costs far
// more than formatting with it.
const EN_US = new Intl.NumberFormat('en-US');

/**
 * `values.flat(depth)`, added to `out`. One list can sit in another any number
 * of times, so what it builds can be far larger than what it is given: it is
 * charged each time its length doubles, and the elements visited as work.
 */
function flatten(values: unknown[], depth: number, out: unknown[]): unknown[] {
  chargeWork(values.length + 1);
  for (const element of values) {
    if (depth >= 1 && Array.isArray(element)) {
      flatten(element, depth - 1, out);
      continue;
    }
    if (out.length >= 1024 && (out.length & (out.length - 1)) === 0) {
      chargeAllocation(sizeOfArraySlots(out.length * 2));
    }
    out.push(element);
  }
  return out;
}

/**
 * `convert` for each of a sort's elements, before it compares any. The text a
 * list converts to can be long, and one list can be many elements, so the text
 * made so far is charged as it grows.
 */
function sortKeys<T>(values: unknown[], convert: (value: unknown) => T): T[] {
  let made = 0;
  return values.map((value) => {
    chargeWork(1);
    const key = convert(value);
    if (typeof key === 'string' && typeof value !== 'string') {
      made += sizeOfString(key.length);
      chargeAllocation(made);
    }
    return key;
  });
}

function byLess(a: any, b: any): number {
  chargeStringScan(a);
  return a < b ? -1 : b < a ? 1 : 0;
}

// The collation is pinned, so a sort doesn't depend on where it runs.
let collator: Intl.Collator | undefined;

function byLocale(a: unknown, b: unknown): number {
  if (typeof a !== 'string') {
    throw new JqEvaluateError('localeCompare is called on a string');
  }
  const other = jsString(b);
  // A comparison takes about 200ns, then 2ns for each character up to where
  // the strings differ, or as much as 80ns for a combining mark.
  chargeWork(4 + (Math.min(a.length, other.length) >> 1));
  collator ??= new Intl.Collator('en-US');
  return collator.compare(a, other);
}

// How `js_sort` compares two keys, and what it converts each key to first.
const KEY_ORDERS: Record<
  string,
  {
    convert: (key: unknown) => unknown;
    compare: (a: any, b: any) => number | bigint;
  }
> = {
  'a - b': {
    convert: (key) => {
      const primitive = jsPrimitive(key, 'number');
      if (typeof primitive === 'string') {
        // `Number` reads a long numeral whole, at about 3ns a character.
        chargeWork(primitive.length >> 4);
      }
      return typeof primitive === 'bigint' ? primitive : Number(primitive);
    },
    compare: (a, b) => a - b,
  },
  'a < b': { convert: (key) => jsPrimitive(key, 'number'), compare: byLess },
  'a.localeCompare(b)': { convert: (key) => key, compare: byLocale },
};
for (const [order, { convert, compare }] of Object.entries(KEY_ORDERS)) {
  const reversed = order.replace(/[ab]\b/g, (name) =>
    name === 'a' ? 'b' : 'a',
  );
  KEY_ORDERS[reversed] = { convert, compare: (a, b) => compare(b, a) };
}

/** Sorts by keys as `Array.prototype.sort` does with a comparator of them. */
function sortByKeys(values: unknown[], keys: unknown, order: unknown) {
  const orders = String(order)
    .split(' || ')
    .map((name) => {
      if (!Object.hasOwn(KEY_ORDERS, name)) {
        throw new JqEvaluateError(
          `js_sort has no order ${JSON.stringify(name)}`,
        );
      }
      return KEY_ORDERS[name];
    });
  if (
    !Array.isArray(keys) ||
    keys.length !== values.length ||
    !keys.every((row) => Array.isArray(row) && row.length === orders.length)
  ) {
    throw new JqEvaluateError('js_sort takes a list of keys for each element');
  }
  if (values.length < 2) {
    return [...values];
  }
  const columns = orders.map(({ convert }, column) =>
    sortKeys(
      keys.map((row) => row[column]),
      convert,
    ),
  );
  chargeSort(values.length);
  const positions = values.map((_, position) => position);
  try {
    positions.sort((a, b) => {
      let result: number | bigint = 0;
      for (let i = 0; i < orders.length && !result; i++) {
        chargeWork(1);
        result = orders[i].compare(columns[i][a], columns[i][b]);
      }
      // JavaScript converts what a comparator returns, and refuses a bigint.
      return result as number;
    });
  } catch (error) {
    // Bigints, which don't mix with numbers and can't be a sort's answer.
    if (error instanceof TypeError) {
      throw new JqEvaluateError(error.message);
    }
    throw error;
  }
  return positions.map((position) => values[position]);
}

/** The array a list method is called on, or `null` for `null`. */
function listOf(value: unknown, name: string): unknown[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) {
    throw new JqEvaluateError(`${name} takes an array`);
  }
  chargeWork(value.length);
  return value;
}

const bareNativeFilters: Record<string, BareNativeFilter> = {
  ...methodFilters(),
  *'js_null/0'() {
    yield null;
  },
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
  *'js_trunc/1'(_input, value) {
    yield Math.trunc(jsNumber(value));
  },
  *'js_parse_float/1'(_input, value) {
    yield parseFloat(jsString(value));
  },
  *'js_is_nan/1'(_input, value) {
    yield Number.isNaN(jsNumber(value));
  },
  *'js_is_finite/1'(_input, value) {
    yield Number.isFinite(jsNumber(value));
  },
  *'js_number_is_nan/1'(_input, value) {
    yield Number.isNaN(value);
  },
  *'js_number_is_finite/1'(_input, value) {
    yield Number.isFinite(value);
  },
  *'js_typeof/1'(_input, value) {
    yield typeof value;
  },
  *'js_is_date/1'(_input, value) {
    yield isDate(value);
  },
  *'js_to_locale_string/1'(_input, value) {
    if (value == null || typeof value === 'string') {
      // A string's own `toLocaleString` gives the string.
      yield value ?? null;
      return;
    }
    if (typeof value !== 'number' && typeof value !== 'bigint') {
      throw new JqEvaluateError(
        'js_to_locale_string takes a number or a string',
      );
    }
    yield EN_US.format(value);
  },
  *'js_date/1'(_input, value) {
    yield jsDate(value);
  },
  *'js_date_utc/1'(_input, parts) {
    if (!Array.isArray(parts)) {
      throw new JqEvaluateError('js_date_utc takes a list');
    }
    // A year, a month, a day, hours, minutes, seconds and milliseconds.
    const [year, ...rest] = parts.slice(0, 7).map(jsNumber);
    yield Date.UTC(year, ...rest);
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
  *'js_index/2'(_input, value, key) {
    // A string, an array and an object all index as JavaScript does, so
    // `name[0]` is the first UTF-16 code unit of a string. A missing
    // element, or an index into `null`, is `null`. Only an own property is
    // read, as jq paths do, so no key reaches a prototype.
    if (value == null) {
      yield null;
      return;
    }
    const target = Object(value);
    const property = jsString(key);
    yield Object.hasOwn(target, property) ? (target[property] ?? null) : null;
  },
  *'js_length/1'(_input, value) {
    // Only an own property is read, as in `js_index`, so a primitive that
    // isn't a string gives `null`.
    const target = value == null ? {} : Object(value);
    yield Object.hasOwn(target, 'length') ? (target.length ?? null) : null;
  },
  *'js_join/2'(_input, value, separator) {
    if (!Array.isArray(value)) {
      throw new JqEvaluateError('js_join takes an array');
    }
    yield jsJoin(value, jsString(separator));
  },
  *'js_spread/1'(_input, value) {
    if (typeof value === 'string') {
      chargeAllocation(sizeOfStringArray(value.length, value.length));
    } else if (!Array.isArray(value)) {
      throw new JqEvaluateError('js_spread takes a list or a string');
    }
    chargeWork(value.length);
    yield [...value];
  },
  *'js_flat/2'(_input, value, depth) {
    const list = listOf(value, 'js_flat');
    yield list && flatten(list, jsNumber(depth), []);
  },
  *'js_sort/1'(_input, value) {
    const list = listOf(value, 'js_sort');
    if (!list || list.length < 2) {
      yield list && [...list];
      return;
    }
    const keys = sortKeys(list, jsString);
    chargeSort(list.length);
    yield list
      .map((_, position) => position)
      .sort((a, b) => byLess(keys[a], keys[b]))
      .map((position) => list[position]);
  },
  *'js_sort/3'(_input, value, keys, order) {
    const list = listOf(value, 'js_sort');
    yield list && sortByKeys(list, keys, order);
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
