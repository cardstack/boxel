import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { md5 } from 'super-fast-md5';
import {
  LINT_FILENAME_HEADER,
  SupportedMimeType,
  archiveRealm,
  encodeLintFilename,
  createAutomationRun,
  insertPermissions,
  ri,
  rri,
  startAutomationRunAttempt,
} from '@cardstack/runtime-common';
import { CLIENT_IP_HEADER } from '@cardstack/runtime-common/anonymous-access';
import { CardError } from '@cardstack/runtime-common/error';
import { carriesRunToken } from '@cardstack/runtime-common/run-token';
import { AuthorizationError } from '@cardstack/runtime-common/router';
import {
  defineProcedure,
  noLimits,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  RealmProcedure,
  RealmTarget,
} from '@cardstack/runtime-common/realm-procedures/procedure';
import { LIST_DIRECTORY } from '@cardstack/runtime-common/realm-procedures/procedures/list-directory';
import type { Cleared, Realm } from '@cardstack/runtime-common/realm';
import { isRefused } from '@cardstack/runtime-common/realm';
import type {
  Clearance,
  Level,
} from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  isRefusal,
  type AclDeclined,
  type Refusal,
  type RefusalKind,
  type RefusalReasonCode,
  type ShownAs,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset.ts';
import {
  createAutomationRunToken,
  realmConfigCardJSON,
  realmSecretSeed,
  testRealmServerMatrixUserId,
} from '../helpers/index.ts';
import { mintRunCommitApplyToken, mintRunToken } from '../../lib/run-token.ts';
import { NodeAdapter } from '../../node-realm.ts';
import {
  isRealmRefusal,
  type AtomicWriteOperation,
} from '@cardstack/mcp-server/src/realm-access';
import { refusalFromHttpResponse } from '@cardstack/runtime-common/realm-procedures/http';
import {
  connectorRefusal,
  inProcessRealmAccess,
} from '../../lib/mcp-realm-access.ts';
import { resolveOAuthAccessToken } from '../../lib/oauth-provider/lookup.ts';
import {
  MCP_RESOURCE_PATH,
  buildRegistry,
  oauthIssuer,
  type OAuthResource,
} from '../../lib/oauth-provider/registry.ts';
import { resourcePath } from '../../lib/oauth-provider/resource.ts';
import { requesterFromOAuthCaller } from '../../realm-procedures/requester.ts';
import { insertBoxelApiAccessToken } from '../server-endpoints/helpers.ts';
import { inProcessHostFor } from '../helpers/workspace-list.ts';
import { warmLintThread } from '../helpers/lint-thread.ts';
import {
  credentials,
  mintTokens,
  prepareCredentials,
  setupMatrixServer,
  OWNER,
  READER,
  REVOKED,
  STRANGER,
  WRITER,
  REALM_KINDS,
  realmSession,
  realmURLOf,
  type Credential,
  type MatrixServer,
  type MintedTokens,
  type Probe,
  type RealmKind,
} from '../refusal-matrix/harness.ts';

// Clear (`clearRealmCall`) is the one place the realm admits or refuses a call
// (ADR 056 §1.1), and it answers with an Outcome: the clearance the call runs
// under, or a refusal as a value (§1.2). These tests call it directly, with
// the refusal matrix's realms and credentials, and assert the values: which
// kind of refusal, for which reason, naming which requester and which user,
// and for a cleared call what the clearance records. The bytes each outcome
// becomes are the matrix's to pin (`refusal-matrix/realm-test.ts`); the
// mapping from one to the other is `realm-refusal-http-test.ts`'s.

// A probe for each posture the pipeline treats a route by, at the level it
// asks for (see `realm-test.ts` for the full set).
const CARD_READ: Probe = {
  label: 'GET card+json',
  method: 'GET',
  path: '/person-1',
  accept: SupportedMimeType.CardJson,
};
const CARD_WRITE: Probe = {
  label: 'POST card+json',
  method: 'POST',
  path: '/',
  accept: SupportedMimeType.CardJson,
  body: 'not json',
};
// The ACL's own decision, consumed by nothing.
const MTIMES: Probe = {
  label: 'GET /_mtimes',
  method: 'GET',
  path: '/_mtimes',
  accept: SupportedMimeType.Mtimes,
};
const INVALIDATE: Probe = {
  label: 'POST /_invalidate',
  method: 'POST',
  path: '/_invalidate',
  accept: SupportedMimeType.JSONAPI,
  body: 'not json',
};
// Coarse read only: a `HEAD` the ACL lets through whoever sends it, of the
// one path that names no grantable bytes, so no grant could admit a
// non-reader to it (a `HEAD` of a file's bytes is the byte route's to
// decide, and every other path names a file, since the realm drops a
// trailing slash).
const SOURCE_HEAD: Probe = {
  label: 'HEAD card+source of the realm root',
  method: 'HEAD',
  path: '/',
  accept: SupportedMimeType.CardSource,
};
// Coarse read only, and consumes nothing: a read the ACL refuses a stranger,
// which a realm with a policy words as a not-found.
const DIRECTORY: Probe = {
  label: 'GET directory listing',
  method: 'GET',
  path: '/person/',
  accept: SupportedMimeType.DirectoryListing,
};
const DISCOVERY_HEAD: Probe = {
  label: 'HEAD discovery',
  method: 'HEAD',
  path: '/person-1',
  accept: SupportedMimeType.JSON,
};
// The two routes that ask again after Clear: a card `HEAD` asks whether its
// caller may read, and the capability check whether it may write.
const CARD_HEAD: Probe = {
  label: 'HEAD card+json',
  method: 'HEAD',
  path: '/person-1',
  accept: SupportedMimeType.CardJson,
};
const CAPABILITIES: Probe = {
  label: 'POST /_capabilities',
  method: 'POST',
  path: '/_capabilities',
  accept: SupportedMimeType.JSON,
  contentType: SupportedMimeType.JSON,
  body: JSON.stringify({ checks: [] }),
};
const SEARCH: Probe = {
  label: 'QUERY /_search',
  method: 'QUERY',
  path: '/_search',
  accept: SupportedMimeType.CardJson,
  body: 'not json',
};
const AUTOMATIONS: Probe = {
  label: 'GET /_automations',
  method: 'GET',
  path: '/_automations',
  accept: SupportedMimeType.JSON,
};
const PERMISSIONS: Probe = {
  label: 'GET /_permissions',
  method: 'GET',
  path: '/_permissions',
  accept: SupportedMimeType.JSON,
};
const READINESS: Probe = {
  label: 'GET /_readiness-check',
  method: 'GET',
  path: '/_readiness-check',
  accept: SupportedMimeType.RealmInfo,
};
const CAPTURE: Probe = {
  label: 'GET /_capture/',
  method: 'GET',
  path: '/_capture/person-1',
  accept: 'image/png',
};
const ATOMIC: Probe = {
  label: 'POST /_atomic',
  method: 'POST',
  path: '/_atomic',
  accept: SupportedMimeType.JSONAPI,
  body: '{}',
};

// What a test reads off an outcome: enough to say what was decided and about
// whom, in one comparable value.
interface Seen {
  outcome: 'cleared' | 'refused';
  kind?: RefusalKind;
  code?: RefusalReasonCode;
  // What Disclose shows the refusal as, where it masks it.
  shown?: ShownAs['as'];
  // The scopes an OAuth refusal says would do.
  scope?: string[];
  requester: string;
  effectiveUser?: string;
  // A cleared call: the ACL's verdict, and what the clearance holds.
  coarse?: string;
  run?: 'with-card';
  anonymous?: true;
  seal?: true;
}

function requesterLabel(outcome: Clearance | Refusal): string {
  let { requester } = outcome;
  switch (requester.kind) {
    case 'user':
      return `user:${requester.via}:${requester.bearer}`;
    case 'run':
      return `run:${requester.bearer}${requester.run.automationId ? ':with-card' : ''}`;
    case 'anonymous':
      return 'anonymous';
    default:
      return requester.kind;
  }
}

function seen(cleared: Cleared): Seen {
  let { outcome } = cleared;
  if (isRefused(cleared)) {
    let { reason } = cleared.outcome;
    return {
      outcome: 'refused',
      kind: cleared.outcome.kind,
      code: reason.code,
      ...(cleared.outcome.shown ? { shown: cleared.outcome.shown.as } : {}),
      ...('scope' in reason ? { scope: reason.scope } : {}),
      requester: requesterLabel(outcome),
      ...(outcome.effectiveUser
        ? { effectiveUser: outcome.effectiveUser }
        : {}),
    };
  }
  let clearance = cleared.outcome;
  let coarse =
    typeof clearance.coarse === 'string'
      ? clearance.coarse
      : `declined ${clearance.coarse.declined} (${clearance.coarse.kind})`;
  return {
    outcome: 'cleared',
    requester: requesterLabel(outcome),
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    coarse,
    ...(clearance.run?.automationId ? { run: 'with-card' } : {}),
    ...(clearance.anonymousCaller ? { anonymous: true } : {}),
    ...(clearance.seal ? { seal: true } : {}),
  };
}

