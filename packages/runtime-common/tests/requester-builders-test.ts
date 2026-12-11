import type { SharedTests } from '../helpers/index.ts';
import type { CaptureURLTokenClaims } from '../capture-url-token.ts';
import type {
  OAuthLookupResult,
  OAuthScope,
} from '../oauth-route-admission.ts';
import { RealmPaths } from '../paths.ts';
import {
  requesterFromRequest,
  type IdentifyDeps,
  type IdentifyOAuthDeps,
  type Requester,
  type VerifiedSession,
} from '../realm-procedures/requester.ts';

const REALM = 'http://realm.test/private/';
const SERVER = 'example.test';
const READER = `@reader-user:${SERVER}`;
const ASSUMED = `@assumed-user:${SERVER}`;
const CAPTURER = `@capture-user:${SERVER}`;
// The scopes of the realm's own OAuth resource, which an access token
// presented to it is held to.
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
// Read when a token is built, not when the module loads, since a long run
// would see a token built from a load-time clock as expired.
const now = () => Math.floor(Date.now() / 1000);

// A token whose payload carries `claims`, shaped as a JWT so each family's
// recogniser reads it; the fake verifiers below decide whether it verifies.
function jwt(claims: Record<string, unknown>): string {
  let encode = (value: unknown) =>
    btoa(JSON.stringify(value))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`;
}

class TokenExpiredError extends Error {
  expiredAt = new Date(0);
}
class JsonWebTokenError extends Error {}

interface Fake extends IdentifyDeps {
  sessions: Map<string, VerifiedSession>;
  runs: Map<string, VerifiedSession>;
  captures: Map<string, CaptureURLTokenClaims & { iat: number; exp: number }>;
  expired: Set<string>;
  rejected: Map<string, string>;
  verifiedSessions: number;
}

// What Identify verifies with, as maps of the tokens that verify: any other
// token is invalid, one in `expired` has expired, and one in `rejected`
// verified as a JWT but is no session, for the reason given.
function deps(): Fake {
  let fake: Fake = {
    paths: new RealmPaths(new URL(REALM)),
    sessions: new Map(),
    runs: new Map(),
    captures: new Map(),
    expired: new Set(),
    rejected: new Map(),
    verifiedSessions: 0,
    verifySession(token, reject) {
      fake.verifiedSessions++;
      return verify(fake, fake.sessions, token, reject);
    },
    verifyRunToken: (token) => verify(fake, fake.runs, token),
    verifyCaptureToken: (token) => verify(fake, fake.captures, token),
  };
  return fake;
}

function verify<T>(
  fake: Fake,
  tokens: Map<string, T>,
  token: string,
  reject?: (reason: string) => void,
): T {
  if (fake.expired.has(token)) {
    throw new TokenExpiredError('jwt expired');
  }
  let reason = fake.rejected.get(token);
  if (reason !== undefined) {
    reject?.(reason);
    throw new Error('rejected');
  }
  let claims = tokens.get(token);
  if (!claims) {
    throw new JsonWebTokenError('invalid signature');
  }
  return claims;
}

function oauth(
  tokens: Record<string, OAuthLookupResult>,
  info: string[] = [],
): IdentifyOAuthDeps {
  return {
    resource: {
      scopes: RESOURCE_SCOPES,
      resolve: async (token) =>
        tokens[token] ?? { ok: false, reason: 'unknown token' },
      resolveGrant: async () => ({ ok: false, reason: 'grant gone' }),
    },
    verifyTabToken: () => undefined,
    info: (message) => info.push(message),
  };
}

function session(user: string, extra: Partial<VerifiedSession> = {}) {
  let iat = now();
  return {
    user,
    realm: REALM,
    permissions: ['read'],
    sessionRoom: 'room',
    iat,
    exp: iat + 60,
    ...extra,
  } as unknown as VerifiedSession;
}

function request(
  path: string,
  headers: Record<string, string> = {},
  init: RequestInit = {},
): Request {
  return new Request(new URL(path, REALM), { headers, ...init });
}

async function identify(
  req: Request,
  fake: Fake,
  opts: { isLocal?: boolean; automation?: boolean } = {},
): Promise<Requester> {
  return await requesterFromRequest(
    req,
    { isLocal: opts.isLocal ?? false, automation: opts.automation ?? false },
    fake,
  );
}

const tests = Object.freeze({
  'a call with no credential is anonymous': async (assert) => {
    assert.deepEqual(await identify(request('card'), deps()), {
      kind: 'anonymous',
    });
  },

  'a session that verifies is the user it names': async (assert) => {
    let fake = deps();
    fake.sessions.set('reader-token', session(READER));
    let identified = await identify(
      request('card', { Authorization: 'Bearer reader-token' }),
      fake,
    );
    assert.strictEqual(identified.kind, 'user');
    if (identified.kind === 'user') {
      assert.strictEqual(identified.bearer, READER);
      assert.strictEqual(identified.via, 'session');
      assert.deepEqual(identified.limits, {});
    }
    assert.strictEqual(fake.verifiedSessions, 1, 'verified once');
  },

  'a session carries the assume-user header and its delegated realm': async (
    assert,
  ) => {
    let fake = deps();
    fake.sessions.set(
      'delegated-token',
      session(READER, { delegated: true, realm: 'http://realm.test/private' }),
    );
    let identified = await identify(
      request('card', {
        Authorization: 'Bearer delegated-token',
        'X-Boxel-Assume-User': ASSUMED,
      }),
      fake,
    );
    assert.strictEqual(identified.kind, 'user');
    if (identified.kind === 'user') {
      assert.strictEqual(identified.via, 'delegated');
      assert.strictEqual(identified.assumes, ASSUMED);
      assert.deepEqual(identified.limits, { boundRealm: REALM });
    }
  },

  'an expired, invalid or rejected session is unidentified, with why': async (
    assert,
  ) => {
    let fake = deps();
    fake.expired.add('old-token');
    fake.rejected.set('odd-token', 'carries realmAuthority out of place');
    let failureOf = async (token: string) => {
      let identified = await identify(
        request('card', { Authorization: `Bearer ${token}` }),
        fake,
      );
      return identified.kind === 'unidentified'
        ? identified.failure?.kind
        : identified.kind;
    };
    assert.strictEqual(await failureOf('old-token'), 'expired');
    assert.strictEqual(await failureOf('forged-token'), 'invalid');
    assert.strictEqual(await failureOf('odd-token'), 'rejected');
  },

  'a diagnostic or render session presents as its family, verified or not':
    async (assert) => {
      let fake = deps();
      let diagnostic = jwt({ user: READER, diagnostic: { scope: 'x' } });
      let identified = await identify(
        request('card', { Authorization: `Bearer ${diagnostic}` }),
        fake,
      );
      assert.strictEqual(identified.kind, 'unidentified');
      if (identified.kind === 'unidentified') {
        assert.strictEqual(identified.presentsAs, 'diagnostic');
      }
    },

  'a run token is the run it names, and only on a run call': async (assert) => {
    let fake = deps();
    let token = jwt({ run: {} });
    let iat = now();
    fake.runs.set(token, {
      user: READER,
      realm: REALM,
      iat,
      exp: iat + 60,
      run: {
        id: 'run-1',
        attempt: 2,
        readRealms: [REALM],
        grantedRealms: [REALM],
        writeRealms: [],
        writesCap: 0,
      },
    } as unknown as VerifiedSession);
    let req = () => request('card', { Authorization: `Bearer ${token}` });
    let run = await identify(req(), fake, { automation: true });
    assert.strictEqual(run.kind, 'run');
    if (run.kind === 'run') {
      assert.strictEqual(run.bearer, READER);
      assert.deepEqual(run.run, { id: 'run-1', attempt: 2 });
    }
    let malformed = jwt({ run: 'no' });
    fake.runs.set(malformed, { user: READER } as unknown as VerifiedSession);
    let broken = await identify(
      request('card', { Authorization: `Bearer ${malformed}` }),
      fake,
      { automation: true },
    );
    assert.deepEqual(broken, {
      kind: 'unidentified',
      failure: { kind: 'malformed' },
    });
    assert.deepEqual(
      await identify(request('card'), fake, { automation: true }),
      { kind: 'anonymous' },
      'a run call with no token is anonymous',
    );
  },

  'an OAuth access token is the caller the lookup finds, or refused as a value':
    async (assert) => {
      let fake = deps();
      fake.oauth = oauth({
        boxel_at_good: {
          ok: true,
          caller: {
            user: READER,
            userId: 'user-1',
            grantId: 'grant-1',
            clientId: 'client-1',
            scopes: ['boxel:read'],
            grantCreatedAt: 100,
          },
        },
      });
      let ok = await identify(
        request('card', { Authorization: 'Bearer boxel_at_good' }),
        fake,
      );
      assert.strictEqual(ok.kind, 'user');
      if (ok.kind === 'user') {
        assert.strictEqual(ok.via, 'oauth');
        assert.strictEqual(ok.issuedAt, 100);
        assert.deepEqual(ok.oauth, {
          clientId: 'client-1',
          scopes: ['boxel:read'],
          grant: { id: 'grant-1', userId: 'user-1' },
          resourceScopes: RESOURCE_SCOPES,
        });
      }
      let refused = await identify(
        request('card', { Authorization: 'Bearer boxel_at_bad' }),
        fake,
      );
      assert.deepEqual(refused, {
        kind: 'unidentified',
        failure: {
          kind: 'oauth',
          reason: { code: 'token-refused' },
          message: 'unknown token',
        },
      });
      let inQuery = await identify(request('card?access_token=x'), fake);
      assert.strictEqual(
        inQuery.kind === 'unidentified' && inQuery.failure?.kind === 'oauth'
          ? inQuery.failure.reason.code
          : undefined,
        'token-not-in-header',
      );
      let inBody = await identify(
        request(
          'card',
          { 'Content-Type': 'application/x-www-form-urlencoded' },
          { method: 'POST', body: 'access_token=x' },
        ),
        fake,
      );
      assert.strictEqual(
        inBody.kind === 'unidentified' && inBody.failure?.kind === 'oauth'
          ? inBody.failure.reason.code
          : undefined,
        'token-not-in-header',
      );
    },

  'a JWT in a realm that takes OAuth tokens is judged as a session': async (
    assert,
  ) => {
    let fake = deps();
    fake.oauth = oauth({});
    let token = jwt({ user: READER });
    fake.sessions.set(token, session(READER));
    let identified = await identify(
      request('card', { Authorization: `Bearer ${token}` }),
      fake,
    );
    assert.strictEqual(identified.kind, 'user');
    if (identified.kind === 'user') {
      assert.strictEqual(identified.via, 'session');
    }
  },

  'a capture-URL token sits beside the call’s other credential': async (
    assert,
  ) => {
    let fake = deps();
    let iat = now();
    fake.captures.set('capture-token', {
      user: CAPTURER,
      realm: REALM,
      scope: 'read-capture',
      url: '_capture/a.png',
      iat,
      exp: iat + 60,
    } as CaptureURLTokenClaims & { iat: number; exp: number });
    fake.sessions.set('reader-token', session(READER));
    let identified = await identify(
      request('_capture/a.png?token=capture-token', {
        Authorization: 'Bearer reader-token',
      }),
      fake,
    );
    assert.strictEqual(identified.kind, 'capture');
    if (identified.kind === 'capture') {
      assert.true(identified.token.verified, 'the token verified');
      assert.strictEqual(
        identified.token.verified ? identified.token.claims.user : undefined,
        CAPTURER,
      );
      assert.strictEqual(identified.presented.kind, 'user');
      assert.strictEqual(
        identified.url,
        `${REALM}_capture/a.png?token=capture-token`,
      );
    }
  },

  'a capture-URL token that does not verify still sits beside the call': async (
    assert,
  ) => {
    let identified = await identify(
      request('_capture/a.png?token=forged'),
      deps(),
    );
    assert.strictEqual(identified.kind, 'capture');
    if (identified.kind === 'capture') {
      assert.deepEqual(identified.token, {
        verified: false,
        failure: 'Error: invalid signature',
      });
      assert.deepEqual(identified.presented, { kind: 'anonymous' });
    }
  },

  'only a GET of a capture path carries a capture-URL token, and never a run or the realm itself':
    async (assert) => {
      let fake = deps();
      assert.deepEqual(
        await identify(request('card?token=x'), fake),
        { kind: 'anonymous' },
        'not a capture path',
      );
      assert.deepEqual(
        await identify(
          request('_capture/a.png?token=x', {}, { method: 'HEAD' }),
          fake,
        ),
        { kind: 'anonymous' },
        'not a GET',
      );
      assert.deepEqual(
        await identify(request('_capture/a.png'), fake),
        { kind: 'anonymous' },
        'no token',
      );
      assert.deepEqual(
        await identify(request('_capture/a.png?token=x'), fake, {
          automation: true,
        }),
        { kind: 'anonymous' },
        'a run call',
      );
      assert.deepEqual(
        await identify(request('_capture/a.png?token=x'), fake, {
          isLocal: true,
        }),
        { kind: 'realm-internal' },
        'the realm itself',
      );
    },

  'a realm-internal call carries the session it was given': async (assert) => {
    let fake = deps();
    fake.sessions.set('reader-token', session(READER));
    let identified = await identify(
      request('card', { Authorization: 'Bearer reader-token' }),
      fake,
      { isLocal: true },
    );
    assert.strictEqual(identified.kind, 'realm-internal');
    if (identified.kind === 'realm-internal') {
      assert.strictEqual(identified.credential?.kind, 'user');
    }
  },
} as SharedTests<{}>);

export default tests;
