import { JqEvaluateError } from '../../errors.ts';
import { cannotIndexError, cannotSliceError } from '../evaluateErrors.ts';
import { compare } from '../compare.ts';
import type { RegexMatch } from './regex.ts';
import {
  chargeAllocation,
  chargeJsonEncoding,
  chargeSort,
  chargeWork,
  sizeOfNumberArray,
  sizeOfString,
  sizeOfValue,
} from '../runtimeState.ts';

export type EvaluateInput<T = any> = IterableIterator<T> | T[];
export type EvaluateOutput<T = any> = IterableIterator<T>;

export type PathItem = string | number | SliceAccessor;
export type Path = PathItem[];

export type SliceAccessor = { start: number | null; end: number | null };
export type NormalizedSliceAccessor = { start: number; end: number };

export function createSliceAccessor(
  start: number | null,
  end: number | null,
): SliceAccessor {
  return { start, end };
}

export function isSliceAccessor(val: any): val is SliceAccessor {
  return (
    val &&
    (val.start === null || Number.isInteger(val.start)) &&
    (val.end === null || Number.isInteger(val.end))
  );
}

export interface Item<T = any> {
  value: T;
  path: Path;
  // Set only while a run follows them (`UndefinedReads`): the value is `null`
  // where the JavaScript a formula was translated from saw `undefined`.
  fromUndefined?: boolean;
}

export type ItemIterator<T = any> = IterableIterator<Item<T>>;

export function createItem(value: any, path: Path = []) {
  return { value, path };
}

export function* generateItems(values: IterableIterator<any> | any[]) {
  for (const value of values) {
    yield createItem(value);
  }
}

export function* generateValues(items: ItemIterator | Item[]) {
  for (const item of items) {
    yield item.value;
  }
}

export function* generatePaths(items: ItemIterator | Item[]) {
  for (const item of items) {
    yield item.path;
  }
}

export function collectValues(items: ItemIterator | Item[]) {
  return Array.from(generateValues(items));
}

export const Type = {
  null: 'null',
  boolean: 'boolean',
  number: 'number',
  string: 'string',
  array: 'array',
  object: 'object',
} as const;

export type Type = (typeof Type)[keyof typeof Type];

export function typeOf(value: any): Type {
  if (Array.isArray(value)) return Type.array;
  if (value === null) return Type.null;
  return typeof value as Type;
}

export function isAtom(value: any) {
  const type = typeOf(value);
  return type !== 'array' && type !== 'object';
}

export function typesEqual(a: any, b: any) {
  return typeOf(a) === typeOf(b);
}

export function typesMatch(a: any, b: any, typeA: Type, typeB: Type = typeA) {
  return typeOf(a) === typeA && typeOf(b) === typeB;
}

export function typesMatchCommutative(
  a: any,
  b: any,
  typeA: Type,
  typeB: Type,
) {
  return typesMatch(a, b, typeA, typeB) || typesMatch(a, b, typeB, typeA);
}

export function typeIsOneOf(val: any, ...types: Type[]) {
  return types.some((type) => typeOf(val) === type);
}

export function someOfType(type: Type, ...args: any[]) {
  return args.some((arg) => typeOf(arg) === type);
}

export function* single<T>(val: T): IterableIterator<T> {
  yield val;
}

export function* many<T>(val: T[]): IterableIterator<T> {
  yield* val;
}

export function isPath(val: any): val is Path {
  return (
    Array.isArray(val) &&
    val.every((item: PathItem) => {
      switch (typeof item) {
        case 'string':
          return true;
        case 'number':
          // A fractional index names the element its integer part does.
          return Number.isFinite(item);
        case 'object':
          return isSliceAccessor(item);
        default:
          return false;
      }
    })
  );
}

export function isPaths(val: any): val is Path[] {
  return Array.isArray(val) && val.every((item) => isPath(item));
}

export function isTrue(val: any): boolean {
  return val !== null && val !== false;
}

/**
 * How many strings `str.split(separator)` returns, counted without splitting,
 * so a caller can check the output's size before it is allocated.
 */
export function countSplitPieces(str: string, separator: string): number {
  if (separator === '') return str.length;
  let pieces = 1;
  for (
    let at = str.indexOf(separator);
    at !== -1;
    at = str.indexOf(separator, at + separator.length)
  ) {
    pieces++;
  }
  return pieces;
}

export function repeatString(str: string, num: number): string | null {
  if (num <= 0) {
    return null;
  }
  const count = Math.floor(num);
  chargeAllocation(sizeOfString(str.length * count));
  return str.repeat(count);
}

