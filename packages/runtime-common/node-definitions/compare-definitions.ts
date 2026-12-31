import type { DefinitionCacheEntry } from '../definition-lookup.ts';
import type {
  RejectCode,
  ResolvedDefinition,
  Translation,
} from '../definition-resolver/types.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import type { ModuleDefinitionResult } from '../index.ts';
import { joinKey } from '../index-runner/compare-index-results.ts';
import { isPlainObject } from '../is-plain-object.ts';
import { PAST_LIMIT_STATUS } from './build-entry.ts';
import {
  DEFINITION_CODES,
  FIELD_CODES,
  TYPES_CODE,
} from './definition-hashes.ts';

// How the definition the Node builder resolves for an export compares with the
// one a prerender tab builds.
//
//   match     they agree on everything a `Definition` says, and on `types`,
//             the adoption chain cached beside it
//   mismatch  they don't, or only one of the two exists
//   rejected  the Node builder can't express part of the definition, so its
//             cards stay with the browser whether or not the rest agrees
export type DefinitionVerdict = 'match' | 'mismatch' | 'rejected';

// What about a definition, or about one of its fields, differs.
export type DefinitionDifferenceCode =
  | (typeof DEFINITION_CODES)[keyof typeof DEFINITION_CODES]
  | (typeof FIELD_CODES)[keyof typeof FIELD_CODES]
  // An entry of `types` that differs, is missing or is extra. Operation
  // permission policies read a type's `types` from the definition cache to
  // decide which rules apply to a create, a search, a stored source or file
  // read, the paths a grant opens, and whether a write makes a policy card,
  // so this one can grant or refuse access. A stored card's chain is the one
  // on its index row, which row parity compares.
  | typeof TYPES_CODE
  // A field only the tab's definition has, or only the Node builder's.
  | 'missing-field'
  | 'extra-field'
  // The module has the definition on one side only.
  | 'missing-in-node'
  | 'missing-in-browser'
  // One side answered with an error where the other built the definition. When
  // Node's is that the module is past a limit of the parser's, the definition is
  // rejected as `module-past-limit`.
  | 'node-error'
  | 'browser-error';

// Where the two differ, never what either holds there, so differences are
// safe to log and store.
export interface DefinitionDifference {
  // A JSON path in the definition, with each field's definition under its
  // name, such as `fields.author.searchable`, or in `types`, such as
  // `types[1]`; '' for the definition itself.
  path: string;
  code: DefinitionDifferenceCode;
}

export interface DefinitionCheck {
  // The export.
  name: string;
  verdict: DefinitionVerdict;
  // Each code among the differences, or for a rejected definition among the
  // reasons it is rejected, once.
  reasons: (DefinitionDifferenceCode | RejectCode | 'module-past-limit')[];
  // A rejected definition's too, which is compared as far as it goes.
  differences: DefinitionDifference[];
  // Null when the Node builder has no such definition.
  translation: Translation | null;
}

type Side = Pick<DefinitionCacheEntry, 'definitions' | 'error'>;

