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
// reads counts only when Node can't tell whether its type is a card's or a
// file's, which it needs to store the link. Only trust is asked of a definition
// reached, not its own route, so definitions that reach each other route to
// Node together, and a linked card that the browser indexes for a reason of its
// own holds nothing back.
//
// A route counts declared types. A card can hold a value of a subtype, which
// `blockerOfCard` checks for that card alone. ADR 076 records both rules.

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
  // `stored-link`       `field` links to it, and nothing reads the link.
  by:
    | 'ancestor'
    | 'field'
    | 'formula'
    | 'formula-type'
    | 'link'
    | 'searchable-link'
    | 'stored-link';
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
  // Cards that reach it and that Node indexed since then need the browser. It
  // is about this definition alone: another one reached can have changed
  // earlier, which the route of that one says.
  sourcesChangedAt?: number;
  // The shortest way from the definition asked about.
  path: RouteStep[];
}

// What keeps one card on the browser. `path` leads from `used` to `definition`.
export interface CardBlocker extends RouteBlocker {
  // The definition the card used.
  used: CodeRef;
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
  // Whether it is a card's or a file's.
  | { kind: 'kind' }
  // The value as the search doc has it: every computed field runs, and the
  // links the routes name are expanded.
  | { kind: 'indexed'; routes: string[] }
  // The field at the end of a path, or the value itself for ''. When `whole`,
  // everything inside what the path leads to as well. With `routes`, the search
  // doc has what the path leads to, expanded along them.
  | { kind: 'path'; path: string; whole: boolean; routes?: string[] };

type ValueReads = Extract<Reads, { kind: 'indexed' | 'path' }>;

interface Edge {
  step: RouteStep;
  reads: Reads;
}

interface Found {
  definition?: ResolvedDefinition;
  // What tells the class from others, whichever ref named it.
  identity: string;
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

// A computed field that reads itself can make the path read past it longer each
// time around, without end. A longer path than this is cut to it, and what it
// then leads to counts as read whole, which covers the rest.
const MAX_PATH_FIELDS = 24;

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

