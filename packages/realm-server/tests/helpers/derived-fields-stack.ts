import {
  IndexWriter,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  VirtualNetwork,
  rri,
  type Definition,
  type DefinitionLookup,
  type FieldDefinition,
  type PatchRowsResult,
  type Prerenderer,
  type PrerenderVisitArgs,
  type Realm,
  type RenderVisitResponse,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import {
  DerivedFields,
  type DerivedFieldsHost,
  type WriteOutcome,
  type WrittenCard,
} from '@cardstack/runtime-common/invalidation/write';
import { runOn } from '@cardstack/runtime-common/invalidation/watches';
import { captureDerivedDeclaration } from '@cardstack/runtime-common/invalidation/capture';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { Query } from '@cardstack/runtime-common/query';
import type { TransformRunner } from '@cardstack/runtime-common/invalidation/kernel';
import { dirSync } from 'tmp';
import { createRealm, realmConfigCardJSON, setupDB } from './index.ts';

// The `bxl` tag of `@cardstack/base/operations`, which a derived field's
// transform is written with: the program's source as written, as `{ $bxl }`.
// Tests here run outside the card loader, so they use this copy of it.
export function bxl(
  program: TemplateStringsArray,
  ...substitutions: never[]
): { $bxl: string } {
  if (substitutions.length > 0) {
    throw new Error('the bxl tag does not interpolate values');
  }
  return { $bxl: program.raw.join('') };
}

// A hand-built definition with the named fields declared as derived fields,
// each recorded the way the module route records a field's `deriveVia`
// object. A name the definition has no field for is left out, as a class has
// no field to declare it on.
export type DerivedDeclarations = Record<string, unknown>;
export function withDerived(
  definition: Definition,
  declarations: DerivedDeclarations | undefined,
): Definition {
  if (!declarations) {
    return definition;
  }
  let fieldDefs = { ...definition.fieldDefs };
  for (let [name, declared] of Object.entries(declarations)) {
    let id = definition.fields[name];
    if (id === undefined) {
      continue;
    }
    fieldDefs[id] = {
      ...fieldDefs[id],
      isComputed: true,
      deriveVia: captureDerivedDeclaration(declared, () => undefined),
    };
  }
  return { ...definition, fieldDefs };
}

// A realm for the derived-field tests that need a real write path and index but no
// rendering stack. The realm, worker, queue, index runner and index writer
// are the real ones. The prerenderer is a stand-in that answers a visit with
// the card's stored fields, and can be held shut so a test reads the index
// while a pass is still waiting.

export const cardDefKey = 'https://cardstack.com/base/card-api/CardDef';
export const fileDefKey = 'https://cardstack.com/base/file-api/FileDef';

export function field(
  module: string,
  over: Partial<FieldDefinition> = {},
): FieldDefinition {
  return {
    type: 'contains',
    isPrimitive: true,
    isComputed: false,
    // As real definitions spell them: a string field is the class card-api
    // defines, and number and boolean are their own modules' default exports.
    fieldOrCard:
      module === '@cardstack/base/string'
        ? { module: rri('@cardstack/base/card-api'), name: 'StringField' }
        : { module: rri(module), name: 'default' },
    ...over,
  };
}

export function definitions(realmURL: string) {
  let cards = `${realmURL}cards`;
  let person: Definition = {
    type: 'card-def',
    codeRef: { module: rri(cards), name: 'Person' },
    displayName: 'Person',
    fields: { name: 'f0' },
    fieldDefs: { f0: field('@cardstack/base/string') },
  };
  let thing: Definition = {
    type: 'card-def',
    codeRef: { module: rri(cards), name: 'Thing' },
    displayName: 'Thing',
    fields: {
      title: 'f0',
      count: 'f1',
      done: 'f2',
      due: 'f3',
      owner: 'f4',
      total: 'f5',
    },
    fieldDefs: {
      f0: field('@cardstack/base/string'),
      f1: field('@cardstack/base/number'),
      f2: field('@cardstack/base/boolean'),
      f3: field('@cardstack/base/date'),
      // Filled by a rule, so no stored document carries it.
      f5: field('@cardstack/base/number'),
      f4: {
        type: 'linksTo',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: { module: rri(cards), name: 'Person' },
      },
    },
  };
  return { cards, byName: { Person: person, Thing: thing } as const };
}

// The card types a stack knows and the files its realm starts with. Given
// none, a stack has the `Thing` and `Person` types above.
export interface World {
  byName: Record<string, Definition>;
  fileSystem: Record<string, unknown>;
  // What runs the rules' transforms, given to the realm before it starts.
  transforms?: TransformRunner;
  // See `lookupFor`.
  available?: () => boolean;
  // The names of types the lookup has nothing for just now, as when a failed
  // render of their module was kept: asked for one, it answers with no
  // definition.
  hidden?: () => string[];
  // Given, every module the lookup is asked to drop is listed here.
  invalidated?: string[];
}

export function lookupFor(
  realmURL: string,
  byName: Record<string, Definition> = definitions(realmURL).byName,
  // False while the realm's definitions cannot be had yet, as when their
  // module is still being rendered.
  available: () => boolean = () => true,
  hidden: () => string[] = () => [],
  invalidated?: string[],
): DefinitionLookup {
  let { cards } = definitions(realmURL);
  // The stand-in prerenderer files `realm.json` under this type.
  let realmConfig: Definition = {
    type: 'card-def',
    codeRef: { module: rri(cards), name: 'RealmConfig' },
    displayName: 'RealmConfig',
    fields: {},
    fieldDefs: {},
  };
  // Every card's row lists the base card type, which the real lookup knows.
  let cardDef: Definition = {
    type: 'card-def',
    codeRef: {
      module: rri('https://cardstack.com/base/card-api'),
      name: 'CardDef',
    },
    displayName: 'Card',
    fields: {},
    fieldDefs: {},
  };
  let find = (ref: ResolvedCodeRef) => {
    if (`${ref.module}/${ref.name}` === cardDefKey) {
      return cardDef;
    }
    if (ref.module.replace(/\.gts$/, '') !== cards) {
      return undefined;
    }
    if (!available()) {
      throw new Error(`${ref.module} is not rendered yet`);
    }
    return (
      byName[ref.name] ?? (ref.name === 'RealmConfig' ? realmConfig : undefined)
    );
  };
  let isHidden = (ref: ResolvedCodeRef) =>
    ref.module.replace(/\.gts$/, '') === cards && hidden().includes(ref.name);
  const lookup = {
    async lookupDefinition(ref: ResolvedCodeRef) {
      if (isHidden(ref)) {
        return undefined;
      }
      let found = find(ref);
      if (!found) {
        throw new Error(`unexpected definition lookup: ${JSON.stringify(ref)}`);
      }
      return found;
    },
    async lookupDefinitionEntry(ref: ResolvedCodeRef) {
      if (isHidden(ref)) {
        return undefined;
      }
      let found = find(ref);
      if (!found) {
        throw new Error(`unexpected definition lookup: ${JSON.stringify(ref)}`);
      }
      return {
        type: 'definition',
        definition: found,
        types: [`${cards}/${ref.name}`, cardDefKey],
      };
    },
    async lookupCachedDefinition(ref: ResolvedCodeRef) {
      return find(ref);
    },
    async lookupCachedDefinitionEntry() {
      return { status: 'not-cached' as const };
    },
    async invalidate(module: string) {
      invalidated?.push(module);
      return [];
    },
    async clearRealmDefinitions() {},
    async clearAllDefinitions() {},
    registerRealm() {},
    // The definitions never change, so the realm keeps the rules it read.
    definitionGeneration() {
      return 0;
    },
    async getCachedDefinitions() {
      return undefined;
    },
    async populateDefinitionCacheEntry() {
      return undefined;
    },
    async getCachedDefinitionsBatch() {
      return {};
    },
    forRealm() {
      return lookup;
    },
  } as unknown as DefinitionLookup;
  return lookup;
}

// Answers a card visit with the stored document as the serialization and its
// attributes as the search doc. While `hold.shut` is set every visit waits for
// it, so no index pass can commit.
export interface Hold {
  shut: Promise<void> | undefined;
  visits: number;
  // The title of each card source a visit was handed, in the order the
  // visits began. A held visit is listed from the moment it starts waiting.
  seen: { url: string; title: unknown }[];
  // Given, only visits of this URL are held.
  only?: string;
  // Given, every visit handed a card source is listed here with the kind of
  // visit it was and the attributes of the document it was handed.
  rendered?: {
    url: string;
    visitType: string;
    attributes: Record<string, unknown>;
  }[];
  // Given, what a card's computed fields give over the document a visit was
  // handed, as its card code would in a render. They go into the visit's
  // serialization and search doc with the stored fields.
  computed?: (
    type: string,
    attributes: Record<string, unknown>,
  ) => Record<string, unknown>;
}

const renderJitterMs = Number(process.env.DERIVED_FIELD_JITTER_MS ?? 0) || 0;

export function standInPrerenderer(realmURL: string, hold: Hold): Prerenderer {
  let { cards } = definitions(realmURL);
  return {
    async prerenderVisit(
      args: PrerenderVisitArgs,
    ): Promise<RenderVisitResponse> {
      if (args.cardSource?.source) {
        hold.seen.push({
          url: args.url,
          title: JSON.parse(args.cardSource.source).data?.attributes?.title,
        });
        hold.rendered?.push({
          url: args.url,
          visitType: String((args as { visitType?: unknown }).visitType),
          attributes: JSON.parse(args.cardSource.source).data?.attributes ?? {},
        });
      }
      if (hold.shut && (!hold.only || hold.only === args.url)) {
        await hold.shut;
      }
      // With DERIVED_FIELD_JITTER_MS set, a render takes a random moment, so index
      // passes land at varied points among the refreshes.
      if (renderJitterMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.floor(Math.random() * renderJitterMs)),
        );
      }
      hold.visits++;
      let response: RenderVisitResponse = {
        fileExtract: {
          id: args.url,
          nonce: 'n',
          status: 'ready',
          searchDoc: {},
          resource: null,
          deps: [],
          types: [fileDefKey],
        } as any,
        fileRender: {
          isolatedHTML: null,
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        },
      };
      let source = args.cardSource?.source;
      if (source) {
        let { data } = JSON.parse(source);
        let id = args.url.replace(/\.json$/, '');
        let name = data.meta?.adoptsFrom?.name ?? 'Thing';
        let links = Object.fromEntries(
          Object.entries(data.relationships ?? {}).map(([key, value]) => {
            let self = (value as any)?.links?.self;
            return [key, self ? { id: new URL(self, id).href } : null];
          }),
        );
        let computed = hold.computed?.(name, data.attributes ?? {});
        if (computed) {
          data = { ...data, attributes: { ...data.attributes, ...computed } };
        }
        response.card = {
          serialized: { data: { ...data, id } },
          searchDoc: { ...(data.attributes ?? {}), ...links, id },
          displayNames: [name],
          deps: [`${cards}`],
          types: [`${cards}/${name}`, cardDefKey],
          isolatedHTML: '<div></div>',
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        } as any;
      }
      return response;
    },
    async prerenderModule() {
      throw new Error('this module renders no modules');
    },
    async runCommand() {
      throw new Error('this module runs no commands');
    },
    async releaseBatch() {},
  } as unknown as Prerenderer;
}

