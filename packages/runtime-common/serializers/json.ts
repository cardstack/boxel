import type {
  BaseDefConstructor,
  BaseInstanceType,
} from '@cardstack/base/card-api';

// An arbitrary JSON value, stored and read back as written. It stays out of
// the search doc: it backs loosely-typed blobs (command payloads, raw
// frontmatter) that would bloat the search index, and the query engine can't
// filter arbitrary nested JSON paths anyway. A card that needs to filter on
// part of the value projects that part into a typed field of its own.

export function queryableValue(_value: unknown): null {
  return null;
}

export function serialize(value: unknown): unknown {
  return value;
}

export async function deserialize<T extends BaseDefConstructor>(
  this: T,
  value: unknown,
): Promise<BaseInstanceType<T>> {
  return value as BaseInstanceType<T>;
}
