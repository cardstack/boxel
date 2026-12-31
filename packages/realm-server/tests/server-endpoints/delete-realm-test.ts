import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import fsExtra from 'fs-extra';
const { existsSync } = fsExtra;
import { v4 as uuidv4 } from 'uuid';

import {
  asExpressions,
  deriveRealmName,
  fetchRealmEventRoom,
  insert,
  insertPermissions,
  insertRealmEventRoom,
  PUBLISHED_DIRECTORY_NAME,
  query,
} from '@cardstack/runtime-common';

import {
  insertJob,
  insertUser,
  realmSecretSeed,
  waitUntil,
} from '../helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import { setupServerEndpointsTest } from './helpers.ts';

module(`server-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  let context = setupServerEndpointsTest(hooks);

  async function createRealmFor(
    ownerUserId: string,
    endpoint = `delete-me-${uuidv4()}`,
  ) {
    let response = await context.request
      .post('/_create-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          data: {
            type: 'realm',
            attributes: {
              name: 'Delete Me Realm',
              endpoint,
            },
          },
        }),
      );

    if (response.status !== 202) {
      throw new Error(
        `/_create-realm failed: ${JSON.stringify(response.body)}`,
      );
    }

    return response.body.data.id as string;
  }

  async function insertIndexEntry(args: {
    table: 'boxel_index' | 'boxel_index_pending';
    realmURL: string;
    url: string;
  }) {
    let { nameExpressions, valueExpressions } = asExpressions({
      url: args.url,
      file_alias: args.url,
      type: 'instance',
      generation: 1,
      realm_url: args.realmURL,
      ...(args.table === 'boxel_index_pending'
        ? { staging_id: `adhoc:${uuidv4()}` }
        : {}),
    });
    await query(
      context.dbAdapter,
      insert(args.table, nameExpressions, valueExpressions),
    );
  }

  async function insertModuleEntry(realmURL: string, url: string) {
    let { nameExpressions, valueExpressions } = asExpressions({
      url,
      cache_scope: 'public',
      auth_user_id: '',
      resolved_realm_url: realmURL,
    });
    await query(
      context.dbAdapter,
      insert('modules', nameExpressions, valueExpressions),
    );
  }

  async function insertRealmFileMeta(realmURL: string, filePath: string) {
    let { nameExpressions, valueExpressions } = asExpressions({
      realm_url: realmURL,
      file_path: filePath,
      created_at: Math.floor(Date.now() / 1000),
    });
    await query(
      context.dbAdapter,
      insert('realm_file_meta', nameExpressions, valueExpressions),
    );
  }

  test('DELETE /_delete-realm removes a created realm, its published copies, and related domain claims', async function (assert) {
    let owner = `mango-${uuidv4()}`;
    let ownerUserId = `@${owner}:localhost`;
    let realmURL = await createRealmFor(ownerUserId);
    let realmPath = new URL(realmURL).pathname.split('/').filter(Boolean);
    // Publishing to the owner's own space is restricted to the realm-name path
    // (the "Your Boxel Space" target) or a server-issued unlisted slug, so use
    // the realm name here.
    let publishedRealmURL = `http://${owner}.localhost:4445/${deriveRealmName(
      realmURL,
    )}/`;
    let unrelatedRealmURL = `http://papaya.localhost:4445/unrelated-${uuidv4()}/`;

    let user = await insertUser(
      context.dbAdapter,
      ownerUserId,
      'cus_delete_realm',
      'mango@example.com',
    );

    let publishResponse = await context.request
      .post('/_publish-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          sourceRealmURL: realmURL,
          publishedRealmURL,
        }),
      );

    assert.strictEqual(publishResponse.status, 202, 'published realm created');
    let publishedRealmId = publishResponse.body.data.id as string;

    // Phase 3: publish only writes registry + NOTIFY; drive a reconcile
    // pass to mount the published realm so the spy assertions below
    // observe its post-DELETE unmount.
    await context.testRealmServer.testingOnlyReconcile();

    // Publish returns 202 before indexing finishes, and the mount kicks the
    // published realm's index in the background — its realm_generations rows are
    // written when that index completes. Wait for them before asserting they
    // exist below.
    await waitUntil(
      async () => {
        let rows = await context.dbAdapter.execute(
          `SELECT 1 FROM realm_generations WHERE realm_url = '${publishedRealmURL}' LIMIT 1`,
        );
        return rows.length > 0 ? rows : undefined;
      },
      {
        timeout: 30_000,
        interval: 100,
        timeoutMessage:
          'published realm_generations rows did not appear after publish',
      },
    );

    let sourceIndexURL = `${realmURL}cleanup-${uuidv4()}.json`;
    let publishedIndexURL = `${publishedRealmURL}cleanup-${uuidv4()}.json`;
    let unrelatedIndexURL = `${unrelatedRealmURL}cleanup-${uuidv4()}.json`;
    let sourcePendingIndexURL = `${realmURL}pending-${uuidv4()}.json`;
    let publishedPendingIndexURL = `${publishedRealmURL}pending-${uuidv4()}.json`;
    let unrelatedPendingIndexURL = `${unrelatedRealmURL}pending-${uuidv4()}.json`;
    let sourceModuleURL = `${realmURL}person`;
    let publishedModuleURL = `${publishedRealmURL}person`;
    let unrelatedModuleURL = `${unrelatedRealmURL}person`;
    let sourceFileMetaPath = `cleanup-${uuidv4()}.json`;
    let publishedFileMetaPath = `cleanup-${uuidv4()}.json`;
    let unrelatedFileMetaPath = `cleanup-${uuidv4()}.json`;

    await insertIndexEntry({
      table: 'boxel_index',
      realmURL,
      url: sourceIndexURL,
    });
    await insertIndexEntry({
      table: 'boxel_index',
      realmURL: publishedRealmURL,
      url: publishedIndexURL,
    });
    await insertIndexEntry({
      table: 'boxel_index',
      realmURL: unrelatedRealmURL,
      url: unrelatedIndexURL,
    });

    await insertIndexEntry({
      table: 'boxel_index_pending',
      realmURL,
      url: sourcePendingIndexURL,
    });
    await insertIndexEntry({
      table: 'boxel_index_pending',
      realmURL: publishedRealmURL,
      url: publishedPendingIndexURL,
    });
    await insertIndexEntry({
      table: 'boxel_index_pending',
      realmURL: unrelatedRealmURL,
      url: unrelatedPendingIndexURL,
    });

    await insertModuleEntry(realmURL, sourceModuleURL);
    await insertModuleEntry(publishedRealmURL, publishedModuleURL);
    await insertModuleEntry(unrelatedRealmURL, unrelatedModuleURL);
    await insertRealmFileMeta(realmURL, sourceFileMetaPath);
    await insertRealmFileMeta(publishedRealmURL, publishedFileMetaPath);
    await insertRealmFileMeta(unrelatedRealmURL, unrelatedFileMetaPath);
    for (let url of [realmURL, publishedRealmURL, unrelatedRealmURL]) {
      await context.dbAdapter.execute(
        `INSERT INTO module_transpile_cache (realm_url, canonical_path, body) VALUES ($1, $2, 'compiled') ON CONFLICT DO NOTHING`,
        { bind: [url, `${url}person.gts`] },
      );
      await context.dbAdapter.execute(
        `INSERT INTO shadow_definitions
           (realm_url, module_url, name, verdict, reasons, differences, indexer_version, node_built_at, checked_at)
         VALUES ($1, $2, 'Person', 'match', '[]', '[]', 'v1', 1, 1)`,
        { bind: [url, `${url}person`] },
      );
      await context.dbAdapter.execute(
        `INSERT INTO shadow_row_history (definition, first_checked_at) VALUES ($1, 1)`,
        { bind: [`${url}person/Person`] },
      );
      await context.dbAdapter.execute(
        `INSERT INTO shadow_failing_cards (realm_url, url, definition, failed_at) VALUES ($1, $2, $3, 1)`,
        {
          bind: [url, `${url}mango.json`, `${unrelatedRealmURL}person/Person`],
        },
      );
      await context.dbAdapter.execute(
        `INSERT INTO definition_icons (type_key, realm_url, module_url, icon_html, source_hash, rendered_at) VALUES ($1, $2, $3, '<svg></svg>', 'hash', 1)`,
        { bind: [`${url}person/Person`, url, `${url}person.gts`] },
      );
    }
    // A module that is gone has no verdict, and its definition keeps its
    // history. A realm under this one's URL holds its own definitions.
    let nestedRealmURL = `${realmURL}nested/`;
    await context.dbAdapter.execute(
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES ($1, 'source', $2, 'mango')`,
      { bind: [nestedRealmURL, `nested-${uuidv4()}`] },
    );
    await context.dbAdapter.execute(
      `INSERT INTO shadow_row_history (definition, first_checked_at) VALUES ($1, 1), ($2, 1)`,
      { bind: [`${realmURL}gone/Gone`, `${nestedRealmURL}person/Person`] },
    );

    let existingSourceRealmVersionRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_generations WHERE realm_url = '${realmURL}'`,
    );
    let existingPublishedRealmVersionRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_generations WHERE realm_url = '${publishedRealmURL}'`,
    );
    assert.ok(
      existingSourceRealmVersionRows.length > 0,
      'source realm rows exist in realm_generations before deletion',
    );
    assert.ok(
      existingPublishedRealmVersionRows.length > 0,
      'published realm rows exist in realm_generations before deletion',
    );

    let {
      nameExpressions: generationNames,
      valueExpressions: generationValues,
    } = asExpressions({
      realm_url: unrelatedRealmURL,
      current_generation: 77,
    });
    await query(
      context.dbAdapter,
      insert('realm_generations', generationNames, generationValues),
    );

    for (let [cleanupRealmURL, generation] of [
      [realmURL, 91],
      [publishedRealmURL, 92],
      [unrelatedRealmURL, 93],
    ] as const) {
      let { nameExpressions, valueExpressions } = asExpressions(
        {
          realm_url: cleanupRealmURL,
          generation: generation,
          value: {
            scopedCssLinks: [],
            types: {},
            adoptsFromMap: {},
          },
        },
        {
          jsonFields: ['value'],
        },
      );
      await query(
        context.dbAdapter,
        insert('realm_meta', nameExpressions, valueExpressions),
      );
    }

    let runningSourceJob = await insertJob(context.dbAdapter, {
      job_type: 'from-scratch-index',
      concurrency_group: `indexing:${realmURL}`,
    });
    let runningPublishedJob = await insertJob(context.dbAdapter, {
      job_type: 'from-scratch-index',
      concurrency_group: `indexing:${publishedRealmURL}`,
    });
    let unrelatedJob = await insertJob(context.dbAdapter, {
      job_type: 'from-scratch-index',
      concurrency_group: `indexing:${unrelatedRealmURL}`,
    });
    await context.dbAdapter.execute(`INSERT INTO job_reservations
      (job_id, locked_until, worker_id)
      VALUES (${runningSourceJob.id}, NOW() + INTERVAL '5 minutes', 'worker-source')`);
    await context.dbAdapter.execute(`INSERT INTO job_reservations
      (job_id, locked_until, worker_id)
      VALUES (${runningPublishedJob.id}, NOW() + INTERVAL '5 minutes', 'worker-published')`);
    await context.dbAdapter.execute(`INSERT INTO job_reservations
      (job_id, locked_until, worker_id)
      VALUES (${unrelatedJob.id}, NOW() + INTERVAL '5 minutes', 'worker-unrelated')`);
    // A claim written with only its realm URL, as the previous code revision
    // writes it. The database fills in realm_id, and the delete finds the
    // claim by that id.
    let { valueExpressions, nameExpressions } = asExpressions({
      user_id: user.id,
      source_realm_url: realmURL,
      hostname: 'delete-me.boxel.site',
      claimed_at: Math.floor(Date.now() / 1000),
    });
    await query(
      context.dbAdapter,
      insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
    );

    let unlisted = asExpressions({
      source_realm_url: realmURL,
      slug: 'deleteslugexample',
      owner_user_id: ownerUserId,
    });
    await query(
      context.dbAdapter,
      insert(
        'unlisted_realm_paths',
        unlisted.nameExpressions,
        unlisted.valueExpressions,
      ),
    );

    // Phase 3: source realm is mounted lazily. The publish handler
    // above called reconciler.lookupOrMount(sourceRealmURL), so by now
    // the source realm is in realms[].
    let sourceRealm = context.testRealmServer.testingOnlyRealms.find(
      (realm) => realm.url === realmURL,
    )!;
    let unsubscribeCalled = false;
    let originalUnsubscribe = sourceRealm.unsubscribe.bind(sourceRealm);
    sourceRealm.unsubscribe = function () {
      unsubscribeCalled = true;
      originalUnsubscribe();
    };

    let deleteResponse = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          data: {
            type: 'realm',
            id: realmURL,
          },
        }),
      );

    assert.strictEqual(deleteResponse.status, 204, 'realm deleted');
    // Phase 3: unmount is reconciler-driven (NOTIFY → reconcile()).
    // Force a reconcile pass synchronously so the assertion below
    // doesn't race the LISTEN callback.
    await context.testRealmServer.testingOnlyReconcile();
    assert.true(
      unsubscribeCalled,
      'file watcher was unsubscribed during realm destruction',
    );
    assert.false(
      existsSync(
        join(context.dir.name, 'realm_server_1', realmPath[0]!, realmPath[1]!),
      ),
      'source realm directory was removed after realm deletion',
    );
    assert.false(
      existsSync(
        join(
          context.dir.name,
          'realm_server_1',
          '_published',
          publishedRealmId,
        ),
      ),
      'published realm directory was removed after realm deletion',
    );

    let remainingPermissions = await context.dbAdapter.execute(
      `SELECT * FROM realm_user_permissions WHERE realm_url = '${realmURL}'`,
    );
    assert.strictEqual(
      remainingPermissions.length,
      0,
      'source realm permissions are removed',
    );

    let remainingPublishedRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_registry WHERE kind = 'published' AND source_url = '${realmURL}'`,
    );
    assert.strictEqual(
      remainingPublishedRows.length,
      0,
      'published realm records are removed',
    );

    let sourceIndexRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index WHERE realm_url = '${realmURL}'`,
    );
    let publishedIndexRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index WHERE realm_url = '${publishedRealmURL}'`,
    );
    let unrelatedIndexRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index WHERE realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      sourceIndexRows.length,
      0,
      'source realm rows are removed from boxel_index',
    );
    assert.strictEqual(
      publishedIndexRows.length,
      0,
      'published realm rows are removed from boxel_index',
    );
    assert.ok(
      unrelatedIndexRows.length > 0,
      'unrelated realm rows remain in boxel_index',
    );

    let sourcePendingRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index_pending WHERE realm_url = '${realmURL}'`,
    );
    let publishedPendingRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index_pending WHERE realm_url = '${publishedRealmURL}'`,
    );
    let unrelatedPendingRows = await context.dbAdapter.execute(
      `SELECT * FROM boxel_index_pending WHERE realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      sourcePendingRows.length,
      0,
      'source realm rows are removed from boxel_index_pending',
    );
    assert.strictEqual(
      publishedPendingRows.length,
      0,
      'published realm rows are removed from boxel_index_pending',
    );
    assert.ok(
      unrelatedPendingRows.length > 0,
      'unrelated realm rows remain in boxel_index_pending',
    );

    let sourceModuleRows = await context.dbAdapter.execute(
      `SELECT * FROM modules WHERE resolved_realm_url = '${realmURL}'`,
    );
    let publishedModuleRows = await context.dbAdapter.execute(
      `SELECT * FROM modules WHERE resolved_realm_url = '${publishedRealmURL}'`,
    );
    let unrelatedModuleRows = await context.dbAdapter.execute(
      `SELECT * FROM modules WHERE resolved_realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      sourceModuleRows.length,
      0,
      'source realm rows are removed from modules',
    );
    assert.strictEqual(
      publishedModuleRows.length,
      0,
      'published realm rows are removed from modules',
    );
    assert.strictEqual(
      unrelatedModuleRows.length,
      1,
      'unrelated realm rows remain in modules',
    );

    let remainingSourceRealmVersionRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_generations WHERE realm_url = '${realmURL}'`,
    );
    let remainingPublishedRealmVersionRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_generations WHERE realm_url = '${publishedRealmURL}'`,
    );
    let remainingUnrelatedRealmVersionRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_generations WHERE realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      remainingSourceRealmVersionRows.length,
      0,
      'source realm rows are removed from realm_generations',
    );
    assert.strictEqual(
      remainingPublishedRealmVersionRows.length,
      0,
      'published realm rows are removed from realm_generations',
    );
    assert.strictEqual(
      remainingUnrelatedRealmVersionRows.length,
      1,
      'unrelated realm rows remain in realm_generations',
    );

    let sourceRealmMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_meta WHERE realm_url = '${realmURL}'`,
    );
    let publishedRealmMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_meta WHERE realm_url = '${publishedRealmURL}'`,
    );
    let unrelatedRealmMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_meta WHERE realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      sourceRealmMetaRows.length,
      0,
      'source realm rows are removed from realm_meta',
    );
    assert.strictEqual(
      publishedRealmMetaRows.length,
      0,
      'published realm rows are removed from realm_meta',
    );
    assert.strictEqual(
      unrelatedRealmMetaRows.length,
      1,
      'unrelated realm rows remain in realm_meta',
    );

    let sourceRealmFileMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_file_meta WHERE realm_url = '${realmURL}'`,
    );
    let publishedRealmFileMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_file_meta WHERE realm_url = '${publishedRealmURL}'`,
    );
    let unrelatedRealmFileMetaRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_file_meta WHERE realm_url = '${unrelatedRealmURL}'`,
    );
    assert.strictEqual(
      sourceRealmFileMetaRows.length,
      0,
      'source realm rows are removed from realm_file_meta',
    );
    assert.strictEqual(
      publishedRealmFileMetaRows.length,
      0,
      'published realm rows are removed from realm_file_meta',
    );
    assert.strictEqual(
      unrelatedRealmFileMetaRows.length,
      1,
      'unrelated realm rows remain in realm_file_meta',
    );

    let transpiledRealms = (
      await context.dbAdapter.execute(
        `SELECT DISTINCT realm_url FROM module_transpile_cache WHERE realm_url IN ($1, $2, $3)`,
        { bind: [realmURL, publishedRealmURL, unrelatedRealmURL] },
      )
    ).map(({ realm_url }) => realm_url);
    assert.deepEqual(
      transpiledRealms,
      [unrelatedRealmURL],
      'module_transpile_cache keeps only the unrelated realm rows',
    );

    let definitionsWithHistory = (
      await context.dbAdapter.execute(
        `SELECT definition FROM shadow_row_history`,
      )
    ).map(({ definition }) => definition);
    assert.deepEqual(
      definitionsWithHistory.sort(),
      [
        `${nestedRealmURL}person/Person`,
        `${unrelatedRealmURL}person/Person`,
      ].sort(),
      'only the history of the other realms’ definitions is left',
    );
    assert.deepEqual(
      await context.dbAdapter.execute(`SELECT url FROM shadow_failing_cards`),
      [{ url: `${unrelatedRealmURL}mango.json` }],
      'and only its failing card',
    );

    let realmsWithIcons = (
      await context.dbAdapter.execute(
        `SELECT DISTINCT realm_url FROM definition_icons WHERE realm_url IN ($1, $2, $3)`,
        { bind: [realmURL, publishedRealmURL, unrelatedRealmURL] },
      )
    ).map(({ realm_url }) => realm_url);
    assert.deepEqual(
      realmsWithIcons,
      [unrelatedRealmURL],
      'definition_icons keeps only the unrelated realm rows',
    );

    let pendingSourceJobs = await context.dbAdapter.execute(
      `SELECT * FROM jobs WHERE concurrency_group = 'indexing:${realmURL}' AND status = 'unfulfilled'`,
    );
    let pendingPublishedJobs = await context.dbAdapter.execute(
      `SELECT * FROM jobs WHERE concurrency_group = 'indexing:${publishedRealmURL}' AND status = 'unfulfilled'`,
    );
    let pendingUnrelatedJobs = await context.dbAdapter.execute(
      `SELECT * FROM jobs WHERE concurrency_group = 'indexing:${unrelatedRealmURL}' AND status = 'unfulfilled'`,
    );
    assert.strictEqual(
      pendingSourceJobs.length,
      0,
      'pending source realm jobs are removed',
    );
    assert.strictEqual(
      pendingPublishedJobs.length,
      0,
      'pending published realm jobs are removed',
    );
    assert.strictEqual(
      pendingUnrelatedJobs.length,
      1,
      'unrelated pending jobs remain',
    );

    let [sourceJobAfterDelete] = await context.dbAdapter.execute(
      `SELECT status, result, finished_at FROM jobs WHERE id = ${runningSourceJob.id}`,
    );
    let [publishedJobAfterDelete] = await context.dbAdapter.execute(
      `SELECT status, result, finished_at FROM jobs WHERE id = ${runningPublishedJob.id}`,
    );
    assert.strictEqual(
      sourceJobAfterDelete.status,
      'rejected',
      'running source realm job is canceled before cleanup',
    );
    assert.deepEqual(
      sourceJobAfterDelete.result,
      {
        status: 418,
        message: 'User initiated job cancellation',
      },
      'source realm running job gets the cancellation result',
    );
    assert.ok(
      sourceJobAfterDelete.finished_at,
      'source realm running job is marked finished',
    );
    assert.strictEqual(
      publishedJobAfterDelete.status,
      'rejected',
      'running published realm job is canceled before cleanup',
    );
    assert.deepEqual(
      publishedJobAfterDelete.result,
      {
        status: 418,
        message: 'User initiated job cancellation',
      },
      'published realm running job gets the cancellation result',
    );
    assert.ok(
      publishedJobAfterDelete.finished_at,
      'published realm running job is marked finished',
    );

    let sourceReservations = await context.dbAdapter.execute(
      `SELECT * FROM job_reservations WHERE job_id = ${runningSourceJob.id} AND completed_at IS NULL`,
    );
    let publishedReservations = await context.dbAdapter.execute(
      `SELECT * FROM job_reservations WHERE job_id = ${runningPublishedJob.id} AND completed_at IS NULL`,
    );
    let unrelatedReservations = await context.dbAdapter.execute(
      `SELECT * FROM job_reservations WHERE job_id = ${unrelatedJob.id} AND completed_at IS NULL`,
    );
    assert.strictEqual(
      sourceReservations.length,
      0,
      'source realm running job reservations are completed',
    );
    assert.strictEqual(
      publishedReservations.length,
      0,
      'published realm running job reservations are completed',
    );
    assert.strictEqual(
      unrelatedReservations.length,
      1,
      'unrelated job reservations remain',
    );

    let claimedDomains = (await context.dbAdapter.execute(
      `SELECT removed_at, realm_id FROM claimed_domains_for_sites WHERE hostname = 'delete-me.boxel.site'`,
    )) as { removed_at: number | null; realm_id: string | null }[];
    assert.strictEqual(claimedDomains.length, 1, 'the claim row is kept');
    assert.notStrictEqual(
      claimedDomains[0].removed_at,
      null,
      'the realm claim is soft deleted',
    );
    assert.strictEqual(
      claimedDomains[0].realm_id,
      null,
      'the claim no longer names the deleted realm',
    );

    let unlistedPaths = (await context.dbAdapter.execute(
      `SELECT slug FROM unlisted_realm_paths WHERE source_realm_url = '${realmURL}'`,
    )) as { slug: string }[];
    assert.strictEqual(
      unlistedPaths.length,
      0,
      'unlisted-link slug is removed so a recreated realm cannot reuse it',
    );

    assert.notOk(
      context.testRealmServer.testingOnlyRealms.find(
        (realm) => realm.url === realmURL,
      ),
      'source realm is unmounted',
    );
    assert.notOk(
      context.testRealmServer.testingOnlyRealms.find(
        (realm) => realm.url === publishedRealmURL,
      ),
      'published realm is unmounted',
    );
  });

  test('DELETE /_delete-realm still deletes a realm when a published copy is no longer mounted', async function (assert) {
    let owner = `mango-${uuidv4()}`;
    let ownerUserId = `@${owner}:localhost`;
    let realmURL = await createRealmFor(ownerUserId);
    let publishedRealmURL = `http://${owner}.localhost:4445/${deriveRealmName(
      realmURL,
    )}/`;

    await insertUser(
      context.dbAdapter,
      ownerUserId,
      'cus_delete_realm_unmounted',
      'mango@example.com',
    );

    let publishResponse = await context.request
      .post('/_publish-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          sourceRealmURL: realmURL,
          publishedRealmURL,
        }),
      );

    assert.strictEqual(publishResponse.status, 202, 'published realm created');
    let publishedRealmId = publishResponse.body.data.id as string;
    // Phase 3: drive reconcile so the published realm shows up in realms[].
    await context.testRealmServer.testingOnlyReconcile();

    // _publish-realm returns 202 before the published realm's from-scratch
    // index finishes; the background mount keeps writing its boxel_index /
    // realm_generations rows. The DELETE below removes those same rows via
    // removeRealmDatabaseArtifacts, so issuing it while that index is still in
    // flight races the indexer's writes against the delete's and intermittently
    // fails the transaction with a 500. Wait for the index to commit —
    // realm_generations.current_generation >= 1 lands atomically with the rest of the
    // from-scratch pass — and for no indexing job to remain queued, before
    // tearing the realm down.
    await waitUntil(
      async () => {
        let versionRows = await context.dbAdapter.execute(
          `SELECT current_generation FROM realm_generations WHERE realm_url = '${publishedRealmURL}' AND current_generation >= 1 LIMIT 1`,
        );
        if (versionRows.length === 0) {
          return undefined;
        }
        let pendingJobs = await context.dbAdapter.execute(
          `SELECT id FROM jobs WHERE concurrency_group = 'indexing:${publishedRealmURL}' AND status = 'unfulfilled'`,
        );
        return pendingJobs.length === 0 ? versionRows : undefined;
      },
      {
        timeout: 30_000,
        interval: 100,
        timeoutMessage:
          'published realm from-scratch index did not settle before delete',
      },
    );

    let publishedRealmPath = join(
      context.dir.name,
      'realm_server_1',
      PUBLISHED_DIRECTORY_NAME,
      publishedRealmId,
    );
    assert.true(
      existsSync(publishedRealmPath),
      'published realm directory exists',
    );

    let mountedPublishedRealm = context.testRealmServer.testingOnlyRealms.find(
      (realm) => realm.url === publishedRealmURL,
    );
    if (!mountedPublishedRealm) {
      throw new Error('expected published realm to be mounted');
    }
    context.virtualNetwork.unmount(mountedPublishedRealm.handle);

    let mountedRealms = (
      context.testRealmServer as unknown as { realms: { url: string }[] }
    ).realms;
    let publishedRealmIndex = mountedRealms.findIndex(
      (realm: { url: string }) => realm.url === publishedRealmURL,
    );
    assert.notStrictEqual(
      publishedRealmIndex,
      -1,
      'published realm is present in server realm list',
    );
    mountedRealms.splice(publishedRealmIndex, 1);

    let deleteResponse = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          data: {
            type: 'realm',
            id: realmURL,
          },
        }),
      );

    assert.strictEqual(
      deleteResponse.status,
      204,
      `realm deleted${
        deleteResponse.status === 204
          ? ''
          : ` (got ${deleteResponse.status}: ${JSON.stringify(
              deleteResponse.body,
            )})`
      }`,
    );
    // Phase 3: unmount is reconciler-driven.
    await context.testRealmServer.testingOnlyReconcile();
    assert.false(
      existsSync(publishedRealmPath),
      'published realm directory is removed even when unmounted',
    );

    let remainingPublishedRows = await context.dbAdapter.execute(
      `SELECT * FROM realm_registry WHERE kind = 'published' AND source_url = '${realmURL}'`,
    );
    assert.strictEqual(
      remainingPublishedRows.length,
      0,
      'published realm records are removed',
    );
    assert.notOk(
      context.testRealmServer.testingOnlyRealms.find(
        (realm) => realm.url === realmURL,
      ),
      'source realm is unmounted',
    );
  });

  test('DELETE /_delete-realm lets an administrator delete a realm another user created', async function (assert) {
    let creatorUserId = `@papaya-${uuidv4()}:localhost`;
    let administratorUserId = `@mango-${uuidv4()}:localhost`;
    let realmURL = await createRealmFor(creatorUserId);
    await insertPermissions(context.dbAdapter, new URL(realmURL), {
      [administratorUserId]: ['read', 'write'],
    });

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: administratorUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 204, 'realm deleted');
    let registryRows = (await context.dbAdapter.execute(
      `SELECT url FROM realm_registry WHERE url = $1`,
      { bind: [realmURL] },
    )) as { url: string }[];
    assert.strictEqual(registryRows.length, 0, 'the realm is gone');
  });

  test('DELETE /_delete-realm refuses a user who may only read the realm', async function (assert) {
    let creatorUserId = `@papaya-${uuidv4()}:localhost`;
    let readerUserId = `@mango-${uuidv4()}:localhost`;
    let realmURL = await createRealmFor(creatorUserId);
    await insertPermissions(context.dbAdapter, new URL(realmURL), {
      [readerUserId]: ['read'],
    });

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: readerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 403, 'deletion is forbidden');
    let registryRows = (await context.dbAdapter.execute(
      `SELECT url FROM realm_registry WHERE url = $1`,
      { bind: [realmURL] },
    )) as { url: string }[];
    assert.strictEqual(registryRows.length, 1, 'the realm remains');
  });

  test('DELETE /_delete-realm refuses the owner once their write is removed', async function (assert) {
    let creatorUserId = `@papaya-${uuidv4()}:localhost`;
    let realmURL = await createRealmFor(creatorUserId);
    await insertPermissions(context.dbAdapter, new URL(realmURL), {
      [creatorUserId]: ['read', 'realm-owner'],
    });

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: creatorUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 403, 'deletion is forbidden');
  });

  test('DELETE /_delete-realm refuses a writer that is a platform service account', async function (assert) {
    let creatorUserId = `@papaya-${uuidv4()}:localhost`;
    let serviceAccountUserId = '@sync_writer:localhost';
    let realmURL = await createRealmFor(creatorUserId);
    await insertPermissions(context.dbAdapter, new URL(realmURL), {
      [serviceAccountUserId]: ['read', 'write'],
    });

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: serviceAccountUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 403, 'deletion is forbidden');
  });

  test('DELETE /_delete-realm lets a platform service account delete a realm it created under its own name', async function (assert) {
    let serviceAccountUserId = '@sync_writer:localhost';
    let realmURL = await createRealmFor(serviceAccountUserId);

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: serviceAccountUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 204, 'realm deleted');
  });

  test('DELETE /_delete-realm refuses a bootstrap realm, whatever writes its permissions grant', async function (assert) {
    let writerUserId = `@mango-${uuidv4()}:localhost`;
    let realmURL = `http://127.0.0.1:4444/bootstrap-${uuidv4()}/`;
    await context.dbAdapter.execute(
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES ($1, 'bootstrap', $2, '__bootstrap__', true)`,
      { bind: [realmURL, `bootstrap-${uuidv4()}`] },
    );
    await insertPermissions(context.dbAdapter, new URL(realmURL), {
      [writerUserId]: ['read', 'write'],
    });

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: writerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));

    assert.strictEqual(response.status, 422, 'deletion is refused');
    let registryRows = (await context.dbAdapter.execute(
      `SELECT url FROM realm_registry WHERE url = $1`,
      { bind: [realmURL] },
    )) as { url: string }[];
    assert.strictEqual(registryRows.length, 1, 'the realm remains');
  });

  test('DELETE /_delete-realm rejects an invalid realm URL', async function (assert) {
    let ownerUserId = `@mango-${uuidv4()}:localhost`;

    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(
        JSON.stringify({
          data: {
            type: 'realm',
            id: 'not-a-valid-url',
          },
        }),
      );

    assert.strictEqual(response.status, 400, 'invalid realm URL is rejected');
    assert.ok(
      response.body.errors?.[0]?.includes('Invalid realm URL supplied'),
      'returns an invalid URL error',
    );
  });

  // A realm's event room is checked against its grants when the realm mounts,
  // and retired when the realm is deleted. A stored room the realm server
  // isn't in shows both: the mount's check forgets it, and the delete moves it
  // out of the realm's hands before answering.
  test('mounting a realm checks its stored event room, and deleting it retires the room', async function (assert) {
    let owner = `kiwi-${uuidv4()}`;
    let ownerUserId = `@${owner}:localhost`;
    let first = await createRealmFor(ownerUserId);
    let endpoint = `event-room-${uuidv4()}`;
    let realmURL = new URL(`/${owner}/${endpoint}/`, first).href;
    await insertRealmEventRoom(
      context.dbAdapter,
      realmURL,
      '!not-a-room:localhost',
    );

    assert.strictEqual(await createRealmFor(ownerUserId, endpoint), realmURL);
    await waitUntil(
      async () =>
        (await fetchRealmEventRoom(context.dbAdapter, realmURL)).roomId ===
        null,
      {
        timeout: 10_000,
        timeoutMessage: 'mounting the realm never checked its event room',
      },
    );

    await insertRealmEventRoom(
      context.dbAdapter,
      realmURL,
      '!another-room:localhost',
    );
    let response = await context.request
      .delete('/_delete-realm')
      .set('Accept', 'application/vnd.api+json')
      .set('Content-Type', 'application/json')
      .set(
        'Authorization',
        `Bearer ${createRealmServerJWT(
          { user: ownerUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`,
      )
      .send(JSON.stringify({ data: { type: 'realm', id: realmURL } }));
    assert.strictEqual(response.status, 204, 'realm deleted');
    assert.strictEqual(
      (await fetchRealmEventRoom(context.dbAdapter, realmURL)).roomId,
      null,
      'the deleted realm no longer has an event room',
    );
  });
});
