import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import { rri, type Realm } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import { INVOKE_OPERATION_TOOL_NAME } from '@cardstack/mcp-server/src/tools/invoke-operation';
import { MCP_RESOURCE_PATH } from '../lib/oauth-provider/registry.ts';
import {
  ensureMatrixAdminUser,
  realmConfigCardJSON,
  setupPermissionedRealmCached,
} from './helpers/index.ts';
import {
  testOAuthProviderConfig,
  testOAuthSecureOriginURL,
} from './helpers/oauth-provider.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { boxelApiToken } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_invoke_operation` through `/mcp`, with tokens the provider holds: a
// declared operation runs and saves, and runs again when retried, an
// unknown name is answered with the
// names the caller may run, an operation that sends a request outside the
// realm is refused, a user the realm's policy grants an operation without
// `read` runs it, and a `boxel:read` token may not call the tool at all.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}mcp-invoke/`;
const REALM_OWNER = '@node-test_realm:localhost';
const WRITER = '@mcp-invoke-writer:localhost';
// A user with no row on the realm, whom its policy lets rename pets and
// nothing else, not even read them.
const RENAMER = '@mcp-invoke-renamer:localhost';
// A user who may read the realm and nothing else.
const READER = '@mcp-invoke-reader:localhost';

const MCP_URL = `${SERVER.slice(0, -1)}${MCP_RESOURCE_PATH}`;

const PET_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation, params, bxl } from "@cardstack/base/operations";
  export class Pet extends CardDef {
    @field nickname = contains(StringField);
    @operation static rename = {
      base: 'transform',
      params: { nickname: StringField },
      set: { nickname: params('nickname') },
    };
    // A create that reads the card it runs on for context.
    @operation static addSibling = {
      base: 'create',
      of: () => Pet,
      params: { nickname: StringField },
      fill: { nickname: params('nickname') },
    };
    // A write whose output fails once the write has landed.
    @operation static tag = {
      base: 'transform',
      set: { nickname: 'Tagged' },
      output: bxl\`{data: {nickname: instance("nickname")}}\`,
    };
    // A saved search, which the realm runs through search, never in a batch.
    @operation static byNickname = {
      base: 'query',
      params: { nickname: StringField },
      query: { filter: { on: () => Pet, eq: { nickname: params('nickname') } } },
    };
  }
`;

// A type whose operation sends a request outside the realm, which no call
// through /mcp may run.
const STATUS_MODULE = `
  import { CardDef } from "@cardstack/base/card-api";
  import { operation } from "@cardstack/base/operations";
  export class Status extends CardDef {
    @operation static status = {
      base: 'callApi',
      label: 'Read the service status',
      url: 'https://vendor.example/graphql',
      graphql: { document: 'query { status }' },
    };
  }
`;

const POLICY = JSON.stringify({
  data: {
    type: 'card',
    attributes: {
      rules: [
        {
          targetType: { module: `${REALM}pet`, name: 'Pet' },
          grants: [{ operation: 'rename', where: `actor() == "${RENAMER}"` }],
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

const FILES = {
  'realm.json': realmConfigCardJSON({
    name: 'MCP invoke',
    policy: `${REALM}policies/realm`,
  }),
  'policies/realm.json': POLICY,
  'pet.gts': PET_MODULE,
  'status.gts': STATUS_MODULE,
  'Pet/mango.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: { nickname: 'Mango' },
      meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
    },
  }),
  'Pet/basil.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: { nickname: 'Basil' },
      meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
    },
  }),
  'Pet/pepper.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: { nickname: 'Pepper' },
      meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
    },
  }),
  'calls/today.json': JSON.stringify({
    data: {
      type: 'card',
      meta: { adoptsFrom: { module: '../status', name: 'Status' } },
    },
  }),
};

interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;
  let realm: Realm;
  let request: SuperTest<Test>;

  hooks.before(async function () {
    await ensureMatrixAdminUser();
  });

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      [REALM_OWNER]: ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
    },
    fileSystem: FILES,
    oauthProvider: testOAuthProviderConfig(),
    secureOriginURL: testOAuthSecureOriginURL,
    onRealmSetup: (setup) => {
      db = setup.dbAdapter;
      realm = setup.testRealm;
      request = setup.request;
    },
  });

  // One JSON-RPC request to `/mcp` with a token of `scope`, as an MCP client
  // sends it.
  async function rpc(
    scope: string,
    method: string,
    params: Record<string, unknown> = {},
    user = WRITER,
  ) {
    let token = await boxelApiToken(db, user, MCP_URL, scope);
    return await request
      .post('/mcp')
      .set('Host', new URL(SERVER).host)
      .set('Accept', 'application/json, text/event-stream')
      .set('Content-Type', 'application/json')
      .set('MCP-Protocol-Version', '2025-06-18')
      .set('Authorization', `Bearer ${token}`)
      .send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  }

  async function invoke(
    assert: Assert,
    args: Record<string, unknown>,
    user = WRITER,
  ): Promise<ToolAnswer> {
    let response = await rpc(
      'boxel:read boxel:write',
      'tools/call',
      { name: INVOKE_OPERATION_TOOL_NAME, arguments: args },
      user,
    );
    assert.strictEqual(response.status, 200, response.text);
    return (response.body as { result: ToolAnswer }).result;
  }

  test('is listed for a boxel:write token, annotated as a write that is not safe to retry', async function (assert) {
    let response = await rpc('boxel:read boxel:write', 'tools/list');
    assert.strictEqual(response.status, 200, response.text);
    let tool = (
      response.body as {
        result: { tools: { name: string; annotations?: unknown }[] };
      }
    ).result.tools.find((listed) => listed.name === INVOKE_OPERATION_TOOL_NAME);
    assert.ok(tool, 'the tool is listed');
    assert.deepEqual(tool?.annotations, {
      title: 'Run a card operation',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  test('runs a declared operation on a card, and answers what it saved', async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}Pet/mango`,
      name: 'rename',
      payload: { nickname: 'Kiwi' },
    });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { saved, writeId, checks } = answer.structuredContent!;
    assert.deepEqual(
      (saved as { path: string }[]).map(({ path }) => path),
      ['Pet/mango.json'],
    );
    assert.strictEqual(typeof writeId, 'string');
    let checked = ['ok', 'pending'].includes(String(checks));
    assert.true(checked, `checked: ${String(checks)}`);
    let stored = JSON.parse(
      (await realm.operationCore.readFileAsText('Pet/mango.json')) ?? '{}',
    );
    assert.strictEqual(stored.data.attributes.nickname, 'Kiwi');
  });

  test('an unknown name is refused with the operations the caller may run', async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}Pet/mango`,
      name: 'fly',
    });
    assert.true(answer.isError);
    let { refused, next } = answer.structuredContent as {
      refused: string;
      next?: string;
    };
    assert.strictEqual(refused, 'not-found');
    let names = next?.replace(/^.*: /, '').replace(/\.$/, '').split(', ');
    for (let name of ['rename', 'update', 'addSibling']) {
      assert.true(names?.includes(name), `lists ${name}: ${next}`);
    }
    // Neither the built-in create nor a read of stored bytes runs on a card
    // in a batch.
    for (let name of ['create', 'readSource']) {
      assert.false(names?.includes(name), `leaves out ${name}: ${next}`);
    }

    // A user who may only read is told only what they may run.
    let reader = await invoke(
      assert,
      { card: `${REALM}Pet/mango`, name: 'fly' },
      READER,
    );
    assert.true(reader.isError);
    let readerNext = reader.structuredContent?.next as string | undefined;
    assert.ok(
      readerNext?.includes('read'),
      JSON.stringify(reader.structuredContent),
    );
    assert.notOk(readerNext?.includes('update'), readerNext);
    assert.notOk(readerNext?.includes('rename'), readerNext);

    // A user who may not read the realm is not told the card is there, so
    // is told no names either.
    let renamer = await invoke(
      assert,
      { card: `${REALM}Pet/mango`, name: 'fly' },
      RENAMER,
    );
    assert.deepEqual(renamer.structuredContent, {
      refused: 'not-found',
      message: 'no such target (entry 0 of the batch, counting from 0)',
    });

    // On a type, only what runs on a type.
    let onType = await invoke(assert, {
      type: { module: `${REALM}pet`, name: 'Pet' },
      workspace: REALM,
      name: 'fly',
    });
    assert.true(onType.isError);
    let typeNext = onType.structuredContent?.next as string | undefined;
    assert.ok(typeNext?.includes('create'), typeNext);
    assert.ok(typeNext?.includes('addSibling'), typeNext);
    assert.notOk(typeNext?.includes('update'), typeNext);
    assert.notOk(typeNext?.includes('query'), typeNext);
  });

  test('runs a saved search by its name, on a type or a card, and answers its cards', async function (assert) {
    for (let target of [
      { type: { module: `${REALM}pet`, name: 'Pet' }, workspace: REALM },
      { card: `${REALM}Pet/mango` },
    ]) {
      let answer = await invoke(assert, {
        ...target,
        name: 'byNickname',
        payload: { nickname: 'Pepper' },
      });
      let label = JSON.stringify(target);
      assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
      let { cards, total, writeId } = answer.structuredContent as {
        cards: { id: string }[];
        total: number;
        writeId?: string;
      };
      assert.deepEqual(
        cards.map(({ id }) => id),
        [`${REALM}Pet/pepper`],
        label,
      );
      assert.strictEqual(total, 1, label);
      assert.strictEqual(writeId, undefined, `${label}: nothing written`);
    }
  });

  test("the built-in update takes the card's attributes, as the tool describes it", async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}Pet/mango`,
      name: 'update',
      payload: { attributes: { nickname: 'Plum' } },
    });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let stored = JSON.parse(
      (await realm.operationCore.readFileAsText('Pet/mango.json')) ?? '{}',
    );
    assert.strictEqual(stored.data.attributes.nickname, 'Plum');
  });

  test("a write whose output fails after it landed is answered as possibly saved, so it isn't sent again", async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}Pet/basil`,
      name: 'tag',
    });
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { saved, writeId, next } = answer.structuredContent as {
      saved: unknown;
      writeId?: string;
      next: string;
    };
    assert.strictEqual(saved, 'unknown');
    assert.strictEqual(typeof writeId, 'string');
    assert.ok(next.startsWith('Read the target before retrying'), next);
    let stored = JSON.parse(
      (await realm.operationCore.readFileAsText('Pet/basil.json')) ?? '{}',
    );
    assert.strictEqual(stored.data.attributes.nickname, 'Tagged', 'it landed');
  });

  // Not safe to retry, as its annotation says: nothing refuses an
  // operation's repeat, so a retry of one that creates a card creates
  // another.
  test('a retry of an operation that landed runs it again', async function (assert) {
    let call = {
      card: `${REALM}Pet/mango`,
      name: 'addSibling',
      payload: { nickname: 'Twin' },
    };
    let paths: string[] = [];
    for (let attempt of ['first', 'retry']) {
      let answer = await invoke(assert, call);
      assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
      let saved = answer.structuredContent!.saved as { path: string }[];
      assert.strictEqual(
        saved.length,
        1,
        `${attempt}: ${JSON.stringify(saved)}`,
      );
      paths.push(saved[0].path);
    }
    assert.notStrictEqual(paths[0], paths[1], 'each attempt saved a card');
    for (let path of paths) {
      let stored = JSON.parse(
        (await realm.operationCore.readFileAsText(path)) ?? '{}',
      );
      assert.strictEqual(stored.data?.attributes.nickname, 'Twin', path);
    }
  });

  test('an operation that sends a request outside the realm is refused', async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}calls/today`,
      name: 'status',
    });
    assert.true(answer.isError);
    assert.strictEqual(answer.structuredContent?.refused, 'forbidden');
  });

  test("a user the realm's policy grants an operation without read runs it, as the HTTP route would let them", async function (assert) {
    let read = await rpc(
      'boxel:read boxel:write',
      'tools/call',
      { name: 'boxel_read_card', arguments: { url: `${REALM}Pet/pepper` } },
      RENAMER,
    );
    assert.true(
      (read.body as { result: ToolAnswer }).result.isError,
      'the user may not read the card',
    );
    let answer = await invoke(
      assert,
      {
        card: `${REALM}Pet/pepper`,
        name: 'rename',
        payload: { nickname: 'Salt' },
      },
      RENAMER,
    );
    assert.notOk(answer.isError, JSON.stringify(answer.structuredContent));
    let { saved } = answer.structuredContent!;
    assert.deepEqual(
      (saved as { path: string }[]).map(({ path }) => path),
      ['Pet/pepper.json'],
    );
    let stored = JSON.parse(
      (await realm.operationCore.readFileAsText('Pet/pepper.json')) ?? '{}',
    );
    assert.strictEqual(stored.data.attributes.nickname, 'Salt');

    let other = await invoke(
      assert,
      { card: `${REALM}Pet/pepper`, name: 'delete' },
      RENAMER,
    );
    assert.true(other.isError, 'an operation the policy does not grant');
    let kept = JSON.parse(
      (await realm.operationCore.readFileAsText('Pet/pepper.json')) ?? '{}',
    );
    assert.strictEqual(kept.data.attributes.nickname, 'Salt', 'not deleted');
  });

  test('a boxel:read token is refused 403 insufficient_scope', async function (assert) {
    let response = await rpc('boxel:read', 'tools/call', {
      name: INVOKE_OPERATION_TOOL_NAME,
      arguments: { card: `${REALM}Pet/mango`, name: 'rename' },
    });
    assert.strictEqual(response.status, 403, response.text);
    let challenge = response.headers['www-authenticate'] ?? '';
    assert.true(/error="insufficient_scope"/.test(challenge), challenge);
  });
});
