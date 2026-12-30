import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { getOrCreateUser, param, query } from '@cardstack/runtime-common';
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import {
  execute,
  type RealmServerDeps,
} from '../../realm-procedures/server.ts';
import {
  checkBoxelDomainAvailability,
  claimBoxelDomain,
  readClaimedBoxelDomain,
  releaseClaimedBoxelDomain,
} from '../../realm-procedures/procedures/boxel-domains.ts';
import { setupDB } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';

// ============================================================================
// A user's site names as procedures, through `execute`: Clear, then the work.
// No server is mounted and no request is sent.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const SITE_DOMAIN = 'sites.example';
const ISSUED_AT = 1_700_000_000;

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

  function deps() {
    return {
      ...clearedDepsFor(db, SERVER),
      domainsForPublishedRealms: { boxelSite: SITE_DOMAIN },
    } as unknown as RealmServerDeps;
  }

  async function run<I, O>(
    procedure: Parameters<typeof execute<I, O>>[1],
    requester: Requester,
    input: I,
  ) {
    let executed = await execute(
      deps(),
      procedure,
      {
        requester,
        target: { kind: 'caller' },
        input: async () => input,
        transport: 'http',
      },
      noLimits,
    );
    return isRefusal(executed) ? executed : executed.result;
  }

  async function registeredRealm(): Promise<string> {
    let url = `${SERVER}test/${uuidv4()}/`;
    await query(db, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(url),
      `, 'source', `,
      param(`test/${uuidv4()}`),
      `, 'test-owner')`,
    ]);
    return url;
  }

  function claimBody(hostname: string, realmURL: string) {
    return JSON.stringify({
      data: {
        type: 'claimed-domain',
        attributes: { source_realm_url: realmURL, hostname },
      },
    });
  }

  test('each is cleared for any signed-in user, about nothing but the caller, and a change refuses the connector', async function (assert) {
    for (let [procedure, level] of [
      [checkBoxelDomainAvailability, 'read'],
      [readClaimedBoxelDomain, 'read'],
      [claimBoxelDomain, 'write'],
      [releaseClaimedBoxelDomain, 'write'],
    ] as const) {
      let { descriptor } = procedure;
      assert.strictEqual(descriptor.level, level, descriptor.name);
      assert.strictEqual(descriptor.target, 'caller', descriptor.name);
      assert.deepEqual(
        descriptor.posture,
        level === 'write'
          ? { callers: 'user', refusesConnector: true }
          : { callers: 'user' },
        descriptor.name,
      );
    }
  });

  test('a claimed site name is no longer available, is read back for its realm, and is free again once released', async function (assert) {
    let user = `@claimer-${uuidv4()}:localhost`;
    await getOrCreateUser(db, user);
    let realmURL = await registeredRealm();
    let hostname = `mine.${SITE_DOMAIN}`;
    let subdomain = hostname.slice(0, -`.${SITE_DOMAIN}`.length);

    assert.deepEqual(
      await run(checkBoxelDomainAvailability, session(user), { subdomain }),
      { available: true, hostname, error: undefined, reason: undefined },
    );

    let claimed = await run(claimBoxelDomain, session(user), {
      body: claimBody(hostname, realmURL),
    });
    if (isRefusal(claimed)) {
      throw new Error(`refused: ${claimed.message}`);
    }
    assert.deepEqual(
      { ...claimed, id: typeof claimed.id },
      { id: 'string', hostname, subdomain, sourceRealmURL: realmURL },
    );

    assert.deepEqual(
      await run(checkBoxelDomainAvailability, session(user), { subdomain }),
      {
        available: false,
        hostname,
        error: undefined,
        reason: `Your workspace ${realmURL} holds ${hostname}. Unmount it or unclaim the site name there before you claim it for another workspace.`,
      },
      'taken once claimed, naming the workspace that holds it',
    );

    assert.deepEqual(
      await run(readClaimedBoxelDomain, session(user), {
        sourceRealmURL: realmURL,
      }),
      claimed,
    );

    let again = await run(claimBoxelDomain, session(user), {
      body: claimBody(hostname, realmURL),
    });
    assert.true(isRefusal(again));
    if (isRefusal(again)) {
      assert.deepEqual(again.reason, { code: 'unprocessable' });
      assert.strictEqual(
        again.message,
        `This workspace already holds ${hostname}`,
      );
    }

    assert.strictEqual(
      await run(releaseClaimedBoxelDomain, session(user), {
        claimedDomainId: claimed.id,
      }),
      undefined,
    );
    assert.deepEqual(
      await run(checkBoxelDomainAvailability, session(user), { subdomain }),
      { available: true, hostname, error: undefined, reason: undefined },
    );
  });

  test('a caller with no account is not found before its input is read', async function (assert) {
    let stranger = session(`@stranger-${uuidv4()}:localhost`);
    for (let outcome of [
      await run(claimBoxelDomain, stranger, { body: 'not json' }),
      await run(readClaimedBoxelDomain, stranger, {
        sourceRealmURL: undefined,
      }),
      await run(releaseClaimedBoxelDomain, stranger, {
        claimedDomainId: undefined,
      }),
    ]) {
      assert.true(isRefusal(outcome));
      if (isRefusal(outcome)) {
        assert.deepEqual(outcome.reason, { code: 'not-found' });
        assert.strictEqual(outcome.message, 'user is not found');
      }
    }
  });

  test('another user’s claim is not released', async function (assert) {
    let owner = `@owner-${uuidv4()}:localhost`;
    let other = `@other-${uuidv4()}:localhost`;
    await getOrCreateUser(db, owner);
    await getOrCreateUser(db, other);
    let claimed = await run(claimBoxelDomain, session(owner), {
      body: claimBody(`theirs.${SITE_DOMAIN}`, await registeredRealm()),
    });
    if (isRefusal(claimed)) {
      throw new Error(`refused: ${claimed.message}`);
    }
    let refused = await run(releaseClaimedBoxelDomain, session(other), {
      claimedDomainId: claimed.id,
    });
    assert.true(isRefusal(refused));
    if (isRefusal(refused)) {
      assert.deepEqual(refused.reason, { code: 'unprocessable' });
      assert.strictEqual(
        refused.message,
        'You do not have permission to delete this hostname claim',
      );
    }
  });
});
