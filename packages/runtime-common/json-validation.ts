import { InvalidQueryError } from './invalid-query-error.ts';

// Anything `JSON.parse` can produce, which is the same standard
// `assertJSONValue` below holds a value to at run time.
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export function assertJSONValue(v: any, pointer: string[]) {
  if (v === null) {
    return;
  }
  switch (typeof v) {
    case 'string':
    case 'number':
    case 'boolean':
      return;
    case 'object':
      // A container is JSON only if all of it is, so every element and every
      // entry is checked at every level of recursion.
      if (Array.isArray(v)) {
        v.forEach((value, index) => {
          assertJSONValue(value, pointer.concat(`[${index}]`));
        });
      } else {
        Object.entries(v).forEach(([key, value]) => {
          assertJSONValue(value, pointer.concat(key));
        });
      }
      return;
  }
  throw new InvalidQueryError(
    `${pointer.join('/')}: value not allowed in json`,
  );
}

// Whether `value` nests arrays and objects more than `maxDepth` levels deep,
// counting `value` itself as the first. `JSON.parse` builds a value of any
// depth without recursing, but most code that reads one recurses once per
// level, so a value from outside is measured here, with an explicit stack,
// before anything walks it.
export function jsonNestsDeeperThan(value: unknown, maxDepth: number): boolean {
  let stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    let [node, depth] = stack.pop()!;
    if (node === null || typeof node !== 'object') {
      continue;
    }
    if (depth > maxDepth) {
      return true;
    }
    for (let child of Object.values(node)) {
      stack.push([child, depth + 1]);
    }
  }
  return false;
}

export function assertJSONPrimitive(p: any, pointer: string[]) {
  if (p === null) {
    return;
  }
  switch (typeof p) {
    case 'string':
    case 'number':
    case 'boolean':
      return;
    default:
      throw new InvalidQueryError(
        `${pointer.join(
          '/',
        )}: JSON primitive must be of type string, number, boolean, or null`,
      );
  }
}
