import type { SharedTests } from '../helpers/index.ts';
import type { RealmAction, RealmPermissions } from '../index.ts';
import { ensureTrailingSlash } from '../paths.ts';
import {
  decideAccess,
  type AccessDecisionHost,
  type Decision,
  type DecisionCall,
} from '../realm-procedures/access-decision.ts';
import type {
  Requester,
  UserRequester,
  VerifiedSession,
} from '../realm-procedures/requester.ts';
import { AuthenticationErrorMessages } from '../router.ts';

const SERVER = 'example.test';
const REALM = 'http://realm.test/private/';
const OTHER_REALM = 'http://realm.test/other/';
const REALM_SERVER = 'http://realm.test/';
const WRITER = `@writer-user:${SERVER}`;
const READER = `@reader-user:${SERVER}`;
const ASSUMER = `@assumer-user:${SERVER}`;
const STRANGER = `@stranger-user:${SERVER}`;
const OWN_ACCOUNT = `@realm-account:${SERVER}`;
const ROWS: RealmPermissions = {
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
  [ASSUMER]: ['read', 'write', 'assume-user'],
};
const OPEN_ROWS: RealmPermissions = { ...ROWS, '*': ['read'] };
// Read when a session is built, not when the module loads, since a long run
// would see a session built from a load-time clock as expired.
const now = () => Math.floor(Date.now() / 1000);

interface FakeHost extends AccessDecisionHost {
  revoked: Set<string>;
  policy: boolean | 'unreadable';
  hostURLs: string[];
}

// The realm as the decision sees it: its rows answer each user's permissions
// (a user's own row, plus what the realm grants everyone), and nothing else
// is looked up.
function host(): FakeHost {
  let fake: FakeHost = {
    url: REALM,
    realmServerURL: REALM_SERVER,
    matrixServerName: SERVER,
    matrixUserId: OWN_ACCOUNT,
    revoked: new Set(),
    policy: true,
    hostURLs: [],
    sameRealmSpelling: (realm) =>
      realm.startsWith('http') ? ensureTrailingSlash(realm) : undefined,
    isSessionRevoked: async (user) => fake.revoked.has(user),
    isHostURL: async (url) => fake.hostURLs.includes(url),
    permissions: (rows) => {
      let of = (user: string) => [
        ...new Set([...(rows[user] ?? []), ...(rows['*'] ?? [])]),
      ];
      return {
        for: async (user) => of(user),
        can: async (user, action: RealmAction) => of(user).includes(action),
      };
    },
    namesPolicy: async () => {
      if (fake.policy === 'unreadable') {
        throw new Error('the pointer could not be read');
      }
      return fake.policy;
    },
  };
  return fake;
}

function session(
  user: string,
  claims: Partial<VerifiedSession> = {},
): VerifiedSession {
  return {
    user,
    realm: REALM,
    sessionRoom: undefined,
    permissions: ROWS[user] ?? [],
    realmServerURL: REALM_SERVER,
    iat: now() - 60,
    exp: now() + 3600,
    ...claims,
  };
}

function sessionUser(
  user: string,
  claims: Partial<VerifiedSession> = {},
  more: Partial<UserRequester> = {},
): UserRequester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    limits: {},
    session: session(user, claims),
    ...more,
  };
}

const ANONYMOUS: Requester = { kind: 'anonymous' };

function call(fields: Partial<DecisionCall> = {}): DecisionCall {
  return {
    entry: {
      method: 'GET',
      call: `GET ${REALM}card`,
      accept: 'application/json',
    },
    ...fields,
  };
}

function head(): DecisionCall {
  return call({
    entry: { method: 'HEAD', call: `HEAD ${REALM}card`, accept: null },
  });
}

// What a decision answered, without its log, which each test reads apart.
function verdict(decision: Decision): unknown {
  let { log: _log, ...rest } = decision;
  return rest;
}

function allowed(record: Decision['record'] = {}) {
  return { outcome: 'allowed', record };
}

function refused(
  error: string,
  message: string,
  record: Decision['record'] = {},
) {
  return { outcome: 'refused', error, message, record };
}

function diagnosticClaim(realm = REALM) {
  return {
    id: 'diag-1',
    note: 'looking into a render',
    card: `${REALM}card`,
    scope: 'realm' as const,
    realm,
  };
}