module(`realm-endpoints/${basename(import.meta.filename)}`, function (hooks) {
  setupCatalogTestSubset(hooks);
  let matrix = setupMatrixServer(hooks, import.meta.filename);
  let started: MatrixServer;
  let tokens: MintedTokens;
  let byLabel: Map<string, Credential>;

  hooks.before(async function () {
    await prepareCredentials();
  });

  hooks.beforeEach(async function () {
    started = matrix.current();
    tokens = await mintTokens(started);
    byLabel = new Map(credentials(tokens).map((c) => [c.label, c]));
  });

  function credential(label: string): Credential {
    let found = byLabel.get(label);
    if (!found) {
      throw new Error(`no credential labelled ${label}`);
    }
    return found;
  }

  // Sends `probe` to the `kind` realm as `credential` presents it, through
  // Clear alone: the entry points' only part is to tell a realm-internal
  // dispatch and a run-token call from the rest, done here as they do it.
  async function clear(
    kind: RealmKind,
    credential: Credential,
    probe: Probe,
    extraHeaders: Record<string, string> = {},
  ): Promise<Cleared> {
    let { request, headers } = await requestFor(
      kind,
      credential,
      probe,
      extraHeaders,
    );
    let cleared = await started.realms[kind].clearRequest(request, {
      isLocal: credential.realmInternal === true,
      automation: carriesRunToken(headers.Authorization ?? null),
    });
    clearedBy.set(cleared, started.realms[kind]);
    return cleared;
  }

  // The realm that cleared each call, which a test asks again (`askAgain`).
  const clearedBy = new WeakMap<Cleared, Realm>();

  // `probe` as `credential` presents it to the `kind` realm.
  async function requestFor(
    kind: RealmKind,
    credential: Credential,
    probe: Probe,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ request: Request; headers: Record<string, string> }> {
    let target = started.realms[kind];
    let url = new URL(`${target.url}${probe.path.slice(1)}`);
    let body =
      typeof probe.body === 'function' ? probe.body(target.url) : probe.body;
    let presented = (await credential.present?.(target, { url, body })) ?? {
      headers: {},
      query: {},
    };
    for (let [name, value] of Object.entries(presented.query)) {
      url.searchParams.set(name, value);
    }
    let headers: Record<string, string> = {
      ...(probe.accept ? { Accept: probe.accept } : {}),
      ...(probe.contentType ? { 'Content-Type': probe.contentType } : {}),
      // The realm server's middleware stamps every request with the caller's
      // address, which anonymous admission reads; a request handed to Clear
      // in process carries it the same way.
      [CLIENT_IP_HEADER]: '127.0.0.1',
      ...presented.headers,
      ...extraHeaders,
    };
    let request = new Request(url.href, {
      method: probe.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    return { request, headers };
  }

  async function expect(
    assert: Assert,
    cleared: Promise<Cleared>,
    expected: Seen,
    label: string,
  ) {
    assert.deepEqual(seen(await cleared), expected, label);
  }

  module('each requester state', function () {
    test('nobody', async function (assert) {
      await expect(
        assert,
        clear('private', credential('none'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        'a private realm refuses a call with no credential for want of one',
      );
      await expect(
        assert,
        clear('public', credential('none'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'allowed',
        },
        'a public realm clears it as anonymous, allowed by the ACL',
      );
      await expect(
        assert,
        clear('policy', credential('none'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'declined all (unauthenticated)',
          anonymous: true,
        },
        "a realm whose policy opens reads to callers who are not signed in admits it, with the ACL's refusal recorded for the gate",
      );
      await expect(
        assert,
        clear('policy', credential('none'), MTIMES),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        "but not on a route that does not consume the ACL's outcome",
      );
      await expect(
        assert,
        clear('public', credential('none'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        'nor to write to a public realm, which opens only its reads',
      );
    });

    test('a session', async function (assert) {
      await expect(
        assert,
        clear('private', credential('realm session: reader'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        'a reader reads',
      );
      await expect(
        assert,
        clear('private', credential('realm session: writer'), CARD_WRITE),
        {
          outcome: 'cleared',
          requester: `user:session:${WRITER}`,
          effectiveUser: WRITER,
          coarse: 'allowed',
        },
        'a writer writes',
      );
      await expect(
        assert,
        clear('private', credential('realm session: owner'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${OWNER}`,
          effectiveUser: OWNER,
          coarse: 'allowed',
        },
        'an owner reads',
      );
      await expect(
        assert,
        clear('private', credential('realm session: reader'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
        },
        'a reader asked to write is refused as a known user whose permission fell short',
      );
      await expect(
        assert,
        clear('private', credential('realm session: stranger'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        'a stranger is refused the same way in a realm with no policy',
      );
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
          coarse: 'declined all (insufficient)',
        },
        "a realm with a policy hands a stranger to it, with the ACL's refusal recorded",
      );
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), CARD_WRITE),
        {
          outcome: 'cleared',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
          coarse: 'declined all (insufficient)',
        },
        'a write too: the policy decides what the stranger may update',
      );
      // Identify verified the session before Clear judged it, so the refusal
      // names the session it refused.
      await expect(
        assert,
        clear('private', credential('realm session: revoked'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
        },
        'a revoked session is refused for good',
      );
      // A public read verifies the session's signature and nothing else, so
      // a revoked session reads there as the user it names.
      await expect(
        assert,
        clear('public', credential('realm session: revoked'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: 'allowed',
        },
        "on a public realm the read is cleared as the session's user",
      );
    });

    test("assume-user, and the realm's own user", async function (assert) {
      await expect(
        assert,
        clear(
          'private',
          credential("assume-user: realm's own user as reader"),
          CARD_READ,
        ),
        {
          outcome: 'cleared',
          requester: `user:session:${testRealmServerMatrixUserId}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        'the requester is the user who presented the session, and the call acts as the assumed user, who is the effective user',
      );
      await expect(
        assert,
        clear('private', credential("realm's own Matrix user"), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${testRealmServerMatrixUserId}`,
          effectiveUser: testRealmServerMatrixUserId,
          coarse: 'allowed',
        },
        "the realm's own user is cleared without a permission match",
      );
    });

    test('render, delegated and diagnostic sessions', async function (assert) {
      await expect(
        assert,
        clear('private', credential('render session: owner'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${OWNER}`,
          effectiveUser: OWNER,
          coarse: 'allowed',
        },
        'a render session reads as its user',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('delegated session: reader, this realm'),
          CARD_READ,
        ),
        {
          outcome: 'cleared',
          requester: `user:delegated:${READER}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        'a delegated session reads the realm it is bound to, as a delegated session',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('delegated session: reader, another realm'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:delegated:${READER}`,
          effectiveUser: READER,
        },
        'and is refused for good elsewhere, naming the session',
      );
      await expect(
        assert,
        clear('private', credential('diagnostic session: reader'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:diagnostic:${READER}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        'a diagnostic session reads as its user, marked as diagnostic',
      );
      await expect(
        assert,
        clear('private', credential('diagnostic session: reader'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `user:diagnostic:${READER}`,
          effectiveUser: READER,
        },
        'and is refused a write for good, naming the session',
      );
    });

    test('a capture-URL token, and tokens that fail', async function (assert) {
      await expect(
        assert,
        clear('private', credential('capture-URL token: reader'), CAPTURE),
        {
          outcome: 'cleared',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        'a capture-URL token clears exactly the capture it signs, as its user',
      );
      await expect(
        assert,
        clear('private', credential('capture-URL token: reader'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        'on any other path it is no credential, and the call is refused for want of one',
      );
      await expect(
        assert,
        clear('public', credential('capture-URL token: reader'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'allowed',
        },
        'so on a public realm the call falls through to the anonymous read',
      );
      await expect(
        assert,
        clear('private', credential('failed token: not a JWT'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'token-refused',
          requester: 'unidentified',
        },
        'a token that is not a JWT is refused for good as a token, naming no one',
      );
      await expect(
        assert,
        clear('private', credential('failed token: JWT-shaped'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
        },
        'a JWT that does not verify is refused for good, naming no one',
      );
      await expect(
        assert,
        clear('public', credential('failed token: JWT-shaped'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'unidentified',
          coarse: 'allowed',
        },
        'but on a public read the ACL allows the read anyway, and the clearance says the token named nobody',
      );
    });

    test('a realm-internal dispatch', async function (assert) {
      await expect(
        assert,
        clear('private', credential('realm-internal'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'realm-internal',
          coarse: 'unjudged',
        },
        'is cleared without the ACL judging it',
      );
      await expect(
        assert,
        clear('archived-private', credential('realm-internal'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'realm-internal',
          coarse: 'unjudged',
        },
        'and meets no seal',
      );
    });

    test('an OAuth token', async function (assert) {
      await expect(
        assert,
        clear('private', credential('OAuth token: boxel:read'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
          coarse: 'allowed',
        },
        'reads as the user its grant is for',
      );
      await expect(
        assert,
        clear('private', credential('OAuth token: boxel:read'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'insufficient-scope',
          scope: ['boxel:read', 'boxel:write'],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'a write past its scopes is refused for good by the route map, naming its scopes and then the ones that would do',
      );
      await expect(
        assert,
        clear(
          'public',
          credential('OAuth token: boxel:spend-credit'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'insufficient-scope',
          scope: ['boxel:spend-credit', 'boxel:read', 'boxel:write'],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'on a public realm too: OAuth admission comes before the ACL, so the public read never admits a token its scopes refuse',
      );
      await expect(
        assert,
        clear('policy', credential('OAuth token: boxel:read'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'insufficient-scope',
          scope: ['boxel:read', 'boxel:write'],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'in a realm with a policy too: the policy is never asked about a token the route map refused',
      );
      await expect(
        assert,
        clear('private', credential('OAuth token: boxel:write'), PERMISSIONS),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'ceiling-exceeded',
          scope: [],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'nothing admits administering a realm, so the refusal names no scope',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('OAuth token: boxel:spend-credit'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'insufficient-scope',
          scope: ['boxel:spend-credit', 'boxel:read', 'boxel:write'],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'a token whose scopes do not reach the route is refused for good',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('OAuth token: boxel:read, assuming the reader'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'assume-user',
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'an OAuth caller may not act as another user',
      );
      await expect(
        assert,
        clear('private', credential('OAuth tab token: capture'), CARD_WRITE),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'ceiling-exceeded',
          scope: [],
          requester: `user:tab:${OWNER}`,
          effectiveUser: OWNER,
        },
        'a capture tab token is held to its purpose: it only reads, whatever its grant holds',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('OAuth tab token: run-command'),
          CARD_WRITE,
        ),
        {
          outcome: 'cleared',
          requester: `user:tab:${OWNER}`,
          effectiveUser: OWNER,
          coarse: 'allowed',
        },
        'a run-command tab token writes as its grant allows',
      );
    });
  });

  module('run admission as one unit', function () {
    // A run-token call takes every one of run admission's checks before any
    // other, and a refusal names the run the token is for, with the
    // automation card once the run's row was read, and the person the run
    // acts as.
    test('a run in its own realm', async function (assert) {
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: this realm'),
          CARD_READ,
        ),
        {
          outcome: 'cleared',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
          coarse: 'allowed',
          run: 'with-card',
        },
        'reads as the person it acts as, with the run on the clearance',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: this realm'),
          ATOMIC,
        ),
        {
          outcome: 'cleared',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
          coarse: 'allowed',
          run: 'with-card',
        },
        'writes through a route that stages its writes',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: this realm'),
          INVALIDATE,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'and is refused by the run-write gate on a route that does not',
      );
    });

    test('each refusal with only the token decoded names the run, not its card', async function (assert) {
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: another realm'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        'wrong realm',
      );
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: another realm'),
          PERMISSIONS,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        "wrong realm comes before administering, in run admission's own order",
      );
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: may only read this realm'),
          CARD_WRITE,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        'a read-only realm asked to write',
      );
      await expect(
        assert,
        clear(
          'private',
          credential("automation run token: acts as the realm's own user"),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${testRealmServerMatrixUserId}`,
          effectiveUser: testRealmServerMatrixUserId,
        },
        "acting as the realm's own user",
      );
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: this realm'),
          PERMISSIONS,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        'administering',
      );
      // Revocation is read in the same round trip as the run's row, but it
      // refuses before the row's identity is recorded, so this refusal names
      // the run and not its card, like the ones above it.
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: acts as a revoked user'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${REVOKED}`,
          effectiveUser: REVOKED,
        },
        "the person's sessions revoked after the token was minted",
      );
    });

    test("each refusal after the run's row is read names its card too", async function (assert) {
      let { dbAdapter } = started;
      let target = started.realms.private;
      await expect(
        assert,
        clear(
          'private',
          credential('automation run token: finished run'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'not running',
      );

      // A token naming this realm for a run whose row says another.
      let elsewhere = await createAutomationRun(dbAdapter, {
        automationId: rri(`${realmURLOf('public')}Automation/elsewhere`),
        realm: ri(realmURLOf('public')),
        trigger: 'test',
        slot: 'clear-test-row-disagrees',
        actsAs: WRITER,
      });
      let startedElsewhere = await startAutomationRunAttempt(
        dbAdapter,
        elsewhere.id,
        1,
      );
      if (startedElsewhere.kind !== 'run') {
        throw new Error(
          `expected the run to start, got ${startedElsewhere.kind}`,
        );
      }
      let disagreeing = mintRunToken({
        realmSecretSeed,
        run: startedElsewhere.run,
        realmURL: target.url,
        readRealms: [],
        writesCap: 100,
        realmServerURL: target.realmServerURL,
        timeLimitSeconds: 600,
      });
      await expect(
        assert,
        clear(
          'private',
          {
            label: 'row disagrees',
            present: () => ({
              headers: { Authorization: `Bearer ${disagreeing}` },
              query: {},
            }),
          },
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'the row disagrees with the token',
      );

      // A run acting as someone who is no direct writer of the run's realm.
      let { token: asReader } = await createAutomationRunToken(
        dbAdapter,
        target,
        READER,
      );
      await expect(
        assert,
        clear(
          'private',
          {
            label: 'acts as a reader',
            present: () => ({
              headers: { Authorization: `Bearer ${asReader}` },
              query: {},
            }),
          },
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'not-a-direct-writer',
          requester: `run:${READER}:with-card`,
          effectiveUser: READER,
        },
        "not a direct writer of the run's realm, which ends the run",
      );

      // A run of another realm's automation that names this realm, acting as
      // someone who administers that realm but no longer this one.
      let { token: granted } = await createAutomationRunToken(
        dbAdapter,
        started.realms.public,
        WRITER,
        { grantedRealms: [target.url] },
      );
      await dbAdapter.execute(
        `DELETE FROM realm_user_permissions WHERE realm_url = $1 AND username = $2`,
        { bind: [target.url, WRITER] },
      );
      await insertPermissions(dbAdapter, new URL(target.url), {
        [WRITER]: ['read'],
      });
      await expect(
        assert,
        clear(
          'private',
          {
            label: 'granted, no longer a writer here',
            present: () => ({
              headers: { Authorization: `Bearer ${granted}` },
              query: {},
            }),
          },
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'not a direct writer of this realm, which the automation names',
      );
    });

    test('a commit-apply token', async function (assert) {
      let { dbAdapter } = started;
      let target = started.realms.private;
      let { run } = await createAutomationRunToken(dbAdapter, target, WRITER);
      let commit = mintRunCommitApplyToken({
        realmSecretSeed,
        run,
        realmURL: target.url,
        attempt: 1,
        writeRealms: [],
        realmServerURL: target.realmServerURL,
      });
      let present = () => ({
        headers: { Authorization: `Bearer ${commit}` },
        query: {},
      });
      await expect(
        assert,
        clear('private', { label: 'commit-apply', present }, CARD_READ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        'reaches only the commit route',
      );
      await expect(
        assert,
        clear(
          'private',
          { label: 'commit-apply', present },
          {
            label: 'POST /_run-commit',
            method: 'POST',
            path: '/_run-commit',
            accept: SupportedMimeType.JSONAPI,
            body: '{}',
          },
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'and is refused there while the run has no commit left to finish, naming the card once the row is read',
      );
    });
  });

  module('each posture', function () {
    test('the archived seal belongs to clearance', async function (assert) {
      await expect(
        assert,
        clear(
          'archived-private',
          credential('realm session: reader'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'archived',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
        },
        'a caller the ACL lets read is sealed',
      );
      await expect(
        assert,
        clear(
          'archived-private',
          credential('realm session: stranger'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        "a caller the ACL refuses gets the ACL's refusal, not the seal",
      );
      await expect(
        assert,
        clear('archived-public', credential('none'), READINESS),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'allowed',
        },
        'an operational endpoint passes the seal',
      );
      await expect(
        assert,
        clear(
          'archived-private',
          credential('realm session: stranger'),
          DISCOVERY_HEAD,
        ),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          shown: 'discovery',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        'a HEAD from a caller who may not read gets the discovery answer, not the seal',
      );

      // A realm with a policy, archived: a caller the policy judges is
      // handed the seal, to meet where the route would run what a grant
      // admits.
      await archiveRealm(started.dbAdapter, new URL(realmURLOf('policy')));
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), CARD_READ),
        {
          outcome: 'cleared',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
          coarse: 'declined all (insufficient)',
          seal: true,
        },
        'on a route that applies the seal itself, the clearance carries it',
      );
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), MTIMES),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        "on a route the policy never judges, the ACL's refusal comes first, and never says the realm is archived",
      );
    });

    test("a non-reader's HEAD on a coarse-read-only route gets the discovery answer", async function (assert) {
      await expect(
        assert,
        clear('private', credential('realm session: stranger'), SOURCE_HEAD),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          shown: 'discovery',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        "the read probe's refusal, with its kind, shown as the discovery answer",
      );
      await expect(
        assert,
        clear('private', credential('none'), SOURCE_HEAD),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          shown: 'discovery',
          requester: 'anonymous',
        },
        'and for nobody, the unauthenticated kind',
      );
      await expect(
        assert,
        clear('private', credential('realm session: reader'), SOURCE_HEAD),
        {
          outcome: 'cleared',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'allowed',
        },
        "a reader's HEAD is cleared to answer the read",
      );
    });

    test('a realm with a policy words its refusals', async function (assert) {
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), DIRECTORY),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          shown: 'not-found',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        "a stranger's read of the file tree is told nothing is there, in the policy's words",
      );
      await expect(
        assert,
        clear('policy', credential('none'), SEARCH),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          shown: 'sign-in',
          requester: 'anonymous',
        },
        "nobody, on a route a grant cannot admit them to, is told to sign in in the policy's words",
      );
    });

    test('the search route admits a verified non-reader without a policy', async function (assert) {
      await expect(
        assert,
        clear('private', credential('realm session: stranger'), SEARCH),
        {
          outcome: 'cleared',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
          coarse: 'declined all (insufficient)',
        },
        "a stranger is cleared with the ACL's refusal recorded, for the route to find them nothing",
      );
      await expect(
        assert,
        clear('private', credential('realm session: stranger'), AUTOMATIONS),
        {
          outcome: 'refused',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        'no other route admits them',
      );
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), AUTOMATIONS),
        {
          outcome: 'cleared',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
          coarse: 'declined all (insufficient)',
        },
        'the automation view admits a stranger where a policy may have something for them to see',
      );
      await expect(
        assert,
        clear('policy', credential('none'), AUTOMATIONS),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'declined all (unauthenticated)',
          anonymous: true,
        },
        'and nobody, where the policy opens reads to callers who are not signed in',
      );
      await expect(
        assert,
        clear('private', credential('none'), SEARCH),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        'and nobody is refused',
      );
    });

    test('anonymous admission follows what the policy opens', async function (assert) {
      await expect(
        assert,
        clear('policy', credential('none'), CARD_READ),
        {
          outcome: 'cleared',
          requester: 'anonymous',
          coarse: 'declined all (unauthenticated)',
          anonymous: true,
        },
        'a read the policy opens to callers who are not signed in is cleared, with the admitted caller on the clearance',
      );
      await expect(
        assert,
        clear('policy', credential('none'), SEARCH),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          shown: 'sign-in',
          requester: 'anonymous',
        },
        "a query it does not open is told to sign in, in the policy's words",
      );
      await expect(
        assert,
        clear('private', credential('none'), CARD_READ),
        {
          outcome: 'refused',
          kind: 'unauthenticated',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        "a realm with no policy refuses them in the ACL's words",
      );
    });

    test("administration is the ACL's alone", async function (assert) {
      await expect(
        assert,
        clear('policy', credential('realm session: stranger'), PERMISSIONS),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'forbidden',
          requester: `user:session:${STRANGER}`,
          effectiveUser: STRANGER,
        },
        'a realm with a policy never hands a refusal of administration to it',
      );
      await expect(
        assert,
        clear('public', credential('none'), PERMISSIONS),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: 'anonymous',
        },
        'a public realm never administers anonymously',
      );
    });
  });

  module('asking again', function () {
    // A step of Clear that needs a second answer once an earlier step
    // admitted the call (a `HEAD` asking whether its caller may read, the
    // capability check asking whether it may write) asks the realm again for
    // that call (`askAgain`, the realm's `#ask`).

    // Which of the ACL's two refusals an answer carries for the policy and
    // anonymous admission to judge, if any.
    function coarseLabel(coarse: AclDeclined | undefined) {
      if (!coarse) {
        return undefined;
      }
      return coarse.declined === 'acl-unauthenticated'
        ? 'unauthenticated'
        : 'insufficient';
    }

    async function ask(cleared: Promise<Cleared>, level: Level) {
      let outcome = await cleared;
      if (isRefused(outcome)) {
        throw new Error(`expected a clearance, got ${outcome.outcome.kind}`);
      }
      let realm = clearedBy.get(outcome);
      if (!realm) {
        throw new Error('the call was not cleared by `clear`');
      }
      let answer = await realm.askAgain(outcome, level);
      if (answer === 'allowed') {
        return { answer };
      }
      let { refusal } = answer;
      return {
        refused: answer.refused,
        kind: refusal.kind,
        code: refusal.reason.code,
        ...('scope' in refusal.reason ? { scope: refusal.reason.scope } : {}),
        requester: requesterLabel(refusal),
        ...(refusal.effectiveUser
          ? { effectiveUser: refusal.effectiveUser }
          : {}),
        coarse: coarseLabel(answer.coarse),
      };
    }

    test('an OAuth caller is refused past its ceiling before the ACL is asked', async function (assert) {
      for (let kind of ['private', 'policy'] as const) {
        assert.deepEqual(
          await ask(
            clear(kind, credential('OAuth token: boxel:read'), CARD_READ),
            'write',
          ),
          {
            refused: 'final',
            kind: 'final',
            code: 'ceiling-exceeded',
            scope: ['boxel:read', 'boxel:write'],
            requester: `user:oauth:${OWNER}`,
            effectiveUser: OWNER,
            coarse: undefined,
          },
          `${kind}: a read-only token is refused a write for good, with no ACL refusal for the policy to judge, though its user owns the realm`,
        );
      }
      assert.deepEqual(
        await ask(
          clear('private', credential('OAuth token: boxel:write'), CARD_READ),
          'write',
        ),
        { answer: 'allowed' },
        'a token whose scopes reach writing is asked of the ACL, which lets its user write',
      );
    });

    test('a session on a public read is put through the permission check again', async function (assert) {
      assert.deepEqual(
        await ask(
          clear('public', credential('realm session: writer'), CARD_READ),
          'write',
        ),
        { answer: 'allowed' },
        'a writer whom the public read admitted without a check may write',
      );
      assert.deepEqual(
        await ask(
          clear('public', credential('realm session: reader'), CARD_READ),
          'write',
        ),
        {
          refused: 'insufficient',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'insufficient',
        },
        "a reader may not, with the ACL's refusal for the policy to judge",
      );
      assert.deepEqual(
        await ask(
          clear(
            'private',
            credential('realm session: revoked'),
            DISCOVERY_HEAD,
          ),
          'read',
        ),
        {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: undefined,
        },
        'a revoked session, which a HEAD let through, is found out when asked to read, and refused for good',
      );
    });

    // The capability check's route settles its write lane in Clear, and the
    // ask that settles it judges the caller: on a public read, the session
    // Clear checked only the signature of. A route that doesn't ask about
    // writes has no lane settled.
    test('Clear settles the write lane of a route that asks about writes, as the user it judged', async function (assert) {
      for (let [who, user, coarseDeclined] of [
        ['writer', WRITER, 'none'],
        ['reader', READER, 'writes'],
      ] as const) {
        let outcome = await clear(
          'public',
          credential(`realm session: ${who}`),
          CAPABILITIES,
        );
        if (isRefused(outcome)) {
          throw new Error(`expected a clearance, got ${outcome.outcome.kind}`);
        }
        let { effectiveUser, writeLane } = outcome.outcome;
        assert.deepEqual(
          { effectiveUser, coarseDeclined: writeLane?.coarseDeclined },
          { effectiveUser: user, coarseDeclined },
          `a ${who}`,
        );
      }
      let read = await clear(
        'public',
        credential('realm session: writer'),
        CARD_READ,
      );
      if (isRefused(read)) {
        throw new Error(`expected a clearance, got ${read.outcome.kind}`);
      }
      assert.strictEqual(read.outcome.writeLane, undefined, 'a card read');
    });

    test('a caller who is not signed in is refused for want of a session', async function (assert) {
      for (let kind of ['public', 'policy'] as const) {
        assert.deepEqual(
          await ask(clear(kind, credential('none'), CARD_READ), 'write'),
          {
            refused: 'unauthenticated',
            kind: 'unauthenticated',
            code: 'authentication-required',
            requester: 'anonymous',
            coarse: 'unauthenticated',
          },
          `${kind}: with the ACL's refusal, which the policy and anonymous admission judge`,
        );
      }
    });

    // Each entry point's callers, as the realm meets them.
    const ENTRY_CALLERS = [
      ['private', 'realm-internal'],
      ['private', 'realm session: reader'],
      ['private', 'OAuth token: boxel:read'],
      ['private', 'automation run token: this realm'],
      ['public', 'none'],
      ['policy', 'none'],
    ] as const;

    test('the capability check is cleared with its write lane, from every entry point', async function (assert) {
      // The capability check reads the write lane Clear settled for its call,
      // and fails if there is none. Sent through the realm's own entry point
      // for each caller, as each meets it, every one is answered.
      for (let [kind, label] of ENTRY_CALLERS) {
        let caller = credential(label);
        let { request } = await requestFor(kind, caller, CAPABILITIES);
        let target = started.realms[kind];
        let response = caller.realmInternal
          ? await target.maybeHandle(request)
          : await target.handle(request);
        assert.strictEqual(
          response?.status,
          200,
          `${kind} | ${CAPABILITIES.label} | ${label}`,
        );
      }
    });

    // A card `HEAD` is served from a procedure, so it has no handler to ask
    // again: Clear asks its read question (`RouteOptions.headAsksRead`), and
    // clears every caller who may read. A realm-internal dispatch carrying
    // no credential of its own is judged as nobody, so in a private realm it
    // is refused there, with the discovery answer.
    test('a card HEAD asks its read question in Clear, from every entry point', async function (assert) {
      for (let [kind, label] of ENTRY_CALLERS) {
        let { outcome } = await clear(kind, credential(label), CARD_HEAD);
        let answer = !isRefusal(outcome)
          ? 'cleared'
          : { kind: outcome.kind, shown: outcome.shown?.as };
        assert.deepEqual(
          answer,
          kind === 'private' && label === 'realm-internal'
            ? { kind: 'unauthenticated', shown: 'discovery' }
            : 'cleared',
          `${kind} | ${CARD_HEAD.label} | ${label}`,
        );
      }
    });

    // Clear checks only a session's signature on a public read and on a
    // `HEAD`, so a re-ask is where its revocation, its permission claim and
    // its user's permissions are first judged. Each answer here is the one the
    // full check gives the session at that level.
    test("a session's re-ask on a public read and on a HEAD", async function (assert) {
      let asked: Record<string, unknown> = {};
      for (let [kind, probe] of [
        ['public', CARD_READ],
        ['public', DISCOVERY_HEAD],
        ['private', DISCOVERY_HEAD],
      ] as const) {
        for (let label of [
          'realm session: reader',
          'realm session: writer',
          'realm session: revoked',
          'realm session: expired',
          'diagnostic session: reader',
          'failed token: JWT-shaped',
        ]) {
          for (let level of ['read', 'write'] as const) {
            asked[`${kind} | ${probe.label} | ${label} | ${level}`] = await ask(
              clear(kind, credential(label), probe),
              level,
            );
          }
        }
      }
      let allowed = { answer: 'allowed' };
      assert.deepEqual(asked, {
        'public | GET card+json | realm session: reader | read': allowed,
        'public | GET card+json | realm session: reader | write': {
          refused: 'insufficient',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'insufficient',
        },
        'public | GET card+json | realm session: writer | read': allowed,
        'public | GET card+json | realm session: writer | write': allowed,
        'public | GET card+json | realm session: revoked | read': allowed,
        'public | GET card+json | realm session: revoked | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: undefined,
        },
        'public | GET card+json | realm session: expired | read': allowed,
        'public | GET card+json | realm session: expired | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'public | GET card+json | diagnostic session: reader | read': allowed,
        'public | GET card+json | diagnostic session: reader | write': {
          refused: 'final',
          kind: 'final',
          code: 'forbidden',
          requester: `user:diagnostic:${READER}`,
          effectiveUser: READER,
          coarse: undefined,
        },
        'public | GET card+json | failed token: JWT-shaped | read': allowed,
        'public | GET card+json | failed token: JWT-shaped | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'public | HEAD discovery | realm session: reader | read': allowed,
        'public | HEAD discovery | realm session: reader | write': {
          refused: 'insufficient',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'insufficient',
        },
        'public | HEAD discovery | realm session: writer | read': allowed,
        'public | HEAD discovery | realm session: writer | write': allowed,
        'public | HEAD discovery | realm session: revoked | read': allowed,
        'public | HEAD discovery | realm session: revoked | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: undefined,
        },
        'public | HEAD discovery | realm session: expired | read': allowed,
        'public | HEAD discovery | realm session: expired | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'public | HEAD discovery | diagnostic session: reader | read': allowed,
        'public | HEAD discovery | diagnostic session: reader | write': {
          refused: 'final',
          kind: 'final',
          code: 'forbidden',
          requester: `user:diagnostic:${READER}`,
          effectiveUser: READER,
          coarse: undefined,
        },
        'public | HEAD discovery | failed token: JWT-shaped | read': allowed,
        'public | HEAD discovery | failed token: JWT-shaped | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'private | HEAD discovery | realm session: reader | read': allowed,
        'private | HEAD discovery | realm session: reader | write': {
          refused: 'insufficient',
          kind: 'insufficient',
          code: 'forbidden',
          requester: `user:session:${READER}`,
          effectiveUser: READER,
          coarse: 'insufficient',
        },
        'private | HEAD discovery | realm session: writer | read': allowed,
        'private | HEAD discovery | realm session: writer | write': allowed,
        'private | HEAD discovery | realm session: revoked | read': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: undefined,
        },
        'private | HEAD discovery | realm session: revoked | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: `user:session:${REVOKED}`,
          effectiveUser: REVOKED,
          coarse: undefined,
        },
        'private | HEAD discovery | realm session: expired | read': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'private | HEAD discovery | realm session: expired | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'private | HEAD discovery | diagnostic session: reader | read': allowed,
        'private | HEAD discovery | diagnostic session: reader | write': {
          refused: 'final',
          kind: 'final',
          code: 'forbidden',
          requester: `user:diagnostic:${READER}`,
          effectiveUser: READER,
          coarse: undefined,
        },
        'private | HEAD discovery | failed token: JWT-shaped | read': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
        'private | HEAD discovery | failed token: JWT-shaped | write': {
          refused: 'final',
          kind: 'final',
          code: 'authentication-required',
          requester: 'unidentified',
          coarse: undefined,
        },
      });
    });

    // Identify reads the credential once, when the call reaches Clear. A
    // re-ask judges the requester it found, so it verifies no token again,
    // whatever it then decides.
    test('a re-ask verifies no credential again', async function (assert) {
      let verify = NodeAdapter.prototype.verifyJWT;
      let verified = 0;
      NodeAdapter.prototype.verifyJWT = function (
        this: NodeAdapter,
        ...args: Parameters<NodeAdapter['verifyJWT']>
      ) {
        verified++;
        return verify.apply(this, args);
      };
      try {
        for (let [kind, label, probe] of [
          ['public', 'realm session: writer', CARD_READ],
          ['private', 'realm session: revoked', DISCOVERY_HEAD],
          ['private', 'diagnostic session: reader', DISCOVERY_HEAD],
        ] as const) {
          let cleared = clear(kind, credential(label), probe);
          await cleared;
          let before = verified;
          await ask(cleared, 'read');
          await ask(cleared, 'write');
          assert.strictEqual(
            verified,
            before,
            `${kind} | ${probe.label} | ${label}: asked twice, verified nothing`,
          );
        }
      } finally {
        NodeAdapter.prototype.verifyJWT = verify;
      }
    });

    test('a run is asked of the ACL as the person it acts as', async function (assert) {
      let run = () =>
        clear(
          'private',
          credential('automation run token: this realm'),
          CARD_READ,
        );
      assert.deepEqual(
        await ask(run(), 'write'),
        { answer: 'allowed' },
        'a run whose person may write may write',
      );
      assert.deepEqual(
        await ask(run(), 'administer'),
        {
          refused: 'final',
          kind: 'final',
          code: 'forbidden',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
          coarse: undefined,
        },
        'but never administer, a refusal for good that leaves the policy nothing to judge',
      );
    });
  });

  // A directory listed through `/mcp` (the connector's in-process access) is
  // the same call as the directory route: Clear, then the `listDirectory`
  // procedure. For each OAuth caller, realm and directory, the route's answer
  // and the connector's say the same: the same listing, or a refusal the
  // connector names as it would name the route's response (ADR 057 §1.1).
  // What one request costs the realm: its session verified once, the
  // permission rows it is judged against read once and the call cleared
  // once, plus the questions asked again past that (a card `HEAD`'s whether
  // its caller may read, which Clear asks, and the capability check's whether
  // they may write), none of which verifies the session or reads the rows
  // again.
  module('what one request costs', function () {
    test('a card GET, a card HEAD and a capability check', async function (assert) {
      let reader = credential('realm session: reader');
      for (let [probe, asks] of [
        [CARD_READ, 0],
        [CARD_HEAD, 1],
        [CAPABILITIES, 1],
      ] as const) {
        let target = started.realms.private;
        let counts = { verified: 0, rowsRead: 0, cleared: 0, asked: 0 };
        let unobserve = target.observeClearance({
          verified: () => counts.verified++,
          rowsRead: () => counts.rowsRead++,
          cleared: () => counts.cleared++,
          asked: () => counts.asked++,
        });
        let status: number | undefined;
        try {
          let { request } = await requestFor('private', reader, probe);
          status = (await target.handle(request))?.status;
        } finally {
          unobserve();
        }
        assert.strictEqual(status, 200, `${probe.label}: answered`);
        assert.deepEqual(
          counts,
          { verified: 1, rowsRead: 1, cleared: 1, asked: asks },
          `${probe.label}: once each, plus the route's re-asks`,
        );
      }
    });
  });

  module('reading a card through /mcp', function () {
    // The card+json route and `/mcp`'s `readCard` run one procedure under one
    // Clear, so for one user they give one answer: the card's document, or
    // the refusal the route words as a status. A `.json` URL names the card
    // the file holds, which the route redirects to and `/mcp` reads.
    test('answers as the card route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read',
          { origin },
        );
        callers.push([`${label}, boxel:read`, token]);
      }
      let read = async (target: Realm, url: string, token: string) => {
        let response = await target.handle(
          new Request(url, {
            headers: {
              Accept: SupportedMimeType.CardJson,
              Authorization: `Bearer ${token}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
          }),
        );
        if (!response) {
          throw new Error(`${url} is not in ${target.url}`);
        }
        return response;
      };
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          // Whether the caller reads the card every realm holds, so Clear
          // admits them to any card in this realm.
          let readsCards = false;
          // A card every realm holds, and one no realm holds.
          for (let path of ['person-1', 'no-such-card']) {
            let url = `${target.url}${path}`;
            let response = await read(target, url, token);
            if (path === 'person-1') {
              readsCards = response.status === 200;
            }
            let route: unknown;
            if (response.status === 200) {
              // The document, with the validator the route sends as its
              // `ETag`, without the part naming its reader, which a
              // conditional write takes off again.
              let etag = response.headers
                .get('ETag')
                ?.replace(/~r[0-9a-f]{16}"$/, '"');
              // Where it was read, which the route says by the URL it was
              // asked: the card as the realm names it, and the realm.
              route = {
                document: JSON.parse(await response.text()),
                ...(etag !== undefined ? { etag } : {}),
                url,
                realm: target.url,
              };
            } else if (response.status === 404) {
              // The inverse never reads a 404, which the route words alike
              // for a card that isn't there and one Disclose masks.
              route = { refused: 'not-found' };
            } else {
              let worded = await refusalFromHttpResponse(response);
              if (!worded) {
                throw new Error(
                  `${kind} | ${label} | ${path}: no refusal reads from the route's ${response.status}`,
                );
              }
              route = {
                refused: connectorRefusal({
                  refusal: true,
                  kind: 'final',
                  reason: worded.reason,
                  ...(worded.shown ? { shown: worded.shown } : {}),
                  requester: caller.requester,
                  message: '',
                }).refused,
              };
            }
            let connector = await access.readCard({ url }, caller);
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : connector,
              route,
              `${kind} | ${label} | ${path}: ${response.status}`,
            );
            // The `.json` spelling: the route redirects a caller Clear admits
            // to the card, before the work runs, so whether or not the card
            // is there; and `/mcp` reads that card. A caller who reads the
            // card is one Clear admits; one who doesn't may be refused by
            // Clear or, in a realm with a policy, by the gate in the work,
            // after the redirect is answered.
            let spelled = await read(target, `${url}.json`, token);
            if (readsCards) {
              assert.strictEqual(
                spelled.status,
                302,
                `${kind} | ${label} | ${path}.json: redirected`,
              );
            }
            if (spelled.status === 302) {
              assert.strictEqual(
                new URL(spelled.headers.get('Location')!, url).href,
                url,
                `${kind} | ${label} | ${path}.json: redirected to the card`,
              );
            }
            // A refusal's message names the URL the caller gave.
            let spelledConnector = await access.readCard(
              { url: `${url}.json` },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(spelledConnector)
                ? { refused: spelledConnector.refused }
                : spelledConnector,
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : connector,
              `${kind} | ${label} | ${path}.json: read as the card`,
            );
          }
        }
      }
    });

    // Over HTTP the permissions path belongs to the permissions routes, and
    // a card read of it asks for administer. Route choice answers it through
    // the card read's second procedure at that level, so an administrator
    // gets the card read's answer there. `/mcp` names a card, never that URL,
    // so the read asks for its own level there, as for any card.
    test('reads the permissions path only for an administrator over HTTP, and at read through /mcp', async function (assert) {
      let target = started.realms.private;
      let origin = new URL(target.url).origin;
      let url = `${target.url}_permissions`;
      let send = async (method: 'GET' | 'HEAD', token: string) =>
        await target.handle(
          new Request(url, {
            method,
            headers: {
              Accept: SupportedMimeType.CardJson,
              Authorization: `Bearer ${token}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
          }),
        );
      let statuses = async (token: string) => ({
        GET: (await send('GET', token))?.status,
        HEAD: (await send('HEAD', token))?.status,
      });
      let reader = realmSession(target, READER, ['read']);
      let owner = realmSession(target, OWNER, ['read', 'write', 'realm-owner']);
      assert.deepEqual(
        { reader: await statuses(reader), owner: await statuses(owner) },
        {
          reader: { GET: 403, HEAD: 403 },
          owner: { GET: 404, HEAD: 404 },
        },
        'a reader is refused, which asks for administer; the owner is admitted, and the realm holds no such card yet',
      );

      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let access = inProcessRealmAccess(
        inProcessHostFor(started.dbAdapter, origin, async () => target),
      );
      let { token } = await insertBoxelApiAccessToken(
        started.dbAdapter,
        READER,
        'boxel:read',
        { origin },
      );
      let lookup = await resolveOAuthAccessToken(
        started.dbAdapter,
        token,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      let readThroughMcp = async () => {
        let read = await access.readCard(
          { url },
          {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          },
        );
        return isRealmRefusal(read)
          ? read.refused
          : 'document' in read
            ? (read.document.data as { attributes?: { firstName?: string } })
                .attributes?.firstName
            : read.cardError.message;
      };
      assert.strictEqual(
        await readThroughMcp(),
        'not-found',
        "a reader's token is admitted to the read through /mcp, and the realm holds no such card",
      );

      await target.write(
        '_permissions.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: 'Reserved' },
            meta: { adoptsFrom: { module: './person', name: 'Person' } },
          },
        }),
      );
      try {
        let read = await send('GET', owner);
        assert.strictEqual(read?.status, 200, 'the owner reads the card');
        assert.strictEqual(
          (await read!.json()).data.attributes.firstName,
          'Reserved',
          "the owner gets the card's document from the card read",
        );
        assert.deepEqual(
          {
            reader: await statuses(reader),
            ownerHEAD: (await send('HEAD', owner))?.status,
            readerToken: (await send('GET', token))?.status,
          },
          { reader: { GET: 403, HEAD: 403 }, ownerHEAD: 200, readerToken: 403 },
          "a reader's session and token are still refused over HTTP; the owner's HEAD answers as its GET",
        );
        assert.strictEqual(
          await readThroughMcp(),
          'Reserved',
          "a reader's token reads the card through /mcp, which names a card, never the endpoint's URL",
        );
      } finally {
        await target.delete('_permissions.json');
      }
    });
  });

  module('reading a file through /mcp', function () {
    // The card+source route and `/mcp`'s `readFile` run the procedure that
    // serves the path under one Clear, so for one user they give one answer:
    // the file's stored bytes, or the refusal the route words as a status.
    // A name with no extension is redirected to the file it resolves to by
    // the route, and read as that file through `/mcp`.
    test('answers as the source route does, for every kind of path', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      // Each caller's OAuth token, and the realm session the same user would
      // present over HTTP.
      let callers: [string, string, string][] = [
        ['owner, boxel:read', tokens.oauth.read, 'realm session: owner'],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read',
          { origin },
        );
        callers.push([
          `${label}, boxel:read`,
          token,
          `realm session: ${label}`,
        ]);
      }
      let css = '.read-file-test { color: red; }';
      let stylesheet = `_scoped-css/person.gts.md5-${md5(css)}.glimmer-scoped.css`;
      // Bytes that are not UTF-8, which `/mcp` carries as base64.
      let binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x01]);
      let send = async (
        target: Realm,
        url: string,
        presented: Record<string, string>,
      ) => {
        let response = await target.handle(
          new Request(url, {
            headers: {
              Accept: SupportedMimeType.CardSource,
              [CLIENT_IP_HEADER]: '127.0.0.1',
              ...presented,
            },
          }),
        );
        if (!response) {
          throw new Error(`${url} is not in ${target.url}`);
        }
        return response;
      };
      // The route's answer: the file read, its bytes (as base64, to compare
      // whatever their encoding) and media type, with a redirect followed
      // once, as a client follows it; or the refusal, by the connector's
      // code.
      let routeAnswer = async (
        target: Realm,
        url: string,
        presented: Record<string, string>,
        requester: Parameters<typeof connectorRefusal>[0]['requester'],
      ): Promise<unknown> => {
        let response = await send(target, url, presented);
        let read = url;
        if (response.status === 302) {
          read = new URL(response.headers.get('Location')!, url).href;
          response = await send(target, read, presented);
        }
        if (response.status === 200) {
          return {
            url: read,
            bytes: Buffer.from(await bodyOf(response)).toString('base64'),
            contentType: response.headers.get('content-type'),
          };
        }
        if (response.status === 404) {
          return { refused: 'not-found' };
        }
        let worded = await refusalFromHttpResponse(response);
        if (!worded) {
          throw new Error(
            `${url}: no refusal reads from the route's ${response.status}`,
          );
        }
        return {
          refused: connectorRefusal({
            refusal: true,
            kind: 'final',
            reason: worded.reason,
            ...(worded.shown ? { shown: worded.shown } : {}),
            requester,
            message: '',
          }).refused,
        };
      };
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        await started.dbAdapter.execute(
          `INSERT INTO scoped_css (realm_url, hash, css, last_interned_at) VALUES ($1, $2, $3, $4)`,
          { bind: [target.url, md5(css), css, Date.now()] },
        );
        await target.write('read-file-test.bin', binary);
        try {
          let access = inProcessRealmAccess(
            inProcessHostFor(started.dbAdapter, origin, async () => target),
          );
          for (let [label, token, session] of callers) {
            let lookup = await resolveOAuthAccessToken(
              started.dbAdapter,
              token,
              boxelApi,
            );
            if (!lookup.ok) {
              throw new Error(`${label}: the token did not resolve`);
            }
            let caller = {
              scopes: lookup.caller.scopes,
              oauthCaller: lookup.caller,
              requester: requesterFromOAuthCaller(lookup.caller, mcp),
              callId: 'test-call',
            };
            for (let [path, what] of [
              ['person.gts', 'a module'],
              ['person-1.json', "a card's document"],
              ['read-file-test.bin', 'a binary file'],
              [stylesheet, 'a hashed stylesheet'],
              ['person-1', 'a name with no extension'],
              ['no-such-file.gts', 'a file that is not there'],
              ['', "the realm's root"],
            ]) {
              let url = `${target.url}${path}`;
              // Over HTTP an OAuth token is admitted only to a route its
              // scopes map, and the stylesheet serve, chosen on its path
              // alone, is none (ADR 021 §1.3). `/mcp` maps its own tools, so
              // its read is judged as the same user's session is over HTTP.
              let presented =
                path === stylesheet
                  ? (
                      await credential(session).present!(target, {
                        url: new URL(url),
                        body: undefined,
                      })
                    ).headers
                  : { Authorization: `Bearer ${token}` };
              let route = await routeAnswer(
                target,
                url,
                presented,
                caller.requester,
              );
              let connector = await access.readFile({ url }, caller);
              let at = `${kind} | ${label} | ${what}`;
              if (isRealmRefusal(connector)) {
                assert.deepEqual({ refused: connector.refused }, route, at);
                continue;
              }
              assert.deepEqual(
                {
                  url: connector.url,
                  bytes:
                    connector.encoding === 'base64'
                      ? connector.content
                      : Buffer.from(connector.content).toString('base64'),
                  contentType: connector.contentType,
                },
                route,
                at,
              );
              // Only bytes that aren't text are carried as base64, and every
              // stored file carries the version a write names in `ifMatch`.
              assert.strictEqual(
                connector.encoding,
                path === 'read-file-test.bin' ? 'base64' : undefined,
                `${at}: encoding`,
              );
              assert.strictEqual(
                typeof connector.version,
                path === stylesheet ? 'undefined' : 'string',
                `${at}: version`,
              );
            }
          }
        } finally {
          await target.delete('read-file-test.bin');
        }
      }
    });

    // A read given `maxBytes` takes no more of the file than that, and says
    // what it left out: a text file is cut back to a whole character, other
    // bytes are cut where the limit falls, and `size` is the file's full
    // length from the realm's own stat.
    test("stops at maxBytes, at a whole character for text, with the whole file's size and version", async function (assert) {
      let target = started.realms.private;
      let origin = new URL(target.url).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let access = inProcessRealmAccess(
        inProcessHostFor(started.dbAdapter, origin, async () => target),
      );
      let lookup = await resolveOAuthAccessToken(
        started.dbAdapter,
        tokens.oauth.read,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      let caller = {
        scopes: lookup.caller.scopes,
        oauthCaller: lookup.caller,
        requester: requesterFromOAuthCaller(lookup.caller, mcp),
        callId: 'test-call',
      };
      // `é` and `ö` are two bytes each in UTF-8, so the text is 13 bytes and
      // a limit of 2 ends inside the `é`.
      let text = 'héllo wörld';
      let binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x01]);
      await target.write('truncate-test.txt', text);
      await target.write('truncate-test.bin', binary);
      try {
        let read = async (path: string, maxBytes?: number) => {
          let outcome = await access.readFile(
            {
              url: `${target.url}${path}`,
              ...(maxBytes !== undefined ? { maxBytes } : {}),
            },
            caller,
          );
          if (isRealmRefusal(outcome)) {
            throw new Error(`${path} was refused: ${outcome.refused}`);
          }
          let { url: _url, contentType: _contentType, ...answer } = outcome;
          return answer;
        };
        // Both files were written through the realm, which recorded their
        // versions, so a cut read carries the whole file's.
        let whole = await read('truncate-test.txt');
        let wholeBinary = await read('truncate-test.bin');
        assert.strictEqual(typeof whole.version, 'string');
        assert.strictEqual(typeof wholeBinary.version, 'string');
        assert.deepEqual(
          await read('truncate-test.txt', 2),
          { content: 'h', truncated: true, size: 13, version: whole.version },
          'text cut inside a character keeps only the whole characters',
        );
        assert.deepEqual(
          await read('truncate-test.txt', 3),
          { content: 'hé', truncated: true, size: 13, version: whole.version },
          'a limit that ends on a character boundary keeps every byte',
        );
        assert.deepEqual(
          await read('truncate-test.bin', 2),
          {
            content: Buffer.from([0xff, 0xfe]).toString('base64'),
            encoding: 'base64',
            truncated: true,
            size: 5,
            version: wholeBinary.version,
          },
          'other bytes are cut where the limit falls',
        );
        assert.deepEqual(
          await read('truncate-test.txt', 13),
          whole,
          'a file no longer than the limit is read whole, with its version',
        );
      } finally {
        await target.delete('truncate-test.txt');
        await target.delete('truncate-test.bin');
      }
    });

    // Over HTTP a source read of the permissions path asks for administer,
    // as every request to it the permissions routes don't answer does. `/mcp`
    // names a file, never that URL, so its read asks for its own level there,
    // as for any file (ADR 057 §1.1).
    test('keeps the permissions path for an administrator over HTTP, and reads it at read through /mcp', async function (assert) {
      let target = started.realms.private;
      let origin = new URL(target.url).origin;
      let url = `${target.url}_permissions`;
      let send = async (method: 'GET' | 'HEAD', token: string) =>
        await target.handle(
          new Request(url, {
            method,
            headers: {
              Accept: SupportedMimeType.CardSource,
              Authorization: `Bearer ${token}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
          }),
        );
      let reader = realmSession(target, READER, ['read']);
      let owner = realmSession(target, OWNER, ['read', 'write', 'realm-owner']);
      assert.deepEqual(
        {
          readerGET: (await send('GET', reader))?.status,
          readerHEAD: (await send('HEAD', reader))?.status,
          ownerGET: (await send('GET', owner))?.status,
          ownerHEAD: (await send('HEAD', owner))?.status,
        },
        { readerGET: 403, readerHEAD: 403, ownerGET: 404, ownerHEAD: 404 },
        'a reader is refused either, which asks for administer; the owner is admitted, and the realm holds no such file',
      );

      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let access = inProcessRealmAccess(
        inProcessHostFor(started.dbAdapter, origin, async () => target),
      );
      let { token } = await insertBoxelApiAccessToken(
        started.dbAdapter,
        READER,
        'boxel:read',
        { origin },
      );
      let lookup = await resolveOAuthAccessToken(
        started.dbAdapter,
        token,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      let response = await send('GET', token);
      assert.strictEqual(
        response?.status,
        403,
        "a reader's token is refused the read by the route",
      );
      assert.true(
        response?.headers
          .get('WWW-Authenticate')
          ?.includes('insufficient_scope'),
        'past what its scopes reach, which is never administer',
      );
      let connector = await access.readFile(
        { url },
        {
          scopes: lookup.caller.scopes,
          oauthCaller: lookup.caller,
          requester: requesterFromOAuthCaller(lookup.caller, mcp),
          callId: 'test-call',
        },
      );
      assert.strictEqual(
        isRealmRefusal(connector) ? connector.refused : 'read',
        'not-found',
        "a reader's token is admitted to the read through /mcp, and the realm holds no such file",
      );
    });
  });

  module('listing a directory through /mcp', function () {
    test('answers as the directory route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let registry = buildRegistry(origin);
      let mcp = registry.find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read',
          { origin },
        );
        callers.push([`${label}, boxel:read`, token]);
      }
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          // The realm's root, which every realm has; a directory only the
          // policy realm has (`policies/`); and one no realm has.
          for (let path of ['', 'policies/', 'no-such-directory/']) {
            let url = `${target.url}${path}`;
            let response = await target.handle(
              new Request(url, {
                headers: {
                  Accept: SupportedMimeType.DirectoryListing,
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
              }),
            );
            if (!response) {
              throw new Error(`${url} is not in ${target.url}`);
            }
            let route: unknown;
            if (response.status === 200) {
              route = JSON.parse(await response.text());
            } else if (response.status === 404) {
              // The inverse never reads a 404, which the route words alike
              // for a directory that isn't there and one Disclose masks.
              route = { refused: 'not-found' };
            } else {
              let worded = await refusalFromHttpResponse(response);
              if (!worded) {
                throw new Error(
                  `${kind} | ${label} | ${path}: no refusal reads from the route's ${response.status}`,
                );
              }
              route = {
                refused: connectorRefusal({
                  refusal: true,
                  kind: 'final',
                  reason: worded.reason,
                  ...(worded.shown ? { shown: worded.shown } : {}),
                  requester: caller.requester,
                  message: '',
                }).refused,
              };
            }
            let connector = await access.listDirectory({ url }, caller);
            // The realm server finds a realm whatever the URL's scheme, so
            // the same directory named with the other scheme answers alike.
            let otherScheme = new URL(url);
            otherScheme.protocol =
              otherScheme.protocol === 'http:' ? 'https:' : 'http:';
            assert.deepEqual(
              await access.listDirectory({ url: otherScheme.href }, caller),
              connector,
              `${kind} | ${label} | ${path}: named with the other scheme`,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : connector,
              route,
              `${kind} | ${label} | ${path}: ${response.status}`,
            );
          }
        }
      }
    });

    // Over HTTP the permissions path belongs to the permissions routes, and
    // a request to it asks for administer: the directory listing answers it
    // through a listing procedure of its own at that level, so a reader is
    // refused whichever their credential, and the owner gets the listing of a
    // directory that exists. `/mcp` names a directory, never that URL, so the
    // listing asks for its own level there, as for any directory (ADR 057
    // §1.1).
    test('lists the permissions path only for an administrator over HTTP, and at read through /mcp', async function (assert) {
      let target = started.realms.private;
      let origin = new URL(target.url).origin;
      let url = `${target.url}_permissions/`;
      let send = async (token: string) =>
        await target.handle(
          new Request(url, {
            headers: {
              Accept: SupportedMimeType.DirectoryListing,
              Authorization: `Bearer ${token}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
          }),
        );
      let list = async (token: string) => (await send(token))?.status;
      let owner = realmSession(target, OWNER, ['read', 'write', 'realm-owner']);
      assert.strictEqual(
        await list(owner),
        404,
        'the owner is admitted, and the realm holds no such directory yet',
      );

      await target.write('_permissions/scratch.json', '{}');
      try {
        let listed = await send(owner);
        assert.strictEqual(
          listed?.status,
          200,
          'the owner gets the listing of the directory',
        );
        assert.true(
          (await listed!.text()).includes('scratch.json'),
          'the listing names the file in it',
        );
        assert.strictEqual(
          await list(realmSession(target, READER, ['read'])),
          403,
          "a reader's realm session is refused the listing",
        );

        let mcp = buildRegistry(origin).find(
          (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
        ) as OAuthResource;
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let scope of ['boxel:read', 'boxel:write']) {
          let { token } = await insertBoxelApiAccessToken(
            started.dbAdapter,
            READER,
            scope,
            { origin },
          );
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            oauthIssuer(origin),
          );
          if (!lookup.ok) {
            throw new Error(`${scope}: the token did not resolve`);
          }
          assert.strictEqual(
            await list(token),
            403,
            `a reader's ${scope} token is refused the listing by the route`,
          );
          let connector = await access.listDirectory(
            { url },
            {
              scopes: lookup.caller.scopes,
              oauthCaller: lookup.caller,
              requester: requesterFromOAuthCaller(lookup.caller, mcp),
              callId: 'test-call',
            },
          );
          assert.strictEqual(
            isRealmRefusal(connector) ? connector.refused : 'listed',
            'listed',
            `a reader's ${scope} token gets the listing through /mcp`,
          );
        }
      } finally {
        await target.delete('_permissions/scratch.json');
      }
    });

    // ADR 055 §1.3 forbids a procedure throwing a refusal; one that does is
    // still answered as the refusal it is, through `/mcp` as over HTTP, not
    // as a failure.
    test('a refusal the work throws is answered as that refusal, not a failure', async function (assert) {
      let target = started.realms.private;
      let origin = new URL(target.url).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let lookup = await resolveOAuthAccessToken(
        started.dbAdapter,
        tokens.oauth.read,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      let throwing: RealmProcedure<RealmTarget, undefined> = defineProcedure(
        LIST_DIRECTORY,
        async () => {
          throw new AuthorizationError('not this directory');
        },
      );
      let directory = { url: target.url };
      let executed = await target.execute(
        throwing,
        {
          requester: requesterFromOAuthCaller(lookup.caller, mcp),
          target: directory,
          input: async () => directory,
          transport: 'mcp',
        },
        noLimits,
      );
      if (!('refusal' in executed)) {
        throw new Error('the work ran without refusing');
      }
      assert.strictEqual(executed.reason.code, 'forbidden');
      assert.strictEqual(executed.message, 'not this directory');
      assert.strictEqual(connectorRefusal(executed).refused, 'forbidden');
    });

    // A served route that throws once Clear admitted the call is answered as
    // a route's handler is when it throws (`Router.answerThrown`): a
    // `CardError` as its own status, anything else as the realm's 500.
    test('a listing whose work throws is answered as a handler that throws', async function (assert) {
      let target = started.realms.private;
      let seam = target as unknown as {
        directoryEntries: (url: URL) => Promise<unknown>;
      };
      let list = async () =>
        await target.handle(
          new Request(target.url, {
            headers: {
              Accept: SupportedMimeType.DirectoryListing,
              Authorization: `Bearer ${realmSession(target, OWNER, [
                'read',
                'write',
                'realm-owner',
              ])}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
          }),
        );
      try {
        seam.directoryEntries = async () => {
          throw new CardError('the directory is gone', { status: 410 });
        };
        let gone = await list();
        assert.strictEqual(gone?.status, 410, 'a CardError keeps its status');

        seam.directoryEntries = async () => {
          throw new Error('the disk is gone');
        };
        let failed = await list();
        assert.strictEqual(failed?.status, 500, 'anything else is a 500');
        assert.true(
          (await failed!.text()).startsWith('unexpected exception in realm'),
          "with the realm's own wording",
        );
      } finally {
        delete (seam as { directoryEntries?: unknown }).directoryEntries;
      }
    });
  });

  module('writing files through /mcp', function () {
    // The same batch through `POST /_atomic` and through `RealmAccess`, for
    // each caller in each kind of realm: an `add` of a path every realm holds
    // (`sample.md`), an `add` of a new one, an `update` of a missing one, and
    // an entry that is no operation at all.
    // Each transport writes a directory of its own, so a write through one
    // never meets the other's. The route's answer is read back as the
    // connector would name it: a write by the paths it wrote, a refusal by
    // its code.
    test('answers as the atomic route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let registry = buildRegistry(origin);
      let mcp = registry.find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read boxel:write',
          { origin },
        );
        callers.push([`${label}, boxel:write`, token]);
      }
      // How the connector names the route's own refusal of a batch, by the
      // status it answers with (see `connectorRefusal`).
      let codeOfAtomicStatus = (status: number, titles: unknown[]) =>
        status === 409 && titles.includes('Resource already exists')
          ? 'already-exists'
          : status === 404
            ? 'not-found'
            : status === 403
              ? 'forbidden'
              : status === 400 || status === 422
                ? 'invalid-input'
                : `status ${status}`;
      let batches: [string, (dir: string) => unknown[]][] = [
        [
          'an add of a stored path',
          () => [
            {
              op: 'add',
              href: 'sample.md',
              data: { type: 'source', attributes: { content: '# Over\n' } },
            },
          ],
        ],
        [
          'an add of a new path',
          (dir) => [
            {
              op: 'add',
              href: `${dir}/new.md`,
              data: { type: 'source', attributes: { content: '# New\n' } },
            },
          ],
        ],
        [
          'an update of a missing path',
          (dir) => [
            {
              op: 'update',
              href: `${dir}/missing.md`,
              data: { type: 'source', attributes: { content: '# No\n' } },
            },
          ],
        ],
        ['an entry that is no operation', () => [null]],
        [
          'an add of a stored path beside an update of a missing one',
          (dir) => [
            {
              op: 'add',
              href: 'sample.md',
              data: { type: 'source', attributes: { content: '# Over\n' } },
            },
            {
              op: 'update',
              href: `${dir}/missing.md`,
              data: { type: 'source', attributes: { content: '# No\n' } },
            },
          ],
        ],
      ];
      let written = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          for (let [batch, operationsIn] of batches) {
            let at = `${kind} | ${label} | ${batch}`;
            let httpDir = `equivalence-${written++}`;
            let mcpDir = `equivalence-${written++}`;
            // Where each written file landed, with its transport's directory
            // named alike.
            let landed = (ids: string[], dir: string) =>
              ids.map((id) =>
                id.slice(target.url.length).replace(dir, '<dir>'),
              );
            let response = await target.handle(
              new Request(`${target.url}_atomic`, {
                method: 'POST',
                headers: {
                  Accept: SupportedMimeType.JSONAPI,
                  'Content-Type': SupportedMimeType.JSONAPI,
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
                body: JSON.stringify({
                  'atomic:operations': operationsIn(httpDir),
                }),
              }),
            );
            if (!response) {
              throw new Error(`${at}: the realm did not answer`);
            }
            let route: unknown;
            if (response.status === 201) {
              let { 'atomic:results': results } = JSON.parse(
                await response.text(),
              ) as { 'atomic:results': { data: { id: string } }[] };
              route = {
                written: landed(
                  results.map(({ data }) => data.id),
                  httpDir,
                ),
              };
            } else {
              let worded = await refusalFromHttpResponse(response.clone());
              if (worded?.reason.code === 'insufficient-scope') {
                // Clear refuses a read-only connection's write at its
                // ceiling. HTTP words that as it words a scope the route
                // lacks, so the inverse reads it back as the latter, but
                // the refusal is the ceiling's.
                route = { refused: 'ceiling-exceeded' };
              } else if (worded) {
                route = {
                  refused: connectorRefusal({
                    refusal: true,
                    kind: 'final',
                    reason: worded.reason,
                    ...(worded.shown ? { shown: worded.shown } : {}),
                    requester: caller.requester,
                    message: '',
                  }).refused,
                };
              } else {
                let { errors } = JSON.parse(await response.text()) as {
                  errors: { title?: unknown }[];
                };
                route = {
                  refused: codeOfAtomicStatus(
                    response.status,
                    errors.map(({ title }) => title),
                  ),
                };
              }
            }
            let connector = await access.atomicWrite(
              {
                realm: target.url,
                operations: operationsIn(mcpDir) as AtomicWriteOperation[],
                writeId: 'w-clear-atomic',
              },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : {
                    written: landed(
                      connector['atomic:results'].map(({ data }) => data.id),
                      mcpDir,
                    ),
                  },
              route,
              `${at}: ${response.status}`,
            );
          }
        }
      }
    });
  });

  module('running a batch of writes through /mcp', function () {
    // The same batch through `POST /_operations` and through `RealmAccess`'s
    // `runOperations`, for each caller in each kind of realm: an update of a
    // card every realm holds, a create at a new path, an update of a card no
    // realm holds, and a create beside that update. Each transport creates
    // under a directory of its own. The route's answer is read back as the
    // connector would name it: a write by the cards it wrote, a refusal by
    // its code.
    test('answers as the operations route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let registry = buildRegistry(origin);
      let mcp = registry.find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read boxel:write',
          { origin },
        );
        callers.push([`${label}, boxel:write`, token]);
      }
      // How the connector names the route's own refusal of a batch, by the
      // status it answers with (see `connectorRefusal`).
      let codeOfStatus = (status: number) =>
        status === 404
          ? 'not-found'
          : status === 403
            ? 'forbidden'
            : status === 409
              ? 'already-exists'
              : status === 400 || status === 422
                ? 'invalid-input'
                : `status ${status}`;
      let update = (href: string) => ({
        op: 'invoke',
        'boxel:name': 'update',
        href,
        data: { attributes: { firstName: 'Updated' } },
      });
      let create = (realm: string, dir: string) => ({
        op: 'invoke',
        'boxel:name': 'create',
        'boxel:creationPath': `${dir}/created`,
        data: {
          type: 'card',
          attributes: { firstName: 'Created' },
          meta: { adoptsFrom: { module: `${realm}person`, name: 'Person' } },
        },
      });
      let batches: [string, (realm: string, dir: string) => unknown[]][] = [
        ['an update of a stored card', (realm) => [update(`${realm}person-1`)]],
        ['a create at a new path', (realm, dir) => [create(realm, dir)]],
        [
          'an update of a missing card',
          (realm, dir) => [update(`${realm}${dir}/missing`)],
        ],
        [
          'a create beside an update of a missing card',
          (realm, dir) => [
            create(realm, dir),
            update(`${realm}${dir}/missing`),
          ],
        ],
      ];
      let written = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          for (let [batch, operationsIn] of batches) {
            let at = `${kind} | ${label} | ${batch}`;
            let httpDir = `operations-${written++}`;
            let mcpDir = `operations-${written++}`;
            // Where each written card landed, with its transport's directory
            // named alike, and a path the realm chose named as one.
            let landed = (ids: string[], dir: string) =>
              ids.map((id) => {
                let path = id.slice(target.url.length);
                return path.startsWith(`${dir}/`) || path === 'person-1'
                  ? path.replace(dir, '<dir>')
                  : '<chosen by the realm>';
              });
            let response = await target.handle(
              new Request(`${target.url}_operations`, {
                method: 'POST',
                headers: {
                  Accept: SupportedMimeType.BoxelOperations,
                  'Content-Type': SupportedMimeType.BoxelOperations,
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
                body: JSON.stringify({
                  'boxel:operations': operationsIn(target.url, httpDir),
                }),
              }),
            );
            if (!response) {
              throw new Error(`${at}: the realm did not answer`);
            }
            let route: unknown;
            if (response.status === 200 || response.status === 201) {
              let { 'atomic:results': results } = JSON.parse(
                await response.text(),
              ) as { 'atomic:results': { data: { id: string } }[] };
              route = {
                written: landed(
                  results.map(({ data }) => data.id),
                  httpDir,
                ),
              };
            } else {
              let worded = await refusalFromHttpResponse(response.clone());
              if (worded?.reason.code === 'insufficient-scope') {
                // As for the atomic route: HTTP words the ceiling's refusal
                // of a read-only connection's write as a scope the route
                // lacks.
                route = { refused: 'ceiling-exceeded' };
              } else if (worded) {
                route = {
                  refused: connectorRefusal({
                    refusal: true,
                    kind: 'final',
                    reason: worded.reason,
                    ...(worded.shown ? { shown: worded.shown } : {}),
                    requester: caller.requester,
                    message: '',
                  }).refused,
                };
              } else {
                route = { refused: codeOfStatus(response.status) };
              }
            }
            let connector = await access.runOperations(
              {
                realm: target.url,
                mode: 'write',
                body: { 'boxel:operations': operationsIn(target.url, mcpDir) },
                writeId: 'w-clear-operations',
              },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : {
                    written: landed(
                      (
                        connector['atomic:results'] as {
                          data: { id: string };
                        }[]
                      ).map(({ data }) => data.id),
                      mcpDir,
                    ),
                  },
              route,
              `${at}: ${response.status}`,
            );
          }
        }
      }
    });
  });

  module('deleting through /mcp', function () {
    // The same removal through `DELETE` and through `RealmAccess`'s
    // `deleteCard` and `deleteFile`, for each caller in each kind of realm:
    // a card the realm holds, a file it holds, a path holding nothing, and a
    // card removal of a path that holds a file. Each transport removes from a
    // directory of its own, written before the removal, so a removal through
    // one never meets the other's. The route's answer is read back as the
    // connector would name it: a removal as removed, a refusal by its code.
    test('answers as the delete routes do', async function (assert) {
      // 175 removals through each transport, each waiting on its own index
      // pass, take longer than the default minute.
      assert.timeout(600_000);
      let origin = new URL(realmURLOf('private')).origin;
      let registry = buildRegistry(origin);
      let mcp = registry.find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read boxel:write',
          { origin },
        );
        callers.push([`${label}, boxel:write`, token]);
      }
      // How the connector names the route's own refusal of a removal, by the
      // status it answers with (see `codeOfStatus`).
      let codeOfDeleteStatus = (status: number) =>
        status === 404
          ? 'not-found'
          : status === 403
            ? 'forbidden'
            : status === 400 || status === 405 || status === 415
              ? 'invalid-input'
              : `status ${status}`;
      type Removal = 'deleteCard' | 'deleteFile';
      // Each removal, with the one file its directory holds: the file it
      // names, or the file a fallback would resolve it to. A path holding
      // nothing needs nothing written, and every card written is one more
      // the realm indexes before the cases run.
      let removals: [
        string,
        Removal,
        string,
        'card.json' | 'note.md' | null,
      ][] = [
        ['a card the realm holds', 'deleteCard', 'card', 'card.json'],
        ['a file the realm holds', 'deleteFile', 'note.md', 'note.md'],
        ['a card that is not there', 'deleteCard', 'missing', null],
        ['a file that is not there', 'deleteFile', 'missing.md', null],
        ['a card removal of a file', 'deleteCard', 'note.md', 'note.md'],
        // A folder's URL, which the fallbacks would resolve to the
        // `card.json` beside it: refused by both transports, never removed.
        ['a card removal of a folder', 'deleteCard', 'card/', 'card.json'],
        ['a file removal of a folder', 'deleteFile', 'card/', 'card.json'],
      ];
      // A file the realm is part-way through writing, which each removal
      // answers as a path holding nothing, removing nothing. The route
      // refuses every OAuth token there before any procedure runs (route
      // choice's partial-write descriptor admits none), so `/mcp`, which
      // skips route choice, is held to its own answer for a missing path.
      let partials: [Removal, string][] = [
        ['deleteFile', 'missing.md'],
        ['deleteCard', 'missing'],
      ];
      let removed = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        // What each removal finds, in its transport's directory: every
        // directory this realm's cases use, written in one batch, since a
        // write per directory is too slow for the module's timeout. The
        // directories are numbered in the order the cases below take them.
        let card = JSON.stringify({
          data: {
            type: 'card',
            attributes: { firstName: 'Removed' },
            meta: {
              adoptsFrom: { module: `${target.url}person`, name: 'Person' },
            },
          },
        });
        let fixtures = new Map<string, string>();
        let partialFiles: string[] = [];
        let next = removed;
        for (let _caller of callers) {
          for (let [, , , holds] of removals) {
            for (let _transport of ['http', 'mcp']) {
              let dir = `removal-${next++}`;
              if (holds) {
                fixtures.set(
                  `${dir}/${holds}`,
                  holds === 'card.json' ? card : '# Note\n',
                );
              }
            }
          }
          for (let _partial of partials) {
            partialFiles.push(`removal-${next++}/note.md.boxel-partial`);
          }
        }
        await target.writeMany(fixtures);
        // A partly written file goes straight to disk, as a write that died
        // leaves one. The realm refuses to write that name, and a pass told
        // the realm just created it re-reads its 404 for a minute.
        for (let path of partialFiles) {
          let file = join(target.dir!, path);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, '# Half\n');
        }
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          for (let [removal, call, name, holds] of removals) {
            let at = `${kind} | ${label} | ${removal}`;
            let httpDir = `removal-${removed++}`;
            let mcpDir = `removal-${removed++}`;
            // The directories are written above in this same order; a case
            // whose file is missing would answer as a path holding nothing
            // through both transports and pass without testing anything.
            if (holds) {
              for (let dir of [httpDir, mcpDir]) {
                assert.true(
                  existsSync(join(target.dir!, dir, holds)),
                  `${at}: ${dir} holds ${holds}`,
                );
              }
            }
            let response = await target.handle(
              new Request(`${target.url}${httpDir}/${name}`, {
                method: 'DELETE',
                headers: {
                  Accept:
                    call === 'deleteCard'
                      ? SupportedMimeType.CardJson
                      : SupportedMimeType.CardSource,
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
              }),
            );
            if (!response) {
              throw new Error(`${at}: the realm did not answer`);
            }
            let route: unknown;
            if (response.status === 204) {
              route = { removed: true };
            } else {
              let worded = await refusalFromHttpResponse(response.clone());
              if (worded?.reason.code === 'insufficient-scope') {
                // Clear refuses a read-only connection's write at its
                // ceiling, which HTTP words as a scope the route lacks.
                route = { refused: 'ceiling-exceeded' };
              } else if (worded) {
                route = {
                  refused: connectorRefusal({
                    refusal: true,
                    kind: 'final',
                    reason: worded.reason,
                    ...(worded.shown ? { shown: worded.shown } : {}),
                    requester: caller.requester,
                    message: '',
                  }).refused,
                };
              } else {
                route = { refused: codeOfDeleteStatus(response.status) };
              }
            }
            let connector = await access[call](
              {
                url: `${target.url}${mcpDir}/${name}`,
                writeId: 'w-clear-delete',
              },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : { removed: true },
              route,
              `${at}: ${response.status}`,
            );
            if (name.endsWith('/')) {
              assert.notDeepEqual(
                route,
                { removed: true },
                `${at}: a folder's URL removes nothing`,
              );
            }
          }
          for (let [call, missing] of partials) {
            let dir = `removal-${removed++}`;
            let answer = async (name: string) => {
              let outcome = await access[call](
                {
                  url: `${target.url}${dir}/${name}`,
                  writeId: 'w-clear-delete',
                },
                caller,
              );
              return isRealmRefusal(outcome)
                ? { refused: outcome.refused }
                : { removed: true };
            };
            assert.deepEqual(
              await answer('note.md.boxel-partial'),
              await answer(missing),
              `${kind} | ${label} | ${call} of a partly written file answers as a missing path`,
            );
          }
        }
      }
    });
  });

  module('writing a declared create beside a policy change', function () {
    // An OAuth bearer's batch through `POST /_atomic` is held to the
    // policy-change guard (ADR 021 §1.6) on the path that writes a card
    // through its type's declared `create`, as on the plain write path.
    test('the route refuses it, and writes nothing', async function (assert) {
      let target = started.realms.private;
      let token = tokens.oauth.write;
      let send = (
        method: string,
        path: string,
        accept: string,
        body?: string,
      ) =>
        target.handle(
          new Request(`${target.url}${path}`, {
            method,
            headers: {
              Accept: accept,
              ...(body !== undefined ? { 'Content-Type': accept } : {}),
              Authorization: `Bearer ${token}`,
              [CLIENT_IP_HEADER]: '127.0.0.1',
            },
            ...(body !== undefined ? { body } : {}),
          }),
        );
      let filesNow = async () => {
        let response = await send('GET', '_mtimes', SupportedMimeType.Mtimes);
        let { data } = (await response!.json()) as {
          data: { attributes: { mtimes: Record<string, number> } };
        };
        return Object.keys(data.attributes.mtimes).sort();
      };
      await target.write(
        'declared-memo.gts',
        `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { operation } from "@cardstack/base/operations";
          export class Memo extends CardDef {
            @field body = contains(StringField);
            @field stamp = contains(StringField);
            @operation static create = {
              base: 'create',
              of: () => Memo,
              fill: { stamp: 'created' },
            };
          }
        `,
      );
      let memo = {
        type: 'card',
        attributes: { body: 'Beside' },
        meta: {
          adoptsFrom: { module: `${target.url}declared-memo`, name: 'Memo' },
        },
      };
      let before = await filesNow();
      let configHeld = before.includes(`${target.url}realm.json`);
      let configBefore = configHeld
        ? await (
            await send('GET', 'realm.json', SupportedMimeType.CardSource)
          )?.text()
        : undefined;
      let response = await send(
        'POST',
        '_atomic',
        SupportedMimeType.JSONAPI,
        JSON.stringify({
          'atomic:operations': [
            { op: 'add', href: 'memos/declared.json', data: memo },
            {
              op: configHeld ? 'update' : 'add',
              href: 'realm.json',
              data: JSON.parse(
                realmConfigCardJSON({
                  name: 'Renamed',
                  policy: `${target.url}policy`,
                }),
              ).data,
            },
          ],
        }),
      );
      let answered = await response?.text();
      assert.strictEqual(response?.status, 403, answered);
      assert.ok(
        answered?.includes('may not change'),
        `the guard's words: ${answered}`,
      );
      assert.deepEqual(await filesNow(), before, 'no file was written');
      if (configHeld) {
        assert.strictEqual(
          await (
            await send('GET', 'realm.json', SupportedMimeType.CardSource)
          )?.text(),
          configBefore,
          'the realm config is as it was',
        );
      }
    });
  });

  module('reading indexing errors through /mcp', function () {
    // The route and the connector's call run the one procedure under the
    // realm's Clear, so for each OAuth caller and realm kind they give one
    // answer: the same report, or the same refusal. The private realm holds
    // an errored row, so a report has a finding to compare and not only an
    // empty list.
    test('answers as the indexing errors route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let registry = buildRegistry(origin);
      let mcp = registry.find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read',
          { origin },
        );
        callers.push([`${label}, boxel:read`, token]);
      }
      let errored = (await started.dbAdapter.execute(
        `SELECT url, type FROM boxel_index
         WHERE realm_url = $1 AND (is_deleted IS NULL OR is_deleted = FALSE)
         ORDER BY type, url LIMIT 1`,
        { bind: [realmURLOf('private')] },
      )) as { url: string; type: string }[];
      if (errored.length === 0) {
        throw new Error('the private realm has no index row to mark errored');
      }
      let [row] = errored;
      await started.dbAdapter.execute(
        `UPDATE boxel_index SET has_error = TRUE, error_doc = $1::jsonb
         WHERE url = $2 AND type = $3`,
        {
          bind: [
            JSON.stringify({
              message: 'render failed',
              status: 500,
              title: 'RenderError',
              stack: 'Error: render failed\n    at render',
              additionalErrors: null,
            }),
            row.url,
            row.type,
          ],
        },
      );
      let reports = 0;
      let refusals = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          let response = await target.handle(
            new Request(`${target.url}_indexing-errors`, {
              headers: {
                Accept: SupportedMimeType.JSONAPI,
                Authorization: `Bearer ${token}`,
                [CLIENT_IP_HEADER]: '127.0.0.1',
              },
            }),
          );
          if (!response) {
            throw new Error(`${target.url}_indexing-errors is not served`);
          }
          let route: unknown;
          if (response.status === 200) {
            route = JSON.parse(await response.text());
            reports++;
          } else if (response.status === 404) {
            route = { refused: 'not-found' };
            refusals++;
          } else {
            refusals++;
            let worded = await refusalFromHttpResponse(response);
            if (!worded) {
              throw new Error(
                `${kind} | ${label}: no refusal reads from the route's ${response.status}`,
              );
            }
            route = {
              refused: connectorRefusal({
                refusal: true,
                kind: 'final',
                reason: worded.reason,
                ...(worded.shown ? { shown: worded.shown } : {}),
                requester: caller.requester,
                message: '',
              }).refused,
            };
          }
          let connector = await access.indexingErrors(
            { realm: target.url },
            caller,
          );
          assert.deepEqual(
            isRealmRefusal(connector)
              ? { refused: connector.refused }
              : connector,
            route,
            `${kind} | ${label}: ${response.status}`,
          );
          if (kind === 'private' && response.status === 200) {
            assert.deepEqual(
              (connector as { data: { id: string }[] }).data.map(
                ({ id }) => id,
              ),
              [`${row.type}::${row.url}`],
              `${label}: the errored row is reported`,
            );
          }
        }
      }
      assert.ok(reports > 0, 'some caller is answered with a report');
      assert.ok(refusals > 0, 'some caller is refused');
    });
  });

  module('checking capabilities through /mcp', function () {
    // An OAuth caller as the `/mcp` controller hands it to the connector's
    // access: the token resolved for the `/mcp` resource.
    async function connectorCaller(token: string) {
      let origin = new URL(realmURLOf('private')).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let lookup = await resolveOAuthAccessToken(
        started.dbAdapter,
        token,
        oauthIssuer(origin),
      );
      if (!lookup.ok) {
        throw new Error('the token did not resolve');
      }
      return {
        scopes: lookup.caller.scopes,
        oauthCaller: lookup.caller,
        requester: requesterFromOAuthCaller(lookup.caller, mcp),
        callId: 'test-call',
      };
    }

    function accessTo(kind: RealmKind) {
      let origin = new URL(realmURLOf('private')).origin;
      let target = started.realms[kind];
      return inProcessRealmAccess(
        inProcessHostFor(started.dbAdapter, origin, async () => target),
      );
    }

    async function tokenFor(user: string, scope: string) {
      let origin = new URL(realmURLOf('private')).origin;
      let { token } = await insertBoxelApiAccessToken(
        started.dbAdapter,
        user,
        scope,
        { origin },
      );
      return token;
    }

    // The questions each realm is asked: reading and updating its card,
    // creating one of its type and where, and a body the route rejects.
    function bodiesFor(realmURL: string) {
      let card = `${realmURL}person-1`;
      let type = { module: `${realmURL}person`, name: 'Person' };
      return {
        pairs: {
          checks: [
            { target: card, operation: 'read' },
            { target: card, operation: 'update' },
            { target: type, operation: 'create' },
          ],
          grantedPaths: [{ type, operation: 'create' }],
        },
        malformed: { checks: [{ target: card, operation: '' }] },
      };
    }

    // The route and the connector's call run the one procedure under the
    // realm's Clear, so for each OAuth caller and realm kind they give one
    // answer: the same answers to the same questions, the same rejection,
    // or the same refusal.
    test('answers as the capability check route does', async function (assert) {
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        callers.push([
          `${label}, boxel:read`,
          await tokenFor(user, 'boxel:read'),
        ]);
      }
      callers.push([
        'stranger, boxel:write',
        await tokenFor(STRANGER, 'boxel:read boxel:write'),
      ]);
      let answered = 0;
      let rejected = 0;
      let refused = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = accessTo(kind);
        for (let [label, token] of callers) {
          let caller = await connectorCaller(token);
          for (let [shape, body] of Object.entries(bodiesFor(target.url))) {
            let response = await target.handle(
              new Request(`${target.url}_capabilities`, {
                method: 'POST',
                headers: {
                  Accept: SupportedMimeType.JSON,
                  'Content-Type': SupportedMimeType.JSON,
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
                body: JSON.stringify(body),
              }),
            );
            if (!response) {
              throw new Error(`${target.url}_capabilities is not served`);
            }
            let route: unknown;
            if (response.status === 200) {
              route = JSON.parse(await response.text());
              answered++;
            } else if (response.status === 400) {
              route = { refused: 'invalid-input' };
              rejected++;
            } else if (response.status === 404) {
              route = { refused: 'not-found' };
              refused++;
            } else {
              refused++;
              let worded = await refusalFromHttpResponse(response);
              if (!worded) {
                throw new Error(
                  `${kind} | ${label} | ${shape}: no refusal reads from the route's ${response.status}`,
                );
              }
              route = {
                refused: connectorRefusal({
                  refusal: true,
                  kind: 'final',
                  reason: worded.reason,
                  ...(worded.shown ? { shown: worded.shown } : {}),
                  requester: caller.requester,
                  message: '',
                }).refused,
              };
            }
            let connector = await access.checkCapabilities(
              { realm: target.url, ...(body as object) },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : connector,
              route,
              `${kind} | ${label} | ${shape}: ${response.status}`,
            );
          }
        }
      }
      assert.ok(answered > 0, 'some caller is answered');
      assert.ok(rejected > 0, 'a malformed body is rejected');
      assert.ok(refused > 0, 'some caller is refused');
    });

    // A read-only connection is refused anything past its ceiling before the
    // ACL is asked, so the realm's policy never judges it, even where the
    // policy would grant it (ADR 056 §1.4).
    test('a boxel:read caller asking whether it may update is told no, without the policy', async function (assert) {
      let realm = started.realms.policy;
      let access = accessTo('policy');
      let card = `${realm.url}person-1`;
      let ask = async (scopes: string) => {
        let outcome = await access.checkCapabilities(
          { realm: realm.url, checks: [{ target: card, operation: 'update' }] },
          await connectorCaller(await tokenFor(STRANGER, scopes)),
        );
        if (isRealmRefusal(outcome)) {
          throw new Error(`refused: ${outcome.refused}: ${outcome.message}`);
        }
        return outcome.checks[0];
      };
      let evaluations = () =>
        realm.__testOnlyPolicyGateStats().predicateEvaluations;

      let before = evaluations();
      let readOnly = await ask('boxel:read');
      assert.deepEqual(
        { allowed: readOnly.allowed, reason: readOnly.reason },
        // A caller the ACL lists nowhere is told one thing, with no reason,
        // however the answer was reached.
        { allowed: false, reason: undefined },
        'the read-only connection may not update',
      );
      assert.strictEqual(
        evaluations(),
        before,
        'no grant was evaluated for the update the ceiling refused',
      );

      let afterRead = evaluations();
      let writable = await ask('boxel:read boxel:write');
      assert.true(
        writable.allowed,
        "the same user's writing connection may update, as the policy grants",
      );
      assert.true(
        evaluations() > afterRead,
        "the writing connection's check did evaluate the policy's grant",
      );
    });

    // Where the ACL lists the user, a read-only connection is told why: its
    // user may write, so only the ceiling refused it.
    test('a boxel:read caller whom the ACL lets write is told no, with the reason', async function (assert) {
      let realm = started.realms.private;
      let access = accessTo('private');
      let card = `${realm.url}person-1`;
      let ask = async (token: string) => {
        let outcome = await access.checkCapabilities(
          { realm: realm.url, checks: [{ target: card, operation: 'update' }] },
          await connectorCaller(token),
        );
        if (isRealmRefusal(outcome)) {
          throw new Error(`refused: ${outcome.refused}: ${outcome.message}`);
        }
        let [{ allowed, reason }] = outcome.checks;
        return { allowed, reason };
      };
      assert.deepEqual(
        await ask(tokens.oauth.read),
        { allowed: false, reason: 'operation-not-permitted' },
        'the owner over a read-only connection',
      );
      assert.deepEqual(
        await ask(tokens.oauth.write),
        { allowed: true, reason: undefined },
        'the owner over a writing connection',
      );
    });
  });

  module('linting through /mcp', function (hooks) {
    warmLintThread(hooks);

    // The route and the connector's call run the one procedure under the
    // realm's Clear, so for each OAuth caller and realm kind they give one
    // answer: the same report on a source autofix changes, the same
    // rejection of an empty one, or the same refusal.
    test('answers as the lint route does', async function (assert) {
      let origin = new URL(realmURLOf('private')).origin;
      let mcp = buildRegistry(origin).find(
        (resource) => resourcePath(resource) === MCP_RESOURCE_PATH,
      ) as OAuthResource;
      let boxelApi = oauthIssuer(origin);
      let callers: [string, string][] = [
        ['owner, boxel:read', tokens.oauth.read],
        ['owner, boxel:write', tokens.oauth.write],
      ];
      for (let [label, user] of [
        ['reader', READER],
        ['writer', WRITER],
        ['stranger', STRANGER],
      ] as const) {
        let { token } = await insertBoxelApiAccessToken(
          started.dbAdapter,
          user,
          'boxel:read',
          { origin },
        );
        callers.push([`${label}, boxel:read`, token]);
      }
      let filename = 'answer.ts';
      let sources = {
        unformatted: 'export const answer=42',
        empty: '  \n',
      };
      let reports = 0;
      let rejected = 0;
      let refusals = 0;
      for (let kind of REALM_KINDS) {
        let target = started.realms[kind];
        let access = inProcessRealmAccess(
          inProcessHostFor(started.dbAdapter, origin, async () => target),
        );
        for (let [label, token] of callers) {
          let lookup = await resolveOAuthAccessToken(
            started.dbAdapter,
            token,
            boxelApi,
          );
          if (!lookup.ok) {
            throw new Error(`${label}: the token did not resolve`);
          }
          let caller = {
            scopes: lookup.caller.scopes,
            oauthCaller: lookup.caller,
            requester: requesterFromOAuthCaller(lookup.caller, mcp),
            callId: 'test-call',
          };
          for (let [shape, source] of Object.entries(sources)) {
            let response = await target.handle(
              new Request(`${target.url}_lint`, {
                method: 'POST',
                headers: {
                  Accept: SupportedMimeType.JSON,
                  'X-HTTP-Method-Override': 'QUERY',
                  [LINT_FILENAME_HEADER]: encodeLintFilename(filename),
                  Authorization: `Bearer ${token}`,
                  [CLIENT_IP_HEADER]: '127.0.0.1',
                },
                body: source,
              }),
            );
            if (!response) {
              throw new Error(`${target.url}_lint is not served`);
            }
            let route: unknown;
            if (response.status === 200) {
              route = JSON.parse(await response.text());
              reports++;
            } else if (response.status === 400) {
              assert.strictEqual(
                response.headers.get('content-type'),
                SupportedMimeType.JSON,
                `${kind} | ${label} | ${shape}: the route's own content type`,
              );
              assert.strictEqual(
                await response.text(),
                JSON.stringify({ error: 'Empty source code provided' }),
                `${kind} | ${label} | ${shape}: the route's own body`,
              );
              route = { refused: 'invalid-input' };
              rejected++;
            } else if (response.status === 404) {
              route = { refused: 'not-found' };
              refusals++;
            } else {
              refusals++;
              let worded = await refusalFromHttpResponse(response);
              if (!worded) {
                throw new Error(
                  `${kind} | ${label} | ${shape}: no refusal reads from the route's ${response.status}`,
                );
              }
              route = {
                refused: connectorRefusal({
                  refusal: true,
                  kind: 'final',
                  reason: worded.reason,
                  ...(worded.shown ? { shown: worded.shown } : {}),
                  requester: caller.requester,
                  message: '',
                }).refused,
              };
            }
            let connector = await access.lint(
              { realm: target.url, filename, source },
              caller,
            );
            assert.deepEqual(
              isRealmRefusal(connector)
                ? { refused: connector.refused }
                : connector,
              route,
              `${kind} | ${label} | ${shape}: ${response.status}`,
            );
            if (response.status === 200) {
              assert.strictEqual(
                (connector as { output: string }).output,
                'export const answer = 42;\n',
                `${kind} | ${label}: the source as autofix left it`,
              );
            }
          }
        }
      }
      assert.ok(reports > 0, 'some caller is answered with a report');
      assert.ok(rejected > 0, 'an empty source is rejected');
      assert.ok(refusals > 0, 'some caller is refused');
    });
  });

  module('the order', function () {
    test('OAuth admission: scope before the ceiling, the ceiling before assume-user', async function (assert) {
      await expect(
        assert,
        clear(
          'private',
          credential('OAuth token: boxel:spend-credit'),
          CARD_WRITE,
          { 'X-Boxel-Assume-User': READER },
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'insufficient-scope',
          scope: ['boxel:spend-credit', 'boxel:write'],
          requester: `user:oauth:${OWNER}`,
          effectiveUser: OWNER,
        },
        'a token that reaches neither the route nor another user is refused for the route',
      );
      await expect(
        assert,
        clear('private', credential('OAuth tab token: capture'), CARD_WRITE, {
          'X-Boxel-Assume-User': READER,
        }),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'ceiling-exceeded',
          scope: [],
          requester: `user:tab:${OWNER}`,
          effectiveUser: OWNER,
        },
        'a token the route map admits but its ceiling refuses, and that also assumes a user, is refused for the ceiling',
      );
    });

    test('run admission comes before everything else', async function (assert) {
      await expect(
        assert,
        clear(
          'archived-private',
          credential('automation run token: another realm'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'authentication-required',
          requester: `run:${WRITER}`,
          effectiveUser: WRITER,
        },
        'a run for another realm is refused as such, not sealed',
      );
      await expect(
        assert,
        clear(
          'archived-private',
          credential('automation run token: this realm'),
          CARD_READ,
        ),
        {
          outcome: 'refused',
          kind: 'final',
          code: 'archived',
          requester: `run:${WRITER}:with-card`,
          effectiveUser: WRITER,
        },
        'an admitted run meets the seal like anyone the ACL lets read',
      );
    });
  });
});

// A response's whole body: a byte route sends a file's bytes as a stream
// beside the response, which its body doesn't carry.
async function bodyOf(response: Response): Promise<Uint8Array> {
  let stream = (response as { nodeStream?: AsyncIterable<Uint8Array | string> })
    .nodeStream;
  if (!stream) {
    return new Uint8Array(await response.arrayBuffer());
  }
  let chunks: Uint8Array[] = [];
  for await (let chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}