// `..`: the value and everything inside it, each with its path, so that
// `path(..)` and `.. |= f` see where each value sits.
export function* recursiveDescent(item: Item): ItemIterator {
  yield item;
  const { value, path } = item;
  if (typeOf(value) === 'object') {
    for (const [key, child] of Object.entries(value)) {
      yield* recursiveDescent(createItem(child, [...path, key]));
    }
  } else if (typeOf(value) === 'array') {
    for (let i = 0; i < value.length; i++) {
      yield* recursiveDescent(createItem(value[i], [...path, i]));
    }
  }
}

export function toString(val: any): string {
  switch (typeOf(val)) {
    case Type.null:
      return 'null';
    case Type.boolean:
    case Type.number:
      return val.toString();
    case Type.string:
      return val;
    case Type.array:
    case Type.object:
      chargeJsonEncoding(val);
      return JSON.stringify(val);
  }
}

export function indices<T extends string | any[]>(
  haystack: T,
  needle: T,
): number[] {
  // TODO optimize
  const out: number[] = [];
  for (let i = 0; i < haystack.length; i++) {
    // Each position tried can compare the whole needle.
    chargeWork(needle.length);
    for (let j = 0; j < needle.length; j++) {
      if (compare(haystack[i + j], needle[j]) !== 0) break;
      if (j + 1 === needle.length) {
        // The output can hold a number for every position: checked as it
        // grows, so it stops before it passes the allocation limit.
        if (out.length % 4096 === 4095) {
          chargeAllocation(sizeOfNumberArray(out.length + 1));
        }
        out.push(i);
      }
    }
  }
  return out;
}

// jq objects have no prototype: a key that is not the object's own is null,
// and `has` is false for it. Plain property access would find `toString`,
// `constructor` or `__proto__` on Object.prototype and leak a function into
// the data (or, through a path write, redirect the object's prototype).
export function ownValue(obj: any, key: string): any {
  return Object.hasOwn(obj, key) ? (obj[key] ?? null) : null;
}

export function setOwn(obj: any, key: string | number, value: any): void {
  if (Array.isArray(obj)) {
    obj[key as number] = value;
    return;
  }
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

export function access(val: any, index: PathItem | any[]) {
  if (typesMatch(index, val, Type.number, Type.array)) {
    return val[elementIndex(val.length, index as number)] ?? null;
  } else if (typesMatch(index, val, Type.string, Type.object)) {
    return ownValue(val, index as string);
  } else if (typesMatch(index, val, Type.array, Type.array)) {
    return indices(val, index as any[]);
  } else if (
    typeOf(val) === Type.null &&
    (typeIsOneOf(index, Type.number, Type.string) || isSliceAccessor(index))
  ) {
    return null;
  } else if (
    typeIsOneOf(val, Type.array, Type.string) &&
    isSliceAccessor(index)
  ) {
    return val.slice(index.start ?? undefined, index.end ?? undefined);
  } else {
    if (isSliceAccessor(index)) {
      throw cannotSliceError(val);
    }
    throw cannotIndexError(val, index);
  }
}

export function normalizeArrayIndex(arrayLength: number, index: number) {
  return index < 0 ? arrayLength + index : index;
}

// The array element an index names. jq drops an index's fraction (`.[1.7]`
// is `.[1]`, `.[-1.7]` is `.[-1]`) and counts a negative one from the end.
export function elementIndex(arrayLength: number, index: number) {
  return normalizeArrayIndex(arrayLength, Math.trunc(index));
}

export function normalizeSliceAccessor(
  arrayLength: number,
  sliceAccessor: SliceAccessor,
): NormalizedSliceAccessor {
  const { start, end } = sliceAccessor;
  const newEnd = Math.max(
    0,
    Math.min(normalizeArrayIndex(arrayLength, end ?? arrayLength), arrayLength),
  );
  const newStart = Math.max(
    0,
    Math.min(normalizeArrayIndex(arrayLength, start ?? 0), newEnd),
  );

  return {
    start: newStart,
    end: newEnd,
  };
}

type PathWithNormalizedLeadingSliceAccessors =
  | [Exclude<PathItem, SliceAccessor>, ...Path]
  | [NormalizedSliceAccessor];
// TODO test
export function normalizeLeadingSliceAccessors(
  arrayLength: number,
  path: Path,
): PathWithNormalizedLeadingSliceAccessors {
  if (!isSliceAccessor(path[0])) {
    return path as any;
  }

  let pos = 1;
  let accessor: NormalizedSliceAccessor = normalizeSliceAccessor(
    arrayLength,
    path[0],
  );
  while (isSliceAccessor(path[pos])) {
    arrayLength = accessor.end - accessor.start;
    const next = normalizeSliceAccessor(arrayLength, path[pos] as any);
    accessor = {
      start: accessor.start + next.start,
      end: accessor.start + next.end,
    };
    pos++;
  }
  if (pos < path.length) {
    const next = path[pos];
    if (typeof next !== 'number') {
      throw cannotIndexError([], next);
    }

    return [accessor.start + next, ...path.slice(pos + 1)];
  } else {
    return [accessor];
  }
}

export function resolveNormalizedSliceAccessor(
  accessor: NormalizedSliceAccessor,
): number[] {
  const out: number[] = [];
  for (let i = accessor.start; i < accessor.end; i++) {
    out.push(i);
  }
  return out;
}

function pathItemsEqual(a: PathItem, b: PathItem): boolean {
  if (typeof a === 'string' || typeof a === 'number') {
    return a === b;
  }

  return (
    isSliceAccessor(a) &&
    isSliceAccessor(b) &&
    a.start === b.start &&
    a.end === b.end
  );
}

export function pathStartsWith(path: Path, prefix: Path): boolean {
  return (
    prefix.length <= path.length &&
    prefix.every((item, index) => pathItemsEqual(path[index], item))
  );
}

export function relativizePath(path: Path, prefix: Path): Path {
  return pathStartsWith(path, prefix) ? path.slice(prefix.length) : path;
}

export function deepMerge(a: any, b: any): any {
  if (typesMatch(a, b, Type.object, Type.object)) {
    const keys = new Set(Object.keys(a).concat(Object.keys(b)));
    const entries: [string, any][] = [];
    for (const key of keys) {
      entries.push([key, deepMerge(a[key], b[key])]);
    }
    return Object.fromEntries(entries);
  } else {
    return b === undefined ? a : b;
  }
}

// A copy is as large as everything the value reaches, counted once per path
// to it, so it is charged before it is made: a value that shares its parts can
// be cheap to hold and enormous to copy.
export function deepClone<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    chargeAllocation(sizeOfValue(value));
  }
  return cloneEveryPart(value);
}

