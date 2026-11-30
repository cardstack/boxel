import {
  identifyCard,
  isCardDef,
  isFileDef,
  primitive,
  fieldSerializer,
  isBaseDef,
  isResolvedCodeRef,
  type CodeRef,
} from './index.ts';
import type { OperationDefinition } from './card-operations/types.ts';
import {
  captureDerivedDeclaration,
  captureExpression,
  derivedRefusal,
  legacyClassDeclarations,
  legacyRefusal,
  type DerivedDefinition,
  type ExpressionDefinition,
  type LegacyRefusal,
} from './invalidation/capture.ts';
import type { SerializerName } from './serializers/index.ts';
import type { FieldType, Searchable } from '@cardstack/base/card-api';
import type { BaseDef } from '@cardstack/base/card-api';
import type * as CardAPI from '@cardstack/base/card-api';
import type { Query } from './query.ts';

export interface FieldDefinition {
  type: FieldType;
  isPrimitive: boolean;
  isComputed: boolean;
  fieldOrCard: CodeRef;
  serializerName?: SerializerName;
  query?: Query;
  // Raw `searchable` annotation mirrored from the field descriptor (the source
  // of truth in `card-api.gts`). Carried here for the loaderless query compiler
  // and definition-build validation — not a pre-resolved plan. Persisted as
  // plain JSON in `modules.definitions`; omitted when the field declares none.
  searchable?: Searchable;
  // Present for a derived field, one the realm server fills from a query: the
  // `rollupVia` object it was declared with, as plain data, or why that could
  // not be copied. `isComputed` is true for such a field, so whatever leaves a
  // computed out of what a card stores leaves this out too. Omitted for every
  // other field, whose entry is unchanged.
  rollupVia?: DerivedDefinition;
  // Present for a computed declared with `expression()`: the program, as
  // `{ expression, compiled }`, which the server evaluates at a write. A
  // computed that is a plain function has no member, as before.
  computeVia?: ExpressionDefinition;
}

// Which of the three `BaseDef` families a definition describes. A card has its
// own URL; a field is a value that only exists inside a card and has no URL; a
// file describes uploaded bytes, which have a URL and read-only,
// content-derived metadata. Files are a sibling of cards under `BaseDef`, not a
// kind of field, so recording the family is what lets a reader holding only the
// cached entry tell a file from a field without loading the type's module.
export type DefinitionKind = 'card-def' | 'field-def' | 'file-def';

// Classify a def for its definition entry. This is the single test the
// definition producers share, so every entry in the cache answers the question
// the same way.
export function definitionKind(def: typeof BaseDef): DefinitionKind {
  if (isCardDef(def)) {
    return 'card-def';
  }
  if (isFileDef(def)) {
    return 'file-def';
  }
  return 'field-def';
}

// The display name a definition entry records. Every family declares one on its
// class, but the entry carries it only for the families a consumer can address
// by URL — a card or a file — where the name identifies something the reader
// can go and fetch. Derived from `definitionKind` so the two cannot disagree
// about which families those are.
export function definitionDisplayName(def: typeof BaseDef): string | null {
  return definitionKind(def) === 'field-def' ? null : def.displayName;
}

// `Definition.fields` only carries the **immediate** field map. Dotted
// paths like `cardInfo.theme.cardInfo.name` are resolved at lookup time
// by chasing each segment's `fieldOrCard` codeRef through
// `definitionLookup`. Pre-materializing every reachable path explodes
// combinatorially on cards with cyclic linksTo graphs (e.g. via
// `cardInfo.theme`), and the per-segment cost at lookup time is
// dominated by the `CachingDefinitionLookup`'s warm-cache hit.
export interface Definition {
  type: DefinitionKind;
  codeRef: CodeRef;
  displayName: string | null;
  fields: { [fieldName: string]: string };
  fieldDefs: { [defId: string]: FieldDefinition };
  // The type's `@operation` declarations, lowered to base-operation data plus
  // BXL and keyed by operation name. This is what makes an operation
  // resolvable from a card's `adoptsFrom` alone: a card's JSON names its
  // type, and the type's entry carries everything needed to run the
  // operation, so the realm never loads the card's module to invoke one.
  // Omitted when the type declares no operations, which keeps the entry for
  // every other type unchanged.
  operations?: { [operationName: string]: OperationDefinition };
  // The fields whose declaration of a derived field is refused before
  // lowering, by name, with why: a `computeVia` written in the shape of a
  // `rollupVia` (`use-rollupVia`), and each entry of the type's older
  // class-level declaration (`static latticeRules`) that names no field a
  // rule could fill. The realm reports each as a refused derived field.
  // Omitted for every type without one.
  derivedRefused?: { [fieldName: string]: LegacyRefusal };
}

