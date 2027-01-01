import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import jwt from 'jsonwebtoken';
import type { PgAdapter } from '@cardstack/postgres';
import {
  executableExtensions,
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

// Everything wrong here is in another module, but for the text of each field.
const FAULTS = `import { CardDef, FieldDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl, jq } from '@cardstack/bxl';
import { Address, Built, Fancy, addressOf } from '../parts';
import { broken, pair, since, loop, sum } from '../helpers';
import { Far, farOf } from '../ring-a';
import { Round } from '../round-a';
import { Mid } from '../mid';
import { Sealed, sealed } from '${vault}secret';
import { Unsaved, unsaved } from '../nowhere';

export class Order extends CardDef {
  @field price = contains(NumberField);
  @field address = contains(Address);
  @field fancy = contains(Fancy);
  @field made = contains(addressOf);
  @field built = contains(Built);
  @field mid = contains(Mid);
  @field asAddress = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Address }) });
  @field asFancy = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Fancy }) });
  @field broken = contains(NumberField, { computeVia: bxl.with({ broken })\`broken(Price)\` });
  @field pair = contains(NumberField, { computeVia: bxl.with({ pair })\`pair(Price)\` });
  @field since = contains(NumberField, { computeVia: bxl.with({ since })\`since(Price)\` });
  @field loop = contains(NumberField, { computeVia: bxl.with({ loop })\`loop(Price)\` });
  @field sum = contains(NumberField, { computeVia: bxl.with({ sum })\`sum(Price; 1)\` });
  @field far = contains(Far);
  @field farOf = contains(NumberField, { computeVia: bxl.with({ other: farOf })\`other(Price)\` });
  @field round = contains(Round);
  @field sealed = contains(Sealed);
  @field sealedOf = contains(NumberField, { computeVia: bxl.with({ sealed })\`sealed(Price)\` });
  @field unsaved = contains(Unsaved);
  @field unsavedOf = contains(NumberField, { computeVia: bxl.with({ unsaved })\`unsaved(Price)\` });
  @field asUnsaved = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Unsaved }) });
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
          'parts.gts': `
            import { FieldDef } from '@cardstack/base/card-api';
            import { Button } from '@cardstack/boxel-ui/components';
            export class Address extends FieldDef {}
            export class Fancy extends Button {}
            export const addressOf = () => Address;
            export const statusOf = () => class extends FieldDef {};
            export const Built = statusOf();
          `,
          'helpers.gts': `
            import { jq } from '@cardstack/bxl';
            export const broken = jq\`def broken(n): (n;\`;
            export const pair = jq\`def pair(n): n; def other: 1;\`;
            export const since = jq\`def since(d): now - d;\`;
            export const loop = jq\`def loop(n): loop(n);\`;
            export const sum = jq\`def sum(a; b): a + b;\`;
          `,
          // A class with no members of its own on one a function builds.
          'mid.gts': `
            import { Built } from './parts';
            export class Mid extends Built {}
          `,
          // Two modules that re-export each other.
          'ring-a.gts': `
            import { fx } from '@cardstack/bxl';
            export * from './ring-b';
            export const farOf = fx\`def farOf(n): n;\`;
          `,
          'ring-b.gts': `
            import { FieldDef } from '@cardstack/base/card-api';
            export * from './ring-a';
            export class Far extends FieldDef {}
          `,
          // Two classes that extend each other. The resolver has no reason code
          // for a card that uses one, only an error.
          'round-a.gts': `
            import { Back } from './round-b';
            export class Round extends Back {}
          `,
          'round-b.gts': `
            import { Round } from './round-a';
            export class Back extends Round {}
          `,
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
            import { fx, jq } from '@cardstack/bxl';
            import { Button } from '@cardstack/boxel-ui/components';
            export const secretOf = fx\`def secretOf(amount): amount * 0.5;\`;
            export const sealed = jq\`def sealed(d): now - d;\`;
            export class Sealed extends Button {}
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

  async function check(source: string, token?: string): Promise<LintResult> {
    let post = request
      .post('/shop/_lint?check=definitions')
      .set('X-HTTP-Method-Override', 'QUERY')
      .set('Accept', 'application/json')
      .set('X-Filename', 'orders/order.gts');
    if (token) {
      post.set('Authorization', `Bearer ${token}`);
    }
    let response = await post.send(source);
    if (response.status !== 200) {
      throw new Error(`_lint answered ${response.status}: ${response.text}`);
    }
    return JSON.parse(response.text);
  }

  test('a check of the definitions as written checks a key too, at its own line', async function (assert) {
    // Prettier would drop two of these blank lines.
    let source = SOURCE.replace('\n\nexport class', '\n\n\n\nexport class');
    let { messages, stage } = await check(source, sessionOf(reader));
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

  // Each field of FAULTS that is reported, with its codes.
  async function faults(token?: string) {
    let lines = FAULTS.split('\n');
    let found: Record<string, (string | undefined)[]> = {};
    for (let { code, line } of (await check(FAULTS, token)).messages) {
      let name = /@field (\w+)/.exec(lines[line - 1])?.[1] ?? `line ${line}`;
      (found[name] ??= []).push(code);
    }
    return found;
  }

  const READABLE_FAULTS = {
    fancy: ['non-realm-definition'],
    made: ['class-factory'],
    built: ['class-factory'],
    mid: ['class-factory'],
    asFancy: ['bxl-options'],
    broken: ['bxl-syntax'],
    pair: ['helper-not-one-def'],
    since: ['derive-call-banned'],
    loop: ['recursive-helper'],
    sum: ['helper-shadows-builtin'],
    // Its module is one of two that re-export each other.
    farOf: ['with-key-mismatch'],
  };

  test('what only another module can show is reported at the field that depends on it', async function (assert) {
    assert.deepEqual(await faults(sessionOf(reader)), {
      ...READABLE_FAULTS,
      sealed: ['non-realm-definition'],
      sealedOf: ['derive-call-banned'],
    });
  });

  test('nothing is reported of a module the caller may not read', async function (assert) {
    assert.deepEqual(await faults(), READABLE_FAULTS);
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

  // Lints FAULTS with a database that answers as `execute` does, and gives the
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
      source: FAULTS,
      filename: 'orders/order.gts',
      imports: { realmURL: shop, readAs: reader },
    });
    return {
      passed: result.passed,
      importsNotChecked: result.importsNotChecked,
      rules: result.messages.map(({ ruleId }) => ruleId),
      warnings: warnings.length,
      queries,
    };
  }

  test('a lookup that fails or never answers costs a lint only that check', async function (assert) {
    assert.timeout(60_000);
    for (let [name, execute, importsNotChecked] of [
      [
        'fails',
        () => Promise.reject(new Error('no database')),
        "the modules it imports couldn't be read",
      ],
      [
        'never answers',
        () => new Promise<never>(() => {}),
        'looking up the modules it imports took longer than 5 seconds',
      ],
    ] as [string, () => Promise<never>, string][]) {
      let { queries, ...answered } = await lintWith(execute);
      assert.deepEqual(
        answered,
        { passed: true, importsNotChecked, rules: [], warnings: 1 },
        name,
      );
      assert.true(queries > 0, `${name}: the lookup was tried`);
    }
  });

  // Lints a source with a database that lists one realm and a server that
  // answers each of its files after `delay`.
  async function lintWithRealm({
    source,
    realmURL,
    fileOf,
    delay = 0,
    virtualNetwork = new VirtualNetwork(),
  }: {
    source: string;
    realmURL: string;
    fileOf: (path: string) => string | undefined;
    delay?: number;
    virtualNetwork?: VirtualNetwork;
  }) {
    let realmLists = 0;
    let reads = 0;
    let result = await lintSource({
      reportStatus() {},
      log: { debug() {}, info() {}, warn() {} },
      virtualNetwork,
      matrixServerName: 'localhost',
      dbAdapter: {
        async execute(sql: string) {
          if (!/realm_owner = true/.test(sql)) {
            return [];
          }
          realmLists++;
          await new Promise((r) => setTimeout(r, 10));
          return [{ realm_url: realmURL, username: owner, realm_owner: true }];
        },
      },
      getAuthedFetch: async () => async (input: string | URL | Request) => {
        reads++;
        await new Promise((r) => setTimeout(r, delay));
        let url = new URL(input instanceof Request ? input.url : input);
        let file = fileOf(url.href.slice(realmURL.length));
        return new Response(file ?? '', {
          status: file === undefined ? 404 : 200,
          headers: { 'last-modified': new Date(0).toUTCString() },
        });
      },
    } as unknown as TaskArgs)({
      source,
      filename: 'order.gts',
      imports: { realmURL, readAs: owner },
    });
    return {
      codes: result.messages.map(
        ({ message }) => /\((\S+): http/.exec(message)?.[1],
      ),
      importsNotChecked: result.importsNotChecked,
      realmLists,
      reads: () => reads,
    };
  }

  test('a lookup past its time limit starts no more reads', async function (assert) {
    assert.timeout(60_000);
    let names = Array.from({ length: 50 }, (_, i) => `F${i}`);
    let { codes, realmLists, reads } = await lintWithRealm({
      source: `import { CardDef, contains, field } from '@cardstack/base/card-api';
${names.map((name) => `import { ${name} } from './${name}';`).join('\n')}
export class Order extends CardDef {
${names.map((name) => `  @field ${name.toLowerCase()} = contains(${name});`).join('\n')}
}
`,
      realmURL: shop,
      fileOf: (path) =>
        path.endsWith('.ts')
          ? `export class ${path.slice(0, -3)} {}`
          : undefined,
      delay: 1_000,
    });
    assert.deepEqual(codes, []);
    assert.strictEqual(realmLists, 1, 'the imports share the list of realms');
    let started = reads();
    assert.notStrictEqual(started, 0);
    // A module is asked for under every extension at once.
    let allReads = names.length * executableExtensions.length;
    assert.true(started < allReads, `${started} of ${allReads} reads`);
    await new Promise((r) => setTimeout(r, 2_500));
    assert.strictEqual(reads(), started);
  });

  test("an import autofix rewrites from a realm's URL to its prefix is still checked", async function (assert) {
    let realmURL = 'https://localhost:4201/catalog/';
    let virtualNetwork = new VirtualNetwork();
    virtualNetwork.addRealmMapping('@cardstack/catalog/', realmURL);
    let { codes, importsNotChecked } = await lintWithRealm({
      source: `import { CardDef, contains, field } from '@cardstack/base/card-api';
import { Fancy } from '${realmURL}parts';
export class Order extends CardDef {
  @field fancy = contains(Fancy);
}
`,
      realmURL,
      virtualNetwork,
      fileOf: (path) =>
        path === 'parts.gts'
          ? `import { Button } from '@cardstack/boxel-ui/components'; export class Fancy extends Button {}`
          : undefined,
    });
    assert.deepEqual(codes, ['non-realm-definition']);
    assert.strictEqual(importsNotChecked, undefined);
  });

  test('the shadow stage looks nothing up', async function (assert) {
    process.env.INDEXING_STAGE = 'shadow';
    try {
      let { queries, warnings, importsNotChecked } = await lintWith(() =>
        Promise.reject(new Error('no database')),
      );
      assert.deepEqual({ queries, warnings }, { queries: 0, warnings: 0 });
      assert.strictEqual(importsNotChecked, undefined);
    } finally {
      process.env.INDEXING_STAGE = 'browser-fallback';
    }
  });
});