function cloneEveryPart<T>(value: T): T {
  switch (typeOf(value)) {
    case Type.null:
    case Type.boolean:
    case Type.number:
    case Type.string:
      return value;
    case Type.array:
      return (value as unknown as any[]).map(cloneEveryPart) as any;
    case Type.object:
      return Object.fromEntries(
        (Object.entries(value as any) as [string, any][]).map(([k, v]) => [
          k,
          cloneEveryPart(v),
        ]),
      ) as any;
  }
}

export function shallowClone<T>(value: T): T {
  switch (typeOf(value)) {
    case Type.null:
    case Type.boolean:
    case Type.number:
    case Type.string:
      return value;
    case Type.array:
      return [...(value as unknown as any[])] as any;
    case Type.object:
      return { ...value } as any;
  }
}

export function getChildPaths(paths: Path[]): Record<string, Path[]> {
  const out: Record<string, Path[]> = {};
  for (const path of paths.filter((path) => path.length > 1)) {
    const accessor = path[0];
    if (isSliceAccessor(accessor)) {
      // If this error is thrown, either the normalizeLeadingSliceAccessors
      // function was not applied on each of the input paths,
      // or it does not work properly
      throw new JqEvaluateError(
        'getChildPaths: Cannot handle paths that are longer than 1, and start in a slice accessor',
      );
    }

    if (!(accessor in out)) out[accessor] = [];
    out[accessor].push(path.slice(1));
  }

  return out;
}

export function delPaths(value: any, paths: Path[]) {
  if (paths.length === 0) return value;
  // Deleting the empty path deletes the whole value.
  if (paths.some((path) => path.length === 0)) return null;
  if (value === null) return null;
  const type = typeOf(value);
  if (!typeIsOneOf(value, Type.array, Type.object)) {
    throw new JqEvaluateError(`Cannot delete fields from ${type}`);
  }
  const isArray = type === Type.array;
  // A path naming an element outside the array deletes nothing.
  const normalizedPaths = paths.flatMap((path): Path[] => {
    const normalized: Path = normalizeLeadingSliceAccessors(
      isArray ? value.length : 0,
      path,
    );
    const accessor = normalized[0];
    if (isArray && typeof accessor === 'number') {
      const index = elementIndex(value.length, accessor);
      if (index < 0 || index >= value.length) return [];
      return [[index, ...normalized.slice(1)]];
    }
    return [normalized];
  });
  // The keys this level deletes, so that paths inside them are skipped.
  const deletedKeys = new Set<string | number>();
  for (const path of normalizedPaths) {
    if (path.length !== 1) continue;
    const accessor = path[0];
    access(value, accessor);
    if (isSliceAccessor(accessor)) {
      const normalizedAccessor = normalizeSliceAccessor(value.length, accessor);
      for (const key of resolveNormalizedSliceAccessor(normalizedAccessor)) {
        deletedKeys.add(key);
      }
    } else {
      deletedKeys.add(accessor as string | number);
    }
  }
  let clone = shallowClone(value);
  // Deeper paths go before this level's deletions, which shift the indexes
  // after them that the deeper paths still name.
  for (const [key, childPaths] of Object.entries(
    getChildPaths(normalizedPaths),
  )) {
    if (deletedKeys.has(isArray ? Number(key) : key)) continue;
    if (isArray ? key in clone : Object.hasOwn(clone, key))
      setOwn(clone, key, delPaths(clone[key], childPaths));
  }
  if (isArray) {
    if (deletedKeys.size > 0) {
      clone = clone.filter((_item: unknown, i: number) => !deletedKeys.has(i));
    }
  } else {
    for (const key of deletedKeys) delete clone[key as string];
  }
  return clone;
}