// Stable JSON serialization for content-keyed interning. Keys sorted at
// every nesting level so logically-equal `FieldDefinition`s collapse to
// the same string regardless of property iteration order.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  let entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (k) =>
        JSON.stringify(k) +
        ':' +
        stableStringify((value as Record<string, unknown>)[k]),
    );
  return '{' + entries.join(',') + '}';
}

export function getFieldDefinitions(
  api: typeof CardAPI,
  cardDef: typeof BaseDef,
): {
  fields: Definition['fields'];
  fieldDefs: Definition['fieldDefs'];
  derivedRefused?: Definition['derivedRefused'];
} {
  let fields: Definition['fields'] = {};
  let fieldDefs: Definition['fieldDefs'] = {};
  let internIndex = new Map<string, string>();

  function intern(def: FieldDefinition): string {
    let contentKey = stableStringify(def);
    let existing = internIndex.get(contentKey);
    if (existing !== undefined) {
      return existing;
    }
    let id = `f${internIndex.size}`;
    internIndex.set(contentKey, id);
    fieldDefs[id] = def;
    return id;
  }

  // A class the query of a derived field names, or a function answering it.
  let refOf = (type: (...args: never[]) => unknown) => {
    let ref = identifyCard(
      isBaseDef(type) ? type : (type as () => typeof BaseDef)(),
    );
    return ref && isResolvedCodeRef(ref) ? ref : undefined;
  };
  let legacy = legacyClassDeclarations(cardDef);

  let immediateFields = api.getFields(cardDef, { includeComputeds: true });
  for (let [fieldName, field] of Object.entries(immediateFields)) {
    // The field's own declaration, or the one the older class-level spelling
    // gives a `contains` or `containsMany` field that has none.
    let declared =
      (field.derivedRefusal ? undefined : field.derived) ??
      (!field.computeVia &&
      !field.derived &&
      !field.queryDefinition &&
      (field.fieldType === 'contains' || field.fieldType === 'containsMany') &&
      Object.prototype.hasOwnProperty.call(legacy, fieldName)
        ? legacy[fieldName]
        : undefined);
    let isPrimitive = primitive in field.card;
    let queryDefinition = field.queryDefinition
      ? (JSON.parse(JSON.stringify(field.queryDefinition)) as Query) // ensure this is a plain object
      : undefined;
    let def: FieldDefinition = {
      type: field.fieldType,
      isPrimitive,
      isComputed:
        Boolean(field.computeVia) ||
        declared !== undefined ||
        field.derivedRefusal !== undefined,
      fieldOrCard: identifyCard(field.card)!,
      serializerName:
        fieldSerializer in field.card
          ? (field.card[fieldSerializer] as SerializerName)
          : undefined,
      query: queryDefinition,
      searchable: field.searchable,
    };
    if (declared !== undefined) {
      def.rollupVia = captureDerivedDeclaration(declared, refOf);
    } else {
      // A computed declared with `expression()` carries its program as data.
      let program = captureExpression(field.computeVia);
      if (program) {
        def.computeVia = program;
      }
    }
    fields[fieldName] = intern(def);
  }

  // A field whose declaration is refused where the class is read: one that
  // gave its query to `computeVia`.
  let derivedRefused: NonNullable<Definition['derivedRefused']> = {};
  for (let [name, field] of Object.entries(immediateFields)) {
    let refusal = field.derivedRefusal
      ? derivedRefusal(field.derivedRefusal)
      : undefined;
    if (refusal) {
      derivedRefused[name] = refusal;
    }
  }

  // An entry of the older spelling that no field took up: it names a field
  // the class does not declare, or one a rule cannot fill.
  for (let name of Object.keys(legacy)) {
    let field = immediateFields[name];
    if (derivedRefused[name]) {
      continue;
    }
    let refusal = legacyRefusal(
      !field
        ? 'undeclared'
        : field.derived
          ? undefined
          : field.fieldType === 'linksTo' || field.fieldType === 'linksToMany'
            ? 'link'
            : field.computeVia || field.queryDefinition
              ? 'computed'
              : undefined,
    );
    if (refusal) {
      derivedRefused[name] = refusal;
    }
  }

  return {
    fields,
    fieldDefs,
    ...(Object.keys(derivedRefused).length > 0 ? { derivedRefused } : {}),
  };
}

// Look up the immediate `FieldDefinition` for a single field name on
// `definition`. Returns undefined if the field doesn't exist on this
// card. Sync — does not chase nested paths.
export function getImmediateFieldDef(
  definition: Pick<Definition, 'fields' | 'fieldDefs'>,
  fieldName: string,
): FieldDefinition | undefined {
  let id = definition.fields[fieldName];
  if (id === undefined) {
    return undefined;
  }
  return definition.fieldDefs[id];
}

