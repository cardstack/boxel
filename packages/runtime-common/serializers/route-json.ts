import type {
  BaseDefConstructor,
  BaseInstanceType,
} from '@cardstack/base/card-api';

// A routing rule's `where` filter or `match` map: JSON stored and read back as
// written, like the `json` serializer, but kept whole in the search doc. The
// realm server reads a realm's routing rules from the search doc of its
// indexed `realm.json` (`readRawHostRoutingRules`), so the search value has to
// be the value itself.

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