export const WAIT_MS = 120_000;

export function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${what}`)),
        WAIT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

export function thing(n: number, over: Record<string, unknown> = {}) {
  return {
    data: {
      type: 'card' as const,
      attributes: {
        title: `Thing ${n}`,
        count: n,
        done: false,
        due: '2026-01-01',
        ...over,
      },
      relationships: { owner: { links: { self: '../Person/1' } } },
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Thing' } },
    },
  };
}

export function person(name: string) {
  return {
    data: {
      type: 'card' as const,
      attributes: { name },
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Person' } },
    },
  };
}

export interface Stack {
  realm: Realm;
  dbAdapter: PgAdapter;
  hold: Hold;
  realmURL: string;
  // The patch commits made through the index writer since the module began.
  patchCalls: { patches: number; result: PatchRowsResult }[];
  // Every realm event the realm sent its subscribers since the module began.
  // Nothing is delivered: this stands in for the rooms.
  events: RealmEventContent[];
  virtualNetwork: VirtualNetwork;
  definitionLookup: DefinitionLookup;
}

export function setupStack(
  hooks: NestedHooks,
  realmURL: string,
  derivedFields: boolean,
  world?: World,
): Stack {
  let stack = {
    realmURL,
    hold: { shut: undefined, visits: 0, seen: [] },
    patchCalls: [],
    events: [],
  } as unknown as Stack;
  let original = IndexWriter.prototype.patchRows;

  setupDB(hooks, {
    before: async (adapter, publisher, runner) => {
      stack.dbAdapter = adapter;
      stack.virtualNetwork = new VirtualNetwork();
      stack.definitionLookup = lookupFor(
        realmURL,
        world?.byName,
        world?.available,
        world?.hidden,
        world?.invalidated,
      );
      IndexWriter.prototype.patchRows = async function (
        this: IndexWriter,
        url,
        vn,
        patches,
        opts,
      ) {
        let result = await original.call(this, url, vn, patches, opts);
        if (url.href === realmURL) {
          stack.patchCalls.push({ patches: patches.length, result });
        }
        return result;
      };
      let created = await createRealm({
        dir: dirSync().name,
        realmURL,
        permissions: { '*': ['read', 'write'] },
        virtualNetwork: stack.virtualNetwork,
        publisher,
        runner,
        dbAdapter: adapter,
        withWorker: true,
        prerenderer: standInPrerenderer(realmURL, stack.hold),
        definitionLookup: stack.definitionLookup,
        fileSystem: {
          'realm.json': realmConfigCardJSON({
            name: 'derived-field row patch',
            config: derivedFields ? { derivedFields: true } : {},
          }),
          ...(world
            ? {
                'cards.gts': Object.keys(world.byName)
                  .map((name) => `export class ${name} {}`)
                  .join(' '),
                ...world.fileSystem,
              }
            : {
                'cards.gts': `export class Thing {} export class Person {}`,
                'Person/1.json': person('Ada'),
                'Person/2.json': person('Grace'),
                ...Object.fromEntries(
                  Array.from({ length: 21 }, (_, n) => [
                    `Thing/${n}.json`,
                    thing(n),
                  ]),
                ),
              }),
        },
      });
      stack.realm = created.realm;
      created.adapter.broadcastRealmEvent = async (event) => {
        stack.events.push(event);
      };
      if (derivedFields && world?.transforms) {
        stack.realm.derivedFields.transforms = world.transforms;
      }
      await bounded(stack.realm.start(), 'the realm to start');
    },
    after: async () => {
      // A period that has not passed would otherwise fire into a database
      // that is gone.
      stack.realm?.stopDerivedFields();
      IndexWriter.prototype.patchRows = original;
    },
  });
  hooks.afterEach(async function () {
    await open(stack);
  });
  return stack;
}

// A second refresher over the stack's realm and database, as another realm
// server process serving the same realm would hold: its own refresher, its
// own queue and timers, the same tables. `search` stands in for its search
// when a test wants to hold one.
export type Search = NonNullable<DerivedFieldsHost['search']>;

export function replica(
  stack: Stack,
  opts: { search?: (query: Query, real: Search) => ReturnType<Search> } = {},
): DerivedFields {
  let { realm, dbAdapter, virtualNetwork, definitionLookup } = stack;
  let real: Search = async (query) => {
    let { cards, meta } = await new IndexQueryEngine(
      dbAdapter,
      definitionLookup,
      virtualNetwork,
    ).searchCards(new URL(stack.realmURL), query);
    return { cards, total: meta.page.total };
  };
  let derivedFields = new DerivedFields({
    realmURL: stack.realmURL,
    lookupDefinition: (ref) =>
      definitionLookup.lookupDefinition(ref as ResolvedCodeRef),
    lookupDefinitionEntry: async (ref) => {
      let entry = await definitionLookup.lookupDefinitionEntry(
        ref as ResolvedCodeRef,
      );
      return { definition: entry.definition, types: entry.types };
    },
    patchRows: (patches, patchOpts) =>
      new IndexWriter(dbAdapter).patchRows(
        new URL(stack.realmURL),
        virtualNetwork,
        patches,
        patchOpts,
      ),
    run: runOn(dbAdapter),
    rules: async () => (await realm.derivedFieldRules())?.rules,
    search: (query) => (opts.search ? opts.search(query, real) : real(query)),
    indexing: () => realm.incrementalIndexing(),
    broadcast: async () => {},
    announce: () => {},
    logError: (message, error) => console.error(message, error),
  });
  derivedFields.transforms = realm.derivedFields.transforms;
  return derivedFields;
}

// Hands each write the realm makes to the refresher `choose` answers with, in
// place of the realm's own, until the returned function is called.
export function route(stack: Stack, choose: () => DerivedFields): () => void {
  let own = stack.realm.derivedFields;
  let start = own.start;
  own.start = (cards, write, indexed, patched) => {
    let target = choose();
    return target === own
      ? start.call(own, cards, write, indexed, patched)
      : target.start(cards, write, indexed, patched);
  };
  return () => {
    own.start = start;
  };
}

// Holds every index pass until `open`.
export function shut(stack: Stack): void {
  if (stack.hold.shut) {
    return;
  }
  let release!: () => void;
  stack.hold.shut = new Promise<void>((resolve) => (release = resolve));
  (stack.hold as any).release = release;
}

// Lets the held passes run, and waits for them and for the refresher.
export async function open(stack: Stack): Promise<void> {
  (stack.hold as any).release?.();
  stack.hold.shut = undefined;
  stack.hold.only = undefined;
  await bounded(
    Promise.resolve(stack.realm.incrementalIndexing()),
    'indexing to settle',
  );
  await bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
}

export async function save(
  stack: Stack,
  id: string,
  resource: {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, unknown>;
  },
  opts: {
    waitForIndex?: boolean;
    type?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          ...(opts.waitForIndex ? {} : { [SKIP_INDEX_WAIT_HEADER]: 'true' }),
          ...opts.headers,
        },
        body: JSON.stringify({
          data: {
            type: 'card',
            ...resource,
            meta: {
              adoptsFrom: {
                module: rri('../cards'),
                name: opts.type ?? 'Thing',
              },
            },
          },
        }),
      }),
    ),
    `the PATCH of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(
      `PATCH of ${id} answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
    );
  }
  await response.text();
}

// Creates a card through the realm's atomic endpoint, without waiting for its
// index pass.
export async function create(
  stack: Stack,
  id: string,
  type: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}_atomic`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': SupportedMimeType.JSONAPI,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
        },
        body: JSON.stringify({
          'atomic:operations': [
            {
              op: 'add',
              href: `${id}.json`,
              data: {
                type: 'card',
                attributes,
                meta: { adoptsFrom: { module: rri('../cards'), name: type } },
              },
            },
          ],
        }),
      }),
    ),
    `the create of ${id}`,
  );
  if (!response || response.status >= 300) {
    throw new Error(`the create of ${id} answered ${response?.status}`);
  }
  await response.text();
}

