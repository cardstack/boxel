// Which declared field types hold a plain string, number or boolean.
//
// A field's definition names its type by the module that defines the class
// and the name it is exported under there. `StringField` is defined in
// card-api, and the `string` module only passes it on, so a string field is
// `card-api`/`StringField` in a real definition. Number and boolean fields are
// the default exports of their own modules, and card-api has a `NumberField`
// of its own. The base realm's module is spelled by its prefix or by its URL.
//
// A subclass of one of these is another type and is not listed: it can store
// or index its value differently.

import { baseRealm, baseRRI } from '../constants.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import type { FieldDefinition } from '../definitions.ts';

export type Plain = 'string' | 'number' | 'boolean';

const TYPES: [path: string, name: string, kind: Plain][] = [
  ['card-api', 'StringField', 'string'],
  ['string', 'default', 'string'],
  ['card-api', 'NumberField', 'number'],
  ['number', 'default', 'number'],
  ['boolean', 'default', 'boolean'],
];

const PLAIN = new Map<string, Plain>(
  TYPES.flatMap(([path, name, kind]) =>
    [
      baseRRI(path),
      // eslint-disable-next-line @cardstack/boxel/no-url-form-base-imports -- recognizes a definition stored with the base realm's URL spelling
      `${baseRealm.url}${path}`,
    ].map((module) => [`${module}\n${name}`, kind] as [string, Plain]),
  ),
);

// The plain kind of the type a field is declared with, whatever kind of
// field it is, or undefined when it is some other type.
export function plainTypeOf(field: FieldDefinition): Plain | undefined {
  let ref = field.fieldOrCard as { module?: unknown; name?: unknown };
  if (typeof ref?.module !== 'string' || typeof ref.name !== 'string') {
    return undefined;
  }
  return PLAIN.get(`${trimExecutableExtension(ref.module)}\n${ref.name}`);
}
