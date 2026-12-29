import type { DBAdapter } from '../db.ts';
import type { CodeRef } from '../code-ref.ts';
import type {
  ResolvedDefinition,
  ResolvedFieldDefinition,
} from '../definition-resolver/types.ts';
import { internalKeyOf } from '../internal-key.ts';
import {
  baseComputed,
  baseComputedReads,
} from '../node-indexer/base-computeds.ts';
import { matchSearchableRoutes, routesForField } from '../searchable-routes.ts';
import {
  definitionTrust,
  nodeDefinitionsOf,
  type DefinitionTrust,
  type UntrustedReason,
} from './definition-trust.ts';
import type { NodeDefinitions } from './node-definitions.ts';

// Which indexer handles a definition's cards.
//
// Node does when the definition is trusted (`definitionTrust`) and so is every
// definition its cards reach: ancestors, field types, and the types of the
// linked cards that a formula or a searchable route reads. A link that nothing
// reads doesn't count. Only trust is asked of a definition reached, not its own
// route, so definitions that reach each other route to Node together, and a
// linked card that the browser indexes for a reason of its own holds nothing
// back. ADR 076 records the rule.

export type RouteCause =
  | UntrustedReason
  // It builds on a definition that no realm on this server holds, such as one
  // in a realm on another realm server.
  | 'unserved-realm'
  // It can't be built: its module is gone, doesn't parse or doesn't export it.
  | 'not-built';

// One step from a definition to one it reaches.
export interface RouteStep {
  // `ancestor`          it adopts from the definition.
  // `field`             `field` holds a value of it.
  // `formula`           the formula of `field` runs. The step stays on the same
  //                     definition, and those after it follow what it reads.
  // `formula-type`      the formula of `field` makes its value one of it.
  // `link`              `field` links to it, and a formula reads the link.
  // `searchable-link`   `field` links to it, and a searchable route names it.
  by:
    | 'ancestor'
    | 'field'
    | 'formula'
    | 'formula-type'
    | 'link'
    | 'searchable-link';
  field?: string;
  // The definition the step leads to.
  definition: CodeRef;
}

// What keeps a definition's cards on the browser.
export interface RouteBlocker {
  // The definition that isn't ready. It is the one asked about when that one is
  // at fault itself, and `path` is then empty.
  definition: CodeRef;
  cause: RouteCause;
  // Why the Node indexer can't use it, as codes, when `cause` is `rejected` or
  // `unserved-realm`. Empty when its source has been mended since the check
  // that rejected it.
  reasons: string[];
  // When the definition's sources first changed since the check it last passed,
  // in epoch milliseconds, for one that stayed on Node through the change.
  // Cards that reach it and that Node indexed since then need the browser.
  sourcesChangedAt?: number;
  // The shortest way from the definition asked about.
  path: RouteStep[];
}

export interface DefinitionRoute {
  route: ResolvedDefinition['route'];
  // The definition, with its `route` filled in. Absent when it can't be built.
  definition?: ResolvedDefinition;
  // Set when `route` is `browser`.
  blocker?: RouteBlocker;
}

// What of a definition's cards is read once they are reached.
type Reads =
  // Nothing beyond the definition itself.
  | { kind: 'nothing' }
  // The value as the search doc has it: every computed field runs, and the
  // links the routes name are expanded.
  | { kind: 'indexed'; routes: string[] }
  // The field at the end of a path, or the value itself for ''. When `whole`,
  // everything inside what the path leads to as well.
  | { kind: 'path'; path: string; whole: boolean };

interface Edge {
  step: RouteStep;
  reads: Reads;
}

interface Found {
  definition?: ResolvedDefinition;
  notReady?: Pick<RouteBlocker, 'cause' | 'reasons' | 'sourcesChangedAt'> & {
    // Whether all that is wrong comes from other definitions, which its
    // reasons name.
    isInherited: boolean;
  };
}

interface Module {
  isServed: boolean;
  definitions: Map<string, ResolvedDefinition>;
  trust: Map<string, DefinitionTrust>;
}