export interface Row {
  search_doc: Record<string, any>;
  pristine_doc: { attributes: Record<string, any>; relationships?: any };
  generation: number;
  last_modified: number | null;
  types: string[];
}

export async function row(stack: Stack, id: string): Promise<Row> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT search_doc, pristine_doc, types, generation::int AS generation,
            last_modified::bigint::int AS last_modified
       FROM boxel_index WHERE url = $1 AND type = 'instance'`,
    { bind: [`${stack.realmURL}${id}.json`] },
  )) as unknown as Row[];
  if (!found) {
    throw new Error(`no index row for ${id}`);
  }
  return found;
}

export async function realmGeneration(stack: Stack): Promise<number> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT current_generation::int AS generation FROM realm_generations
      WHERE realm_url = $1`,
    { bind: [stack.realmURL] },
  )) as { generation: number }[];
  return found?.generation ?? 0;
}

// Collects the outcome of each write the refresher handles while `work` runs.
export async function outcomesOf(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WriteOutcome[]> {
  let seen: WriteOutcome[] = [];
  stack.realm.derivedFields.observer = (outcome) => seen.push(outcome);
  try {
    await work();
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
  } finally {
    stack.realm.derivedFields.observer = undefined;
  }
  return seen;
}

// Runs `work` with the refresher's start replaced, so the writes it makes are handed
// back unhandled and the test can run their patches when and in the order it
// chooses.
export async function withheld(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WrittenCard[][]> {
  let derivedFields = stack.realm.derivedFields;
  let start = derivedFields.start;
  let writes: WrittenCard[][] = [];
  derivedFields.start = (cards) => {
    writes.push(cards);
    return Promise.resolve(undefined);
  };
  try {
    await work();
  } finally {
    derivedFields.start = start;
  }
  return writes;
}
