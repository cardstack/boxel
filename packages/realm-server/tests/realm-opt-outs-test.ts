import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'node:path';
import type { PgAdapter } from '@cardstack/postgres';
import { realmsThatOptOut } from '@cardstack/runtime-common';
import { searchedTogether } from '../lib/searched-together.ts';
import { setupDB } from './helpers/index.ts';

const NEWS = 'http://127.0.0.1:4299/maya/newsletter/';
const NOTIFICATIONS = 'http://127.0.0.1:4299/maya/notifications/';
const OTHER = 'http://127.0.0.1:4299/jonas/notifications/';

module(basename(import.meta.filename), function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
      await config(NEWS, {});
      await config(NOTIFICATIONS, {
        hiddenFromWorkspaceLists: true,
        excludedFromFederatedSearch: true,
      });
      // By that name, but a workspace like any other.
      await config(OTHER, { excludedFromFederatedSearch: false });
    },
  });

  async function config(realm: string, attributes: object) {
    let url = `${realm}realm.json`;
    await db.execute(
      `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, pristine_doc)
       VALUES ($1, $1, $2, 'instance', 1, $3)
       ON CONFLICT (url, realm_url, type) DO UPDATE SET pristine_doc = EXCLUDED.pristine_doc`,
      { bind: [url, realm, JSON.stringify({ type: 'card', attributes })] },
    );
  }

  test('a realm opts out in its own config, as it is indexed', async function (assert) {
    let hidden = async () => [
      ...(await realmsThatOptOut(
        db,
        [NEWS, NOTIFICATIONS, OTHER],
        'hiddenFromWorkspaceLists',
      )),
    ];
    assert.deepEqual(await hidden(), [NOTIFICATIONS]);
    await config(NOTIFICATIONS, {});
    assert.deepEqual(await hidden(), []);
    assert.deepEqual(
      [...(await realmsThatOptOut(db, [], 'hiddenFromWorkspaceLists'))],
      [],
    );
  });

  test('a search across realms passes over one that opted out, and a search of it alone doesn’t', async function (assert) {
    assert.deepEqual(await searchedTogether(db, [NEWS, NOTIFICATIONS, OTHER]), [
      NEWS,
      OTHER,
    ]);
    assert.deepEqual(await searchedTogether(db, [NOTIFICATIONS]), [
      NOTIFICATIONS,
    ]);
    await config(OTHER, { excludedFromFederatedSearch: true });
    assert.deepEqual(
      await searchedTogether(db, [NOTIFICATIONS, OTHER]),
      [NOTIFICATIONS, OTHER],
      'nor does a search of nothing else',
    );
  });
});
