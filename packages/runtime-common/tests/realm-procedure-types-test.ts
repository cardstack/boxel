import type { AnonymousCaller } from '../anonymous-admission.ts';
import type { AnonymousRequest } from '../card-operations/anonymous-request.ts';
import type { SharedTests } from '../helpers/index.ts';
import type { RealmPermissions } from '../index.ts';
import type { Realm, RequestContext } from '../realm.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { OAuthScope } from '../oauth-route-admission.ts';
import {
  clearanceFrom,
  requesterOf,
  type Clearance,
  type ClearanceDraft,
  type Level,
} from '../realm-procedures/clearance.ts';
import { mint } from '../realm-procedures/contract.ts';
import {
  isRefusal,
  declined,
  declinedOfThrown,
  kindOfDeclined,
  type AclDeclined,
  type Refusal,
} from '../realm-procedures/refusal.ts';
import type {
  Requester,
  UserRequester,
} from '../realm-procedures/requester.ts';
import {
  ArchivedRealmError,
  AuthenticationError,
  AuthorizationError,
} from '../router.ts';
import { withDisclosure } from '../realm-procedures/disclose.ts';

// The kind a thrown refusal class is refused with at `level`, as the
// procedure boundary reads one; undefined for anything that is no refusal.
function kindOfThrown(error: unknown, level: Level) {
  let decline = declinedOfThrown(error);
  return decline ? kindOfDeclined(decline, level) : undefined;
}

const WRITER = '@writer-user:example.test';
const READER = '@reader-user:example.test';
const REALM = 'http://realm.test/private/';
// The scopes of the resource an OAuth caller's token was issued for.
const RESOURCE_SCOPES: readonly OAuthScope[] = [
  {
    name: 'boxel:read',
    description: 'Read your workspaces',
    label: 'Read',
    caution: false,
    routes: [],
    realmPermission: 'read',
  },
];
const ROWS: RealmPermissions = {
  [WRITER]: ['read', 'write'],
  [READER]: ['read'],
};

// A request context as the realm's pipeline leaves it. The realm itself is
// never read by the view, so a stand-in is enough.
function context(fields: Partial<RequestContext> = {}): RequestContext {
  return withDisclosure({
    realm: {} as Realm,
    permissions: { ...ROWS },
    ...fields,
  });
}

// A view must not leave a caller unaccounted for: adding a requester state
// without teaching this what it is fails to compile.
function describeRequester(requester: Requester): string {
  switch (requester.kind) {
    case 'user':
      return `${requester.bearer} via ${requester.via}`;
    case 'run':
      return `run ${requester.run.id} as ${requester.bearer}`;
    case 'unidentified':
      return 'unidentified';
    case 'anonymous':
      return `anonymous${requester.address ? ` at ${requester.address}` : ''}`;
    case 'realm-internal':
      return 'realm-internal';
    case 'capture':
      return `capture beside ${describeRequester(requester.presented)}`;
    case 'service':
      return `the ${requester.service} service`;
    case 'worker':
      return 'worker';
    default: {
      let unknown: never = requester;
      throw new Error(`unknown requester ${JSON.stringify(unknown)}`);
    }
  }
}

// A session's user, as Identify builds the requester.
function sessionUser(bearer: string): UserRequester {
  return { kind: 'user', bearer, via: 'session', limits: {} };
}

// The clearance Clear mints from what its steps recorded, for a call from
// `requester` at `level`, judged against the test's rows.
function cleared(
  draft: ClearanceDraft,
  level: Level,
  requester: Requester,
  capturedAs?: string,
): Clearance {
  return clearanceFrom(draft, {
    requester,
    level,
    transport: 'http',
    rows: ROWS,
    ...(capturedAs !== undefined ? { capturedAs } : {}),
  });
}

function anonymousCaller(
  fields: Partial<AnonymousCaller> = {},
): AnonymousCaller {
  return {
    operation: 'read',
    clientIP: '203.0.113.7',
    rateLimitKey: '203.0.113.7',
    infra: false,
    counted: 'once-served',
    request: {} as AnonymousRequest,
    ...fields,
  };
}

