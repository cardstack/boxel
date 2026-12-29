import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type {
  OAuthCaller,
  OAuthScope,
} from '@cardstack/runtime-common/oauth-route-admission';
import {
  anonymousRequester,
  requesterFromOAuthCaller,
  requesterFromSessionClaim,
} from '../../realm-procedures/requester.ts';

const USER = '@alice:localhost';
const REALM = 'http://127.0.0.1:4444/alice/';
const GRANT_CREATED_AT = 1_700_000_000;

// Scopes as a resource declares them: two that let a token do something in a
// realm, one that lets it do nothing there.
function scope(name: string, realmPermission?: 'read' | 'write'): OAuthScope {
  return {
    name,
    description: `Scope ${name}.`,
    label: name,
    caution: false,
    routes: [],
    ...(realmPermission ? { realmPermission } : {}),
  };
}
const RESOURCE = {
  id: 'http://127.0.0.1:4444',
  scopes: [
    scope('boxel:read', 'read'),
    scope('boxel:write', 'write'),
    scope('boxel:spend-credit'),
  ],
};

function oauthCaller(scopes: string[]): OAuthCaller {
  return {
    user: USER,
    userId: 'user-row-id',
    grantId: 'grant-id',
    clientId: 'boxel-cli',
    scopes,
    grantCreatedAt: GRANT_CREATED_AT,
  };
}

module(`realm-procedures/${basename(import.meta.filename)}`, function () {
  module('requesterFromOAuthCaller', function () {
    test('a boxel:read token is a user via oauth whose ceiling is read', function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:read']),
        RESOURCE,
      );
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: USER,
        via: 'oauth',
        issuedAt: GRANT_CREATED_AT,
        oauth: {
          clientId: 'boxel-cli',
          scopes: ['boxel:read'],
          resourceScopes: RESOURCE.scopes,
          grant: { id: 'grant-id', userId: 'user-row-id' },
        },
        limits: { ceiling: 'read' },
      });
    });

    test('a boxel:write token has ceiling write, whatever else it holds', function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:read', 'boxel:write', 'boxel:spend-credit']),
        RESOURCE,
      );
      assert.strictEqual(requester.limits.ceiling, 'write');
    });

    test('a token for /mcp is a connector caller, and one for another resource is not', function (assert) {
      let caller = oauthCaller(['boxel:read', 'boxel:write']);
      let connector = requesterFromOAuthCaller(caller, {
        ...RESOURCE,
        id: 'http://127.0.0.1:4444/mcp',
      });
      assert.true(connector.oauth?.connector);
      assert.strictEqual(connector.limits.ceiling, 'write');
      for (let id of [
        'http://127.0.0.1:4444',
        'http://127.0.0.1:4444/mcp/other',
        'http://127.0.0.1:4444/other/mcp',
      ]) {
        let other = requesterFromOAuthCaller(caller, { ...RESOURCE, id });
        assert.false('connector' in other.oauth!, id);
      }
    });

    test('a token whose scopes allow nothing in a realm has no ceiling', function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:spend-credit']),
        RESOURCE,
      );
      assert.deepEqual(requester.limits, {});
    });

    test("a tab token is a user via tab, carrying its tab's purpose", function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:write']),
        RESOURCE,
        { purpose: 'run-command' },
      );
      assert.strictEqual(requester.via, 'tab');
      assert.deepEqual(requester.limits, {
        ceiling: 'write',
        tabPurpose: 'run-command',
      });
    });

    test('a capture tab token is held to read, whatever its grant holds', function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:read', 'boxel:write']),
        RESOURCE,
        { purpose: 'capture' },
      );
      assert.deepEqual(requester.limits, {
        ceiling: 'read',
        tabPurpose: 'capture',
      });
      let noCeiling = requesterFromOAuthCaller(
        oauthCaller(['boxel:spend-credit']),
        RESOURCE,
        { purpose: 'capture' },
      );
      assert.deepEqual(noCeiling.limits, { tabPurpose: 'capture' });
    });

    test("the issue time is the grant's creation", function (assert) {
      let requester = requesterFromOAuthCaller(
        oauthCaller(['boxel:read']),
        RESOURCE,
      );
      assert.strictEqual(requester.issuedAt, GRANT_CREATED_AT);
    });

    test('nothing the caller carries beyond what a requester names reaches the requester', function (assert) {
      // A caller object that somehow carries a session's claim: the builder
      // copies the fields a requester has, never the object (ADR 021 §1.6).
      let caller = {
        ...oauthCaller(['boxel:read']),
        secureSession: 'secure-session-row',
      } as OAuthCaller;
      let requester = requesterFromOAuthCaller(caller, RESOURCE);
      assert.notOk('secureSession' in requester);
      assert.deepEqual(Object.keys(requester).sort(), [
        'bearer',
        'issuedAt',
        'kind',
        'limits',
        'oauth',
        'via',
      ]);
    });
  });

  module('requesterFromSessionClaim', function () {
    test('an ordinary session is a user via session with its issue time', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: 'room',
        iat: 1_700_000_100,
      });
      assert.deepEqual(requester, {
        kind: 'user',
        bearer: USER,
        via: 'session',
        issuedAt: 1_700_000_100,
        limits: {},
      });
    });

    test('a delegated session is bound to the realm it names', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: '',
        delegated: true,
        realm: 'http://127.0.0.1:4444/alice',
        iat: 1_700_000_100,
      });
      assert.strictEqual(requester.via, 'delegated');
      assert.deepEqual(requester.limits, { boundRealm: REALM });
    });

    test('a delegated session that names no realm is bound to none', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: '',
        delegated: true,
        iat: 1_700_000_100,
      });
      assert.deepEqual(requester.limits, { boundRealm: '' });
    });

    test("a diagnostic session scoped to its card's realm is bound to that realm", function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: '',
        diagnostic: {
          id: 'mint-1',
          note: 'why',
          card: `${REALM}Card/1`,
          scope: 'realm',
          realm: 'http://127.0.0.1:4444/alice',
        },
        iat: 1_700_000_100,
      });
      assert.strictEqual(requester.via, 'diagnostic');
      assert.deepEqual(requester.limits, { boundRealm: REALM });
    });

    test("a diagnostic session scoped to the owner's read set carries no bound", function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: '',
        diagnostic: {
          id: 'mint-1',
          note: 'why',
          card: `${REALM}Card/1`,
          scope: 'owner-read-set',
          realm: REALM,
        },
        iat: 1_700_000_100,
      });
      assert.strictEqual(requester.via, 'diagnostic');
      assert.deepEqual(requester.limits, {});
    });

    test('a render session carries realm authority as a limit', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: '',
        realmAuthority: true,
        renderSession: { scope: 'owner-read-set' },
        iat: 1_700_000_100,
      });
      assert.strictEqual(requester.via, 'session');
      assert.deepEqual(requester.limits, { realmAuthority: true });
    });

    test('a session signed in on the secure origin carries the row its claim names, for Clear to check', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: 'room',
        secureSession: 'secure-session-row',
        iat: 1_700_000_100,
      });
      assert.strictEqual(requester.secureSession, 'secure-session-row');
      assert.strictEqual(requester.via, 'session');
    });

    test('a session without the claim carries no secure session', function (assert) {
      let requester = requesterFromSessionClaim({
        user: USER,
        sessionRoom: 'room',
        iat: 1_700_000_100,
      });
      assert.notOk('secureSession' in requester);
    });
  });

  module('anonymousRequester', function () {
    test('a request with no credential is anonymous, with no address yet', function (assert) {
      assert.deepEqual(anonymousRequester(), { kind: 'anonymous' });
    });
  });
});