// A type its module doesn't export is named by the field that holds it, so one
// that holds itself has a longer name each time around, without end.
const MAX_UNEXPORTED_DEPTH = 5;

// The routes of definitions, worked out as they are asked for.
//
// It reads each definition and its trust once, so make one for each index pass:
// its answers all come from the verdicts as the pass found them.
export class DefinitionRoutes {
  #dbAdapter: DBAdapter;
  #nodeDefinitions: NodeDefinitions;
  #modules = new Map<string, Promise<Module>>();
  #found = new Map<string, Promise<Found>>();
  #edges = new Map<string, Edge[]>();
  #routes = new Map<string, Promise<DefinitionRoute>>();

  constructor(dbAdapter: DBAdapter, nodeDefinitions: NodeDefinitions) {
    this.#dbAdapter = dbAdapter;
    this.#nodeDefinitions = nodeDefinitions;
  }

  // The route of the definition a code ref names, whose module is absolute.
  async routeOf(codeRef: CodeRef): Promise<DefinitionRoute> {
    return await memoized(this.#routes, internalKeyOf(codeRef), () =>
      this.#routeOf(codeRef),
    );
  }

  async #routeOf(codeRef: CodeRef): Promise<DefinitionRoute> {
    let { definition } = await this.#find(codeRef);
    let blocker = await this.#blockerOf(codeRef, definition);
    let route = blocker ? ('browser' as const) : ('node' as const);
    return {
      route,
      ...(definition ? { definition: { ...definition, route } } : {}),
      ...(blocker ? { blocker } : {}),
    };
  }

  // The nearest definition that isn't ready, searched breadth first. One whose
  // reasons all come from others is passed over for the one they come from, and
  // is the answer only when the search doesn't get there.
  async #blockerOf(
    codeRef: CodeRef,
    definition: ResolvedDefinition | undefined,
  ): Promise<RouteBlocker | undefined> {
    interface Visit {
      ref: CodeRef;
      reads: Reads;
      step?: RouteStep;
      from?: Visit;
    }
    // An array grows safely while it is iterated.
    let visits: Visit[] = [];
    let seen = new Set<string>();
    let take = (visit: Visit) => {
      let key = visitKey(visit.ref, visit.reads);
      if (!seen.has(key) && depthOf(visit.ref) <= MAX_UNEXPORTED_DEPTH) {
        seen.add(key);
        visits.push(visit);
      }
    };
    let blockerAt = (
      { ref, step, from }: Visit,
      { isInherited: _, ...notReady }: NonNullable<Found['notReady']>,
    ): RouteBlocker => {
      let path: RouteStep[] = [];
      for (; step; { step, from } = from!) {
        path.unshift(step);
      }
      return { definition: ref, ...notReady, path };
    };

    let root = definition?.codeRef ?? codeRef;
    take({
      ref: root,
      reads: {
        kind: 'indexed',
        routes: definition ? ownRoutes(definition) : [],
      },
    });
    // The verdict on a definition is what vouches for the types only it can
    // name.
    for (let ref = root; 'type' in ref; ref = ref.card) {
      take({ ref: ref.card, reads: { kind: 'nothing' } });
    }
    let inherited: RouteBlocker | undefined;
    for (let visit of visits) {
      let { definition, notReady } = await this.#find(visit.ref);
      if (notReady && !notReady.isInherited) {
        return blockerAt(visit, notReady);
      }
      if (notReady) {
        inherited ??= blockerAt(visit, notReady);
      }
      if (definition) {
        for (let { step, reads } of this.#edgesFrom(
          visit.ref,
          definition,
          visit.reads,
        )) {
          take({ ref: step.definition, reads, step, from: visit });
        }
      }
    }
    return inherited;
  }

  #edgesFrom(ref: CodeRef, definition: ResolvedDefinition, reads: Reads) {
    let key = visitKey(ref, reads);
    let edges = this.#edges.get(key);
    if (!edges) {
      edges = edgesFrom(definition, reads);
      this.#edges.set(key, edges);
    }
    return edges;
  }

  #find(ref: CodeRef): Promise<Found> {
    return memoized(this.#found, internalKeyOf(ref), async () => {
      if ('type' in ref) {
        let definition = await this.#nodeDefinitions.unexportedDefinition(ref);
        return found(definition, undefined);
      }
      let { isServed, definitions, trust } = await this.#module(ref.module);
      return isServed
        ? found(definitions.get(ref.name), trust.get(ref.name))
        : { notReady: notReadyFor('unserved-realm') };
    });
  }

  #module(module: string): Promise<Module> {
    return memoized(this.#modules, module, async () => {
      let node = await this.#nodeDefinitions.entryOf(module);
      if (!node) {
        return {
          isServed: await this.#nodeDefinitions.isServed(module),
          definitions: new Map(),
          trust: new Map(),
        };
      }
      return {
        isServed: true,
        definitions: new Map(
          [...nodeDefinitionsOf(node)].map(([name, { definition }]) => [
            name,
            definition as ResolvedDefinition,
          ]),
        ),
        trust: await definitionTrust(
          this.#dbAdapter,
          node,
          this.#nodeDefinitions.indexerVersion,
        ),
      };
    });
  }
}

