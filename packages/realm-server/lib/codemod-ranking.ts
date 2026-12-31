import { convertRealm } from '@cardstack/runtime-common/codemod/convert-realm';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import type { CodeRef } from '@cardstack/runtime-common/code-ref';
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { resolveDefinition } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  LowerOperations,
  RejectCode,
  ResolvedDefinition,
  ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import {
  executableExtensions,
  hasExecutableExtension,
} from '@cardstack/runtime-common/executable-extensions';
import {
  parseModuleIR,
  parseProgram,
} from '@cardstack/runtime-common/module-ir/parse';
import { isPastLimit } from '@cardstack/runtime-common/syntax-nesting';
import type { Span } from '@cardstack/runtime-common/module-ir/types';
import { rri } from '@cardstack/runtime-common/realm-identifiers';
import {
  matchSearchableRoutes,
  routesForField,
} from '@cardstack/runtime-common/searchable-routes';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';

import { lookupPlatformIconModuleIR } from './platform-icon-modules.ts';

// Ranks what keeps a server's cards off the Node indexer by the index rows it
// holds back, and reports what the codemod would do to each realm.
// `scripts/rank-codemod-blockers` runs it over production.
//
// The rows are weighed with the definition resolver, which decides whether Node
// can index a card. It rejects a definition for a form outside the supported
// syntax and for each JavaScript body the translator, which the codemod
// shares, can't translate.

export interface RankedRealm {
  // Its registered prefix, or its URL when it has none.
  realm: string;
  // Its other addresses, which imports and index rows may name it by.
  aliases: string[];
  // `platform` is the base realm, which is read and never converted. A
  // `published` realm is a copy of another: its rows count, but the codemod's
  // outcome is its source realm's.
  kind: 'platform' | 'catalog' | 'published' | 'other';
  // Each module's authored source, by its path in the realm.
  modules: Map<string, string>;
}

// Index rows of one realm that have the same card type.
export interface RowGroup {
  // Any of the realm's addresses.
  realm: string;
  // The internal key of the cards' type. Null for a row with no type.
  type: string | null;
  rows: number;
}

// Where the code at fault is. A `copy` is outside the catalog and has the same
// text as a module of the catalog, or a class or function of one.
export type Origin = 'catalog' | 'copy' | 'other';

export interface Weight {
  // Index rows whose card reaches this.
  rows: number;
  // Those that reach nothing else on the same list.
  rowsAlone: number;
  // `rows` by where the code at fault is. A row can count under several.
  rowsFrom: Record<Origin, number>;
  // The classes and functions that have it, among those a row reaches.
  places: number;
}

export type BlockerCode = RejectCode | 'module-error';

export interface CodemodRanking {
  rows: {
    total: number;
    // Rows whose type is a definition in one of the realms.
    matched: number;
    heldBack: number;
  };
  // Modules a row or a comparison with the catalog needed that are too
  // large or nest too deeply for the parser. They count as missing.
  tooDeep: number;
  codes: ({ code: BlockerCode } & Weight)[];
  // The methods, globals and constructors with no translation.
  names: ({ code: BlockerCode; name: string } & Weight)[];
  places: ({
    // A class or function, as `<module>#<name>`, or a module by itself when it
    // can't be read or the code is in neither.
    place: string;
    origin: Origin;
    // The fields of the class that are at fault.
    fields: string[];
    codes: BlockerCode[];
  } & Omit<Weight, 'rowsFrom' | 'places'>)[];
  realms: { realm: string; rows: number; summary: RealmReport['summary'] }[];
}

interface Module extends ModuleSource {
  realm: RankedRealm;
}

// One reason some code keeps the cards that reach it off Node.
interface Blocker {
  code: BlockerCode;
  name?: string;
  place: string;
  field?: string;
  origin: Origin;
}

