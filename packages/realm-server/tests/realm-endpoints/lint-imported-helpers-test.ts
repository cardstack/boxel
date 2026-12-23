import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Realm } from '@cardstack/runtime-common';
import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  lintSource,
  LINT_THREAD_START_TIMEOUT_MS,
  stopSharedLintThread,
} from '@cardstack/runtime-common/tasks/lint';
import supertest from 'supertest';
import type { Test, SuperTest } from 'supertest';
import { createJWT, setupPermissionedRealmsCached } from '../helpers/index.ts';

const shop = 'http://127.0.0.1:4445/shop/';
const vault = 'http://127.0.0.1:4446/vault/';
const owner = '@node-test_realm:localhost';
const reader = '@reader:localhost';

const SOURCE = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
import { netOf } from '../money';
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
  @field unknown = contains(NumberField, {
    computeVia: bxl.with({ unknown: missing })\`unknown(Price)\`,
  });
}
`;

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let realm: Realm;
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
    onRealmSetup({ realms }) {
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

  // The rule's messages, as the key each is about and the name it gives.
  async function mismatches(user?: string) {
    let post = request
      .post('/shop/_lint')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', 'application/json')
      .set('X-Filename', 'orders/order.gts');
    if (user) {
      post.set('Authorization', `Bearer ${createJWT(realm, user, ['read'])}`);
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
    assert.deepEqual(await mismatches(reader), [
      [RULE, 'direct', 'netOf'],
      [RULE, 'viaIndex', 'netOf'],
      [RULE, 'inVault', 'secretOf'],
    ]);
  });

  test('a helper in a realm the caller may not read is not checked', async function (assert) {
    assert.deepEqual(await mismatches(), [
      [RULE, 'direct', 'netOf'],
      [RULE, 'viaIndex', 'netOf'],
    ]);
  });
});