// Resolve a (possibly dotted) field path on `definition`, traversing
// each segment via `lookupDefinition` for non-primitive intermediate
// fields. Each segment costs one definition lookup, all served from
// `CachingDefinitionLookup`'s cache after first touch.
//
// Returns undefined if any segment is missing, if the path goes deeper
// than a primitive, or if an intermediate `fieldOrCard` is unresolved.
export async function getFieldDef(
  definition: Pick<Definition, 'fields' | 'fieldDefs'>,
  dottedPath: string,
  lookupDefinition: (codeRef: CodeRef) => Promise<Definition | undefined>,
): Promise<FieldDefinition | undefined> {
  let segments = dottedPath.split('.');
  let current: Pick<Definition, 'fields' | 'fieldDefs'> = definition;
  for (let i = 0; i < segments.length; i++) {
    let seg = segments[i];
    let fieldDef = getImmediateFieldDef(current, seg);
    if (!fieldDef) {
      return undefined;
    }
    if (i === segments.length - 1) {
      return fieldDef;
    }
    if (fieldDef.isPrimitive) {
      return undefined;
    }
    if (!isResolvedCodeRef(fieldDef.fieldOrCard)) {
      return undefined;
    }
    let next = await lookupDefinition(fieldDef.fieldOrCard);
    if (!next) {
      return undefined;
    }
    current = next;
  }
  return undefined;
}

// A `searchable` annotation path that didn't resolve against the definition
// graph during definition build. Recorded (never thrown) into
// `modules.diagnostics` so a typo / removed field / un-routable segment
// surfaces where authors can see it instead of silently making nothing
// searchable. Carries no owning-codeRef — the caller tags each finding with
// the definition it came from when aggregating across a module.
export interface SearchablePathIssue {
  // The immediate field (on the validated definition) carrying the annotation.
  fieldName: string;
  // The dotted `searchable` path that failed to resolve.
  path: string;
}

// Validate every field's `searchable` annotation on `definition` against the
// definition graph. A path is rooted at the annotated field's TARGET type
// (`fieldOrCard`), matching the search-doc semantics: `searchable: 'address'`
// on `author = linksTo(Author)` names Author's `address` link, so the path
// resolves against Author — not against the card declaring `author`. The
// `true` form (the immediate "self" link) carries no path and is always valid;
// an omitted annotation is skipped. Returns one issue per path that
// `getFieldDef` can't resolve and never throws — definition build is decoupled
// in time from the edit that introduced a bad path, so a throw would surface at
// a confusing moment, and the query-time check is the loud backstop if the
// intended path is ever actually queried. `lookupDefinition` resolves a CodeRef
// to its `Definition`; returning undefined for an unloadable ref makes every
// path under it unresolvable (recorded), which is the intended behavior.
export async function validateSearchablePaths(
  definition: Pick<Definition, 'fields' | 'fieldDefs'>,
  lookupDefinition: (codeRef: CodeRef) => Promise<Definition | undefined>,
): Promise<SearchablePathIssue[]> {
  let issues: SearchablePathIssue[] = [];
  for (let [fieldName, defId] of Object.entries(definition.fields)) {
    let fieldDef = definition.fieldDefs[defId];
    let searchable = fieldDef?.searchable;
    // Omitted = no annotation; `true` = the always-valid self link. Neither
    // carries a path to resolve. A malformed value (not a string or array —
    // e.g. a stray `false`) yields no paths via the fallback below, so it can't
    // throw. Mirrors `seedSearchableRoutes`.
    if (searchable == null || searchable === true) {
      continue;
    }
    let paths =
      typeof searchable === 'string'
        ? [searchable]
        : Array.isArray(searchable)
          ? searchable
          : [];
    // A path is rooted at this field's target type. If we can't even identify
    // that target, none of the paths can be followed.
    let targetDef = isResolvedCodeRef(fieldDef.fieldOrCard)
      ? await lookupDefinition(fieldDef.fieldOrCard)
      : undefined;
    for (let path of paths) {
      // A non-string entry is malformed and names nothing; an empty string is
      // the self link (no deeper path to resolve). Both are valid, not issues.
      if (typeof path !== 'string' || path === '') {
        continue;
      }
      let resolved = targetDef
        ? await getFieldDef(targetDef, path, lookupDefinition)
        : undefined;
      if (!resolved) {
        issues.push({ fieldName, path });
      }
    }
  }
  return issues;
}
