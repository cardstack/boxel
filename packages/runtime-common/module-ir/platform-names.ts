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

// The base realm may override the serialization hooks (ADR 065), so its
// modules get no `serializer-override` marker. It is known by either of its
// spellings.
// The module's URL in the base realm's `https://cardstack.com/base/`
// spelling, or undefined when the base realm doesn't serve it.
export function baseRealmModuleURL(moduleURL: string): string | undefined {
  if (moduleURL.startsWith(baseRealmAliasURL)) {
    return moduleURL;
  }
  if (moduleURL.startsWith('@cardstack/base/')) {
    return baseRealmAliasURL + moduleURL.slice('@cardstack/base/'.length);
  }
  return undefined;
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
  // Every other import: local name → its name in its module, or '*'.
  #otherImports = new Map<string, string>();

  // `baseModuleURL` is the module's URL when the base realm serves it, as
  // its `https://cardstack.com/base/` spelling. Base realm modules import one
  // another by relative specifiers, which name a platform module there.
  //
  // A platform module declares its own platform names rather than importing
  // them: `card-api.gts` defines `field` and `contains`. When the module
  // parsed is one, each of its top-level `declared` names that is one of its
  // platform names counts as that name.
  constructor(
    imports: ImportBinding[],
    baseModuleURL?: string,
    declared?: Set<string>,
  ) {
    for (let binding of imports) {
      let specifier = binding.specifier;
      if (
        baseModuleURL &&
        (specifier.startsWith('./') || specifier.startsWith('../'))
      ) {
        specifier = new URL(specifier, baseModuleURL).href;
      }
      let module = platformModuleOf(specifier);
      if (!module) {
        this.#otherImports.set(binding.local, binding.imported);
        continue;
      }
      if (binding.imported === '*') {
        this.#namespaces.set(binding.local, module);
      } else {
        this.#named.set(binding.local, { module, name: binding.imported });
      }
    }
    let self = baseModuleURL ? platformModuleOf(baseModuleURL) : undefined;
    if (self && declared) {
      let own = [
        ...(PLATFORM_FUNCTIONS[self] ?? []),
        ...(Object.keys(SERIALIZATION_SYMBOLS) as SerializationSymbol[]).filter(
          (name) =>
            (SERIALIZATION_SYMBOLS[name] as PlatformModule[]).includes(self),
        ),
      ];
      for (let name of own) {
        if (declared.has(name)) {
          this.#named.set(name, { module: self, name });
        }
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

  // The name an expression that isn't a platform name spells: what an
  // imported identifier is called in its module, any other identifier's own
  // name, or the member of `ns.name` on a namespace import of another module.
  // A platform name re-exported through a realm module, or imported from a
  // spelling of its module the parser doesn't take, spells its platform name
  // here.
  spelledName(node: t.Node): string | undefined {
    if (this.of(node)) {
      return undefined;
    }
    if (node.type === 'Identifier') {
      let imported = this.#otherImports.get(node.name);
      return imported === '*' ? undefined : (imported ?? node.name);
    }
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.object.type === 'Identifier' &&
      node.property.type === 'Identifier' &&
      this.#otherImports.get(node.object.name) === '*'
    ) {
      return node.property.name;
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

  // The serialization symbol a computed class key spells, if any, from a
  // module that exports it.
  symbolOf(node: t.Node): SerializationSymbol | undefined {
    let found = this.of(node);
    if (
      found &&
      Object.hasOwn(SERIALIZATION_SYMBOLS, found.name) &&
      (
        SERIALIZATION_SYMBOLS[
          found.name as SerializationSymbol
        ] as PlatformModule[]
      ).includes(found.module)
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

// Each serialization symbol, with the modules that export it. `primitive` is
// defined in `@cardstack/runtime-common` and re-exported by the card API, and
// base realm modules import it from both.
const SERIALIZATION_SYMBOLS = {
  primitive: ['card-api', 'runtime-common'],
  fieldSerializer: ['runtime-common'],
  serialize: ['card-api'],
  deserialize: ['card-api'],
  queryableValue: ['card-api'],
  formatQuery: ['card-api'],
} satisfies Record<string, PlatformModule[]>;

export type SerializationSymbol = keyof typeof SERIALIZATION_SYMBOLS;
