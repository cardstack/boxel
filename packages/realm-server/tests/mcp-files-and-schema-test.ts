import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, dirname } from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { SuperTest, Test } from 'supertest';
import {
  RealmPaths,
  rri,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type { OAuthCaller } from '@cardstack/runtime-common/oauth-route-admission';
import {
  isRealmRefusal,
  type RealmRefusal,
} from '@cardstack/mcp-server/src/realm-access';
import type { McpCallReport, McpTool } from '@cardstack/mcp-server/src/types';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import { NO_DOCS } from '@cardstack/mcp-server/src/docs';
import {
  LIST_FILES_TOOL_NAME,
  listFilesTool,
} from '@cardstack/mcp-server/src/tools/list-files';
import {
  CARD_SCHEMA_TOOL_NAME,
  cardSchemaTool,
} from '@cardstack/mcp-server/src/tools/card-schema';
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
  realmConfigCardJSON,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { boxelApiToken, inProcessHostFor } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_list_files` and `boxel_card_schema` against one indexed realm: the
// realm's ACL lets a reader in, and its policy lets a stranger with no row
// read its people. Most tests call the tools as `/mcp` runs them, with the
// realm server's in-process `RealmAccess` and the requester the `/mcp`
// controller builds for an OAuth caller; the last module calls them through
// `/mcp` itself, with a `boxel:read` token the provider holds.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}mcp-files/`;
const REALM_OWNER = '@node-test_realm:localhost';
// A user with a row of their own on the realm.
const READER = '@mcp-files-reader:localhost';
// A user with no row on the realm, whom its policy lets read its people.
const STRANGER = '@mcp-files-stranger:localhost';
// A user the realm lets in neither way.
const OUTSIDER = '@mcp-files-outsider:localhost';

const REALM_PATHS = new RealmPaths(new URL(REALM));

const MCP = buildRegistry(SERVER).find(
  (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
) as OAuthResource;
const MCP_URL = `${SERVER.slice(0, -1)}${MCP_RESOURCE_PATH}`;

const PERSON_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Person extends CardDef {
    @field firstName = contains(StringField);
  }
`;

// A card with a computed field, a link and a list of links.
const PET_MODULE = `
  import {
    contains,
    field,
    linksTo,
    linksToMany,
  } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { Person } from "./person";
  import { bxl, jq } from "@cardstack/bxl";

  export class Pet extends Person {
    @field nickname = contains(StringField, {
      computeVia: bxl(jq\`.firstName\`),
    });
    @field owner = linksTo(Person);
    @field vets = linksToMany(Person);
  }
`;

function person(firstName: string) {
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: { firstName },
      meta: { adoptsFrom: { module: '../person', name: 'Person' } },
    },
  });
}

// The realm's policy: the stranger may read its people, and nothing else.
const POLICY = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [
        {
          targetType: { module: `${REALM}person`, name: 'Person' },
          grants: [{ operation: 'read', where: `actor() == "${STRANGER}"` }],
        },
      ],
    },
    meta: {
      adoptsFrom: {
        module: rri('@cardstack/catalog/realm-policy/realm-policy'),
        name: 'RealmPolicy',
      },
    },
  },
});

const MANY_NOTES = Array.from(
  { length: 120 },
  (_, i) => `note-${String(i).padStart(3, '0')}.md`,
);

