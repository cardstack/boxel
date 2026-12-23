// The names of the platform's serializers, the closed set a
// `static [fieldSerializer]` may name (ADR 065). They are declared apart from
// the serializers so code that only checks a name doesn't load them.
export const serializerNames = [
  'date',
  'datetime',
  'big-integer',
  'boolean',
  'code-ref',
  'absolute-code-ref',
  'ethereum-address',
  'number',
  'image-size',
  'email',
  'phone',
  'path-specifier',
  'policy-predicate',
  'string-to-content',
  'json',
  'route-json',
] as const;

export type SerializerName = (typeof serializerNames)[number];

export function isSerializerName(name: unknown): name is SerializerName {
  return (serializerNames as readonly unknown[]).includes(name);
}