  // What keeps one card on the browser though its definition routes to Node.
  //
  // A field or link can hold a value of a subtype, which only the card that
  // holds it says, and a card saved a moment ago can be the first to hold one.
  // `used` is every definition the card's Node visit used, as its result names
  // them, so it has the types of the values and of the linked cards that were
  // read, and none behind a link that wasn't. It has the type of the card's
  // file too, whose row the visit also gives. The visit's result can't be used
  // when this gives a blocker, or when the visit is `rejected`.
  async blockerOfCard(
    used: readonly CodeRef[],
  ): Promise<CardBlocker | undefined> {
    let inherited: CardBlocker | undefined;
    for (let ref of used) {
      let { definition } = await this.#find(ref);
      let path: RouteStep[] = [];
      for (let reached of [ref, ...(definition?.extends ?? [])]) {
        if (reached !== ref) {
          path = [{ by: 'ancestor', definition: reached }];
        }
        let { notReady } = await this.#find(reached);
        if (notReady) {
          let { isInherited, ...why } = notReady;
          let blocker = { used: ref, definition: reached, ...why, path };
          if (!isInherited) {
            return blocker;
          }
          inherited ??= blocker;
        }
      }
    }
    return inherited;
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
    visits.push({
      ref: root,
      reads: {
        kind: 'indexed',
        routes: definition ? ownRoutes(definition) : [],
      },
    });
    // The verdict on a definition is what vouches for the types only it can
    // name.
    for (let ref = root; 'type' in ref; ref = ref.card) {
      visits.push({ ref: ref.card, reads: { kind: 'nothing' } });
    }
    let inherited: RouteBlocker | undefined;
    for (let visit of visits) {
      let { definition, identity, notReady } = await this.#find(visit.ref);
      // A type its module doesn't export is named by the field that holds it,
      // so one that holds itself has a longer ref each time around. Its class
      // is what ends the loop.
      let key = visitKey(identity, visit.reads);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (visit.reads.kind === 'kind') {
        if (notReady && !saysKind(definition)) {
          return blockerAt(visit, notReady);
        }
        continue;
      }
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
          visits.push({ ref: step.definition, reads, step, from: visit });
        }
      }
    }
    return inherited;
  }

  #edgesFrom(ref: CodeRef, definition: ResolvedDefinition, reads: Reads) {
    let key = visitKey(internalKeyOf(ref), reads);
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
        let read = await this.#nodeDefinitions.unexportedDefinition(ref);
        return {
          identity: read?.declaredAs ?? internalKeyOf(ref),
          ...found(read?.definition, undefined),
        };
      }
      let identity = internalKeyOf(ref);
      let { isServed, definitions, trust } = await this.#module(ref.module);
      return isServed
        ? { identity, ...found(definitions.get(ref.name), trust.get(ref.name)) }
        : { identity, notReady: notReadyFor('unserved-realm') };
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
): Omit<Found, 'identity'> {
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

// Whether a definition tells a card from a file. A rejected one does unless its
// parents couldn't be followed to either.
function saysKind(definition: ResolvedDefinition | undefined): boolean {
  return (
    definition !== undefined &&
    (definition.type !== 'field-def' ||
      definition.translation.status !== 'rejected')
  );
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
//
// Types are the declared ones. `blockerOfCard` checks the subtypes a card holds
// in their place.
function edgesFrom(definition: ResolvedDefinition, reads: Reads): Edge[] {
  if (reads.kind === 'nothing' || reads.kind === 'kind') {
    return [];
  }
  let edges: Edge[] = definition.extends.map((ancestor) => ({
    step: { by: 'ancestor', definition: ancestor },
    reads: { kind: 'nothing' },
  }));
  let readsAll = reads.kind === 'indexed' || (reads.path === '' && reads.whole);
  for (let [name, id] of Object.entries(definition.fields)) {
    let field = definition.fieldDefs[id];
    let { type, fieldOrCard, query, computed } = field;
    let isLink = type === 'linksTo' || type === 'linksToMany';
    // A query's results, and a computed field that reads a path nothing is
    // known about, are left out of the row and never read. One that names a
    // query's field can return before it reads it.
    let isLeftOut =
      query !== undefined || computed?.tainted?.reason === 'unresolved-read';
    let inside = isLeftOut ? undefined : readsInside(reads, name, isLink);
    if (computed?.as) {
      // Building a type builds what its formulas make, whether or not they run.
      edges.push({
        step: { by: 'formula-type', field: name, definition: computed.as },
        reads: inside ?? { kind: 'path', path: '', whole: false },
      });
    }
    if (!isLeftOut && (readsAll || inside)) {
      for (let read of [
        ...formulaReads(name, field),
        ...(inside ? readsOfReturned(name, field, inside) : []),
      ]) {
        edges.push({
          step: { by: 'formula', field: name, definition: definition.codeRef },
          reads: read,
        });
      }
    }
    if (!isLink) {
      // A card needs the type of a contained value either way.
      edges.push({
        step: { by: 'field', field: name, definition: fieldOrCard },
        reads: inside ?? { kind: 'path', path: '', whole: false },
      });
    } else if (inside) {
      edges.push({
        step: {
          by: reads.kind === 'indexed' ? 'searchable-link' : 'link',
          field: name,
          definition: fieldOrCard,
        },
        reads: inside,
      });
    } else if ((!field.isComputed || field.ownRealm) && !query) {
      edges.push({
        step: { by: 'stored-link', field: name, definition: fieldOrCard },
        reads: { kind: 'kind' },
      });
    }
  }
  return edges;
}

// What is read of the value of one field, given what is read of the value that
// has the field. Undefined when nothing is.
function readsInside(
  reads: ValueReads,
  name: string,
  isLink: boolean,
): ValueReads | undefined {
  if (reads.kind === 'indexed') {
    let { matched, tails } = matchSearchableRoutes(reads.routes, name);
    return isLink && !matched ? undefined : { kind: 'indexed', routes: tails };
  }
  let { path, whole, routes } = reads;
  if (path === '') {
    return whole ? { kind: 'path', path: '', whole } : undefined;
  }
  let [head, ...tail] = path.split('.');
  if (name !== head) {
    return undefined;
  }
  // A formula can return a contained value, and its computed fields then run
  // where it ends up.
  return !isLink && tail.length === 0 && !whole
    ? { kind: 'indexed', routes: routes ?? [] }
    : readsAt(tail, whole, routes);
}

function readsAt(
  path: string[],
  whole: boolean,
  routes?: string[],
): ValueReads {
  if (path.length > MAX_PATH_FIELDS) {
    return {
      kind: 'path',
      path: path.slice(0, MAX_PATH_FIELDS).join('.'),
      whole: true,
    };
  }
  return path.length === 0 && routes
    ? { kind: 'indexed', routes }
    : {
        kind: 'path',
        path: path.join('.'),
        whole,
        ...(routes ? { routes } : {}),
      };
}

// What a read inside the value of a computed field reads of the values its
// formula returned, whose types can say more than the one the field declares.
// The formula can have put a returned value anywhere inside what it built, so
// the read may go on into it from any point along its path.
function readsOfReturned(
  name: string,
  field: ResolvedFieldDefinition,
  inside: ValueReads,
): Reads[] {
  let { computed, computedBy, isPrimitive } = field;
  let returned = computedBy
    ? isPrimitive
      ? []
      : (baseComputedReads(computedBy, name) ?? [])
    : (computed?.returnedReads ?? []);
  let isLink = field.type === 'linksTo' || field.type === 'linksToMany';
  // A compound value is in the doc without a route, and the formula's own reads
  // cover that. A route leads on from it, or expands a link.
  let routes =
    inside.kind === 'path' || isLink || inside.routes.length > 0
      ? inside.routes?.flatMap(suffixesOf)
      : undefined;
  let path = inside.kind === 'path' ? inside.path : '';
  let whole = inside.kind === 'path' && inside.whole;
  let rests = [...suffixesOf(path), ...(whole || routes ? [''] : [])];
  return returned.flatMap((from) =>
    rests.map((rest) =>
      readsAt([...namesIn(from), ...namesIn(rest)], whole, routes),
    ),
  );
}

// `a.b.c`, `b.c` and `c`.
function suffixesOf(path: string): string[] {
  let names = namesIn(path);
  return names.map((_, i) => names.slice(i).join('.'));
}

function namesIn(path: string): string[] {
  return path === '' ? [] : path.split('.');
}

// What the formula of a computed field reads of the card or value it is on.
// None for a field that isn't computed.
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
  if (!computed) {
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

function visitKey(identity: string, reads: Reads): string {
  let routes =
    'routes' in reads && reads.routes && [...new Set(reads.routes)].sort();
  return JSON.stringify([identity, { ...reads, routes }]);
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