export async function rankCodemodBlockers(
  realms: RankedRealm[],
  rowGroups: RowGroup[],
  onProgress: (message: string) => void = () => {},
): Promise<CodemodRanking> {
  let modules = new Modules(realms);
  let reach = new Reach(modules);

  let rows = { total: 0, matched: 0, heldBack: 0 };
  let rowsIn = new Map<string, number>();
  let codes = new Tally<{ code: BlockerCode }>();
  let names = new Tally<{ code: BlockerCode; name: string }>();
  let places = new Tally<{ place: string; origin: Origin }>();
  let faults = new Map<
    string,
    { fields: Set<string>; codes: Set<BlockerCode> }
  >();
  for (let [i, group] of rowGroups.entries()) {
    if (i % 1000 === 0) {
      onProgress(`${i} of ${rowGroups.length} groups of rows weighed`);
    }
    rows.total += group.rows;
    let realm = modules.canonical(group.realm);
    rowsIn.set(realm, (rowsIn.get(realm) ?? 0) + group.rows);
    let blockers = group.type && (await reach.from(group.type));
    if (!blockers) {
      continue;
    }
    rows.matched += group.rows;
    if (blockers.length === 0) {
      continue;
    }
    rows.heldBack += group.rows;
    codes.add(group.rows, blockers, ({ code }) => ({ code }));
    names.add(group.rows, blockers, ({ code, name }) =>
      name === undefined ? undefined : { code, name },
    );
    places.add(group.rows, blockers, ({ place, origin }) => ({
      place,
      origin,
    }));
    for (let { place, field, code } of blockers) {
      let fault = faults.get(place) ?? { fields: new Set(), codes: new Set() };
      faults.set(place, fault);
      fault.codes.add(code);
      if (field !== undefined) {
        fault.fields.add(field);
      }
    }
  }

  let summaries: CodemodRanking['realms'] = [];
  for (let { realm, kind, modules: paths } of realms) {
    if (kind === 'platform' || kind === 'published' || paths.size === 0) {
      continue;
    }
    onProgress(`converting ${realm}`);
    let { report } = await convertRealm({
      realm,
      modules: [...paths.keys()].map((path) => realm + path),
      lookupModule: async (identifier) => modules.authored(identifier),
    });
    summaries.push({
      realm,
      rows: rowsIn.get(realm) ?? 0,
      summary: report.summary,
    });
  }

  return {
    rows,
    tooDeep: modules.tooDeep,
    codes: codes.ranked(),
    names: names.ranked(),
    places: places.ranked().map(({ place, origin, rows, rowsAlone }) => ({
      place,
      origin,
      fields: [...faults.get(place)!.fields].sort(),
      codes: [...faults.get(place)!.codes].sort(),
      rows,
      rowsAlone,
    })),
    realms: summaries.sort(
      (a, b) => b.rows - a.rows || (a.realm < b.realm ? -1 : 1),
    ),
  };
}

function table(heads: string[], rows: (string | number)[][]): string {
  return [heads, heads.map(() => '---'), ...rows]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
}

