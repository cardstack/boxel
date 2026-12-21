import type * as t from '@babel/types';

import { trimExecutableExtension } from '../executable-extensions.ts';
import { baseRealmAliasURL } from '../realm-prefixes.ts';
import type { ImportBinding } from './types.ts';

// The platform modules whose exports the parser treats as platform names.
// `runtime-common` is read only for the serialization symbols.
export type PlatformModule =
  | 'card-api'
  | 'enum'
  | 'mark-definition'
  | 'operations'
  | 'bxl'
  | 'runtime-common';

const BASE_PREFIX = '@cardstack/base/';
const BASE_MODULES = new Set<PlatformModule>([
  'card-api',
  'enum',
  'mark-definition',
  'operations',
]);

// The platform module an import specifier names, or undefined when it names
// anything else. A base realm module counts under either of its spellings, the
// `@cardstack/base/` prefix or its URL, except `mark-definition`: the compiler
// accepts `markDefinition` only under the prefix spelling, and the parser
// follows the compiler.
export function platformModuleOf(
  specifier: string,
): PlatformModule | undefined {
  if (specifier === '@cardstack/bxl') {
    return 'bxl';
  }
  if (specifier === '@cardstack/runtime-common') {
    return 'runtime-common';
  }
  let path: string | undefined;
  let prefixSpelling = false;
  if (specifier.startsWith(BASE_PREFIX)) {
    path = specifier.slice(BASE_PREFIX.length);
    prefixSpelling = true;
  } else if (specifier.startsWith(baseRealmAliasURL)) {
    path = specifier.slice(baseRealmAliasURL.length);
  }
  if (path === undefined) {
    return undefined;
  }
  let name = trimExecutableExtension(path) as PlatformModule;
  if (!BASE_MODULES.has(name)) {
    return undefined;
  }
  // The compiler takes `markDefinition` from exactly this specifier, with no
  // extension, and refuses any other spelling of the base module.
  if (
    name === 'mark-definition' &&
    !(prefixSpelling && path === 'mark-definition')
  ) {
    return undefined;
  }
  return name;
}

export interface PlatformName {
  module: PlatformModule;
  // The export's name in its module; 'default' for a default export.
  name: string;
}

// Platform names are recognized by their import, never by their spelling: a
// local binding is a platform name only when it is imported from the module
// that exports it, under any alias, and `ns.name` is one when `ns` is a
// namespace import of that module. A local binding that only shares a name,
// or a platform name re-exported through a realm module, is ordinary code,
// since the parser never follows imports.
export class PlatformNames {
  #named = new Map<string, PlatformName>();
  #namespaces = new Map<string, PlatformModule>();

  constructor(imports: ImportBinding[]) {
    for (let binding of imports) {
      let module = platformModuleOf(binding.specifier);
      if (!module) {
        continue;
      }
      if (binding.imported === '*') {
        this.#namespaces.set(binding.local, module);
      } else {
        this.#named.set(binding.local, { module, name: binding.imported });
      }
    }
  }

  // The platform name an expression statically spells, if any: an imported
  // identifier, or a non-computed member of a namespace import.
  of(node: t.Node): PlatformName | undefined {
    if (node.type === 'Identifier') {
      return this.#named.get(node.name);
    }
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.object.type === 'Identifier' &&
      node.property.type === 'Identifier'
    ) {
      let module = this.#namespaces.get(node.object.name);
      if (module) {
        return { module, name: node.property.name };
      }
    }
    return undefined;
  }

  is(node: t.Node, module: PlatformModule, name: string): boolean {
    let found = this.of(node);
    return found?.module === module && found.name === name;
  }

  // The platform function an expression statically spells, if any. These may
  // appear only in static forms (ADR 066 §1.3).
  functionOf(node: t.Node): PlatformName | undefined {
    let found = this.of(node);
    return found && PLATFORM_FUNCTIONS[found.module]?.includes(found.name)
      ? found
      : undefined;
  }

  // The serialization symbol a computed class key spells, if any. Realm and
  // base realm code imports these from the card API and from
  // `@cardstack/runtime-common`, so either module counts.
  symbolOf(node: t.Node): SerializationSymbol | undefined {
    let found = this.of(node);
    if (
      (found?.module === 'card-api' || found?.module === 'runtime-common') &&
      (SERIALIZATION_SYMBOLS as readonly string[]).includes(found.name)
    ) {
      return found.name as SerializationSymbol;
    }
    return undefined;
  }

  // Whether `name` is a namespace import of a module that exports platform
  // functions, so a computed member of it may reach one.
  isPlatformNamespace(name: string): boolean {
    let module = this.#namespaces.get(name);
    return module !== undefined && module in PLATFORM_FUNCTIONS;
  }
}

const PLATFORM_FUNCTIONS: Partial<Record<PlatformModule, string[]>> = {
  'card-api': ['field', 'contains', 'containsMany', 'linksTo', 'linksToMany'],
  operations: ['operation'],
  enum: ['default'],
  'mark-definition': ['markDefinition'],
  bxl: ['bxl', 'expression', 'expr', 'fx', 'jq'],
};

export const SERIALIZATION_SYMBOLS = [
  'primitive',
  'fieldSerializer',
  'serialize',
  'deserialize',
  'queryableValue',
  'formatQuery',
] as const;

export type SerializationSymbol = (typeof SERIALIZATION_SYMBOLS)[number];
