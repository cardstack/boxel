import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { dirSync, type DirResult } from 'tmp';
import fsExtra from 'fs-extra';
const { ensureDirSync, writeFileSync } = fsExtra;
import type { PgAdapter } from '@cardstack/postgres';
import {
  asExpressions,
  fetchCatalogRealms,
  insert,
  insertPermissions,
  query,
  param,
  PUBLISHED_DIRECTORY_NAME,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';
import { runRegistryBackfill } from '../lib/realm-registry-backfill.ts';

async function publicReadGranted(
  dbAdapter: PgAdapter,
  realmURL: string,
): Promise<boolean> {
  let rows = (await query(dbAdapter, [
    `SELECT read FROM realm_user_permissions WHERE realm_url =`,
    param(realmURL),
    `AND username = '*'`,
  ])) as Array<{ read: boolean }>;
  return rows.length > 0 && rows[0].read === true;
}

interface UserPermissionRow {
  username: string;
  read: boolean;
  write: boolean;
  realm_owner: boolean;
}

async function userPermissionsAt(
  dbAdapter: PgAdapter,
  realmURL: string,
): Promise<UserPermissionRow[]> {
  let rows = (await query(dbAdapter, [
    `SELECT username, read, write, realm_owner FROM realm_user_permissions WHERE realm_url =`,
    param(realmURL),
    `ORDER BY username`,
  ])) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    username: r.username as string,
    read: r.read as boolean,
    write: r.write as boolean,
    realm_owner: r.realm_owner as boolean,
  }));
}

interface RealmMetadataRow {
  show_as_catalog: boolean | null;
  publishable: boolean | null;
}