// `notRead` counts what of the realms' files couldn't be read, by what it was.
// The names, places and realms stop at the first `top` of each.
export function rankingMarkdown(
  ranking: CodemodRanking,
  notRead: Record<string, number>,
  top: number,
): string {
  let { rows, codes, names, places, realms } = ranking;
  let share = (n: number) =>
    `${n} (${((100 * n) / (rows.total || 1)).toFixed(1)}%)`;
  let weight = ({ rowsAlone, rows, rowsFrom, places }: Weight) => [
    rowsAlone,
    rows,
    rowsFrom.catalog,
    rowsFrom.copy,
    rowsFrom.other,
    places,
  ];
  let weightHeads = [
    'Rows it alone holds back',
    'Rows that reach it',
    'From the catalog',
    'From copies of it',
    'From other code',
    'Classes and functions',
  ];
  let first = <T>(list: T[]) => list.slice(0, top);
  let title = (name: string, list: unknown[]) =>
    list.length > top
      ? `## ${name} (first ${top} of ${list.length})`
      : `## ${name}`;
  return [
    '# What keeps cards off the Node indexer',
    [
      `- Instance rows: ${rows.total}`,
      `- Rows whose type was found in the realms' files: ${share(rows.matched)}`,
      `- Rows held back: ${share(rows.heldBack)}`,
      ...Object.entries({
        ...notRead,
        'modules too large or nested too deeply to parse': ranking.tooDeep,
      }).map(([gap, n]) => `- Not read, ${gap}: ${n}`),
    ].join('\n'),
    '## Reason codes',
    table(
      ['Code', ...weightHeads],
      codes.map((entry) => [`\`${entry.code}\``, ...weight(entry)]),
    ),
    title('Methods, builtins and constructors with no translation', names),
    table(
      ['Name', 'Code', ...weightHeads],
      first(names).map((entry) => [
        `\`${entry.name}\``,
        `\`${entry.code}\``,
        ...weight(entry),
      ]),
    ),
    title('Classes and functions', places),
    table(
      ['Place', 'Whose', 'Fields', 'Codes', ...weightHeads.slice(0, 2)],
      first(places).map(({ place, origin, fields, codes, ...entry }) => [
        `\`${place}\``,
        origin,
        fields.map((field) => `\`${field}\``).join(', '),
        codes.map((code) => `\`${code}\``).join(', '),
        entry.rowsAlone,
        entry.rows,
      ]),
    ),
    title('What the codemod does to each realm', realms),
    table(
      [
        'Realm',
        'Rows',
        'Converted',
        'Partly converted',
        'Commented',
        'Not converted',
        'Definitions with each reason',
      ],
      first(realms).map(({ realm, rows, summary }) => [
        `\`${realm}\``,
        rows,
        summary.definitions.converted,
        summary.definitions['partly-converted'],
        summary.definitions.commented,
        summary.definitions['not-converted'],
        Object.entries(summary.reasons)
          .sort(([, a], [, b]) => b - a)
          .map(([code, n]) => `\`${code}\` ${n}`)
          .join(', '),
      ]),
    ),
  ].join('\n\n');
}

// The rows behind each of a set of things that hold them back.
class Tally<T extends object> {
  #weights = new Map<string, { of: T; weight: Weight; at: Set<string> }>();

  // Counts rows whose cards all reach the same `blockers`. `of` says which
  // thing each one counts under, or that it isn't on this list.
  add(
    rows: number,
    blockers: Blocker[],
    of: (blocker: Blocker) => T | undefined,
  ) {
    let reached = new Map<string, Set<Origin>>();
    let others = false;
    for (let blocker of blockers) {
      let thing = of(blocker);
      if (!thing) {
        others = true;
        continue;
      }
      let key = JSON.stringify(thing);
      let found = this.#weights.get(key) ?? {
        of: thing,
        weight: {
          rows: 0,
          rowsAlone: 0,
          rowsFrom: { catalog: 0, copy: 0, other: 0 },
          places: 0,
        },
        at: new Set(),
      };
      this.#weights.set(key, found);
      found.at.add(blocker.place);
      reached.set(key, (reached.get(key) ?? new Set()).add(blocker.origin));
    }
    for (let [key, origins] of reached) {
      let { weight } = this.#weights.get(key)!;
      weight.rows += rows;
      if (reached.size === 1 && !others) {
        weight.rowsAlone += rows;
      }
      for (let origin of origins) {
        weight.rowsFrom[origin] += rows;
      }
    }
  }

  // Those that alone hold back the most rows come first.
  ranked(): (T & Weight)[] {
    return [...this.#weights]
      .map(([key, { of, weight, at }]) => ({
        key,
        entry: { ...of, ...weight, places: at.size },
      }))
      .sort(
        (a, b) =>
          b.entry.rowsAlone - a.entry.rowsAlone ||
          b.entry.rows - a.entry.rows ||
          (a.key < b.key ? -1 : 1),
      )
      .map(({ entry }) => entry);
  }
}

