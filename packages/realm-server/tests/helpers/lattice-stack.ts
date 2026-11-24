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
import type {
  WriteOutcome,
  WrittenCard,
} from '@cardstack/runtime-common/lattice/write';
import type { TransformRunner } from '@cardstack/runtime-common/lattice/kernel';
import { dirSync } from 'tmp';
import { createRealm, realmConfigCardJSON, setupDB } from './index.ts';

// A realm for the Lattice tests that need a real write path and index but no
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
    fieldOrCard: { module: rri(module), name: 'default' },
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
}

export function lookupFor(
  realmURL: string,
  byName: Record<string, Definition> = definitions(realmURL).byName,
): DefinitionLookup {
  let { cards } = definitions(realmURL);
  let find = (ref: ResolvedCodeRef) =>
    ref.module.replace(/\.gts$/, '') === cards ? byName[ref.name] : undefined;
  const lookup = {
    async lookupDefinition(ref: ResolvedCodeRef) {
      let found = find(ref);
      if (!found) {
        throw new Error(`unexpected definition lookup: ${JSON.stringify(ref)}`);
      }
      return found;
    },
    async lookupDefinitionEntry(ref: ResolvedCodeRef) {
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
    async invalidate() {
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
}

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
      }
      if (hold.shut && (!hold.only || hold.only === args.url)) {
        await hold.shut;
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
}

export function setupStack(
  hooks: NestedHooks,
  realmURL: string,
  lattice: boolean,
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
        virtualNetwork: new VirtualNetwork(),
        publisher,
        runner,
        dbAdapter: adapter,
        withWorker: true,
        prerenderer: standInPrerenderer(realmURL, stack.hold),
        definitionLookup: lookupFor(realmURL, world?.byName),
        fileSystem: {
          'realm.json': realmConfigCardJSON({
            name: 'Lattice row patch',
            config: lattice ? { lattice: true } : {},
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
      if (lattice && world?.transforms) {
        stack.realm.lattice.transforms = world.transforms;
      }
      // The realm reads its rules from the definitions its modules were
      // cached with. No module is rendered here, so the types that declare
      // rules are put there directly, before the realm starts: its first
      // index is what fills the fields of a realm nobody writes to.
      let declaring = Object.entries(world?.byName ?? {}).filter(
        ([, definition]) => definition.latticeRules !== undefined,
      );
      if (declaring.length > 0) {
        let cards = `${realmURL}cards`;
        await adapter.execute(
          `INSERT INTO modules (url, cache_scope, auth_user_id, resolved_realm_url, definitions, deps, created_at)
           VALUES ($1, 'public', '', $2, $3::jsonb, '[]'::jsonb, $4)`,
          {
            bind: [
              `${cards}.gts`,
              realmURL,
              JSON.stringify(
                Object.fromEntries(
                  declaring.map(([name, definition]) => [
                    `${cards}/${name}`,
                    {
                      type: 'definition',
                      moduleURL: cards,
                      types: [],
                      definition,
                    },
                  ]),
                ),
              ),
              Date.now(),
            ],
          },
        );
      }
      await bounded(stack.realm.start(), 'the realm to start');
    },
    after: async () => {
      // A period that has not passed would otherwise fire into a database
      // that is gone.
      stack.realm?.lattice.refresher?.stop();
      IndexWriter.prototype.patchRows = original;
    },
  });
  hooks.afterEach(async function () {
    await open(stack);
  });
  return stack;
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

// Lets the held passes run, and waits for them and for Lattice.
export async function open(stack: Stack): Promise<void> {
  (stack.hold as any).release?.();
  stack.hold.shut = undefined;
  stack.hold.only = undefined;
  await bounded(
    Promise.resolve(stack.realm.incrementalIndexing()),
    'indexing to settle',
  );
  await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
}

export async function save(
  stack: Stack,
  id: string,
  resource: {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, unknown>;
  },
  opts: { waitForIndex?: boolean; type?: string } = {},
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          ...(opts.waitForIndex ? {} : { [SKIP_INDEX_WAIT_HEADER]: 'true' }),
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

// Collects the outcome of each write Lattice handles while `work` runs.
export async function outcomesOf(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WriteOutcome[]> {
  let seen: WriteOutcome[] = [];
  stack.realm.lattice.observer = (outcome) => seen.push(outcome);
  try {
    await work();
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
  } finally {
    stack.realm.lattice.observer = undefined;
  }
  return seen;
}

// Runs `work` with Lattice's start replaced, so the writes it makes are handed
// back unhandled and the test can run their patches when and in the order it
// chooses.
export async function withheld(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WrittenCard[][]> {
  let lattice = stack.realm.lattice;
  let start = lattice.start;
  let writes: WrittenCard[][] = [];
  lattice.start = (cards) => {
    writes.push(cards);
    return Promise.resolve(undefined);
  };
  try {
    await work();
  } finally {
    lattice.start = start;
  }
  return writes;
}