const tests = Object.freeze({
  // requesterOf: one test per state the context can describe

  'a realm-internal dispatch is the realm-internal requester': async (
    assert,
  ) => {
    let requester = requesterOf(context({ realmInternal: true }));
    assert.deepEqual(requester, { kind: 'realm-internal' });
    assert.strictEqual(describeRequester(requester), 'realm-internal');
  },

  'a run token call is a run requester acting as its person': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        automationRun: {
          runId: 'run-1',
          attempt: 2,
          automationId: 'auto-1' as RealmResourceIdentifier,
          actsAs: WRITER,
          readOnly: true,
          ownRealm: false,
          realm: REALM,
          writesCap: 10,
        },
      }),
    );
    assert.deepEqual(requester, {
      kind: 'run',
      bearer: WRITER,
      run: {
        id: 'run-1',
        attempt: 2,
        automationId: 'auto-1' as RealmResourceIdentifier,
      },
    });
  },

  'an OAuth caller is a user via oauth with its ceiling and client': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        oauthCaller: {
          user: WRITER,
          clientId: 'client-1',
          scopes: ['boxel:read'],
          resourceScopes: RESOURCE_SCOPES,
          permissionCeiling: 'read',
        },
        authenticatedUser: WRITER,
        principal: WRITER,
      }),
    );
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'oauth',
      oauth: {
        clientId: 'client-1',
        scopes: ['boxel:read'],
        resourceScopes: RESOURCE_SCOPES,
      },
      limits: { ceiling: 'read' },
    });
  },

  'an OAuth caller whose scopes allow nothing has no ceiling': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        oauthCaller: {
          user: WRITER,
          clientId: 'client-1',
          scopes: [],
          resourceScopes: RESOURCE_SCOPES,
          permissionCeiling: undefined,
        },
      }),
    );
    assert.strictEqual(requester.kind, 'user');
    assert.deepEqual(
      requester.kind === 'user' ? requester.limits : undefined,
      {},
    );
  },

  'a tab token is a user via tab with the purpose of its tab': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        oauthCaller: {
          user: WRITER,
          clientId: 'client-1',
          scopes: ['boxel:read', 'boxel:write'],
          resourceScopes: RESOURCE_SCOPES,
          permissionCeiling: 'write',
          tabPurpose: 'capture',
        },
      }),
    );
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'tab',
      oauth: {
        clientId: 'client-1',
        scopes: ['boxel:read', 'boxel:write'],
        resourceScopes: RESOURCE_SCOPES,
      },
      limits: { ceiling: 'write', tabPurpose: 'capture' },
    });
  },

  'a diagnostic session is a user via diagnostic': async (assert) => {
    let requester = requesterOf(
      context({
        authenticatedUser: WRITER,
        diagnosticSession: { scope: 'owner-read-set', realm: REALM },
      }),
    );
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'diagnostic',
      limits: {},
    });
  },

  "a diagnostic session scoped to its card's realm is bound to that realm":
    async (assert) => {
      let requester = requesterOf(
        context({
          authenticatedUser: WRITER,
          diagnosticSession: { scope: 'realm', realm: REALM.slice(0, -1) },
        }),
      );
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: WRITER,
        via: 'diagnostic',
        limits: { boundRealm: REALM },
      });
    },

  'a delegated session is bound to its realm, spelled with a trailing slash':
    async (assert) => {
      let requester = requesterOf(
        context({
          authenticatedUser: WRITER,
          unvouchedSession: {
            user: WRITER,
            iat: 1_700_000_000,
            delegated: true,
            realm: REALM.slice(0, -1),
          },
        }),
      );
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: WRITER,
        via: 'delegated',
        issuedAt: 1_700_000_000,
        limits: { boundRealm: REALM },
      });
    },

  'a session the public path verified carries its issue time': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        authenticatedUser: WRITER,
        unvouchedSession: {
          user: WRITER,
          iat: 1_700_000_000,
          delegated: false,
          realm: REALM,
        },
      }),
    );
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'session',
      issuedAt: 1_700_000_000,
      limits: {},
    });
  },

  'a delegated session the public path verified is bound to its realm': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        authenticatedUser: WRITER,
        unvouchedSession: {
          user: WRITER,
          iat: 1_700_000_000,
          delegated: true,
          realm: REALM,
        },
      }),
    );
    assert.deepEqual(requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'delegated',
      issuedAt: 1_700_000_000,
      limits: { boundRealm: REALM },
    });
  },

  'a render session carries realm authority as a limit': async (assert) => {
    let requester = requesterOf(
      context({
        authenticatedUser: WRITER,
        realmAuthority: true,
        unvouchedSession: {
          user: WRITER,
          iat: 1_700_000_000,
          delegated: false,
          realm: REALM,
        },
      }),
    );
    assert.deepEqual(requester.kind === 'user' ? requester.limits : undefined, {
      realmAuthority: true,
    });
    let vouched = requesterOf(
      context({
        authenticatedUser: WRITER,
        principal: WRITER,
        realmAuthority: true,
      }),
    );
    assert.deepEqual(vouched.kind === 'user' ? vouched.limits : undefined, {
      realmAuthority: true,
    });
  },

  'a session vouched for as itself is a user whose bearer is the principal':
    async (assert) => {
      let requester = requesterOf(
        context({ authenticatedUser: WRITER, principal: WRITER }),
      );
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: WRITER,
        via: 'session',
        limits: {},
      });
    },

  'a context that names only the effective user reads as a session user':
    async (assert) => {
      // Under assume-user, a delegated session on the main path, or a
      // capture token, the pipeline records only the user the call acts
      // as, so the view can name no other bearer.
      let requester = requesterOf(context({ authenticatedUser: READER }));
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: READER,
        via: 'session',
        limits: {},
      });
    },

  'the most specific marker wins when a context carries several': async (
    assert,
  ) => {
    let run = {
      runId: 'run-1',
      attempt: 1,
      automationId: 'auto-1' as RealmResourceIdentifier,
      actsAs: WRITER,
      readOnly: false,
      ownRealm: true,
      realm: REALM,
      writesCap: 10,
    };
    let oauth = {
      user: WRITER,
      clientId: 'client-1',
      scopes: ['realm:read'],
      resourceScopes: RESOURCE_SCOPES,
      permissionCeiling: undefined,
    };
    let unvouched = {
      user: READER,
      iat: 1700000000,
      delegated: false,
      realm: REALM,
    };
    let everything = context({
      realmInternal: true,
      automationRun: run,
      oauthCaller: oauth,
      diagnosticSession: { scope: 'owner-read-set', realm: REALM },
      unvouchedSession: unvouched,
      authenticatedUser: READER,
      principal: READER,
      anonymous: true,
      anonymousCaller: anonymousCaller(),
    });
    assert.strictEqual(requesterOf(everything).kind, 'realm-internal');
    delete everything.realmInternal;
    assert.strictEqual(requesterOf(everything).kind, 'run');
    delete everything.automationRun;
    let viaOauth = requesterOf(everything);
    assert.strictEqual(viaOauth.kind === 'user' && viaOauth.via, 'oauth');
    delete everything.oauthCaller;
    let viaDiagnostic = requesterOf(everything);
    assert.strictEqual(
      viaDiagnostic.kind === 'user' && viaDiagnostic.via,
      'diagnostic',
    );
    delete everything.diagnosticSession;
    let viaUnvouched = requesterOf(everything);
    assert.deepEqual(viaUnvouched, {
      kind: 'user',
      bearer: READER,
      via: 'session',
      issuedAt: 1700000000,
      limits: {},
    });
    delete everything.unvouchedSession;
    assert.strictEqual(requesterOf(everything).kind, 'user');
    delete everything.authenticatedUser;
    delete everything.principal;
    assert.strictEqual(requesterOf(everything).kind, 'anonymous');
    delete everything.anonymous;
    delete everything.anonymousCaller;
    assert.strictEqual(requesterOf(everything).kind, 'unidentified');
  },

  'a call with no credential is anonymous': async (assert) => {
    assert.deepEqual(requesterOf(context({ anonymous: true })), {
      kind: 'anonymous',
    });
  },

  'an admitted anonymous caller carries its address': async (assert) => {
    let requester = requesterOf(
      context({ anonymous: true, anonymousCaller: anonymousCaller() }),
    );
    assert.deepEqual(requester, { kind: 'anonymous', address: '203.0.113.7' });
    assert.strictEqual(
      describeRequester(requester),
      'anonymous at 203.0.113.7',
    );
  },

  'a call with no credential a private realm refused is anonymous': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        coarseAllowed: false,
        coarseRefusal: declined(
          'acl-unauthenticated',
          'Missing Authorization header',
        ),
      }),
    );
    assert.deepEqual(requester, { kind: 'anonymous' });
  },

  'a caller the policy admitted to a private realm is anonymous at its address':
    async (assert) => {
      // The admission path sets the admitted caller on the context the ACL
      // declined, and nothing else.
      let requester = requesterOf(
        context({
          coarseAllowed: false,
          coarseRefusal: declined(
            'acl-unauthenticated',
            'Missing Authorization header',
          ),
          coarseReadAllowed: false,
          anonymousCaller: anonymousCaller(),
        }),
      );
      assert.deepEqual(requester, {
        kind: 'anonymous',
        address: '203.0.113.7',
      });
    },

  'an admitted anonymous caller with no address is anonymous': async (
    assert,
  ) => {
    let requester = requesterOf(
      context({
        anonymous: true,
        anonymousCaller: anonymousCaller({ clientIP: null }),
      }),
    );
    assert.deepEqual(requester, { kind: 'anonymous' });
  },

  'a credential that failed on a public read is unidentified': async (
    assert,
  ) => {
    // The public path leaves both identity fields unset for a token that
    // failed to verify, and for an assume-user header it cannot honour.
    assert.deepEqual(requesterOf(context({ coarseAllowed: true })), {
      kind: 'unidentified',
    });
  },

  // The kind of the ACL's declines (`kindOfDeclined`)

  'the ACL refusing nobody is unauthenticated': async (assert) => {
    assert.strictEqual(
      kindOfDeclined(
        declined('acl-unauthenticated', 'Missing Authorization header'),
        'read',
      ),
      'unauthenticated',
    );
  },

  'the ACL refusing a known user is insufficient': async (assert) => {
    assert.strictEqual(
      kindOfDeclined(
        declined(
          'acl-insufficient',
          'Insufficient permissions to perform this action',
        ),
        'write',
      ),
      'insufficient',
    );
  },

  'the ACL refusing administration is final, whoever asked': async (assert) => {
    assert.strictEqual(
      kindOfDeclined(
        declined(
          'acl-insufficient',
          'Insufficient permissions to perform this action',
        ),
        'administer',
      ),
      'final',
    );
    assert.strictEqual(
      kindOfDeclined(
        declined('acl-unauthenticated', 'Missing Authorization header'),
        'administer',
      ),
      'final',
    );
  },

  // The kind of a thrown refusal class (`declinedOfThrown`, `kindOfDeclined`)

  'a credential the realm cannot accept is final': async (assert) => {
    assert.strictEqual(
      kindOfThrown(new AuthenticationError('Token invalid'), 'read'),
      'final',
    );
    assert.strictEqual(
      kindOfThrown(new AuthenticationError('Session revoked'), 'read'),
      'final',
    );
    assert.strictEqual(
      kindOfThrown(
        new AuthorizationError('This OAuth token does not allow this action'),
        'write',
      ),
      'final',
    );
    assert.strictEqual(
      kindOfThrown(
        new AuthorizationError('Delegated sessions are read-only'),
        'write',
      ),
      'final',
    );
  },

  'the archived seal is final': async (assert) => {
    assert.strictEqual(
      kindOfThrown(new ArchivedRealmError('Realm is archived'), 'write'),
      'final',
    );
  },

  'an error that is no refusal has no kind': async (assert) => {
    assert.strictEqual(kindOfThrown(new Error('boom'), 'read'), undefined);
    assert.strictEqual(kindOfThrown(undefined, 'read'), undefined);
    assert.strictEqual(kindOfThrown('Token invalid', 'read'), undefined);
  },

  // Refusal values

  'a refusal keeps the requester it refused and the user it acted as': async (
    assert,
  ) => {
    let clearance = cleared(
      {
        authenticatedUser: READER,
        principal: READER,
        coarseAllowed: false,
        coarseRefusal: declined(
          'acl-insufficient',
          'Insufficient permissions to perform this action',
        ),
        coarseReadAllowed: true,
      },
      'write',
      sessionUser(READER),
    );
    assert.notStrictEqual(clearance.coarse, 'allowed');
    let kind =
      typeof clearance.coarse === 'string' ? undefined : clearance.coarse.kind;
    assert.strictEqual(kind, 'insufficient');
    let refusal: Refusal = {
      refusal: true,
      kind: kind!,
      reason: { code: 'forbidden' },
      requester: clearance.requester,
      effectiveUser: clearance.effectiveUser,
      message: 'no',
    };
    assert.deepEqual(refusal.requester, {
      kind: 'user',
      bearer: READER,
      via: 'session',
      limits: {},
    });
    assert.strictEqual(refusal.effectiveUser, READER);
    assert.true(isRefusal(refusal));
  },

  'isRefusal tells a refusal from a result that looks like one': async (
    assert,
  ) => {
    assert.false(isRefusal({ kind: 'user', bearer: WRITER }));
    assert.false(isRefusal({ kind: 'final', message: 'no' }));
    assert.false(
      isRefusal({
        kind: 'final',
        requester: { kind: 'anonymous' },
        message: 'no',
      }),
      'a refusal names its reason',
    );
    assert.false(
      isRefusal({
        kind: 'final',
        reason: { code: 'no-such-reason' },
        requester: { kind: 'anonymous' },
        message: 'no',
      }),
      'a reason is one of the known codes',
    );
    assert.false(isRefusal(null));
    assert.false(isRefusal('final'));
    assert.false(
      isRefusal({
        kind: 'final',
        requester: { kind: 'anonymous' },
        message: 'no',
      }),
      "a result with a refusal's keys but no mark is a result",
    );
    assert.false(
      isRefusal({ refusal: true, kind: 'user', message: 'no' }),
      'the mark alone is not enough: the kind must be a refusal kind',
    );
    assert.true(
      isRefusal({
        refusal: true,
        kind: 'final',
        reason: { code: 'archived' },
        requester: { kind: 'anonymous' },
        message: 'no',
      }),
    );
  },

  // clearanceFrom

  'an allowed call clears at its level with the rows it was judged against':
    async (assert) => {
      let clearance = cleared(
        {
          authenticatedUser: WRITER,
          principal: WRITER,
          coarseAllowed: true,
        },
        'write',
        sessionUser(WRITER),
      );
      let expected = mint<Clearance>({
        requester: { kind: 'user', bearer: WRITER, via: 'session', limits: {} },
        effectiveUser: WRITER,
        principal: WRITER,
        level: 'write',
        transport: 'http',
        coarse: 'allowed',
        rows: ROWS,
        gateInputs: {
          caller: { kind: 'user', actor: WRITER },
          coarseDeclined: 'none',
        },
      });
      assert.deepEqual(clearance, expected);
    },

  'a realm-internal call is unjudged': async (assert) => {
    let clearance = cleared({}, 'read', { kind: 'realm-internal' });
    assert.strictEqual(clearance.coarse, 'unjudged');
    assert.deepEqual(clearance.requester, { kind: 'realm-internal' });
    assert.strictEqual(clearance.effectiveUser, undefined);
    assert.deepEqual(clearance.gateInputs, {
      caller: { kind: 'anonymous' },
      coarseDeclined: 'none',
    });
  },

  'a call the ACL declined for nobody is declined for everything': async (
    assert,
  ) => {
    let refusal = declined(
      'acl-unauthenticated',
      'Missing Authorization header',
    );
    let clearance = cleared(
      {
        anonymous: true,
        coarseAllowed: false,
        coarseRefusal: refusal,
      },
      'read',
      { kind: 'anonymous' },
    );
    assert.deepEqual(clearance.coarse, {
      declined: 'all',
      kind: 'unauthenticated',
      refusal,
    });
    assert.deepEqual(clearance.requester, { kind: 'anonymous' });
    assert.deepEqual(clearance.gateInputs, {
      caller: { kind: 'anonymous' },
      coarseDeclined: 'all',
    });
  },

  'a reader the ACL declined for writing is declined for writes only': async (
    assert,
  ) => {
    let refusal = declined(
      'acl-insufficient',
      'Insufficient permissions to perform this action',
    );
    let clearance = cleared(
      {
        authenticatedUser: READER,
        coarseAllowed: false,
        coarseRefusal: refusal,
        coarseReadAllowed: true,
      },
      'write',
      sessionUser(READER),
    );
    assert.deepEqual(clearance.coarse, {
      declined: 'writes',
      kind: 'insufficient',
      refusal,
    });
    assert.strictEqual(clearance.effectiveUser, READER);
    assert.deepEqual(clearance.gateInputs, {
      caller: { kind: 'user', actor: READER },
      coarseDeclined: 'writes',
    });
  },

  'a declined administer call is final, whoever asked': async (assert) => {
    let insufficient = declined(
      'acl-insufficient',
      'Insufficient permissions to perform this action',
    );
    let writer = cleared(
      {
        authenticatedUser: WRITER,
        coarseAllowed: false,
        coarseRefusal: insufficient,
      },
      'administer',
      sessionUser(WRITER),
    );
    assert.deepEqual(writer.coarse, {
      declined: 'all',
      kind: 'final',
      refusal: insufficient,
    });
    assert.strictEqual(writer.level, 'administer');
    let unauthenticated = declined(
      'acl-unauthenticated',
      'Missing Authorization header',
    );
    let nobody = cleared(
      {
        anonymous: true,
        coarseAllowed: false,
        coarseRefusal: unauthenticated,
      },
      'administer',
      { kind: 'anonymous' },
    );
    assert.deepEqual(nobody.coarse, {
      declined: 'all',
      kind: 'final',
      refusal: unauthenticated,
    });
  },

  'the deferred seal, the run and the anonymous caller pass through': async (
    assert,
  ) => {
    let seal = new ArchivedRealmError('Realm is archived');
    let caller = anonymousCaller();
    let run = {
      runId: 'run-1',
      attempt: 1,
      automationId: 'auto-1' as RealmResourceIdentifier,
      actsAs: WRITER,
      readOnly: false,
      ownRealm: true,
      realm: REALM,
      writesCap: 10,
    };
    let sealed = cleared(
      {
        anonymous: true,
        anonymousCaller: caller,
        coarseAllowed: false,
        coarseRefusal: declined('acl-unauthenticated', 'Missing'),
        archivedSeal: seal,
      },
      'read',
      { kind: 'anonymous' },
    );
    assert.strictEqual(sealed.seal, seal);
    assert.strictEqual(sealed.anonymousCaller, caller);
    assert.false(
      'seal' in sealed.gateInputs,
      "the seal is the clearance's, not a gate input",
    );
    assert.strictEqual(sealed.gateInputs.anonymousRequest, caller.request);
    let admitted = cleared(
      {
        automationRun: run,
        authenticatedUser: WRITER,
        coarseAllowed: true,
      },
      'write',
      { kind: 'run', bearer: WRITER, run: { id: 'run-1', attempt: 1 } },
    );
    assert.strictEqual(admitted.run, run);
    assert.deepEqual(
      admitted.requester,
      {
        kind: 'run',
        bearer: WRITER,
        run: {
          id: 'run-1',
          attempt: 1,
          automationId: 'auto-1' as RealmResourceIdentifier,
        },
      },
      'the run names the card its row was read for, which Clear resolved',
    );
  },

  'a declined context without its refusal is an error, not a verdict': async (
    assert,
  ) => {
    assert.throws(
      () => cleared({ coarseAllowed: false }, 'read', { kind: 'anonymous' }),
      /carries no coarse refusal/,
    );
    assert.throws(
      () =>
        cleared(
          {
            coarseAllowed: false,
            coarseRefusal: declined(
              'authentication',
              'Token invalid',
            ) as unknown as AclDeclined,
          },
          'read',
          { kind: 'anonymous' },
        ),
      /one of the ACL's own decisions, not authentication/,
    );
  },

  'a clearance names the requester Clear was given, without its credential':
    async (assert) => {
      let presented: UserRequester = {
        ...sessionUser(WRITER),
        issuedAt: 1700000000,
        assumes: READER,
        session: {
          user: WRITER,
          realm: REALM,
          sessionRoom: '!room:example.test',
          permissions: ['read'],
          iat: 1700000000,
          exp: 1800000000,
        } as unknown as UserRequester['session'],
      };
      let clearance = cleared(
        { authenticatedUser: READER, coarseAllowed: true },
        'read',
        presented,
      );
      assert.deepEqual(
        clearance.requester,
        { ...sessionUser(WRITER), issuedAt: 1700000000 },
        'the requester is the user who presented the session, as Identify found them',
      );
      assert.strictEqual(
        clearance.effectiveUser,
        READER,
        'the assumed user is the effective user',
      );
    },

  "an OAuth caller's clearance carries the ceiling Clear found": async (
    assert,
  ) => {
    let clearance = cleared(
      {
        authenticatedUser: WRITER,
        coarseAllowed: true,
        oauthCaller: {
          user: WRITER,
          clientId: 'client-1',
          scopes: ['boxel:read'],
          permissionCeiling: 'read',
        } as unknown as NonNullable<ClearanceDraft['oauthCaller']>,
      },
      'read',
      {
        kind: 'user',
        bearer: WRITER,
        via: 'oauth',
        oauth: {
          clientId: 'client-1',
          scopes: ['boxel:read'],
          grant: { id: 'grant-1', userId: 'user-1' },
          resourceScopes: RESOURCE_SCOPES,
        },
        limits: {},
      },
    );
    assert.deepEqual(clearance.requester, {
      kind: 'user',
      bearer: WRITER,
      via: 'oauth',
      oauth: {
        clientId: 'client-1',
        scopes: ['boxel:read'],
        resourceScopes: RESOURCE_SCOPES,
      },
      limits: { ceiling: 'read' },
    });
  },

  "a capture-URL token's call reads as the token's user": async (assert) => {
    let clearance = cleared(
      { authenticatedUser: READER, coarseAllowed: true },
      'read',
      { kind: 'anonymous' },
      READER,
    );
    assert.deepEqual(clearance.requester, sessionUser(READER));
    assert.strictEqual(clearance.effectiveUser, READER);
  },

  'a caller the policy admitted without a session is anonymous at its address':
    async (assert) => {
      let caller = anonymousCaller();
      let clearance = cleared(
        {
          anonymousCaller: caller,
          coarseAllowed: false,
          coarseRefusal: declined('acl-unauthenticated', 'Missing'),
        },
        'read',
        { kind: 'unidentified' },
      );
      assert.deepEqual(clearance.requester, {
        kind: 'anonymous',
        address: caller.clientIP!,
      });
    },
} as SharedTests<{}>);

export default tests;