// A type the indexer needs, and what it needs of it.
type Step = { ref: CodeRef } & (
  | // The whole value goes in the search doc, with the links these routes name.
  { routes: string[] }
  // A formula reads this path of it, dotted. `''` is the value itself.
  | { path: string }
  // A link to it is stored, so only whether it is a card's or a file's.
  | { stored: true }
);

// The types that one step leads to.
function nextSteps(step: Step, { fields, fieldDefs }: ResolvedDefinition) {
  let steps: Step[] = [];
  if ('stored' in step) {
    return steps;
  }
  let [head, ...tail] = 'path' in step ? step.path.split('.') : [];
  for (let [name, id] of Object.entries(fields)) {
    let { type, isPrimitive, fieldOrCard, query, computed } = fieldDefs[id];
    let isContained = type === 'contains' || type === 'containsMany';
    let isRead = 'routes' in step || name === head;
    // The indexer doesn't run a field that reads a path nothing is known about.
    if (computed && computed.tainted?.reason !== 'unresolved-read') {
      if (computed.as) {
        steps.push({ ref: computed.as, path: '' });
      }
      if (isRead) {
        steps.push(...computed.reads.map((path) => ({ ref: step.ref, path })));
      }
    }
    if (isPrimitive) {
      continue;
    }
    if (!isContained && !query && !computed) {
      steps.push({ ref: fieldOrCard, stored: true });
    }
    if ('routes' in step) {
      let { matched, tails } = matchSearchableRoutes(step.routes, name);
      if (isContained || (matched && !query)) {
        steps.push({ ref: fieldOrCard, routes: tails });
      }
    } else if (isContained || (isRead && !query)) {
      steps.push({ ref: fieldOrCard, path: isRead ? tail.join('.') : '' });
    }
  }
  return steps;
}

// What the cards of a type reach that Node can't index.
class Reach {
  #modules: Modules;
  #context: ResolverContext;
  #resolved = new Map<string, ReturnType<typeof resolveDefinition>>();
  #blockers = new Map<string, Promise<Blocker[]>>();
  #reached = new Map<string, Promise<Blocker[] | undefined>>();