// A definition and why it isn't ready for Node, whatever it reaches. A further
// condition on a single definition belongs here. `trust` is undefined for a
// definition that has no verdict of its own because its module doesn't export
// it.
function found(
  definition: ResolvedDefinition | undefined,
  trust: DefinitionTrust | undefined,
): Found {
  if (!definition) {
    return { notReady: notReadyFor('not-built') };
  }
  let untrusted = trust && !trust.trusted ? trust : undefined;
  let changed =
    untrusted?.sourcesChangedAt === undefined
      ? {}
      : { sourcesChangedAt: untrusted.sourcesChangedAt };
  let rejection = rejectionOf(definition);
  if (rejection) {
    return { definition, notReady: { ...rejection, ...changed } };
  }
  return {
    definition,
    ...(untrusted
      ? { notReady: { ...notReadyFor(untrusted.reason), ...changed } }
      : {}),
  };
}

function notReadyFor(cause: RouteCause): NonNullable<Found['notReady']> {
  return { cause, reasons: [], isInherited: false };
}

// Why the Node indexer can't use a definition as its source is now.
function rejectionOf({
  codeRef,
  translation,
  fields,
  fieldDefs,
}: ResolvedDefinition): Found['notReady'] {
  let reasons: { code: string; isOwn: boolean }[] =
    translation.status === 'rejected'
      ? translation.reasons.map(({ code, at }) => ({ code, isOwn: !at }))
      : [];
  // A visit rejects a card for a base realm field it has no implementation of,
  // which the definition doesn't say.
  for (let [name, id] of Object.entries(fields)) {
    let { computedBy } = fieldDefs[id];
    if (computedBy && !baseComputed(computedBy, name)) {
      reasons.push({
        code: 'no-node-computed',
        isOwn: internalKeyOf(computedBy) === internalKeyOf(codeRef),
      });
    }
  }
  if (reasons.length === 0) {
    return undefined;
  }
  let own = reasons.filter(({ isOwn }) => isOwn);
  let codes = [
    ...new Set((own.length > 0 ? own : reasons).map(({ code }) => code)),
  ];
  return {
    cause: codes.every((code) => code === 'non-realm-definition')
      ? 'unserved-realm'
      : 'rejected',
    reasons: codes,
    isInherited: own.length === 0,
  };
}

// The searchable routes of a definition's own cards.
function ownRoutes({ fields, fieldDefs }: ResolvedDefinition): string[] {
  return Object.entries(fields).flatMap(([name, id]) =>
    routesForField(name, fieldDefs[id].searchable),
  );
}

