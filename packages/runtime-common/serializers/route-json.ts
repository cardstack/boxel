import type {
  BaseDefConstructor,
  BaseInstanceType,
} from '@cardstack/base/card-api';

// A routing rule's `where` filter or `match` map: JSON stored and read back as
// written, like the `json` serializer, but kept whole in the search doc. The
// realm server reads a realm's routing rules from the search doc of its
// indexed `realm.json` (`readRawHostRoutingRules`), so the search value has to
// be the value itself.
// `wholeJsonQueryableValue` tells card-api's scalar check that the search
// value is JSON on purpose, so a filter that reaches one of these fields reads
// the object instead of throwing. No filter value is an object, so such a
// filter matches nothing, as it does against the index.

export const wholeJsonQueryableValue = true;

export function queryableValue(value: unknown): unknown {
  return value;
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