  constructor(modules: Modules) {
    this.#modules = modules;
    this.#context = {
      lookupModule: (identifier) => modules.parsed(identifier),
      lookupIconModuleIR: lookupPlatformIconModuleIR,
      lowerOperations: lowerOperationDeclarations as LowerOperations,
    };
  }

  // Undefined for a type that is no definition of these realms.
  from(type: string): Promise<Blocker[] | undefined> {
    let reached = this.#reached.get(type);
    if (!reached) {
      let at = type.lastIndexOf('/');
      reached = this.#follow({
        module: rri(this.#modules.canonical(type.slice(0, at))),
        name: type.slice(at + 1),
      });
      this.#reached.set(type, reached);
    }
    return reached;
  }

  #resolve(ref: CodeRef): ReturnType<typeof resolveDefinition> {
    let key = JSON.stringify(ref);
    let resolved = this.#resolved.get(key);
    if (!resolved) {
      resolved = resolveDefinition(ref, this.#context);
      this.#resolved.set(key, resolved);
    }
    return resolved;
  }

  // A definition's cards also need the types of the fields they contain and of
  // the links their searchable routes and formulas read. A link that is only
  // stored needs nothing of its type. What a JavaScript body that doesn't
  // translate reads isn't known, and neither is the type of a value that names
  // a subtype of the declared one.
  async #follow(root: CodeRef): Promise<Blocker[] | undefined> {
    if (typeof this.#modules.authored(this.#moduleOf(root)) === 'string') {
      return undefined;
    }
    let own = await this.#resolve(root);
    // The module doesn't parse or has no such export.
    let isBroken =
      own && 'error' in own && own.error.module === this.#moduleOf(root);
    if (!own || isBroken) {
      return undefined;
    }
    // An array grows safely while it is iterated.
    let steps: Step[] = [];
    let taken = new Set<string>();
    let take = (step: Step) => {
      let key = JSON.stringify(step);
      if (!taken.has(key) && depthOf(step.ref) <= MAX_PRIVATE_DEPTH) {
        taken.add(key);
        steps.push(step);
      }
    };
    take({
      ref: root,
      routes:
        'definition' in own
          ? Object.entries(own.definition.fields).flatMap(([name, id]) =>
              routesForField(name, own.definition.fieldDefs[id].searchable),
            )
          : [],
    });
    let blockers = new Map<string, Blocker>();
    for (let step of steps) {
      let resolved = await this.#resolve(step.ref);
      // A definition says which it is unless its parents couldn't be followed.
      let isKindKnown =
        resolved &&
        'definition' in resolved &&
        resolved.definition.type !== 'field-def';
      if (!resolved || ('stored' in step && isKindKnown)) {
        continue;
      }
      let key = JSON.stringify(step.ref);
      let found = this.#blockers.get(key);
      if (!found) {
        found = this.#blockersOf(resolved);
        this.#blockers.set(key, found);
      }
      for (let blocker of await found) {
        blockers.set(JSON.stringify(blocker), blocker);
      }
      if ('definition' in resolved) {
        nextSteps(step, resolved.definition).forEach(take);
      }
    }
    return [...blockers.values()];
  }

  #moduleOf(ref: CodeRef): string {
    return 'type' in ref ? this.#moduleOf(ref.card) : ref.module;
  }

  async #blockersOf(
    resolved: NonNullable<Awaited<ReturnType<typeof resolveDefinition>>>,
  ): Promise<Blocker[]> {
    if ('error' in resolved) {
      let { module } = resolved.error;
      return [
        {
          code: 'module-error',
          ...(await this.#modules.faultAt(module)),
        },
      ];
    }
    let { translation } = resolved.definition;
    if (translation.status !== 'rejected') {
      return [];
    }
    let blockers: Blocker[] = [];
    let calls = await Promise.all(
      translation.reasons.map(({ code, module, span }) =>
        this.#modules.callAt(code, module, span),
      ),
    );
    for (let [i, { code, module, span }] of translation.reasons.entries()) {
      // An object passed to what JavaScript provides, such as the options of
      // `toLocaleDateString`, translates or not with the call. One passed to
      // an author's function is a reason of its own.
      let isArgument =
        code === 'object-literal' &&
        calls.some(
          (call, c) =>
            translation.reasons[c].code !== 'helper-call' &&
            translation.reasons[c].module === module &&
            call?.args.some(
              (arg) => contains(arg, span) && contains(span, arg),
            ),
        );
      if (!isArgument) {
        blockers.push({
          code,
          ...(NAMED_CODES.has(code) && calls[i]?.name !== undefined
            ? { name: calls[i].name }
            : {}),
          ...(await this.#modules.faultAt(module, span)),
        });
      }
    }
    return blockers;
  }
}

// A type its module doesn't export is named by the field that holds it. One
// that links to itself has a longer name each time around, without end.
const MAX_PRIVATE_DEPTH = 5;

function depthOf(ref: CodeRef): number {
  return 'type' in ref ? 1 + depthOf(ref.card) : 0;
}

// The codes for a call the translator rejects.
const CALL_CODES = new Set<BlockerCode>([
  'method-call',
  'unsupported-builtin',
  'new-expression',
  'helper-call',
  'reads-zone-or-locale',
]);

// Those for something JavaScript provides that the translator doesn't map.
const NAMED_CODES = new Set<BlockerCode>([
  'method-call',
  'unsupported-builtin',
  'new-expression',
]);

class Modules {
  #realms: RankedRealm[];
  // How many modules were too large or nested too deeply to parse.
  tooDeep = 0;
  #parsed = new Map<string, Promise<Module | 'missing'>>();
  #catalogTexts: Promise<Set<string>> | undefined;

  constructor(realms: RankedRealm[]) {
    // A realm can be inside another's URL.
    this.#realms = [...realms].sort((a, b) => b.realm.length - a.realm.length);
  }

  // An identifier as the realm that holds it is named, whichever of its
  // addresses this one uses.
  canonical(identifier: string): string {
    for (let { realm, aliases } of this.#realms) {
      for (let alias of aliases) {
        if (identifier.startsWith(alias)) {
          return realm + identifier.slice(alias.length);
        }
      }
    }
    return identifier;
  }

  authored(
    identifier: string,
  ):
    | { moduleURL: string; realm: string; source: string }
    | 'missing'
    | 'non-realm' {
    let found = this.#find(identifier);
    return typeof found === 'string'
      ? found
      : {
          moduleURL: found.moduleURL,
          realm: found.realm.realm,
          source: found.source,
        };
  }

  #find(
    identifier: string,
  ):
    | { moduleURL: string; realm: RankedRealm; source: string }
    | 'missing'
    | 'non-realm' {
    identifier = this.canonical(identifier);
    let realm = this.#realms.find((r) => identifier.startsWith(r.realm));
    if (!realm) {
      return 'non-realm';
    }
    let path = identifier.slice(realm.realm.length);
    let extensions = hasExecutableExtension(path) ? [''] : executableExtensions;
    for (let extension of extensions) {
      let source = realm.modules.get(path + extension);
      if (source !== undefined) {
        return { moduleURL: realm.realm + path + extension, realm, source };
      }
    }
    return 'missing';
  }

  async parsed(identifier: string): Promise<Module | 'missing' | 'non-realm'> {
    let found = this.#find(identifier);
    if (typeof found === 'string') {
      return found;
    }
    let { moduleURL, realm, source } = found;
    let parsed = this.#parsed.get(moduleURL);
    if (!parsed) {
      parsed = parseModuleIR(moduleURL, source).then((ir) => {
        // Past a limit of the parser's.
        if (isPastLimit(ir)) {
          this.tooDeep++;
          return 'missing' as const;
        }
        return { ir, source, realm };
      });
      this.#parsed.set(moduleURL, parsed);
    }
    return await parsed;
  }

  // The class or function a span is in, and whose it is.
  async faultAt(
    identifier: string,
    span?: Span,
  ): Promise<Pick<Blocker, 'place' | 'field' | 'origin'>> {
    let module = await this.parsed(identifier);
    if (typeof module === 'string') {
      return { place: identifier, origin: 'other' };
    }
    let { ir, source, realm } = module;
    let declaration =
      span &&
      (await declarationsOf(module)).find((d) => contains(d.span, span));
    let field =
      span &&
      ir.classes
        .flatMap(({ fields }) => fields)
        .find((f) => contains(f.span, span));
    let origin: Origin = 'other';
    if (realm.kind === 'catalog') {
      origin = 'catalog';
    } else {
      this.#catalogTexts ??= this.#hashCatalog();
      let texts = await this.#catalogTexts;
      if (
        texts.has(computeContentHash(source)) ||
        (declaration && texts.has(textHash(source, declaration.span)))
      ) {
        origin = 'copy';
      }
    }
    return {
      place: declaration ? `${identifier}#${declaration.name}` : identifier,
      ...(field && { field: field.name }),
      origin,
    };
  }

  // The hash of each of the catalog's modules, classes and functions.
  async #hashCatalog(): Promise<Set<string>> {
    let hashes = new Set<string>();
    for (let { realm, kind, modules } of this.#realms) {
      for (let path of kind === 'catalog' ? modules.keys() : []) {
        let module = await this.parsed(realm + path);
        if (typeof module === 'string') {
          continue;
        }
        hashes.add(computeContentHash(module.source));
        for (let { span } of await declarationsOf(module)) {
          hashes.add(textHash(module.source, span));
        }
      }
    }
    return hashes;
  }

  // The call at a span, for a code that is about one.
  async callAt(
    code: BlockerCode,
    identifier: string,
    span: Span,
  ): Promise<Call | undefined> {
    let module = CALL_CODES.has(code) && (await this.parsed(identifier));
    if (!module || typeof module === 'string') {
      return undefined;
    }
    let call = (await callsIn(module)).get(`${span.start}-${span.end}`);
    // Which value a method is called on makes no difference.
    return call?.name && code === 'method-call'
      ? { ...call, name: call.name.replace(/^.*(?=\.)/, '') }
      : call;
  }
}

