import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import type { Realm } from '@cardstack/runtime-common';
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
import { boxelApiToken } from './helpers/workspace-list.ts';

// ============================================================================
// `boxel_invoke_operation` through `/mcp`, with tokens the provider holds: a
// declared operation runs and saves, an unknown name is answered with the
// names the caller may run, an operation that sends a request outside the
// realm is refused, and a `boxel:read` token may not call the tool at all.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const REALM = `${SERVER}mcp-invoke/`;
const REALM_OWNER = '@node-test_realm:localhost';
const WRITER = '@mcp-invoke-writer:localhost';

const MCP_URL = `${SERVER.slice(0, -1)}${MCP_RESOURCE_PATH}`;

const PET_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation, params } from "@cardstack/base/operations";
  export class Pet extends CardDef {
    @field nickname = contains(StringField);
    @operation static rename = {
      base: 'transform',
      params: { nickname: StringField },
      set: { nickname: params('nickname') },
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

const FILES = {
  'realm.json': realmConfigCardJSON({ name: 'MCP invoke' }),
  'pet.gts': PET_MODULE,
  'status.gts': STATUS_MODULE,
  'Pet/mango.json': JSON.stringify({
    data: {
      type: 'card',
      attributes: { nickname: 'Mango' },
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

  setupPermissionedRealmCached(hooks, {
    realmURL: new URL(REALM),
    permissions: {
      [REALM_OWNER]: ['read', 'write', 'realm-owner'],
      [WRITER]: ['read', 'write'],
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
  ) {
    let token = await boxelApiToken(db, WRITER, MCP_URL, scope);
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
  ): Promise<ToolAnswer> {
    let response = await rpc('boxel:read boxel:write', 'tools/call', {
      name: INVOKE_OPERATION_TOOL_NAME,
      arguments: args,
    });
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
      ['Pet/mango'],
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
    assert.ok(next?.includes('rename'), next);
    assert.ok(next?.includes('update'), next);
  });

  test('an operation that sends a request outside the realm is refused', async function (assert) {
    let answer = await invoke(assert, {
      card: `${REALM}calls/today`,
      name: 'status',
    });
    assert.true(answer.isError);
    assert.strictEqual(answer.structuredContent?.refused, 'forbidden');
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
