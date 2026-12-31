import type { Item } from './utils/utils.ts';
import { access } from './utils/utils.ts';
import { LAZY_VIEW_TARGET } from './runtimeState.ts';

/**
 * On an object a host supplies, a function that says whether JavaScript reads
 * the named field as `undefined`. The formula itself reads `null` there. The
 * answer must evaluate nothing: it is asked for after the field was read.
 */
export const READS_UNDEFINED = Symbol('bxl.readsUndefined');

// Builtins that answer the same for `undefined` as for `null`. A translation
// compares `js_typeof` only with types that neither of them has.
const TESTS = new Set(['js_is_date/1', 'js_truthy/1', 'js_typeof/1']);
// These, and the ones that convert a list's `undefined` elements as they do
// `null` ones.
const IGNORES_ELEMENTS = new Set([
  ...TESTS,
  'js_index/2',
  'js_join/2',
  'js_length/1',
  'js_string/1',
]);

/**
 * Follows, through one run of a formula translated from JavaScript, the `null`
 * values that JavaScript saw as `undefined`, and records whether one reached
 * the formula's value (ADR 069 §1.3). It is bookkeeping beside the values: a
 * formula sees `null` and can't tell the two apart.
 *
 * A `null` stands for `undefined` when it was read from a field or an element
 * that isn't there, when a `js_*` builtin gives it, and when it is written in
 * the formula, since the translator writes `null` for a missing `return`, an
 * unset variable and the end of an optional chain. For a `null` that the
 * JavaScript wrote it gives `js_null`, which isn't followed.
 */
export class UndefinedReads {
  /** Whether an `undefined` reached the formula's value. */
  reached = false;
  /** Whether the formula's value is itself an `undefined`. */
  gaveUndefined = false;

  // For each list or object the formula built that holds an `undefined`, the
  // keys that do. The set is empty when only something nested in it does.
  readonly #slots = new WeakMap<object, Set<string>>();

  /** Reads `path` from an item's value, as the evaluator does without this. */
  readPath(item: Item, path: string[]): Item {
    let { value } = item;
    let fromUndefined = item.fromUndefined;
    for (const key of path) {
      const container = value;
      value = access(container, key);
      fromUndefined = value === null && this.isUndefined(container, key);
    }
    return { value, path: [...item.path, ...path], fromUndefined };
  }

  /** Whether JavaScript reads `undefined` where `container` gave `null`. */
  isUndefined(container: any, key: string | number): boolean {
    if (container === null || typeof container !== 'object') {
      return true;
    }
    if (this.#slots.get(container)?.has(String(key))) {
      return true;
    }
    const target = container[LAZY_VIEW_TARGET] ?? container;
    const readsUndefined = target[READS_UNDEFINED];
    return typeof readsUndefined === 'function'
      ? readsUndefined(String(key))
      : !Object.hasOwn(target, key) || target[key] === undefined;
  }

  /** Records what a list or object the formula built holds. */
  built(container: object, entries: Iterable<[string | number, Item]>): void {
    let slots: Set<string> | undefined;
    for (const [key, item] of entries) {
      if (item.fromUndefined) {
        (slots ??= new Set()).add(String(key));
      } else if (this.#holdsUndefined(item.value)) {
        slots ??= new Set();
      }
    }
    if (slots) {
      this.#slots.set(container, slots);
    }
  }

  /** Records what `+` made: for two lists, a list of the elements of both. */
  joined(left: unknown, right: unknown, value: unknown): void {
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      !Array.isArray(value) ||
      value.length !== left.length + right.length
    ) {
      return;
    }
    this.built(
      value,
      value.map((element, i): [number, Item] => [
        i,
        {
          value: element,
          path: [],
          fromUndefined:
            element == null &&
            (i < left.length
              ? this.isUndefined(left, i)
              : this.isUndefined(right, i - left.length)),
        },
      ]),
    );
  }

  /** The result of a builtin, given the arguments it was called with. */
  called(name: string, args: Item[], value: any): Item {
    if (!name.startsWith('js_')) {
      return { value, path: [] };
    }
    if (value === null) {
      // No operator gives `null`. A read or a method does, for a value that
      // isn't there, and passes the `undefined` on instead of converting it.
      // A read finds nothing for a key of `undefined`, as for one of `null`:
      // the translator rejects a table that has a key by either name.
      this.reached ||=
        name !== 'js_index/2' && args.slice(1).some((arg) => arg.fromUndefined);
      const fromUndefined =
        name !== 'js_index/2' ||
        this.isUndefined(args[0].value, String(args[1].value));
      return { value, path: [], fromUndefined };
    }
    if (!TESTS.has(name) && args.some((arg) => arg.fromUndefined)) {
      this.reached = true;
      if (name === 'js_date/1') {
        // `new Date(null)` is 1970, a date that looks like any other.
        return { value: new Date(NaN), path: [] };
      }
    }
    if (args.some((arg) => this.#holdsUndefined(arg.value))) {
      if (Array.isArray(value)) {
        // A copy of the list, in some order: which `null` was `undefined` is
        // no longer known, so each is taken for one.
        this.built(
          value,
          value.map((element, i): [number, Item] => [
            i,
            { value: element, path: [], fromUndefined: element === null },
          ]),
        );
        // The list itself is passed on, but a sort's keys are converted.
        this.reached ||= args
          .slice(1)
          .some((arg) => this.#holdsUndefined(arg.value));
      } else if (!IGNORES_ELEMENTS.has(name)) {
        this.reached = true;
      }
    }
    return { value, path: [] };
  }

  /** Records one of the formula's outputs. */
  returned(item: Item): void {
    this.gaveUndefined = Boolean(item.fromUndefined);
    this.reached ||= this.gaveUndefined || this.#holdsUndefined(item.value);
  }

  #holdsUndefined(value: unknown): boolean {
    return (
      value !== null && typeof value === 'object' && this.#slots.has(value)
    );
  }
}