function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

function textHash(source: string, { start, end }: Span): string {
  return computeContentHash(source.slice(start, end));
}

interface Declaration {
  name: string;
  span: Span;
}

const declarations = new WeakMap<Module, Promise<Declaration[]>>();

// What a module declares at its top level.
function declarationsOf(module: Module): Promise<Declaration[]> {
  let found = declarations.get(module);
  if (!found) {
    found = readDeclarations(module);
    declarations.set(module, found);
  }
  return found;
}

async function readDeclarations({
  ir,
  source,
}: Module): Promise<Declaration[]> {
  if (ir.parseError) {
    return [];
  }
  let { program } = await parseProgram(source);
  return program.node.body.flatMap((statement) => {
    let node: any =
      'declaration' in statement && statement.declaration
        ? statement.declaration
        : statement;
    return (node.type === 'VariableDeclaration' ? node.declarations : [node])
      .filter(({ id }: any) => id?.type === 'Identifier')
      .map(({ id, start, end }: any) => ({
        name: id.name,
        span: { start, end },
      }));
  });
}

interface Call {
  // What it calls, when that has a name.
  name?: string;
  args: Span[];
}

const callsByModule = new WeakMap<Module, Promise<Map<string, Call>>>();

// A module's calls by `<start>-<end>`, along with what else can be named as a
// function to call, such as `Number.parseInt` in `list.map(Number.parseInt)`.
function callsIn(module: Module): Promise<Map<string, Call>> {
  let found = callsByModule.get(module);
  if (!found) {
    found = readCalls(module);
    callsByModule.set(module, found);
  }
  return found;
}