const FILES = {
  'realm.json': realmConfigCardJSON({
    name: 'MCP files',
    policy: `${REALM}policies/realm`,
  }),
  'person.gts': PERSON_MODULE,
  'pet.gts': PET_MODULE,
  'Person/ann.json': person('Ann'),
  'Person/bo.json': person('Bo'),
  'notes/2026/walks.md': '# Walks\n',
  'notes/2026/drafts/plan.md': '# Plan\n',
  'notes/readme.md': '# Notes\n',
  // A folder the realm serves and the connector never lists or enters.
  '.history/secret-draft.md': '# Draft\n',
  'policies/realm.json': POLICY,
  // A folder of more than a page, with a `.history` folder in it.
  ...Object.fromEntries(MANY_NOTES.map((name) => [`many/${name}`, '# Note\n'])),
  'many/.history/old.md': '# Old\n',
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

interface Answer<T = Record<string, unknown>> {
  isError?: boolean;
  structuredContent?: T;
  content?: unknown;
}

interface FilesAnswer {
  url: string;
  entries: { name: string; path: string; kind: string }[];
  total: number;
  page: number;
  truncated: boolean;
}

interface SchemaAnswer {
  module: string;
  name: string;
  kind: string;
  operations: { name: string; base: string; params?: object }[];
  fields: {
    name: string;
    type: string;
    fieldOrCard: { module: string; name: string };
    isPrimitive: boolean;
    isComputed: boolean;
  }[];
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;
  let realmPath: string;
  let virtualNetwork: VirtualNetwork;
  let request: SuperTest<Test>;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      // The realm's own user, which its indexer reads it as.
      [REALM_OWNER]: ['read', 'write', 'realm-owner'],
      [READER]: ['read'],
    },
    fileSystem: FILES,
    oauthProvider: testOAuthProviderConfig(),
    secureOriginURL: testOAuthSecureOriginURL,
    onRealmSetup: (setup) => {
      db = setup.dbAdapter;
      realm = setup.testRealm;
      realmPath = setup.testRealmPath;
      virtualNetwork = setup.virtualNetwork;
      request = setup.request;
    },
  });

  function context() {
    let mounted = [realm];
    return {
      realmAccess: inProcessRealmAccess(
        inProcessHostFor(
          db,
          SERVER,
          async (url) =>
            REALM_PATHS.inRealm(new URL(String(url))) ? realm : undefined,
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

  async function call<T>(
    tool: McpTool,
    args: Record<string, unknown>,
    user = READER,
  ): Promise<Answer<T>> {
    let report: McpCallReport = {};
    return (await tool.call(
      args,
      callerOf(user),
      report,
      context(),
    )) as Answer<T>;
  }

  test('boxel_list_files: lists the workspace root, each entry by its path', async function (assert) {
    let answer = await call<FilesAnswer>(listFilesTool, { workspace: REALM });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { url, entries } = answer.structuredContent!;
    assert.strictEqual(url, REALM);
    for (let expected of [
      { name: 'Person', path: 'Person/', kind: 'directory' },
      { name: 'notes', path: 'notes/', kind: 'directory' },
      { name: 'person.gts', path: 'person.gts', kind: 'file' },
      { name: 'pet.gts', path: 'pet.gts', kind: 'file' },
      { name: 'realm.json', path: 'realm.json', kind: 'file' },
    ]) {
      assert.deepEqual(
        entries.find((entry) => entry.name === expected.name),
        expected,
        expected.name,
      );
    }
    assert.notOk(
      entries.some((entry) => entry.path.replace(/\/$/, '').includes('/')),
      'a folder is not listed recursively',
    );
    assert.notOk(
      entries.some((entry) => entry.name === '.history'),
      'the .history folder the realm holds is not listed',
    );
  });

  test('boxel_list_files: never enters the .history folder the realm serves, however it is spelled', async function (assert) {
    let served = await context().realmAccess.listDirectory(
      { url: `${REALM}.history/` },
      callerOf(READER),
    );
    assert.deepEqual(
      Object.keys(
        (served as { data: { relationships: Record<string, unknown> } }).data
          .relationships,
      ),
      ['secret-draft.md'],
      'the realm itself lists the folder for this reader',
    );

    // Each spelling names `.history/` once the realm has read it: decoded and
    // parsed again, as many times as a listing does on its way to the folder.
    for (let args of [
      { workspace: REALM, folder: '.history' },
      { workspace: REALM, folder: 'notes\\..\\.history' },
      { workspace: REALM, folder: '.his\ttory' },
      { workspace: REALM, folder: '.his%09tory' },
      { workspace: REALM, folder: '%2Ehistory' },
      { workspace: REALM, folder: '%252Ehistory' },
      { workspace: REALM, folder: 'notes%5C..%5C.history' },
      { workspace: REALM, folder: 'x%255C..%255C.history' },
      { workspace: `${REALM}.history/` },
      { workspace: `${REALM}%252Ehistory/` },
      { workspace: `${REALM}notes/%255C..%255C.history/` },
    ]) {
      let answer = await call<RealmRefusal & { entries?: unknown }>(
        listFilesTool,
        args,
      );
      assert.true(answer.isError, JSON.stringify(args));
      assert.strictEqual(
        answer.structuredContent?.refused,
        'invalid-input',
        JSON.stringify(args),
      );
    }
  });

  test('boxel_list_files: lists a nested folder, whose folder paths list again', async function (assert) {
    let answer = await call<FilesAnswer>(listFilesTool, {
      workspace: REALM,
      folder: 'notes/2026',
    });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    assert.deepEqual(answer.structuredContent, {
      url: `${REALM}notes/2026/`,
      entries: [
        { name: 'drafts', path: 'notes/2026/drafts/', kind: 'directory' },
        { name: 'walks.md', path: 'notes/2026/walks.md', kind: 'file' },
      ],
      total: 2,
      page: 0,
      truncated: false,
    });

    let deeper = await call<FilesAnswer>(listFilesTool, {
      workspace: REALM,
      folder: 'notes/2026/drafts/',
    });
    assert.deepEqual(deeper.structuredContent?.entries, [
      { name: 'plan.md', path: 'notes/2026/drafts/plan.md', kind: 'file' },
    ]);
  });

  test('boxel_list_files: pages a folder of 120 files as 100 and 20, counting neither page nor total with .history', async function (assert) {
    let pages = [];
    for (let page of [0, 1]) {
      let answer = await call<FilesAnswer>(listFilesTool, {
        workspace: REALM,
        folder: 'many',
        page,
      });
      assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
      assert.strictEqual(answer.structuredContent?.total, 120);
      pages.push(answer.structuredContent!.entries.map((entry) => entry.path));
    }
    assert.deepEqual(
      pages.map((page) => page.length),
      [100, 20],
    );
    assert.deepEqual(
      pages.flat(),
      MANY_NOTES.map((name) => `many/${name}`),
      'every file once, in order, and no .history',
    );
  });

  test('boxel_list_files: a folder that is not there is refused not-found, as the realm answers it', async function (assert) {
    let answer = await call<RealmRefusal>(listFilesTool, {
      workspace: REALM,
      folder: 'nowhere',
    });
    assert.true(answer.isError);
    assert.strictEqual(answer.structuredContent?.refused, 'not-found');
  });

  test("boxel_card_schema: a card's fields, the linksToMany and the computed one marked, inherited ones too", async function (assert) {
    let answer = await call<SchemaAnswer>(cardSchemaTool, {
      module: `${REALM}pet`,
      name: 'Pet',
    });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let schema = answer.structuredContent!;
    assert.strictEqual(schema.module, `${REALM}pet`);
    assert.strictEqual(schema.name, 'Pet');
    assert.strictEqual(schema.kind, 'card-def');
    assert.deepEqual(
      schema.operations,
      [],
      'a type that declares no operations lists none',
    );
    let fields = Object.fromEntries(
      schema.fields.map((field) => [field.name, field]),
    );
    assert.deepEqual(
      fields.vets,
      {
        name: 'vets',
        type: 'linksToMany',
        fieldOrCard: { module: `${REALM}person`, name: 'Person' },
        isPrimitive: false,
        isComputed: false,
      },
      'the list of links names the card type it links to',
    );
    assert.strictEqual(fields.owner?.type, 'linksTo');
    assert.deepEqual(
      {
        type: fields.nickname?.type,
        isPrimitive: fields.nickname?.isPrimitive,
        isComputed: fields.nickname?.isComputed,
      },
      { type: 'contains', isPrimitive: true, isComputed: true },
      'the computed field is marked',
    );
    assert.deepEqual(
      {
        type: fields.firstName?.type,
        isComputed: fields.firstName?.isComputed,
      },
      { type: 'contains', isComputed: false },
      'the field it inherits from Person',
    );
  });

  test('boxel_card_schema: a type the module does not export is refused not-found', async function (assert) {
    let answer = await call<RealmRefusal>(cardSchemaTool, {
      module: `${REALM}pet`,
      name: 'Parrot',
    });
    assert.true(answer.isError);
    assert.strictEqual(answer.structuredContent?.refused, 'not-found');
  });

  test('a caller the realm admits only through its policy is refused by both tools, while the card its policy grants is read', async function (assert) {
    let card = await context().realmAccess.readCard(
      { url: `${REALM}Person/ann` },
      callerOf(STRANGER),
    );
    assert.notOk(
      isRealmRefusal(card),
      `the policy lets the stranger read a person: ${JSON.stringify(card)}`,
    );

    let listed = await call<RealmRefusal>(
      listFilesTool,
      { workspace: REALM, folder: 'Person' },
      STRANGER,
    );
    assert.true(listed.isError, 'the file tree is kept to the realm ACL');
    assert.strictEqual(listed.structuredContent?.refused, 'not-found');

    let schema = await call<RealmRefusal>(
      cardSchemaTool,
      { module: `${REALM}person`, name: 'Person' },
      STRANGER,
    );
    assert.true(schema.isError, 'and so is the code');
    assert.strictEqual(schema.structuredContent?.refused, 'forbidden');
  });

  module('through /mcp', function () {
    // One JSON-RPC request to `/mcp` with a `boxel:read` token the provider
    // holds for the user, as an MCP client sends it.
    async function rpc(
      user: string,
      method: string,
      params: Record<string, unknown> = {},
    ) {
      let token = await boxelApiToken(db, user, MCP_URL, 'boxel:read');
      let response = await request
        .post('/mcp')
        .set('Host', new URL(SERVER).host)
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .set('MCP-Protocol-Version', '2025-06-18')
        .set('Authorization', `Bearer ${token}`)
        .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
      return response;
    }

    test('both are listed for a boxel:read token, read-only and annotated', async function (assert) {
      let response = await rpc(READER, 'tools/list');
      assert.strictEqual(response.status, 200, response.text);
      let tools = (
        response.body as {
          result: {
            tools: { name: string; title?: string; annotations?: unknown }[];
          };
        }
      ).result.tools;
      for (let [name, title] of [
        [LIST_FILES_TOOL_NAME, 'List files'],
        [CARD_SCHEMA_TOOL_NAME, 'Card schema'],
      ]) {
        let tool = tools.find((listed) => listed.name === name);
        assert.ok(tool, `${name} is listed`);
        assert.strictEqual(tool?.title, title);
        assert.deepEqual(tool?.annotations, {
          title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        });
      }
    });

    test('a reader lists a folder and reads a schema; a workspace the caller can’t read is refused with the realm’s code', async function (assert) {
      async function callTool(
        user: string,
        name: string,
        args: Record<string, unknown>,
      ) {
        let response = await rpc(user, 'tools/call', {
          name,
          arguments: args,
        });
        assert.strictEqual(response.status, 200, response.text);
        return (response.body as { result: Answer }).result;
      }

      let listed = await callTool(READER, LIST_FILES_TOOL_NAME, {
        workspace: REALM,
        folder: 'Person',
      });
      assert.notOk(listed.isError, JSON.stringify(listed.structuredContent));
      assert.deepEqual(
        (listed.structuredContent as unknown as FilesAnswer).entries,
        [
          { name: 'ann.json', path: 'Person/ann.json', kind: 'file' },
          { name: 'bo.json', path: 'Person/bo.json', kind: 'file' },
        ],
      );

      let schema = await callTool(READER, CARD_SCHEMA_TOOL_NAME, {
        module: `${REALM}person`,
        name: 'Person',
      });
      assert.notOk(schema.isError, JSON.stringify(schema.structuredContent));
      assert.strictEqual(
        (schema.structuredContent as unknown as SchemaAnswer).kind,
        'card-def',
      );

      for (let [name, args, code] of [
        [LIST_FILES_TOOL_NAME, { workspace: REALM }, 'not-found'],
        [
          CARD_SCHEMA_TOOL_NAME,
          { module: `${REALM}person`, name: 'Person' },
          'forbidden',
        ],
      ] as [string, Record<string, unknown>, string][]) {
        let refused = await callTool(OUTSIDER, name, args);
        assert.true(refused.isError, name);
        assert.strictEqual(
          (refused.structuredContent as unknown as RealmRefusal).refused,
          code,
          `${name}: the realm's code`,
        );
      }
    });
  });
});
