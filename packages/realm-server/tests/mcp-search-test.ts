import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname } from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  getOrCreateUser,
  insertPermissions,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import type { RealmRefusal } from '@cardstack/mcp-server/src/realm-access';
import type { McpCallReport } from '@cardstack/mcp-server/src/types';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import { searchCardsTool } from '@cardstack/mcp-server/src/tools/search-cards';
import { searchTool } from '@cardstack/mcp-server/src/tools/search';
import { inProcessRealmAccess } from '../lib/mcp-realm-access.ts';
import type { RealmServerMcpCaller } from '../lib/mcp-telemetry.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  type OAuthResource,
} from '../lib/oauth-provider/registry.ts';
import { resourcePath } from '../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../realm-procedures/requester.ts';
import {
  ensureMatrixAdminUser,
  makeTestReconciler,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import {
  inProcessHostFor,
  registerListUser,
  setWorkspaceListOf,
} from './helpers/workspace-list.ts';

// ============================================================================
// The search tools, `boxel_search_cards` and `search`, as `/mcp` runs them:
// each tool called with the realm server's in-process `RealmAccess` and the
// requester the `/mcp` controller builds for an OAuth caller, against one
// indexed realm. The realm is the user's workspace for one caller, and for
// another a public realm they have no row on, as the catalog is: anyone may
// read it.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}search/`;
const REALM_OWNER = '@node-test_realm:localhost';
// A user with a row of their own on the realm.
const READER = '@mcp-search-reader:localhost';
// A user with no row on the realm, who reads it as anyone may.
const PASSER_BY = '@mcp-search-passer-by:localhost';

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;

const SPEC_REF = { module: '@cardstack/base/spec', name: 'Spec' };

function person(firstName: string, notes = '') {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName, notes, cardInfo: { name: firstName } },
      meta: { adoptsFrom: { module: '../person', name: 'Person' } },
    },
  });
}

const FILES = {
  'person.gts': `
    import { contains, field, CardDef } from "@cardstack/base/card-api";
    import StringField from "@cardstack/base/string";
    import MarkdownField from "@cardstack/base/markdown";
    export class Person extends CardDef {
      @field firstName = contains(StringField);
      @field notes = contains(MarkdownField);
    }
  `,
  'Person/ann.json': person('Ann'),
  'Person/cy.json': person('Cy'),
  'Person/bo.json': person('Bo'),
  'Person/mango.json': person('Mango'),
  'Person/dee.json': person(
    'Dee',
    'Dee walks the neighbour’s dog, a spaniel called Mango, every morning.',
  ),
  'notes/walks.md': '# Walks\n\nWho walks which dog, and when.\n',
  'Spec/person.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name: 'Person' },
        specType: 'card',
        ref: { module: '../person', name: 'Person' },
      },
      meta: { adoptsFrom: SPEC_REF },
    },
  }),
};

function callerOf(user: string): RealmServerMcpCaller {
  let oauthCaller: OAuthCaller = {
    user,
    userId: uuidv4(),
    // A grant of its own, so no two callers share a rate bucket.
    grantId: uuidv4(),
    clientId: 'test-client',
    scopes: ['boxel:read'],
    grantCreatedAt: Math.floor(Date.now() / 1000),
  };
  return {
    scopes: oauthCaller.scopes,
    oauthCaller,
    requester: requesterFromOAuthCaller(oauthCaller, MCP),
    callId: 'test-call',
  };
}

interface Answer<T> {
  isError?: boolean;
  structuredContent?: T;
  content?: unknown;
}

interface CardsAnswer {
  cards: {
    id: string;
    path?: string;
    type?: { module: string; name: string };
    attributes: Record<string, unknown>;
  }[];
  total: number;
  realmTotals?: Record<string, number>;
  truncated: boolean;
}