// Compares a module's two cache entries, one definition at a time. A
// definition neither side could build isn't among those answered.
//
// A change to what is compared, or how, changes what `definitionHash` covers
// too, so that verdicts recorded before it are checked again (ADR 075 §1.3).
export function compareDefinitions(
  browser: Side,
  node: Side,
): DefinitionCheck[] {
  let browserDefinitions = definitionsByName(browser);
  let nodeDefinitions = definitionsByName(node);
  let names = new Set([
    ...browserDefinitions.keys(),
    ...nodeDefinitions.keys(),
  ]);
  return [...names].sort().flatMap((name) => {
    let ofBrowser = browserDefinitions.get(name);
    let ofNode = nodeDefinitions.get(name);
    let differences: DefinitionDifference[];
    if (ofBrowser && ofNode) {
      differences = [
        ...differencesBetween(
          ofBrowser.definition,
          ofNode.definition as ResolvedDefinition,
        ),
        ...differingPaths(ofBrowser.types, ofNode.types, 'types').map(
          (path): DefinitionDifference => ({ path, code: TYPES_CODE }),
        ),
      ];
    } else if (ofBrowser) {
      let code = node.error
        ? ('node-error' as const)
        : ('missing-in-node' as const);
      differences = [{ path: '', code }];
    } else if (ofNode) {
      // A name that is there but holds no definition holds its error.
      let code =
        browser.error || browserDefinitions.has(name)
          ? ('browser-error' as const)
          : ('missing-in-browser' as const);
      differences = [{ path: '', code }];
    } else {
      return [];
    }
    let translation =
      (ofNode?.definition as ResolvedDefinition | undefined)?.translation ??
      null;
    let rejected = translation?.status === 'rejected' ? translation : undefined;
    let isPastLimit = !ofNode && node.error?.error.status === PAST_LIMIT_STATUS;
    return [
      {
        name,
        verdict:
          rejected || isPastLimit
            ? 'rejected'
            : differences.length > 0
              ? 'mismatch'
              : 'match',
        reasons: isPastLimit
          ? ['module-past-limit']
          : [
              ...new Set(
                (rejected?.reasons ?? differences).map(({ code }) => code),
              ),
            ],
        differences,
        translation,
      },
    ];
  });
}

// Each definition, with the adoption chain cached beside it, by its export's
// name, undefined for one that is an error.
function definitionsByName({
  definitions,
}: Side): Map<
  string,
  Pick<ModuleDefinitionResult, 'definition' | 'types'> | undefined
> {
  return new Map(
    Object.entries(definitions).map(([key, entry]) => [
      key.slice(key.lastIndexOf('/') + 1),
      entry.type === 'definition' ? entry : undefined,
    ]),
  );
}

// Compares what a `Definition` says, leaving out what only a resolved one
// does. Fields are compared by name, since the ids they share definitions
// under differ when their formulas do.
function differencesBetween(
  browser: Definition,
  node: ResolvedDefinition,
): DefinitionDifference[] {
  let differences: DefinitionDifference[] = [];
  for (let [key, code] of Object.entries(DEFINITION_CODES) as [
    keyof typeof DEFINITION_CODES,
    DefinitionDifferenceCode,
  ][]) {
    for (let path of differingPaths(browser[key], node[key], key)) {
      differences.push({ path, code });
    }
  }
  let names = new Set([
    ...Object.keys(browser.fields),
    ...Object.keys(node.fields),
  ]);
  for (let name of [...names].sort()) {
    let path = joinKey('fields', name);
    let ofBrowser = browser.fieldDefs[browser.fields[name]];
    let ofNode = node.fieldDefs[node.fields[name]];
    if (!ofBrowser || !ofNode) {
      differences.push({
        path,
        code: ofBrowser ? 'missing-field' : 'extra-field',
      });
      continue;
    }
    for (let [key, code] of Object.entries(FIELD_CODES) as [
      keyof FieldDefinition,
      DefinitionDifferenceCode,
    ][]) {
      for (let differing of differingPaths(
        ofBrowser[key],
        ofNode[key],
        joinKey(path, key),
      )) {
        differences.push({ path: differing, code });
      }
    }
  }
  return differences;
}

// Where two JSON values differ. The order of an object's keys doesn't count,
// and a key that is `undefined` is absent, as it is once stored.
function differingPaths(a: unknown, b: unknown, path: string): string[] {
  if (a === b) {
    return [];
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    let keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys]
      .sort()
      .flatMap((key) => differingPaths(a[key], b[key], joinKey(path, key)));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    let length = Math.max(a.length, b.length);
    return Array.from({ length }, (_, i) =>
      differingPaths(a[i], b[i], `${path}[${i}]`),
    ).flat();
  }
  return [path];
}
