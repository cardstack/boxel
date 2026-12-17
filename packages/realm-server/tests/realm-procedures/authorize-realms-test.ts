import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  getOrCreateUser,
  insertPermissions,
  param,
  query,
  type AnonymousCaller,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import type { AnonymousRequest } from '@cardstack/runtime-common/card-operations/anonymous-request';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import type { PgAdapter } from '@cardstack/postgres';
import {
  admitAnonymousCallers,
  clearRealms,
  isAnonymousPending,
  type RealmsClearance,
  type UnreadableRealms,
} from '../../realm-procedures/authorize-realms.ts';
import { setupDB } from '../helpers/index.ts';
import {
  boxelApiResource,
  buildRegistry,
} from '../../lib/oauth-provider/registry.ts';

// ============================================================================
// The realm server's clearance for a request naming several realms, judged
// from the permission rows alone: no realm is mounted, and no request is
// sent. Each requester state is tried against the same realms:
//
// - Private: only its owner reads it.
// - Public: anyone reads it, through its `*` row.
// - Members: any user with a Boxel account reads it, through its `users` row.
// - Own: Lee reads it through a row of their own.
// - Archived: Lee has a row of their own on it, and anyone would read it, but
//   it is archived.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const PRIVATE = `${SERVER}private/`;
const PUBLIC = `${SERVER}public/`;
const MEMBERS = `${SERVER}members/`;
const OWN = `${SERVER}own/`;
const ARCHIVED = `${SERVER}archived/`;
const ALL = [PRIVATE, PUBLIC, MEMBERS, OWN, ARCHIVED];

const OWNER = '@owner:localhost';
const LEE = '@lee:localhost';
const ISSUED_AT = 1_700_000_000;
const BOXEL_API = boxelApiResource(buildRegistry(SERVER), SERVER);

function user(fields: Partial<UserRequester> = {}): UserRequester {
  return {
    kind: 'user',
    bearer: LEE,
    via: 'session',
    issuedAt: ISSUED_AT,
    limits: {},
    ...fields,
  };
}

