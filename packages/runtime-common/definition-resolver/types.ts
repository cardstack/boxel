import type { OperationDefinition } from '../card-operations/types.ts';
import type { CodeRef } from '../code-ref.ts';
import type { Definition } from '../definitions.ts';
import type { ModuleIR, Span, UnreadReason } from '../module-ir/types.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { SerializerName } from '../serializers/names.ts';

// The resolved definition: the second of the two layers of a module
// definition, compiled from the module IR of its module and of the modules it
// reaches. It is today's `Definition`, so every reader of one keeps working,
// plus the fields below.
export interface ResolvedDefinition extends Definition {
  // The classes this one adopts from, nearest first, ending at the base
  // class of its family: `CardDef`, `FieldDef` or `FileDef`, or `BaseDef` for
  // a class that extends it directly. Empty for those classes themselves. A
  // class its module doesn't export is an `ancestorOf` ref.
  extends: CodeRef[];
  // The display names of this class and of each class in `extends` but
  // `BaseDef`, as the index's `display_names` holds them. A class left with
  // the name it inherits from its family's base class goes by its class name.
  displayNames: string[];
  // The serializer of a field type's values, declared or inherited.
  serializerName?: SerializerName;
  // Absent when no class it adopts from declares one, which only `BaseDef`
  // and a class that extends it directly can lack.
  icon?: ResolvedIcon;
  // Which indexer handles the definition's cards. The resolver always says
  // `browser`.
  route: 'node' | 'browser';
  translation: Translation;
}

export type ResolvedIcon =
  // The icon of the nearest class that declares one, this one or an ancestor,
  // is a template that holds one static `<svg>`. `svg` is its markup as
  // written, without `...attributes`, and `from` is the class.
  | { kind: 'literal'; svg: string; from: CodeRef }
  // Only a render can tell that icon's markup. `fallback` stands in for it:
  // the next ancestor's literal icon, or `CardDef`'s when there is none.
  | { kind: 'pending'; fallback: { svg: string; from: CodeRef } };

export type Translation =
  // The source is already in the supported syntax.
  | { status: 'authored' }
  // The definition is still built, as far as it goes: a field whose type
  // can't be known is left out.
  | { status: 'rejected'; reasons: RejectReason[] };

export interface RejectReason {
  code: RejectCode;
  // The definition's own field, inherited or not, that leads to the reason.
  field?: string;
  // The definition the reason sits in, when it is reached through another.
  at?: CodeRef;
  // The module whose source holds the reason, and where in it. It can differ
  // from the module of `at`: a class its module doesn't export is named
  // through the definition that uses it, which may be in another module.
  module: RealmResourceIdentifier;
  span: Span;
}

export const resolverReasons = [
  // `extends` or a field type names an import no realm serves
  'non-realm-definition',
  // `static [fieldSerializer]` names a serializer the registry doesn't have
  'unknown-serializer',
] as const;

export type RejectCode = UnreadReason | (typeof resolverReasons)[number];

// Why a definition can't be built at all: a module it reaches doesn't parse
// or doesn't exist, or doesn't export the name asked of it.
export interface ResolutionError {
  message: string;
  // The module at fault, without its extension. It is a platform icon's when
  // that icon doesn't exist or doesn't export the name asked of it.
  module: RealmResourceIdentifier | PlatformIconSpecifier;
}

// One of the platform's icon modules, or the index that re-exports
// `boxel-ui`'s, without an extension. It is a package specifier, not a realm
// identifier: no realm serves it, so a VirtualNetwork can't resolve it.
export type PlatformIconSpecifier =
  | `@cardstack/boxel-icons/${string}`
  | '@cardstack/boxel-ui/icons'
  | `@cardstack/boxel-ui/icons/${string}`;

// Every export of a module that is a definition, by its exported name. An
// export that isn't one, such as a component or a function, has no entry.
// Neither does a class whose chain leaves the realms, or stops at something
// that isn't a readable class, when nothing written in it says it is a
// definition: it can't be told from a component or a command.
export interface ResolvedModuleDefinitions {
  [exported: string]:
    | { definition: ResolvedDefinition }
    | { error: ResolutionError };
}

export type ResolvedModule =
  | { definitions: ResolvedModuleDefinitions }
  // The module itself can't be read, or re-exports all of one that can't.
  | { error: ResolutionError };

export interface ResolverContext {
  // The IR of the module an identifier names, read from the cache. The
  // identifier is absolute and may lack its extension. The IR's `moduleURL`
  // must be the module's canonical identifier, in the prefix form for a realm
  // that has one, since code refs are built from it. `non-realm` is for a URL
  // no realm serves, such as a package on a CDN.
  lookupModuleIR(
    identifier: RealmResourceIdentifier,
  ): Promise<ModuleIR | 'missing' | 'non-realm'>;
  // The IR of one of the platform's icon modules. The IR's `moduleURL` must be
  // the specifier with the extension of the module's source.
  lookupIconModuleIR(
    specifier: PlatformIconSpecifier,
  ): Promise<ModuleIR | 'missing'>;
  // `lowerOperationDeclarations` from `card-operations`. It is passed in
  // because it reaches most of runtime-common, which `indexer_version`
  // doesn't hash (see `INDEXER_VERSION_OPERATION_LOWERING`).
  lowerOperations: LowerOperations;
}

export type LowerOperations = (
  declarations: Record<string, any>,
  context: {
    definition: Pick<Definition, 'type' | 'fields' | 'fieldDefs'>;
    lookupDefinition: (codeRef: CodeRef) => Promise<Definition | undefined>;
    identifyCard: (def: any) => CodeRef | undefined;
  },
) => Promise<{ operations: Record<string, OperationDefinition> }>;
