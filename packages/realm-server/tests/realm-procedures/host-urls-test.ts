import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  insertPermissions,
  param,
  query,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import { HostURLDomains } from '../../lib/realm-host-urls-domains.ts';
import type { Target } from '../../realm-procedures/clearance.ts';
import {
  execute,
  type RealmServerDeps,
} from '../../realm-procedures/server.ts';
import {
  checkHostURLHomePage,
  listHostURLs,
  takeOverLegacyAddress,
  mountHostURL,
  unmountHostURL,
  updateHostURL,
} from '../../realm-procedures/procedures/host-urls.ts';
import { setupDB } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';

// ============================================================================
// A realm's host URLs as procedures, through `execute`: Clear, then the work.
// No server is mounted and no request is sent. The realm is a registry row
// this server never mounts, so the work that reads the realm itself (the home
// page check, the mount's home page check) answers that the realm is not
// found, and the `host_urls` event finds no realm to send it from.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const ISSUED_AT = 1_700_000_000;

function person(name: string) {
  return `@${name}-${uuidv4()}:localhost`;
}

function session(user: string): Requester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
    },
  });

  function deps(connectEnabled = false) {
    return {
      ...clearedDepsFor(db, SERVER),
      hostURLDomains: new HostURLDomains({ boxelSite: 'sites.example' }),
      hostURLResolver: undefined,
      connectEnabled,
      queue: {} as RealmServerDeps['queue'],
      reconciler: {
        lookupOrMount: async () => undefined,
      } as unknown as RealmServerDeps['reconciler'],
    } as unknown as RealmServerDeps;
  }

  // A source realm under this server with the rows given, as the target that
  // names it.
  async function realm(
    permissions: RealmPermissions,
  ): Promise<Extract<Target, { kind: 'realm' }>> {
    let url = `${SERVER}test/${uuidv4()}/`;
    let diskId = `test/${uuidv4()}`;
    let [{ id }] = (await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(url),
      `, 'source', `,
      param(diskId),
      `, 'test-owner') RETURNING id`,
    ])) as { id: string }[];
    await insertPermissions(db, new URL(url), permissions);
    return {
      kind: 'realm',
      realm: url,
      registry: { id, diskId, kind: 'source' },
    };
  }

  async function hostURL(
    realmId: string,
    host: string,
    isCanonical: boolean,
  ): Promise<string> {
    let [{ id }] = (await query(db, [
      `INSERT INTO realm_host_urls (realm_id, kind, host, path_prefix, is_canonical, created_by) VALUES (`,
      param(realmId),
      `, 'site-name', `,
      param(host),
      `, '/', `,
      param(isCanonical),
      `, '@test-owner:localhost') RETURNING id`,
    ])) as { id: string }[];
    return id;
  }

  async function run<I, O>(
    procedure: Parameters<typeof execute<I, O>>[1],
    requester: Requester,
    target: Target,
    input: I,
    connectEnabled?: boolean,
  ) {
    let executed = await execute(
      deps(connectEnabled),
      procedure,
      { requester, target, input: async () => input, transport: 'http' },
      noLimits,
    );
    return isRefusal(executed) ? executed : executed.result;
  }

  test('each is cleared for the realm’s administrators at its own level', async function (assert) {
    for (let [procedure, level] of [
      [listHostURLs, 'read'],
      [checkHostURLHomePage, 'read'],
      [mountHostURL, 'write'],
      [updateHostURL, 'write'],
      [unmountHostURL, 'write'],
      [takeOverLegacyAddress, 'write'],
    ] as const) {
      let { descriptor } = procedure;
      assert.strictEqual(descriptor.level, level, descriptor.name);
      assert.strictEqual(descriptor.target, 'realm', descriptor.name);
      assert.true(descriptor.posture.asAdministrator, descriptor.name);
    }
  });

  test('listHostURLs: an administrator gets the realm’s host URLs; anyone else is refused in the route’s words', async function (assert) {
    let owner = person('owner');
    let writer = person('writer');
    let target = await realm({
      [owner]: ['read', 'write', 'realm-owner'],
      users: ['read', 'write'],
    });
    let id = await hostURL(target.registry.id, 'mine.sites.example', true);

    let listed = await run(listHostURLs, session(owner), target, {});
    assert.deepEqual(listed, {
      hostURLs: [
        {
          id,
          realmURL: target.realm,
          url: 'http://mine.sites.example/',
          kind: 'site-name',
          isCanonical: true,
          connect: false,
        },
      ],
      legacySites: [],
    });

    let refused = await run(listHostURLs, session(writer), target, {});
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'forbidden' });
      assert.strictEqual(
        refused.message,
        `${writer} does not have enough permission to manage the host URLs of this realm`,
      );
    }
  });

  test('checkHostURLHomePage: a realm this server can’t mount is not found', async function (assert) {
    let owner = person('owner');
    let target = await realm({ [owner]: ['read', 'write'] });
    let refused = await run(checkHostURLHomePage, session(owner), target, {});
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'not-found' });
      assert.strictEqual(refused.message, `Realm not found: ${target.realm}`);
    }
  });

  test('mountHostURL: a host URL the server’s domains refuse is unprocessable, and nothing is stored', async function (assert) {
    let owner = person('owner');
    let target = await realm({ [owner]: ['read', 'write'] });
    let refused = await run(mountHostURL, session(owner), target, {
      url: new URL('ftp://mine.sites.example/'),
    });
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'unprocessable' });
      assert.strictEqual(
        refused.message,
        'A host URL must be an http or https URL',
      );
    }
    let rows = await query(db, [
      `SELECT id FROM realm_host_urls WHERE realm_id =`,
      param(target.registry.id),
    ]);
    assert.strictEqual(rows.length, 0);
  });

  test('updateHostURL: moves the canonical mark, and refuses Connect where the server has it off', async function (assert) {
    let owner = person('owner');
    let target = await realm({ [owner]: ['read', 'write'] });
    let first = await hostURL(target.registry.id, 'one.sites.example', true);
    let second = await hostURL(target.registry.id, 'two.sites.example', false);

    // A uuid names its host URL in any case.
    let updated = await run(updateHostURL, session(owner), target, {
      id: second.toUpperCase(),
      markCanonical: true,
    });
    assert.deepEqual(updated, {
      id: second,
      realmURL: target.realm,
      url: 'http://two.sites.example/',
      kind: 'site-name',
      isCanonical: true,
      connect: false,
    });
    let canonical = await query(db, [
      `SELECT id FROM realm_host_urls WHERE is_canonical AND realm_id =`,
      param(target.registry.id),
    ]);
    assert.deepEqual(
      canonical.map((row) => row.id),
      [second],
      `${first} is no longer canonical`,
    );

    let refused = await run(updateHostURL, session(owner), target, {
      id: second,
      markCanonical: false,
      connect: true,
    });
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'unprocessable' });
      assert.strictEqual(
        refused.message,
        'Boxel Connect is not available on this server',
      );
    }
  });

  test('unmountHostURL: removes a host URL, but not the canonical one while others remain', async function (assert) {
    let owner = person('owner');
    let target = await realm({ [owner]: ['read', 'write'] });
    let canonical = await hostURL(
      target.registry.id,
      'one.sites.example',
      true,
    );
    let other = await hostURL(target.registry.id, 'two.sites.example', false);

    let refused = await run(unmountHostURL, session(owner), target, {
      id: canonical,
    });
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'unprocessable' });
    }

    assert.strictEqual(
      await run(unmountHostURL, session(owner), target, {
        id: other.toUpperCase(),
      }),
      undefined,
    );
    let left = await query(db, [
      `SELECT id FROM realm_host_urls WHERE realm_id =`,
      param(target.registry.id),
    ]);
    assert.deepEqual(
      left.map((row) => row.id),
      [canonical],
    );

    let gone = await run(unmountHostURL, session(owner), target, { id: other });
    assert.true(isRefusal(gone));
    if (isRefusal(gone)) {
      assert.deepEqual(gone.reason, { code: 'not-found' });
      assert.strictEqual(gone.message, 'Host URL not found');
    }
  });
});
