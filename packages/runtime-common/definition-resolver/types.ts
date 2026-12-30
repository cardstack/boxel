import type { BxlFormulaViolationCode } from '@cardstack/bxl';

import type { OperationDefinition } from '../card-operations/types.ts';
import type { CodeRef } from '../code-ref.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import type {
  FormulaIR,
  HelperIR,
  ModuleIR,
  Span,
  UnreadReason,
} from '../module-ir/types.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { SerializerName } from '../serializers/names.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import type { TranslatorReasonCode } from '../translator/reasons.ts';
import type { CaughtFallback } from '../translator/translate.ts';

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
  // What `this.constructor.displayName` is for an instance: the name the
  // nearest class in the lineage declares, whatever class that is. Unlike
  // `displayName`, a field type has one, and unlike the first of
  // `displayNames`, a class that inherits a base class's name goes by it.
  // `null` when no class that could be read declares one.
  typeName: string | null;
  // The names its classes give an instance other than by a field: getters,
  // methods and plain properties, sorted. JavaScript that reads one off a linked
  // card or a contained value gets something the Node indexer doesn't have.
  // Absent when there are none.
  otherMembers?: string[];
  // The serializer of a field type's values, declared or inherited.
  serializerName?: SerializerName;
  fieldDefs: { [defId: string]: ResolvedFieldDefinition };
  // Every helper the definition's formulas reach, each after the helpers it
  // calls. The key is the helper's `def` name, with `#2` and so on after it
  // for a further helper of that name.
  helpers: { [key: string]: ResolvedHelper };
  // Absent when no class it adopts from declares one, which only `BaseDef`
  // and a class that extends it directly can lack.
  icon?: ResolvedIcon;
  // The name of the declared capture that feeds a card's thumbnail, among the
  // `static captures` of the class and of those it adopts from. Absent when
  // none does, and when more than one does, which the card API refuses.
  thumbnailCapture?: string;
  // Which indexer handles the definition's cards. It depends on verdicts that
  // come after a definition is built, and on the verdicts of other definitions,
  // so no `modules` entry holds it: the resolver always says `browser`, and
  // `DefinitionRoutes` works it out when it is asked for and fills it in on the
  // definition it answers.
  route: 'node' | 'browser';
  translation: Translation;
}

export interface ResolvedFieldDefinition extends FieldDefinition {
  // The field's formula, as authored or as the translator gave it for a
  // JavaScript body. Absent for a computed field that can't be evaluated from
  // its definition: one the base realm writes in JavaScript, or whose formula
  // or body is among the reasons the definition is rejected.
  computed?: ComputedField;
  // The base realm class whose JavaScript computes the field, when that is
  // how it is computed. The platform has its own implementation of each,
  // which the class and the field's name identify.
  computedBy?: CodeRef;
}

export interface ComputedField {
  mode: FormulaIR['mode'];
  // In a formula the translator gave, and in its helpers, a `null` the
  // JavaScript wrote is `js_null`, and any other stands for `undefined`.
  source: string;
  // The helpers the formula reaches, by the name it calls each by, as keys
  // into the definition's `helpers`.
  with: Record<string, string>;
  // The class the formula's value is made an instance of.
  as?: CodeRef;
  // Every field path the formula reads, dotted, through links and helper
  // parameters included. `''` is the card itself.
  reads: string[];
  // The paths whose value the formula may read everything inside of, through
  // the links in it too, as `tostring` or a comparison does. `''` is the card
  // itself. A stored primitive's path isn't listed. Absent when there are none.
  wholeReads?: string[];
  // The paths whose value the formula may return, itself or inside an object or
  // array it builds, so a read that goes on past the field reads inside them.
  // Stored primitives are left out, as in `wholeReads`. Absent when there are
  // none.
  returnedReads?: string[];
  tainted?: Taint;
  // On a formula the translator gave, present when a `catch` in the
  // JavaScript returns something where the formula gives `null`.
  caught?: CaughtFallback;
}

// What in a computed field's formula can keep it out of the index: a query's
// results, or a path nothing is known about. The indexer runs a formula that
// names a query's field, and leaves the field out only when the run reads it. It
// doesn't run one with an unknown path. A field that depends on one only
// through the base realm's JavaScript has no taint.
export interface Taint {
  reason: 'reads-query-field' | 'unresolved-read';
  // The shortest path that can't be resolved, or else the query field, from the
  // card whose field is tainted. It isn't among `reads` when the formula gets
  // to it through another computed field or inside a value it reads whole.
  path: string;
}

export interface ResolvedHelper {
  // The module and export that declare it. For a helper translated from a
  // JavaScript function, the module is the function's, and the name is the one
  // the codemod exports the translation under.
  defined: { module: RealmResourceIdentifier; name: string };
  mode: HelperIR['mode'];
  source: string;
  // The helpers it calls itself, as keys into the definition's `helpers`. The
  // key's `def` name is the name it calls each by.
  calls: string[];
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
  // The source is in the supported syntax but for computed fields written in
  // JavaScript, and each of those has a translation. `fields` names them,
  // inherited ones included. Those of a field's type are named on the type's
  // own definition, even when only this one can name the type.
  | { status: 'translated'; fields: string[] }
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
  // A helper a formula uses is exported under a name that isn't its `def`'s
  'helper-name-mismatch',
] as const;

// The rest of the codes are the BXL analysis's, for a formula or a helper it
// reaches, and the translator's, for a JavaScript body or a function it calls,
// but for three that name no form of the supported syntax, so the authoring
// reference has no entry for them.
export type RejectCode =
  | UnreadReason
  | TranslatorReasonCode
  // A JavaScript body that translates reads a getter, a method or a plain
  // property, where its formula would read `null`
  | 'reads-getter'
  // A JavaScript body that translates makes text, a number or a date of a name
  // no class of the type declares. It is `undefined` for every card, which
  // converts differently from the formula's `null`.
  | 'converts-undeclared'
  // A field's thunk names something its module doesn't export. The browser
  // builds the module's other definitions and fails on this one.
  | 'missing-export'
  | (typeof resolverReasons)[number]
  | BxlFormulaViolationCode;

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
  // The module an identifier names: its IR and the authored source the IR was
  // parsed from. The identifier is absolute and may lack its extension. The
  // IR's `moduleURL` must be the module's canonical identifier, in the prefix
  // form for a realm that has one, since code refs are built from it.
  // `non-realm` is for a URL no realm serves, such as a package on a CDN.
  lookupModule(
    identifier: RealmResourceIdentifier,
  ): Promise<ModuleSource | 'missing' | 'non-realm'>;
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