async function readCalls({ source }: Module): Promise<Map<string, Call>> {
  let found = new Map<string, Call>();
  let { program } = await parseProgram(source);
  program.traverse({
    enter({ node }: { node: any }) {
      let isCall = CALL_TYPES.has(node.type);
      if (isCall || MEMBER_TYPES.has(node.type) || node.type === 'Identifier') {
        let name = calledName(isCall ? node.callee : node);
        found.set(`${node.start}-${node.end}`, {
          ...(name && {
            name: node.type === 'NewExpression' ? `new ${name}` : name,
          }),
          args: isCall ? node.arguments.map(argumentSpan) : [],
        });
      }
    },
  });
  return found;
}

const CALL_TYPES = new Set([
  'CallExpression',
  'OptionalCallExpression',
  'NewExpression',
]);
const MEMBER_TYPES = new Set(['MemberExpression', 'OptionalMemberExpression']);

function calledName(callee: any): string | undefined {
  if (callee.type === 'Identifier') {
    return callee.name;
  }
  if (
    !MEMBER_TYPES.has(callee.type) ||
    callee.computed ||
    callee.property.type !== 'Identifier'
  ) {
    return undefined;
  }
  let { object, property } = callee;
  return `${object.type === 'Identifier' ? object.name : ''}.${property.name}`;
}

// A type assertion around the argument is left out.
function argumentSpan(node: any): Span {
  return /^TS.*Expression$/.test(node.type)
    ? argumentSpan(node.expression)
    : { start: node.start, end: node.end };
}