const tests = Object.freeze({
  'a call with no credential reads an open realm as anonymous': async (
    assert,
  ) => {
    assert.deepEqual(
      verdict(await decideAccess(ANONYMOUS, 'read', OPEN_ROWS, call(), host())),
      allowed({ anonymous: true }),
    );
  },

  'a call with no credential to a private realm needs one': async (assert) => {
    let decision = await decideAccess(ANONYMOUS, 'read', ROWS, call(), host());
    assert.deepEqual(
      verdict(decision),
      refused(
        'coarse-authentication-required',
        AuthenticationErrorMessages.MissingAuthHeader,
      ),
    );
    assert.deepEqual(decision.log, [
      {
        kind: 'refusal',
        message: `auth failed for GET ${REALM}card (accept: application/json) missing auth header`,
      },
    ]);
  },

  'a HEAD answers without credentials, unless it is a probe': async (
    assert,
  ) => {
    assert.deepEqual(
      verdict(await decideAccess(ANONYMOUS, 'read', ROWS, head(), host())),
      allowed({ anonymous: true }),
    );
    assert.strictEqual(
      (
        await decideAccess(
          ANONYMOUS,
          'read',
          ROWS,
          { ...head(), probe: true },
          host(),
        )
      ).outcome,
      'refused',
    );
  },

  'an operational endpoint answers anyone, but never administers': async (
    assert,
  ) => {
    assert.deepEqual(
      verdict(
        await decideAccess(
          ANONYMOUS,
          'write',
          ROWS,
          call({ answersWithoutCredentials: true }),
          host(),
        ),
      ),
      allowed({ anonymous: true }),
    );
    assert.strictEqual(
      (
        await decideAccess(
          ANONYMOUS,
          'administer',
          OPEN_ROWS,
          call({ answersWithoutCredentials: true }),
          host(),
        )
      ).outcome,
      'refused',
    );
  },

  'an expired, invalid or rejected credential is refused on the main path':
    async (assert) => {
      let failed = (failure: any): Requester => ({
        kind: 'unidentified',
        failure,
      });
      assert.deepEqual(
        verdict(
          await decideAccess(
            failed({ kind: 'expired', message: 'jwt expired', expiredAt: 1 }),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        refused('authentication', AuthenticationErrorMessages.TokenExpired),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            failed({ kind: 'invalid', message: 'invalid signature' }),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        refused('authentication', AuthenticationErrorMessages.TokenInvalid),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            failed({ kind: 'rejected', reason: 'it was for another realm' }),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        refused('authentication', AuthenticationErrorMessages.TokenInvalid),
      );
    },

  'a credential that failed is no one on an open read, and a verifier error goes on up':
    async (assert) => {
      assert.deepEqual(
        verdict(
          await decideAccess(
            {
              kind: 'unidentified',
              failure: { kind: 'invalid', message: 'invalid signature' },
            },
            'read',
            OPEN_ROWS,
            call(),
            host(),
          ),
        ),
        allowed(),
      );
      let error = new Error('the key store did not answer');
      let decision = await decideAccess(
        { kind: 'unidentified', failure: { kind: 'error', error } },
        'read',
        ROWS,
        call(),
        host(),
      );
      assert.strictEqual(decision.outcome, 'failed');
      assert.strictEqual(
        decision.outcome === 'failed' ? decision.error : undefined,
        error,
      );
    },

  'a session whose claim matches reads and writes as its principal': async (
    assert,
  ) => {
    for (let level of ['read', 'write'] as const) {
      assert.deepEqual(
        verdict(
          await decideAccess(sessionUser(WRITER), level, ROWS, call(), host()),
        ),
        allowed({ authenticatedUser: WRITER, principal: WRITER }),
        level,
      );
    }
  },

  'a session for a copy this realm replaced at its address writes nothing here':
    async (assert) => {
      let fake = host();
      let forCopy = sessionUser(WRITER, { realm: OTHER_REALM });
      assert.strictEqual(
        (await decideAccess(forCopy, 'write', ROWS, call(), fake)).outcome,
        'allowed',
        'not before the realm is served there',
      );
      fake.hostURLs = [OTHER_REALM];
      for (let level of ['write', 'administer'] as const) {
        let decision = await decideAccess(forCopy, level, ROWS, call(), fake);
        assert.strictEqual(
          decision.outcome === 'refused' ? decision.error : decision.outcome,
          'authorization',
          level,
        );
      }
      // The copy's permissions often differ from the realm's. The refusal must
      // not be the one that has a client sign in again and repeat the write.
      let stale = await decideAccess(
        sessionUser(WRITER, { realm: OTHER_REALM, permissions: ['read'] }),
        'write',
        ROWS,
        call(),
        fake,
      );
      assert.strictEqual(
        stale.outcome === 'refused' ? stale.error : stale.outcome,
        'authorization',
      );
      assert.strictEqual(
        (await decideAccess(forCopy, 'read', ROWS, call(), fake)).outcome,
        'allowed',
        'it still reads',
      );
      assert.strictEqual(
        (await decideAccess(sessionUser(WRITER), 'write', ROWS, call(), fake))
          .outcome,
        'allowed',
        'a session for the realm itself writes',
      );
    },

  'a session whose permission claim no longer matches is refused': async (
    assert,
  ) => {
    assert.deepEqual(
      verdict(
        await decideAccess(
          sessionUser(WRITER, { permissions: ['read'] }),
          'read',
          ROWS,
          call(),
          host(),
        ),
      ),
      refused('authentication', AuthenticationErrorMessages.PermissionMismatch),
    );
  },

  'a user short of the level is refused, keeping who they are': async (
    assert,
  ) => {
    for (let level of ['write', 'administer'] as const) {
      assert.deepEqual(
        verdict(
          await decideAccess(sessionUser(READER), level, ROWS, call(), host()),
        ),
        refused(
          'coarse-permission-insufficient',
          'Insufficient permissions to perform this action',
          { authenticatedUser: READER },
        ),
        level,
      );
    }
  },

  'a direct writer administers the realm': async (assert) => {
    assert.deepEqual(
      verdict(
        await decideAccess(
          sessionUser(WRITER),
          'administer',
          ROWS,
          call(),
          host(),
        ),
      ),
      allowed({ authenticatedUser: WRITER, principal: WRITER }),
    );
  },

  'a revoked session is refused, delegated or not': async (assert) => {
    let fake = host();
    fake.revoked.add(WRITER);
    for (let requester of [
      sessionUser(WRITER),
      sessionUser(WRITER, { delegated: true, permissions: ['read'] }),
    ]) {
      assert.deepEqual(
        verdict(await decideAccess(requester, 'read', ROWS, call(), fake)),
        refused('authentication', AuthenticationErrorMessages.SessionRevoked),
      );
    }
  },

  'a session on an open read identifies its user without vouching for it':
    async (assert) => {
      let requester = sessionUser(WRITER);
      assert.deepEqual(
        verdict(
          await decideAccess(requester, 'read', OPEN_ROWS, call(), host()),
        ),
        allowed({
          authenticatedUser: WRITER,
          unvouchedSession: {
            user: WRITER,
            iat: requester.session!.iat,
            delegated: false,
            realm: REALM,
          },
        }),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            sessionUser(WRITER, {}, { assumes: READER }),
            'read',
            OPEN_ROWS,
            call(),
            host(),
          ),
        ),
        allowed(),
        'a caller assuming a user is left unidentified there',
      );
    },

  'a caller who may assume a user acts as them, and is not the principal':
    async (assert) => {
      assert.deepEqual(
        verdict(
          await decideAccess(
            sessionUser(ASSUMER, {}, { assumes: READER }),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        allowed({ authenticatedUser: READER }),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            sessionUser(WRITER, {}, { assumes: READER }),
            'write',
            ROWS,
            call(),
            host(),
          ),
        ),
        allowed({ authenticatedUser: WRITER, principal: WRITER }),
        'one who may not acts as themself',
      );
    },

  'the realm’s own Matrix user may do anything': async (assert) => {
    assert.deepEqual(
      verdict(
        await decideAccess(
          sessionUser(OWN_ACCOUNT),
          'write',
          ROWS,
          call(),
          host(),
        ),
      ),
      allowed({ authenticatedUser: OWN_ACCOUNT }),
    );
  },

  'a delegated session reads only, in its own realm, as a user who may read':
    async (assert) => {
      let delegated = (user: string, realm = REALM) =>
        sessionUser(user, { delegated: true, permissions: ['read'], realm });
      assert.deepEqual(
        verdict(
          await decideAccess(delegated(WRITER), 'read', ROWS, call(), host()),
        ),
        allowed({ authenticatedUser: WRITER, delegatedSession: true }),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(delegated(WRITER), 'write', ROWS, call(), host()),
        ),
        refused('authorization', 'Delegated sessions are read-only'),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            delegated(WRITER, OTHER_REALM),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        refused('authentication', AuthenticationErrorMessages.TokenInvalid),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(delegated(STRANGER), 'read', ROWS, call(), host()),
        ),
        refused(
          'authentication',
          AuthenticationErrorMessages.PermissionMismatch,
        ),
      );
    },

  'a diagnostic session reads as its owner, on the diagnostic channel': async (
    assert,
  ) => {
    let diagnostic = (user: string, realm = REALM) =>
      sessionUser(user, {
        diagnostic: diagnosticClaim(realm),
        realmAuthority: true,
        permissions: ['read'],
        // within a diagnostic session's short lifetime
        exp: now() + 60,
      });
    let decision = await decideAccess(
      diagnostic(READER),
      'read',
      ROWS,
      call(),
      host(),
    );
    assert.deepEqual(
      verdict(decision),
      allowed({
        realmAuthority: true,
        authenticatedUser: READER,
        diagnosticSession: { scope: 'realm', realm: REALM },
      }),
    );
    assert.deepEqual(decision.log, [
      {
        kind: 'diagnostic',
        message: `diagnostic session diag-1 read GET ${REALM}card as ${READER}; minted for card ${REALM}card, operator note: "looking into a render"`,
      },
    ]);
    assert.deepEqual(
      verdict(
        await decideAccess(diagnostic(READER), 'write', ROWS, call(), host()),
      ),
      refused('authorization', 'Diagnostic sessions are read-only', {
        realmAuthority: true,
      }),
    );
    assert.deepEqual(
      verdict(
        await decideAccess(diagnostic(STRANGER), 'read', ROWS, call(), host()),
      ),
      refused(
        'authentication',
        AuthenticationErrorMessages.PermissionMismatch,
        {
          realmAuthority: true,
        },
      ),
    );
    assert.deepEqual(
      verdict(
        await decideAccess(
          diagnostic(READER, OTHER_REALM),
          'read',
          ROWS,
          call(),
          host(),
        ),
      ),
      refused('authentication', AuthenticationErrorMessages.TokenInvalid, {
        realmAuthority: true,
      }),
    );
  },

  'a diagnostic or render session presented for an open write is refused':
    async (assert) => {
      let open: RealmPermissions = { ...ROWS, '*': ['read', 'write'] };
      for (let [presentsAs, message] of [
        ['diagnostic', 'Diagnostic sessions are read-only'],
        ['render', 'Render sessions are read-only'],
      ] as const) {
        assert.deepEqual(
          verdict(
            await decideAccess(
              sessionUser(READER, {}, { presentsAs }),
              'write',
              open,
              call(),
              host(),
            ),
          ),
          refused('authorization', message),
          presentsAs,
        );
      }
    },

  'a render session reads as its user, and the realm’s own account reads its own realm':
    async (assert) => {
      let render = (user: string, claims: Partial<VerifiedSession> = {}) =>
        sessionUser(user, {
          renderSession: { scope: 'owner-read-set' },
          ...claims,
        });
      assert.deepEqual(
        verdict(
          await decideAccess(render(READER), 'read', ROWS, call(), host()),
        ),
        allowed({ authenticatedUser: READER }),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(render(READER), 'write', ROWS, call(), host()),
        ),
        refused('authorization', 'Render sessions are read-only'),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            render(READER, { renderSession: { scope: 'everything' } as any }),
            'read',
            ROWS,
            call(),
            host(),
          ),
        ),
        refused('authentication', AuthenticationErrorMessages.TokenInvalid),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(render(STRANGER), 'read', ROWS, call(), host()),
        ),
        refused(
          'coarse-permission-insufficient',
          'Insufficient permissions to perform this action',
          { authenticatedUser: STRANGER },
        ),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(render(OWN_ACCOUNT), 'read', ROWS, call(), host()),
        ),
        allowed({ authenticatedUser: OWN_ACCOUNT }),
      );
      assert.strictEqual(
        (
          await decideAccess(
            render(OWN_ACCOUNT, { realm: OTHER_REALM }),
            'read',
            ROWS,
            call(),
            host(),
          )
        ).outcome,
        'refused',
        'the realm’s own account reads another realm by its permissions',
      );
    },

  'a command session is good only in the realm it names': async (assert) => {
    let command = (realm: string) =>
      sessionUser(WRITER, {
        realm,
        commandSession: { realms: [REALM, OTHER_REALM] },
      });
    assert.deepEqual(
      verdict(
        await decideAccess(command(REALM), 'write', ROWS, call(), host()),
      ),
      allowed({ authenticatedUser: WRITER, principal: WRITER }),
    );
    assert.deepEqual(
      verdict(
        await decideAccess(command(OTHER_REALM), 'write', ROWS, call(), host()),
      ),
      refused('authentication', AuthenticationErrorMessages.TokenInvalid),
    );
    assert.deepEqual(
      verdict(
        await decideAccess(
          command(OTHER_REALM),
          'read',
          OPEN_ROWS,
          call(),
          host(),
        ),
      ),
      allowed(),
      'on an open read it identifies no one',
    );
  },

  'a policy claim the realm no longer backs is refused, and an unreadable pointer is warned about':
    async (assert) => {
      let rows: RealmPermissions = { ...ROWS, [STRANGER]: [] };
      let judged = sessionUser(STRANGER, { permissions: [], policy: true });
      let fake = host();
      fake.policy = false;
      assert.deepEqual(
        verdict(await decideAccess(judged, 'read', rows, call(), fake)),
        refused(
          'authentication',
          AuthenticationErrorMessages.PermissionMismatch,
        ),
      );
      fake.policy = 'unreadable';
      let decision = await decideAccess(judged, 'read', rows, call(), fake);
      assert.deepEqual(
        verdict(decision),
        refused(
          'coarse-permission-insufficient',
          'Insufficient permissions to perform this action',
          { authenticatedUser: STRANGER },
        ),
        'the claim is not judged, and the ACL refuses as it would',
      );
      assert.deepEqual(
        decision.log.map((line) => line.kind),
        ['warning', 'refusal'],
      );
      fake.policy = true;
      assert.strictEqual(
        (await decideAccess(judged, 'read', rows, call(), fake)).outcome,
        'refused',
        'a realm that names a policy leaves the policy to judge the refusal',
      );
    },

  'a session on an open write identifies its user without vouching for it, and one assuming a user is left unidentified':
    async (assert) => {
      let open: RealmPermissions = { ...ROWS, '*': ['read', 'write'] };
      let requester = sessionUser(READER);
      assert.deepEqual(
        verdict(await decideAccess(requester, 'write', open, call(), host())),
        allowed({
          authenticatedUser: READER,
          unvouchedSession: {
            user: READER,
            iat: requester.session!.iat,
            delegated: false,
            realm: REALM,
          },
        }),
      );
      assert.deepEqual(
        verdict(
          await decideAccess(
            sessionUser(READER, {}, { assumes: WRITER }),
            'write',
            open,
            call(),
            host(),
          ),
        ),
        allowed(),
      );
    },

  'an operational endpoint identifies no one by a connect session, whichever realm it names':
    async (assert) => {
      for (let realm of [REALM, OTHER_REALM]) {
        assert.deepEqual(
          verdict(
            await decideAccess(
              sessionUser(WRITER, { realm }, { presentsAs: 'connect' }),
              'read',
              ROWS,
              call({ answersWithoutCredentials: true }),
              host(),
            ),
          ),
          allowed(),
          realm,
        );
      }
    },

  'an operational endpoint takes a diagnostic or render session’s write, which an open write refuses':
    async (assert) => {
      for (let presentsAs of ['diagnostic', 'render'] as const) {
        let decision = await decideAccess(
          sessionUser(READER, {}, { presentsAs }),
          'write',
          ROWS,
          call({ answersWithoutCredentials: true }),
          host(),
        );
        assert.strictEqual(decision.outcome, 'allowed', presentsAs);
      }
    },

  'a delegated, diagnostic or render session never administers': async (
    assert,
  ) => {
    assert.deepEqual(
      verdict(
        await decideAccess(
          sessionUser(WRITER, {
            delegated: true,
            permissions: ['read'],
          }),
          'administer',
          ROWS,
          call(),
          host(),
        ),
      ),
      refused('authorization', 'Delegated sessions are read-only'),
      'delegated',
    );
    for (let presentsAs of ['diagnostic', 'render'] as const) {
      let decision = await decideAccess(
        sessionUser(WRITER, {}, { presentsAs }),
        'administer',
        ROWS,
        call(),
        host(),
      );
      assert.strictEqual(decision.outcome, 'refused', presentsAs);
    }
  },

  'a malformed run token and a refused OAuth token are no refusal of the decision’s own':
    async (assert) => {
      for (let failure of [
        { kind: 'malformed' as const },
        {
          kind: 'oauth' as const,
          reason: { code: 'token-refused' as const },
          message: 'unknown token',
        },
      ]) {
        let decision = await decideAccess(
          { kind: 'unidentified', failure },
          'read',
          ROWS,
          call(),
          host(),
        );
        assert.strictEqual(decision.outcome, 'failed', failure.kind);
      }
    },
} as SharedTests<{}>);

export default tests;