// The definitions one reaches in a single step, given what of its cards is
// read. This follows `buildSearchDoc` and `ComputedFieldsPass`, which read a
// card by the same rules.
function edgesFrom(definition: ResolvedDefinition, reads: Reads): Edge[] {
  if (reads.kind === 'nothing') {
    return [];
  }
  let edges: Edge[] = definition.extends.map((ancestor) => ({
    step: { by: 'ancestor', definition: ancestor },
    reads: { kind: 'nothing' },
  }));
  let [head, ...tail] = reads.kind === 'path' ? reads.path.split('.') : [];
  let readsAll = reads.kind === 'indexed' || (reads.path === '' && reads.whole);
  for (let [name, id] of Object.entries(definition.fields)) {
    let field = definition.fieldDefs[id];
    let { type, fieldOrCard, query, computed } = field;
    if (computed?.as) {
      // Building a type builds what its formulas make, whether or not they run.
      edges.push({
        step: { by: 'formula-type', field: name, definition: computed.as },
        reads: { kind: 'path', path: '', whole: false },
      });
    }
    if (readsAll || name === head) {
      for (let read of formulaReads(name, field)) {
        edges.push({
          step: { by: 'formula', field: name, definition: definition.codeRef },
          reads: read,
        });
      }
    }
    if (type === 'contains' || type === 'containsMany') {
      edges.push({
        step: { by: 'field', field: name, definition: fieldOrCard },
        reads: readsOfValue(reads, name, head, tail),
      });
      continue;
    }
    if (query) {
      // A field that depends on a query's results is left out of the row.
      continue;
    }
    if (reads.kind === 'indexed') {
      let { matched, tails } = matchSearchableRoutes(reads.routes, name);
      if (matched) {
        edges.push({
          step: { by: 'searchable-link', field: name, definition: fieldOrCard },
          reads: { kind: 'indexed', routes: tails },
        });
      }
    } else if (readsAll || name === head) {
      edges.push({
        step: { by: 'link', field: name, definition: fieldOrCard },
        reads: {
          kind: 'path',
          path: readsAll ? '' : tail.join('.'),
          whole: reads.whole,
        },
      });
    }
  }
  return edges;
}

// What is read of a contained value, whose type a card needs either way.
function readsOfValue(
  reads: Exclude<Reads, { kind: 'nothing' }>,
  name: string,
  head: string | undefined,
  tail: string[],
): Reads {
  if (reads.kind === 'indexed') {
    return {
      kind: 'indexed',
      routes: matchSearchableRoutes(reads.routes, name).tails,
    };
  }
  let { path, whole } = reads;
  if (path === '') {
    return { kind: 'path', path: '', whole };
  }
  if (name !== head) {
    return { kind: 'path', path: '', whole: false };
  }
  return tail.length === 0 && !whole
    ? // A formula can return the value, and its computed fields then run where
      // it ends up.
      { kind: 'indexed', routes: [] }
    : { kind: 'path', path: tail.join('.'), whole };
}

// What the formula of a computed field reads of the card or value it is on.
// None for a field that isn't computed, or that the indexer doesn't run.
function formulaReads(
  name: string,
  { computed, computedBy }: ResolvedFieldDefinition,
): Reads[] {
  if (computedBy) {
    return (baseComputedReads(computedBy, name) ?? []).map((path) => ({
      kind: 'path',
      path,
      whole: false,
    }));
  }
  if (!computed || computed.tainted) {
    return [];
  }
  return [
    ...computed.reads.map(
      (path): Reads => ({ kind: 'path', path, whole: false }),
    ),
    ...(computed.wholeReads ?? []).map(
      (path): Reads => ({ kind: 'path', path, whole: true }),
    ),
  ];
}

function visitKey(ref: CodeRef, reads: Reads): string {
  let read =
    reads.kind === 'indexed'
      ? [...new Set(reads.routes)].sort()
      : reads.kind === 'path'
        ? [reads.path, reads.whole]
        : [];
  return JSON.stringify([internalKeyOf(ref), reads.kind, ...read]);
}

function depthOf(ref: CodeRef): number {
  return 'type' in ref ? 1 + depthOf(ref.card) : 0;
}

// A read that throws is tried again the next time it is asked for.
function memoized<T>(
  memo: Map<string, Promise<T>>,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  let pending = memo.get(key);
  if (!pending) {
    pending = compute();
    memo.set(key, pending);
    pending.catch(() => memo.delete(key));
  }
  return pending;
}