async function realmMetadataAt(
  dbAdapter: PgAdapter,
  realmURL: string,
): Promise<RealmMetadataRow | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT show_as_catalog, publishable FROM realm_metadata WHERE url =`,
    param(realmURL),
  ])) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return undefined;
  }
  return {
    show_as_catalog: (rows[0].show_as_catalog as boolean | null) ?? null,
    publishable: (rows[0].publishable as boolean | null) ?? null,
  };
}

async function insertRealmMetadata(
  dbAdapter: PgAdapter,
  realmURL: string,
  row: RealmMetadataRow,
) {
  await query(dbAdapter, [
    `INSERT INTO realm_metadata (url, show_as_catalog, publishable) VALUES (`,
    param(realmURL),
    `,`,
    param(row.show_as_catalog),
    `,`,
    param(row.publishable),
    `)`,
  ]);
}

interface RegistryRow {
  url: string;
  kind: string;
  disk_id: string;
  owner_username: string;
  source_url: string | null;
  last_published_at: string | null;
  pinned: boolean;
}

async function allRegistryRows(dbAdapter: PgAdapter): Promise<RegistryRow[]> {
  let rows = (await query(dbAdapter, [
    `SELECT url, kind, disk_id, owner_username, source_url, last_published_at, pinned FROM realm_registry ORDER BY url`,
  ])) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    url: r.url as string,
    kind: r.kind as string,
    disk_id: r.disk_id as string,
    owner_username: r.owner_username as string,
    source_url: (r.source_url as string | null) ?? null,
    last_published_at: (r.last_published_at as string | null) ?? null,
    pinned: r.pinned as boolean,
  }));
}

function seedRealmJson(realmDir: string, payload: Record<string, unknown>) {
  ensureDirSync(realmDir);
  // Seed the on-disk RealmConfig card the backfill uses as the marker
  // for "this directory is a realm". The card shape only matters to the
  // backfill insofar as the file exists — the payload is captured for
  // any future assertion that wants to read it back.
  let cardInfo =
    typeof payload.name === 'string' ? { name: payload.name } : undefined;
  let card = {
    data: {
      type: 'card',
      attributes: {
        ...(cardInfo ? { cardInfo } : {}),
        ...Object.fromEntries(
          Object.entries(payload).filter(([k]) => k !== 'name'),
        ),
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/realm-config',
          name: 'RealmConfig',
        },
      },
    },
  };
  writeFileSync(join(realmDir, 'realm.json'), JSON.stringify(card, null, 2));
}

module(basename(import.meta.filename), function () {
  module('runRegistryBackfill', function (hooks) {
    let dbAdapter: PgAdapter;
    let dir: DirResult;
    let realmsRootPath: string;
    const serverURL = new URL('http://localhost:4201/');

    setupDB(hooks, {
      beforeEach: async (_dbAdapter) => {
        dbAdapter = _dbAdapter;
        dir = dirSync({ unsafeCleanup: true });
        realmsRootPath = join(dir.name, 'realms');
        ensureDirSync(realmsRootPath);
      },
      afterEach: async () => {
        dir.removeCallback();
      },
    });

    test('inserts a bootstrap row with pinned=true, owner_username=system, absolute disk_id', async function (assert) {
      const bootstrapPath = join(dir.name, 'base');
      seedRealmJson(bootstrapPath, { name: 'base' });

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [{ diskPath: bootstrapPath, url: '@cardstack/base/' }],
      });

      const rows = (await allRegistryRows(dbAdapter)).filter(
        (r) => r.kind === 'bootstrap',
      );
      assert.strictEqual(rows.length, 1, 'one bootstrap row written');
      assert.strictEqual(rows[0].url, '@cardstack/base/');
      assert.true(rows[0].pinned, 'pinned=true');
      assert.strictEqual(
        rows[0].owner_username,
        'system',
        'owner_username is sentinel',
      );
      assert.ok(
        rows[0].disk_id.endsWith('/base'),
        `disk_id is an absolute path ending in /base (got ${rows[0].disk_id})`,
      );
    });

    test('inserts source rows from disk scan with pinned=false', async function (assert) {
      seedRealmJson(join(realmsRootPath, 'luke', 'my-realm'), {
        name: 'my-realm',
      });
      seedRealmJson(join(realmsRootPath, 'luke', 'other-realm'), {
        name: 'other-realm',
      });
      // A directory without realm.json should be skipped:
      ensureDirSync(join(realmsRootPath, 'luke', 'not-a-realm'));

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [],
      });

      const rows = (await allRegistryRows(dbAdapter)).filter(
        (r) => r.kind === 'source',
      );
      assert.strictEqual(rows.length, 2, 'two source rows written');
      assert.deepEqual(
        rows.map((r) => r.url),
        [
          'http://localhost:4201/luke/my-realm/',
          'http://localhost:4201/luke/other-realm/',
        ],
      );
      for (const r of rows) {
        assert.false(r.pinned);
        assert.strictEqual(r.owner_username, 'luke');
        assert.strictEqual(r.source_url, null);
        assert.strictEqual(r.last_published_at, null);
      }
    });

    test('skips the _published directory during source-realm scan', async function (assert) {
      seedRealmJson(join(realmsRootPath, 'luke', 'src'), { name: 'src' });
      // Create a _published/<uuid>/realm.json — should NOT be picked up as
      // a source realm. (Published rows are written by the publish handler
      // directly into realm_registry; the boot-time scan does not recover
      // them from disk.)
      seedRealmJson(
        join(realmsRootPath, PUBLISHED_DIRECTORY_NAME, 'some-uuid'),
        { name: 'pub' },
      );

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [],
      });

      const rows = await allRegistryRows(dbAdapter);
      assert.strictEqual(
        rows.filter((r) => r.kind === 'source').length,
        1,
        'only the non-_published source realm was registered',
      );
      assert.strictEqual(
        rows.filter((r) => r.kind === 'published').length,
        0,
        'boot-time scan does not write published rows from disk',
      );
    });

    test('is idempotent: running twice produces the same rows', async function (assert) {
      const bootstrapPath = join(dir.name, 'base');
      seedRealmJson(bootstrapPath, { name: 'base' });
      seedRealmJson(join(realmsRootPath, 'luke', 'src'), { name: 'src' });

      const opts = {
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [{ diskPath: bootstrapPath, url: '@cardstack/base/' }],
      };
      await runRegistryBackfill(opts);
      const firstRun = await allRegistryRows(dbAdapter);

      await runRegistryBackfill(opts);
      const secondRun = await allRegistryRows(dbAdapter);

      assert.deepEqual(
        secondRun.map((r) => [r.url, r.kind, r.disk_id, r.pinned]),
        firstRun.map((r) => [r.url, r.kind, r.disk_id, r.pinned]),
        'second run produces the same logical rows',
      );
      assert.strictEqual(secondRun.length, 2);
    });

    test('re-homing a bootstrap path updates disk_id on second run', async function (assert) {
      const pathA = join(dir.name, 'base-a');
      const pathB = join(dir.name, 'base-b');
      seedRealmJson(pathA, { name: 'base' });
      seedRealmJson(pathB, { name: 'base' });

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [{ diskPath: pathA, url: '@cardstack/base/' }],
      });
      const firstDiskId = (await allRegistryRows(dbAdapter)).find(
        (r) => r.kind === 'bootstrap',
      )!.disk_id;
      assert.ok(firstDiskId.endsWith('/base-a'), 'first disk_id is base-a');

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [{ diskPath: pathB, url: '@cardstack/base/' }],
      });
      const secondDiskId = (await allRegistryRows(dbAdapter)).find(
        (r) => r.kind === 'bootstrap',
      )!.disk_id;
      assert.ok(
        secondDiskId.endsWith('/base-b'),
        'second disk_id is base-b (rehomed)',
      );
    });

    module('env-mode permission parity', function (envHooks) {
      let priorBoxelEnvironment: string | undefined;
      // Use a synthetic `/probe-realm/` pathname for tests that deepEqual
      // the full row set at the env-mode URL. The skills + base + catalog
      // migrations already seed standard-mode rows the template DB carries
      // into every test, so a test that uses `/skills/` would silently
      // pick those rows up alongside its own and yield an "actual" that
      // looks reasonable but isn't what the test set up. The publicReadGranted
      // tests below stay on `/skills/` because they only assert one specific
      // property and aren't affected by extra rows.
      const envSkillsURL = 'https://realm-server.test-env.localhost/skills/';
      const envPrivateURL = 'https://realm-server.test-env.localhost/private/';
      const stdSkillsURL = 'http://localhost:4201/skills/';
      const envProbeURL =
        'https://realm-server.test-env.localhost/probe-realm/';
      const stdProbeURL = 'http://localhost:4201/probe-realm/';
      const altStdProbeURL = 'http://localhost:4205/probe-realm/';

      envHooks.beforeEach(function () {
        priorBoxelEnvironment = process.env.BOXEL_ENVIRONMENT;
        process.env.BOXEL_ENVIRONMENT = 'test-env';
      });
      envHooks.afterEach(function () {
        if (priorBoxelEnvironment === undefined) {
          delete process.env.BOXEL_ENVIRONMENT;
        } else {
          process.env.BOXEL_ENVIRONMENT = priorBoxelEnvironment;
        }
      });

      test('grants public read at the env-mode URL for an already-public path', async function (assert) {
        // Stand in for the migration seed that makes the standard-mode skills
        // realm public.
        await insertPermissions(dbAdapter, new URL(stdSkillsURL), {
          '*': ['read'],
        });
        const bootstrapPath = join(dir.name, 'skills');
        seedRealmJson(bootstrapPath, { name: 'skills' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envSkillsURL }],
        });

        assert.true(
          await publicReadGranted(dbAdapter, envSkillsURL),
          'env-mode skills realm is now public-readable',
        );
      });

      test('does not promote a realm whose path is not already public', async function (assert) {
        await insertPermissions(dbAdapter, new URL(stdSkillsURL), {
          '*': ['read'],
        });
        const bootstrapPath = join(dir.name, 'private');
        seedRealmJson(bootstrapPath, { name: 'private' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envPrivateURL }],
        });

        assert.false(
          await publicReadGranted(dbAdapter, envPrivateURL),
          'a path with no existing public grant stays private',
        );
      });

      test('is a no-op when BOXEL_ENVIRONMENT is unset', async function (assert) {
        delete process.env.BOXEL_ENVIRONMENT;
        await insertPermissions(dbAdapter, new URL(stdSkillsURL), {
          '*': ['read'],
        });
        const bootstrapPath = join(dir.name, 'skills');
        seedRealmJson(bootstrapPath, { name: 'skills' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envSkillsURL }],
        });

        assert.false(
          await publicReadGranted(dbAdapter, envSkillsURL),
          'standard mode does not seed env-mode parity rows',
        );
      });

      test('mirrors realm-owner, write, and named-user rows from the matching standard-mode URL', async function (assert) {
        // Stand in for the migration seed: realm-owner + read + write for the
        // realm bot, read+write for a writer, and public read. A row under a
        // name that is no Matrix id grants nothing, so it is not mirrored.
        await insertPermissions(dbAdapter, new URL(stdProbeURL), {
          '@probe_realm:localhost': ['read', 'write', 'realm-owner'],
          '@probe_writer:localhost': ['read', 'write'],
          '*': ['read'],
          mary: ['read', 'write'],
        });
        const bootstrapPath = join(dir.name, 'probe-realm');
        seedRealmJson(bootstrapPath, { name: 'probe-realm' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envProbeURL }],
        });

        assert.deepEqual(
          await userPermissionsAt(dbAdapter, envProbeURL),
          [
            {
              username: '*',
              read: true,
              write: false,
              realm_owner: false,
            },
            {
              username: '@probe_realm:localhost',
              read: true,
              write: true,
              realm_owner: true,
            },
            {
              username: '@probe_writer:localhost',
              read: true,
              write: true,
              realm_owner: false,
            },
          ],
          'env-mode URL gets the full standard-mode permission set',
        );
      });

      test('coalesces multiple standard-mode source URLs sharing the bootstrap path', async function (assert) {
        // Some migrations seed BOTH localhost:4201 and localhost:4205 for
        // the same realm with the same grants. Either alone (or both) must
        // produce a single env-mode row carrying the union.
        await insertPermissions(dbAdapter, new URL(stdProbeURL), {
          '@probe_realm:localhost': ['read', 'write', 'realm-owner'],
        });
        await insertPermissions(dbAdapter, new URL(altStdProbeURL), {
          '@probe_realm:localhost': ['read', 'write', 'realm-owner'],
        });
        const bootstrapPath = join(dir.name, 'probe-realm');
        seedRealmJson(bootstrapPath, { name: 'probe-realm' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envProbeURL }],
        });

        assert.deepEqual(await userPermissionsAt(dbAdapter, envProbeURL), [
          {
            username: '@probe_realm:localhost',
            read: true,
            write: true,
            realm_owner: true,
          },
        ]);
      });

      test('preserves a custom env-mode permission row across reruns', async function (assert) {
        await insertPermissions(dbAdapter, new URL(stdProbeURL), {
          '@probe_realm:localhost': ['read', 'write', 'realm-owner'],
        });
        // Operator pre-seeded a downgraded permission for the same user at
        // the env URL — backfill must not clobber it.
        await insertPermissions(dbAdapter, new URL(envProbeURL), {
          '@probe_realm:localhost': ['read'],
        });
        const bootstrapPath = join(dir.name, 'probe-realm');
        seedRealmJson(bootstrapPath, { name: 'probe-realm' });

        await runRegistryBackfill({
          dbAdapter,
          realmsRootPath,
          serverURL,
          bootstrapRealms: [{ diskPath: bootstrapPath, url: envProbeURL }],
        });

        assert.deepEqual(await userPermissionsAt(dbAdapter, envProbeURL), [
          {
            username: '@probe_realm:localhost',
            read: true,
            write: false,
            realm_owner: false,
          },
        ]);
      });

      module('catalog flag', function () {
        async function backfillProbeRealm() {
          const bootstrapPath = join(dir.name, 'probe-realm');
          seedRealmJson(bootstrapPath, { name: 'probe-realm' });
          await runRegistryBackfill({
            dbAdapter,
            realmsRootPath,
            serverURL,
            bootstrapRealms: [{ diskPath: bootstrapPath, url: envProbeURL }],
          });
        }

        test('flags the env-mode URL of a realm flagged at its standard-mode URL', async function (assert) {
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: true,
            publishable: null,
          });

          await backfillProbeRealm();

          assert.deepEqual(await realmMetadataAt(dbAdapter, envProbeURL), {
            show_as_catalog: true,
            publishable: null,
          });
        });

        test('lists the env-mode URL of a public catalog realm in the catalog realms', async function (assert) {
          await insertPermissions(dbAdapter, new URL(stdProbeURL), {
            '*': ['read'],
          });
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: true,
            publishable: null,
          });

          await backfillProbeRealm();

          let catalogRealmURLs = (await fetchCatalogRealms(dbAdapter)).map(
            ({ realm_url }) => realm_url,
          );
          assert.true(
            catalogRealmURLs.includes(envProbeURL),
            `catalog realms include ${envProbeURL}`,
          );
        });

        test('flags an env-mode row that has no catalog decision yet, keeping its other columns', async function (assert) {
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: true,
            publishable: null,
          });
          await insertRealmMetadata(dbAdapter, envProbeURL, {
            show_as_catalog: null,
            publishable: true,
          });

          await backfillProbeRealm();

          assert.deepEqual(await realmMetadataAt(dbAdapter, envProbeURL), {
            show_as_catalog: true,
            publishable: true,
          });
        });

        test('keeps a catalog decision already made at the env-mode URL', async function (assert) {
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: true,
            publishable: null,
          });
          await insertRealmMetadata(dbAdapter, envProbeURL, {
            show_as_catalog: false,
            publishable: null,
          });

          await backfillProbeRealm();

          assert.false(
            (await realmMetadataAt(dbAdapter, envProbeURL))?.show_as_catalog,
            'an opt-out at the env-mode URL survives the backfill',
          );
        });

        test('does not flag a realm that is not flagged at its standard-mode URL', async function (assert) {
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: null,
            publishable: true,
          });

          await backfillProbeRealm();

          assert.strictEqual(
            await realmMetadataAt(dbAdapter, envProbeURL),
            undefined,
          );
        });

        test('does not flag a realm that is archived at its standard-mode URL', async function (assert) {
          await query(dbAdapter, [
            `INSERT INTO realm_metadata (url, show_as_catalog, archived_at) VALUES (`,
            param(stdProbeURL),
            `, true, now())`,
          ]);

          await backfillProbeRealm();

          assert.strictEqual(
            await realmMetadataAt(dbAdapter, envProbeURL),
            undefined,
          );
        });

        test('does not copy the flag when BOXEL_ENVIRONMENT is unset', async function (assert) {
          delete process.env.BOXEL_ENVIRONMENT;
          await insertRealmMetadata(dbAdapter, stdProbeURL, {
            show_as_catalog: true,
            publishable: null,
          });

          await backfillProbeRealm();

          assert.strictEqual(
            await realmMetadataAt(dbAdapter, envProbeURL),
            undefined,
          );
        });
      });
    });

    test('bootstrap upsert does not clobber a non-bootstrap row with a colliding URL', async function (assert) {
      const { valueExpressions, nameExpressions } = asExpressions({
        url: 'http://localhost:4201/luke/app/',
        kind: 'source',
        disk_id: 'luke/app',
        owner_username: 'luke',
        pinned: false,
      });
      await query(
        dbAdapter,
        insert('realm_registry', nameExpressions, valueExpressions),
      );

      const typoPath = join(dir.name, 'typo');
      seedRealmJson(typoPath, { name: 'typo' });

      await runRegistryBackfill({
        dbAdapter,
        realmsRootPath,
        serverURL,
        bootstrapRealms: [
          { diskPath: typoPath, url: 'http://localhost:4201/luke/app/' },
        ],
      });

      const rows = await allRegistryRows(dbAdapter);
      const row = rows.find((r) => r.url === 'http://localhost:4201/luke/app/');
      assert.strictEqual(row!.kind, 'source', 'kind unchanged');
      assert.strictEqual(row!.disk_id, 'luke/app', 'disk_id unchanged');
      assert.strictEqual(row!.owner_username, 'luke');
    });
  });
});
