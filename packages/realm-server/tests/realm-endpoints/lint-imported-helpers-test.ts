import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import jwt from 'jsonwebtoken';
import type { PgAdapter } from '@cardstack/postgres';
import {
  param,
  query,
  VirtualNetwork,
  type Realm,
} from '@cardstack/runtime-common';
import { connectSessionSecret } from '@cardstack/runtime-common/connect-session';
import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  lintSource,
  LINT_THREAD_START_TIMEOUT_MS,
  stopSharedLintThread,
  type LintResult,
} from '@cardstack/runtime-common/tasks/lint';
import supertest from 'supertest';
import type { Test, SuperTest } from 'supertest';
import {
  createJWT,
  realmSecretSeed,
  setupPermissionedRealmsCached,
} from '../helpers/index.ts';

const shop = 'http://127.0.0.1:4445/shop/';
const vault = 'http://127.0.0.1:4446/vault/';
const owner = '@node-test_realm:localhost';
const reader = '@reader:localhost';

const SOURCE = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
import { netOf, misnamed } from '../money';
import { reexported } from '../index';
import { secretOf } from '${vault}secret';
import { missing } from '../nowhere';

export class Order extends CardDef {
  static displayName = 'Order';
  @field price = contains(NumberField);
  @field matching = contains(NumberField, {
    computeVia: bxl.with({ netOf })\`netOf(Price)\`,
  });
  @field direct = contains(NumberField, {
    computeVia: bxl.with({ direct: netOf })\`direct(Price)\`,
  });
  @field viaIndex = contains(NumberField, {
    computeVia: bxl.with({ viaIndex: reexported })\`viaIndex(Price)\`,
  });
  @field inVault = contains(NumberField, {
    computeVia: bxl.with({ inVault: secretOf })\`inVault(Price)\`,
  });
  // Reported in the module that declares it.
  @field misnamed = contains(NumberField, {
    computeVia: bxl.with({ misnamed })\`misnamed(Price)\`,
  });
  @field unknown = contains(NumberField, {
    computeVia: bxl.with({ unknown: missing })\`unknown(Price)\`,
  });
}
`;

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let realm: Realm;
  let db: PgAdapter;
  let request: SuperTest<Test>;
  let stage: string | undefined;

  setupPermissionedRealmsCached(hooks, {
    realms: [
      {
        realmURL: shop,
        permissions: {
          '*': ['read'],
          [owner]: ['read', 'write', 'realm-owner'],
        },
        fileSystem: {
          'money.gts': `
            import { fx } from '@cardstack/bxl';
            export const netOf = fx\`def netOf(amount): amount * 0.9;\`;
            export const misnamed = fx\`def grossOf(amount): amount * 1.2;\`;
          `,
          'index.gts': `export { netOf as reexported } from './money';`,
        },
      },
      {
        realmURL: vault,
        permissions: {
          [owner]: ['read', 'write', 'realm-owner'],
          [reader]: ['read'],
        },
        fileSystem: {
          'secret.gts': `
            import { fx } from '@cardstack/bxl';
            export const secretOf = fx\`def secretOf(amount): amount * 0.5;\`;
          `,
        },
      },
    ],
    onRealmSetup({ realms, dbAdapter }) {
      db = dbAdapter;
      realm = realms[0].realm;
      request = supertest(realms[0].realmHttpServer);
    },
  });

  hooks.before(async function (assert) {
    // Room for the lint thread to load its engines, which can take far longer
    // than a test's own timeout on a busy machine.
    assert.timeout(LINT_THREAD_START_TIMEOUT_MS + 30_000);
    stage = process.env.INDEXING_STAGE;
    process.env.INDEXING_STAGE = 'browser-fallback';
    await stopSharedLintThread();
    await lintSource({
      reportStatus() {},
      log: { debug() {}, info() {}, warn() {} },
    } as unknown as TaskArgs)({ source: '', filename: 'start.gts' });
  });

  hooks.after(async function () {
    if (stage === undefined) {
      delete process.env.INDEXING_STAGE;
    } else {
      process.env.INDEXING_STAGE = stage;
    }
    await stopSharedLintThread();
  });

  function sessionOf(user: string) {
    return createJWT(realm, user, ['read']);
  }

  // The session of a visitor connected to the shop's site (ADR 052).
  async function connectSessionOf(user: string) {
    let [{ id: realmId }] = (await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(shop),
      `, 'source', 'test/shop', 'node-test_realm')`,
      `ON CONFLICT (url) DO UPDATE SET url = EXCLUDED.url RETURNING id`,
    ])) as { id: string }[];
    let [{ id: hostURLId }] = (await query(db, [
      `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by, connect_enabled) VALUES (`,
      param(realmId),
      `, 'site-name', 'shop.localhost', '/', true,`,
      param(owner),
      `, true) RETURNING id`,
    ])) as { id: string }[];
    let [{ id: connection }] = (await query(db, [
      `INSERT INTO realm_connections (user_id, realm_url, host_url_id, device_id, current_jti) VALUES (`,
      param(user),
      `,`,
      param(shop),
      `,`,
      param(hostURLId),
      `, 'device', 'session') RETURNING id`,
    ])) as { id: string }[];
    return jwt.sign(
      { user, realm: shop, connection, jti: 'session' },
      connectSessionSecret(realmSecretSeed),
      { expiresIn: '1h' },
    );
  }