interface SearchAnswer {
  results: { id: string; title: string; url: string; kind?: string }[];
  truncated: boolean;
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;
  let realmPath: string;
  let virtualNetwork: VirtualNetwork;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      [REALM_OWNER]: ['read', 'write', 'realm-owner'],
      [READER]: ['read'],
      // Anyone may read it, as anyone may read the catalog.
      '*': ['read'],
    },
    fileSystem: FILES,
    onRealmSetup: (setup) => {
      db = setup.dbAdapter;
      realm = setup.testRealm;
      realmPath = setup.testRealmPath;
      virtualNetwork = setup.virtualNetwork;
    },
  });

  function context() {
    let mounted = [realm];
    return {
      realmAccess: inProcessRealmAccess(
        inProcessHostFor(
          db,
          SERVER,
          async (url) => (String(url).startsWith(REALM) ? realm : undefined),
          {
            realms: mounted,
            reconciler: makeTestReconciler(db, mounted),
            realmsRootPath: dirname(realmPath),
            virtualNetwork,
          },
        ),
      ),
      limits: DEFAULT_LIMITS,
      docs: NO_DOCS,
      deadline: Infinity,
    };
  }

  async function searchCards(
    args: Record<string, unknown>,
    caller = callerOf(READER),
  ): Promise<Answer<CardsAnswer>> {
    let report: McpCallReport = {};
    return (await searchCardsTool.call(
      args,
      caller,
      report,
      context(),
    )) as Answer<CardsAnswer>;
  }

  async function search(
    query: string,
    caller: RealmServerMcpCaller,
  ): Promise<Answer<SearchAnswer>> {
    let report: McpCallReport = {};
    return (await searchTool.call(
      { query },
      caller,
      report,
      context(),
    )) as Answer<SearchAnswer>;
  }

  // A user of the test homeserver, as the caller a `boxel:read` token of
  // theirs is: their workspace list holds the realm, and they have a row of
  // their own on it, or, not `inList`, their list is empty and they read the
  // realm only as anyone may.
  async function workspaceUser({
    inList = true,
  } = {}): Promise<RealmServerMcpCaller> {
    let user = await registerListUser('mcp-search');
    await getOrCreateUser(db, user.userId);
    if (inList) {
      await insertPermissions(db, new URL(REALM), { [user.userId]: ['read'] });
    }
    await setWorkspaceListOf(user, inList ? [REALM] : []);
    return callerOf(user.userId);
  }

  const PERSON = () => ({ type: { module: `${REALM}person`, name: 'Person' } });

  test('boxel_search_cards: finds cards by type, sorted and paged, with the total', async function (assert) {
    let query = {
      filter: PERSON(),
      sort: [
        {
          by: 'firstName',
          on: { module: `${REALM}person`, name: 'Person' },
          direction: 'asc',
        },
      ],
    };
    let first = await searchCards({
      query: { ...query, page: { number: 0, size: 2 } },
      realms: [REALM],
    });
    assert.notOk(first.isError, JSON.stringify(first.structuredContent));
    let { cards, total, realmTotals, truncated } = first.structuredContent!;
    assert.strictEqual(total, 5, 'every Person matches');
    assert.deepEqual(realmTotals, { [REALM]: 5 }, 'and each realm’s count');
    assert.false(truncated);
    assert.deepEqual(
      cards.map((card) => card.attributes.firstName),
      ['Ann', 'Bo'],
      'the first page, sorted by first name',
    );
    assert.deepEqual(
      { id: cards[0].id, path: cards[0].path, type: cards[0].type },
      {
        id: `${REALM}Person/ann`,
        path: 'Person/ann',
        type: { module: `${REALM}person`, name: 'Person' },
      },
      'each card names its URL, its path in the realm and its type',
    );

    let third = await searchCards({
      query: { ...query, page: { number: 2, size: 2 } },
      realms: [REALM],
    });
    assert.deepEqual(
      third.structuredContent!.cards.map((card) => card.attributes.firstName),
      ['Mango'],
      'the last page',
    );
  });

  test('boxel_search_cards: with no realms named, searches the caller’s workspaces', async function (assert) {
    let answer = await searchCards(
      { query: { filter: PERSON() } },
      await workspaceUser(),
    );
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    assert.strictEqual(answer.structuredContent!.total, 5);
  });

  test('boxel_search_cards: a caller with no row on a public realm, as the catalog is, finds its specs by naming it', async function (assert) {
    let answer = await searchCards(
      {
        query: { filter: { on: SPEC_REF, eq: { specType: 'card' } } },
        realms: [REALM],
      },
      callerOf(PASSER_BY),
    );
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { cards, total } = answer.structuredContent!;
    assert.strictEqual(total, 1);
    assert.strictEqual(cards[0].id, `${REALM}Spec/person`);
    assert.deepEqual(cards[0].type, SPEC_REF);
    assert.strictEqual(cards[0].attributes.specType, 'card');
    assert.deepEqual(
      cards[0].attributes.ref,
      { module: `${REALM}person`, name: 'Person' },
      'the type the spec describes is named in full, not relative to the spec',
    );
  });

  test('search: ranks a title match first, and answers each result with its URL, title and the link that opens it', async function (assert) {
    let answer = await search('mango', await workspaceUser());
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { results } = answer.structuredContent!;
    assert.deepEqual(
      results.map(({ id }) => id),
      [`${REALM}Person/mango`, `${REALM}Person/dee`],
      'the card titled Mango comes before the one that only mentions it',
    );
    assert.deepEqual(results[0], {
      id: `${REALM}Person/mango`,
      title: 'Mango',
      url: `${REALM}Person/mango`,
      kind: 'card',
    });
  });

  test('search: finds files as well as cards, each card once', async function (assert) {
    let answer = await search('walks', await workspaceUser());
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let ids = answer.structuredContent!.results.map(({ id }) => id);
    assert.ok(ids.includes(`${REALM}notes/walks.md`), JSON.stringify(ids));
    assert.ok(ids.includes(`${REALM}Person/dee`), JSON.stringify(ids));
    assert.notOk(
      ids.includes(`${REALM}Person/dee.json`),
      "a card's document is not found as a file too",
    );
    let file = answer.structuredContent!.results.find(
      ({ id }) => id === `${REALM}notes/walks.md`,
    );
    assert.strictEqual(file?.title, 'walks.md');
    assert.strictEqual(file?.kind, 'file', 'a file is told from a card');
  });

  test('search: covers only the caller’s workspaces, so a public realm outside them is not searched', async function (assert) {
    let answer = await search('mango', await workspaceUser({ inList: false }));
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    assert.deepEqual(answer.structuredContent!.results, []);
  });

  test('boxel_search_cards: a page over 100 cards is refused without searching', async function (assert) {
    let answer = await searchCards({
      query: { page: { size: 101 } },
      realms: [REALM],
    });
    assert.true(answer.isError);
    assert.strictEqual(
      (answer.structuredContent as unknown as RealmRefusal).refused,
      'invalid-input',
    );
  });
});