function anonymousCaller(): AnonymousCaller {
  return {
    operation: 'read',
    clientIP: '203.0.113.7',
    rateLimitKey: '203.0.113.7',
    infra: false,
    counted: 'once-served',
    request: {} as AnonymousRequest,
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
      let owner: RealmPermissions = {
        [OWNER]: ['read', 'write', 'realm-owner'],
      };
      await insertPermissions(db, new URL(PRIVATE), { ...owner });
      await insertPermissions(db, new URL(PUBLIC), {
        ...owner,
        '*': ['read'],
      });
      await insertPermissions(db, new URL(MEMBERS), {
        ...owner,
        users: ['read'],
      });
      await insertPermissions(db, new URL(OWN), { ...owner, [LEE]: ['read'] });
      await insertPermissions(db, new URL(ARCHIVED), {
        ...owner,
        '*': ['read'],
        [LEE]: ['read'],
      });
      await query(db, [
        'INSERT INTO realm_metadata (url, archived_at) VALUES (',
        param(ARCHIVED),
        ', NOW()) ON CONFLICT (url) DO UPDATE SET archived_at = EXCLUDED.archived_at',
      ]);
    },
  });

  // Asks each of the given realms whether its policy admits a caller who
  // isn't signed in, answering with the caller each admitted.
  type AdmitAnonymous = (
    realms: string[],
  ) => Promise<Map<string, AnonymousCaller>>;

  interface Options {
    unreadableRealms?: UnreadableRealms;
    // Given, a caller who presented no credential is left pending by
    // `clearRealms` and finished with what these realms' policies admit, as
    // Clear and the federated search do between them.
    admitAnonymous?: AdmitAnonymous;
  }

  async function authorize(
    requester: Requester,
    realms: string[],
    { unreadableRealms, admitAnonymous }: Options,
  ) {
    let outcome = await clearRealms(
      requester,
      realms,
      { dbAdapter: db, matrixServerName: 'localhost' },
      {
        ...(unreadableRealms ? { unreadableRealms } : {}),
        deferAnonymousAdmission:
          unreadableRealms === 'carry' && admitAnonymous !== undefined,
      },
    );
    if (isRefusal(outcome) || !isAnonymousPending(outcome)) {
      return outcome;
    }
    return admitAnonymousCallers(
      outcome,
      await admitAnonymous!(outcome.askable),
    );
  }

  async function cleared(
    requester: Requester,
    realms: string[],
    options: Options = {},
  ): Promise<RealmsClearance> {
    let outcome = await authorize(requester, realms, options);
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.kind}: ${outcome.message}`);
    }
    return outcome;
  }

  async function refused(
    requester: Requester,
    realms: string[],
    options: Options = {},
  ) {
    let outcome = await authorize(requester, realms, options);
    if (!isRefusal(outcome)) {
      throw new Error(
        `not refused: readable ${outcome.readable.join(', ')}; scoped ${outcome.scoped.join(', ')}`,
      );
    }
    // The reason is what the HTTP mapper (`answerRefusal`) answers from:
    // 403 for a known user whose permission fell short, 401 for every other
    // refusal, as the federated routes always answered.
    let expectedCode =
      outcome.kind === 'insufficient' ? 'forbidden' : 'authentication-required';
    if (outcome.reason.code !== expectedCode) {
      throw new Error(
        `refusal ${outcome.kind} carries reason ${outcome.reason.code}, not ${expectedCode}`,
      );
    }
    return outcome;
  }

  module('a signed-in user', function () {
    test('reads a realm through their own row and one through its `*` row, and nothing from an archived realm', async function (assert) {
      let clearance = await cleared(user(), [OWN, PUBLIC, ARCHIVED], {
        unreadableRealms: 'carry',
      });
      assert.deepEqual(clearance.readable, [OWN, PUBLIC]);
      assert.deepEqual(clearance.scoped, []);
      assert.deepEqual(clearance.failed, [ARCHIVED], 'archived: sealed');
      assert.deepEqual(clearance.principal, { kind: 'user', user: LEE });
      assert.strictEqual(clearance.anonymousCallers, undefined);
      assert.strictEqual(clearance.requester.kind, 'user');
    });

    test('reads a realm through its `users` row with a Boxel account, and not without one', async function (assert) {
      let without = await cleared(user(), [MEMBERS], {
        unreadableRealms: 'carry',
      });
      assert.deepEqual(without.readable, []);
      assert.deepEqual(without.scoped, [MEMBERS], 'only through its policy');

      await getOrCreateUser(db, LEE);
      let withAccount = await cleared(user(), [MEMBERS]);
      assert.deepEqual(withAccount.readable, [MEMBERS]);
      assert.deepEqual(withAccount.scoped, []);
    });

    test('on an endpoint that carries unreadable realms, a private realm is scoped, not refused', async function (assert) {
      let clearance = await cleared(user(), ALL, { unreadableRealms: 'carry' });
      assert.deepEqual(clearance.readable, [PUBLIC, OWN]);
      assert.deepEqual(clearance.scoped, [PRIVATE, MEMBERS]);
      assert.deepEqual(clearance.failed, [ARCHIVED]);
    });

    test('on an endpoint that refuses unreadable realms, a private realm refuses the request as insufficient, naming the user', async function (assert) {
      let requester = user();
      let refusal = await refused(requester, [OWN, PRIVATE, MEMBERS]);
      assert.strictEqual(refusal.kind, 'insufficient');
      assert.strictEqual(
        refusal.message,
        `Insufficient permissions to read realms: ${PRIVATE}, ${MEMBERS}`,
      );
      assert.strictEqual(refusal.effectiveUser, LEE);
      assert.strictEqual(refusal.requester, requester, 'names who was refused');
    });

    test('an archived realm refuses the request on such an endpoint, whatever row the user holds on it', async function (assert) {
      let refusal = await refused(user(), [ARCHIVED]);
      assert.strictEqual(refusal.kind, 'insufficient');
      assert.strictEqual(
        refusal.message,
        `Insufficient permissions to read realms: ${ARCHIVED}`,
      );
    });

    test('an OAuth caller is judged as its user, with its ceiling left to the realms', async function (assert) {
      let clearance = await cleared(
        user({
          via: 'oauth',
          oauth: {
            clientId: 'boxel-cli',
            scopes: ['boxel:read'],
            resourceScopes: BOXEL_API.scopes,
          },
          limits: { ceiling: 'read' },
        }),
        [OWN, PRIVATE],
        { unreadableRealms: 'carry' },
      );
      assert.deepEqual(clearance.readable, [OWN]);
      assert.deepEqual(clearance.scoped, [PRIVATE]);
      assert.deepEqual(clearance.principal, { kind: 'user', user: LEE });
    });

    test('a tab token is judged as its user too, across every kind of realm', async function (assert) {
      await getOrCreateUser(db, LEE);
      let clearance = await cleared(
        user({
          via: 'tab',
          oauth: {
            clientId: 'boxel-cli',
            scopes: ['boxel:write'],
            resourceScopes: BOXEL_API.scopes,
          },
          limits: { ceiling: 'read', tabPurpose: 'capture' },
        }),
        ALL,
        { unreadableRealms: 'carry' },
      );
      assert.deepEqual(clearance.readable, [PUBLIC, MEMBERS, OWN]);
      assert.deepEqual(clearance.scoped, [PRIVATE]);
      assert.deepEqual(clearance.failed, [ARCHIVED]);
      assert.deepEqual(clearance.principal, { kind: 'user', user: LEE });

      let refusal = await refused(
        user({
          via: 'tab',
          limits: { ceiling: 'read', tabPurpose: 'capture' },
        }),
        [OWN, PRIVATE],
      );
      assert.strictEqual(refusal.kind, 'insufficient');
    });
  });

  module('a render', function () {
    test('reads what the realm ACL grants it by name or grants everyone, and reaches no policy', async function (assert) {
      let clearance = await cleared(
        user({ limits: { realmAuthority: true } }),
        [OWN, PUBLIC, PRIVATE, MEMBERS],
        { unreadableRealms: 'carry' },
      );
      assert.deepEqual(clearance.readable, [OWN, PUBLIC]);
      assert.deepEqual(clearance.scoped, [], 'no realm is scoped for a render');
      assert.deepEqual(clearance.failed, [PRIVATE, MEMBERS]);

      let archived = await cleared(
        user({ limits: { realmAuthority: true } }),
        [ARCHIVED, OWN],
        { unreadableRealms: 'carry' },
      );
      assert.deepEqual(archived.readable, [OWN]);
      assert.deepEqual(archived.failed, [ARCHIVED], 'archived: sealed');
      assert.deepEqual(clearance.principal, {
        kind: 'realm-authority',
        user: LEE,
      });
    });

    test('does not read a realm through its `users` row, account or not', async function (assert) {
      await getOrCreateUser(db, LEE);
      let clearance = await cleared(
        user({ limits: { realmAuthority: true } }),
        [MEMBERS],
        { unreadableRealms: 'carry' },
      );
      assert.deepEqual(clearance.readable, []);
      assert.deepEqual(clearance.failed, [MEMBERS]);
    });
  });

  module('a credential bound to one realm', function () {
    test('a delegated session reads the realm it is bound to', async function (assert) {
      let clearance = await cleared(
        user({ via: 'delegated', limits: { boundRealm: OWN } }),
        [OWN],
      );
      assert.deepEqual(clearance.readable, [OWN]);
    });

    test('a delegated session naming any other realm is refused as a token that does not belong, even a public one', async function (assert) {
      let refusal = await refused(
        user({ via: 'delegated', limits: { boundRealm: OWN } }),
        [OWN, PUBLIC],
        { unreadableRealms: 'carry' },
      );
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(refusal.message, 'Token invalid');
      assert.strictEqual(refusal.effectiveUser, LEE);
    });

    test('a delegated session bound to an archived realm, or to one it reads only through a shared row, is refused', async function (assert) {
      let archived = await refused(
        user({ via: 'delegated', limits: { boundRealm: ARCHIVED } }),
        [ARCHIVED],
        { unreadableRealms: 'carry' },
      );
      assert.strictEqual(archived.kind, 'final', 'archived');
      assert.strictEqual(
        archived.message,
        "User permissions in the JWT payload do not match the server's permissions",
        'archived',
      );

      await getOrCreateUser(db, LEE);
      let shared = await cleared(
        user({ via: 'delegated', limits: { boundRealm: MEMBERS } }),
        [MEMBERS],
      );
      assert.deepEqual(shared.readable, [MEMBERS], 'a `users` row counts');
      let everyone = await cleared(
        user({ via: 'delegated', limits: { boundRealm: PUBLIC } }),
        [PUBLIC],
      );
      assert.deepEqual(everyone.readable, [PUBLIC], 'a `*` row counts');
    });

    test('a delegated session whose user no longer reads its realm is refused, never scoped', async function (assert) {
      let refusal = await refused(
        user({ via: 'delegated', limits: { boundRealm: PRIVATE } }),
        [PRIVATE],
        { unreadableRealms: 'carry' },
      );
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(
        refusal.message,
        "User permissions in the JWT payload do not match the server's permissions",
      );
    });

    test("a diagnostic session scoped to its card's realm is judged by the same bound", async function (assert) {
      let refusal = await refused(
        user({ via: 'diagnostic', limits: { boundRealm: OWN } }),
        [PUBLIC],
      );
      assert.strictEqual(refusal.kind, 'final');
      assert.strictEqual(refusal.message, 'Token invalid');
      let clearance = await cleared(
        user({ via: 'diagnostic', limits: { boundRealm: OWN } }),
        [OWN],
      );
      assert.deepEqual(clearance.readable, [OWN]);
    });
  });

  module('a caller who is not signed in', function () {
    test('reads a realm through its `*` row and is told to authenticate for the rest, on either kind of endpoint', async function (assert) {
      let clearance = await cleared({ kind: 'anonymous' }, [PUBLIC]);
      assert.deepEqual(clearance.readable, [PUBLIC]);
      assert.strictEqual(clearance.principal, undefined);
      assert.strictEqual(clearance.anonymousCallers, undefined);

      for (let unreadableRealms of ['refuse', 'carry'] as const) {
        let refusal = await refused(
          { kind: 'anonymous' },
          [PUBLIC, PRIVATE, MEMBERS],
          { unreadableRealms },
        );
        assert.strictEqual(refusal.kind, 'unauthenticated', unreadableRealms);
        assert.strictEqual(
          refusal.message,
          `Authorization required for realms: ${PRIVATE}, ${MEMBERS}`,
          unreadableRealms,
        );
        assert.strictEqual(refusal.effectiveUser, undefined);
      }
    });

    test('is scoped to each realm whose policy admits them, and nothing is served from the rest', async function (assert) {
      let asked: string[] = [];
      let clearance = await cleared(
        { kind: 'anonymous' },
        [PUBLIC, PRIVATE, MEMBERS, ARCHIVED],
        {
          unreadableRealms: 'carry',
          admitAnonymous: async (realms) => {
            asked = realms;
            return new Map([[PRIVATE, anonymousCaller()]]);
          },
        },
      );
      assert.deepEqual(
        asked,
        [PRIVATE, MEMBERS],
        'only the unreadable realms that are not archived are asked',
      );
      assert.deepEqual(clearance.readable, [PUBLIC]);
      assert.deepEqual(clearance.scoped, [PRIVATE]);
      assert.deepEqual(clearance.failed, [MEMBERS, ARCHIVED]);
      assert.deepEqual([...clearance.anonymousCallers!.keys()], [PRIVATE]);
    });

    test('is told to authenticate when no realm admits them', async function (assert) {
      let refusal = await refused({ kind: 'anonymous' }, [PRIVATE], {
        unreadableRealms: 'carry',
        admitAnonymous: async () => new Map(),
      });
      assert.strictEqual(refusal.kind, 'unauthenticated');
    });
  });

  module('a requester the federated endpoints never see', function () {
    test('a credential that failed to verify, a run and a realm-internal dispatch are refused outright', async function (assert) {
      for (let requester of [
        { kind: 'unidentified' },
        { kind: 'realm-internal' },
        {
          kind: 'run',
          bearer: LEE,
          run: { id: 'run-1', attempt: 1, automationId: 'automation' },
        },
      ] as Requester[]) {
        let refusal = await refused(requester, [PUBLIC], {
          unreadableRealms: 'carry',
        });
        assert.strictEqual(refusal.kind, 'final', requester.kind);
        assert.strictEqual(refusal.message, 'Token invalid', requester.kind);
      }
    });
  });
});