export function range(upto: number): IterableIterator<number>;
export function range(from: number, upto: number): IterableIterator<number>;
export function range(
  from: number,
  upto: number,
  by: number,
): IterableIterator<number>;
export function* range(
  a: number,
  b?: number,
  c?: number,
): IterableIterator<number> {
  let from: number, upto: number, by: number;
  if (b !== undefined && c !== undefined) {
    from = assertNumber(a);
    upto = assertNumber(b);
    by = assertNumber(c);
  } else if (b !== undefined) {
    from = assertNumber(a);
    upto = assertNumber(b);
    by = 1;
  } else {
    from = 0;
    upto = assertNumber(a);
    by = 1;
  }

  for (let i = from; i < upto; i += by) {
    yield i;
  }
}

export function assertNumber(value: any): number {
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeOf(value) !== Type.number) {
    throw new JqEvaluateError(`Got ${typeOf(value)}, number expected`);
  }
  return value;
}

export function assertString(value: any): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeOf(value) !== Type.string) {
    throw new JqEvaluateError(`Got ${typeOf(value)}, string expected`);
  }
  return value;
}

export function keys(value: any[] | Record<string, any>) {
  if (!typeIsOneOf(value, Type.array, Type.object)) {
    throw new JqEvaluateError(`${typeOf(value)} has no keys`);
  }
  if (typeOf(value) === Type.array) {
    return Array.from(range(value.length));
  }
  return Object.keys(value);
}

export function has(value: any[] | Record<string, any>, key: string | number) {
  if (
    !typesMatch(value, key, Type.array, Type.number) &&
    !typesMatch(value, key, Type.object, Type.string)
  ) {
    throw new JqEvaluateError(
      `Cannot check whether ${typeOf(value)} has a ${typeOf(key)} key`,
    );
  }
  if (typeOf(value) === Type.object) {
    return Object.hasOwn(value, key as string);
  }
  // A negative index is no key of an array, and a fraction is dropped.
  const index = Math.trunc(key as number);
  return index >= 0 && index < (value as any[]).length;
}

export function sort(values: any[]) {
  chargeSort(values.length);
  return values.sort(compare);
}

interface JqRegExpMatch {
  offset: number;
  length: number;
  string: string;
  captures: {
    offset: number;
    length: number;
    string: string | null;
    name: string | null;
  }[];
}

/**
 * The name of each capture group by group index, read off the pattern source.
 * A match exposes its named groups only as a name-to-value map, which cannot
 * say which group index a name belongs to: `(?<a>(?<b>x))` gives both names
 * the same span and the same text.
 */
export function captureGroupNames(pattern: string): (string | null)[] {
  const names: (string | null)[] = [];
  let inCharacterClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
    } else if (inCharacterClass) {
      if (char === ']') inCharacterClass = false;
    } else if (char === '[') {
      inCharacterClass = true;
    } else if (char === '(') {
      if (pattern[i + 1] !== '?') {
        names.push(null);
        continue;
      }
      // `(?<name>` opens a capture group; `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`
      // and inline-flag groups do not.
      const named = /^\(\?<(?![=!])([^>]*)>/.exec(pattern.slice(i));
      if (named) names.push(named[1]);
    }
  }
  return names;
}

export function jqRegexMatch(
  str: string,
  match: RegexMatch,
  captureNames: (string | null)[] = [],
): JqRegExpMatch {
  const text = str.slice(match.start, match.end);
  return {
    offset: match.start,
    length: text.length,
    string: text,
    captures: match.groups.map((span, i) => {
      const name = captureNames[i] ?? null;
      // An optional group that did not participate has no text and no span.
      if (span === undefined)
        return { offset: -1, length: 0, string: null, name };
      const captured = str.slice(span[0], span[1]);
      return {
        offset: span[0],
        length: captured.length,
        string: captured,
        name,
      };
    }),
  };
}