  // The rule's messages, as the key each is about and the name it gives.
  async function mismatches(token?: string) {
    let post = request
      .post('/shop/_lint')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', 'application/json')
      .set('X-Filename', 'orders/order.gts');
    if (token) {
      post.set('Authorization', `Bearer ${token}`);
    }
    let response = await post.send(SOURCE);
    if (response.status !== 200) {
      throw new Error(`_lint answered ${response.status}: ${response.text}`);
    }
    return (
      JSON.parse(response.text).messages as {
        ruleId: string;
        message: string;
      }[]
    ).map(({ ruleId, message }) => [
      ruleId,
      /The key `(\w+)`/.exec(message)?.[1],
      /Pass the helper as `(\w+)`/.exec(message)?.[1],
    ]);
  }

  const RULE = '@cardstack/boxel/definition-syntax';

  test('a key is checked against the def of the helper it imports', async function (assert) {
    assert.deepEqual(await mismatches(sessionOf(reader)), [
      [RULE, 'direct', 'netOf'],
      [RULE, 'viaIndex', 'netOf'],
      [RULE, 'inVault', 'secretOf'],
    ]);
  });

  test('a check of the definitions as written checks a key too, at its own line', async function (assert) {
    // Prettier would drop two of these blank lines.
    let source = SOURCE.replace('\n\nexport class', '\n\n\n\nexport class');
    let response = await request
      .post('/shop/_lint?check=definitions')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', 'application/json')
      .set('X-Filename', 'orders/order.gts')
      .set('Authorization', `Bearer ${sessionOf(reader)}`)
      .send(source);
    assert.strictEqual(response.status, 200);
    let { messages, stage } = JSON.parse(response.text) as LintResult;
    assert.strictEqual(stage, 'browser-fallback');
    let lineOf = (text: string) =>
      source.slice(0, source.indexOf(text)).split('\n').length;
    assert.deepEqual(
      messages.map(({ code, line, fixable }) => ({ code, line, fixable })),
      ['direct: netOf', 'viaIndex: reexported', 'inVault: secretOf'].map(
        (key) => ({
          code: 'with-key-mismatch',
          line: lineOf(key),
          fixable: false,
        }),
      ),
    );
  });

  test('a helper in a realm the caller may not read is not checked', async function (assert) {
    assert.deepEqual(await mismatches(), [
      [RULE, 'direct', 'netOf'],
      [RULE, 'viaIndex', 'netOf'],
    ]);
  });

  test("a site's connected visitor has no helper checked in their other realms", async function (assert) {
    let connectEnabled = process.env.BOXEL_CONNECT_ENABLED;
    process.env.BOXEL_CONNECT_ENABLED = 'true';
    try {
      assert.deepEqual(await mismatches(await connectSessionOf(reader)), [
        [RULE, 'direct', 'netOf'],
        [RULE, 'viaIndex', 'netOf'],
      ]);
    } finally {
      if (connectEnabled === undefined) {
        delete process.env.BOXEL_CONNECT_ENABLED;
      } else {
        process.env.BOXEL_CONNECT_ENABLED = connectEnabled;
      }
    }
  });

  // Lints SOURCE with a database that answers as `execute` does, and gives the
  // codes reported, the warnings logged and how often the database was asked.
  async function lintWith(execute: () => Promise<never>) {
    let warnings: string[] = [];
    let queries = 0;
    let result = await lintSource({
      reportStatus() {},
      log: {
        debug() {},
        info() {},
        warn: (message: string) => warnings.push(message),
      },
      virtualNetwork: new VirtualNetwork(),
      matrixServerName: 'localhost',
      dbAdapter: {
        execute() {
          queries++;
          return execute();
        },
      },
    } as unknown as TaskArgs)({
      source: SOURCE,
      filename: 'orders/order.gts',
      imports: { realmURL: shop, readAs: reader },
    });
    return {
      passed: result.passed,
      rules: result.messages.map(({ ruleId }) => ruleId),
      warnings: warnings.length,
      queries,
    };
  }

  test('a lookup that fails or never answers costs a lint only that check', async function (assert) {
    assert.timeout(60_000);
    for (let [name, execute] of Object.entries({
      fails: () => Promise.reject(new Error('no database')),
      'never answers': () => new Promise<never>(() => {}),
    })) {
      let { queries, ...answered } = await lintWith(execute);
      assert.deepEqual(
        answered,
        { passed: true, rules: [], warnings: 1 },
        name,
      );
      assert.true(queries > 0, `${name}: the lookup was tried`);
    }
  });

  test('the shadow stage looks nothing up', async function (assert) {
    process.env.INDEXING_STAGE = 'shadow';
    try {
      let { queries, warnings } = await lintWith(() =>
        Promise.reject(new Error('no database')),
      );
      assert.deepEqual({ queries, warnings }, { queries: 0, warnings: 0 });
    } finally {
      process.env.INDEXING_STAGE = 'browser-fallback';
    }
  });
});
