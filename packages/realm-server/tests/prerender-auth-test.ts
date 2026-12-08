import QUnit from 'qunit';
const { module, test } = QUnit;

import { basename } from 'path';
import {
  presentsAsRenderSession,
  renderSessionSecret,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  buildCreatePrerenderAuth,
  mintsRenderSessions,
} from '../prerender/auth.ts';
import { renderActorFor } from '../prerender/render-runner.ts';
import { verifyJWT } from '../jwt.ts';
import {
  createJWT,
  retrieveRenderSessionClaim,
  retrieveTokenClaim,
} from '../utils/jwt.ts';

const secretSeed = 'prerender-auth-test-seed';
const userId = '@user:localhost';

// A token's claims, verified under the key its family is signed with.
function claimsFor(auth: string, realm: string) {
  let sessions = JSON.parse(auth) as Record<string, string>;
  let token = sessions[realm];
  return verifyJWT(
    token,
    presentsAsRenderSession(token)
      ? renderSessionSecret(secretSeed)
      : secretSeed,
  );
}

module(basename(import.meta.filename), function () {
  test('a given realm server URL is used for every realm', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://other.example/user/realm/': ['read', 'write'],
    });
    assert.strictEqual(
      claimsFor(auth, '@cardstack/base/').realmServerURL,
      'http://realm-server.example/',
    );
    assert.strictEqual(
      claimsFor(auth, 'http://other.example/user/realm/').realmServerURL,
      'http://realm-server.example/',
    );
  });

  test('a prefix-form realm id resolves to the origin of its mapped URL', function (assert) {
    let virtualNetwork = new VirtualNetwork();
    virtualNetwork.addRealmMapping(
      '@cardstack/base/',
      'http://localhost:4201/base/',
    );
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      undefined,
      (realm) => virtualNetwork.toURL(realm),
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://localhost:4202/test/': ['read', 'write'],
    });

    let baseClaims = claimsFor(auth, '@cardstack/base/');
    assert.strictEqual(baseClaims.realm, '@cardstack/base/');
    assert.strictEqual(baseClaims.realmServerURL, 'http://localhost:4201/');
    assert.deepEqual(baseClaims.permissions, ['read']);
    assert.strictEqual(
      claimsFor(auth, 'http://localhost:4202/test/').realmServerURL,
      'http://localhost:4202/',
    );
  });

  test('a realm whose URL cannot be determined gets no token, and the others still do', function (assert) {
    let virtualNetwork = new VirtualNetwork();
    virtualNetwork.addRealmMapping(
      '@cardstack/base/',
      'http://localhost:4201/base/',
    );
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      undefined,
      (realm) => virtualNetwork.toURL(realm),
    );
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      '@cardstack/catalog/': ['read'],
    });
    let sessions = JSON.parse(auth) as Record<string, string>;
    assert.deepEqual(Object.keys(sessions), ['@cardstack/base/']);
    assert.strictEqual(
      claimsFor(auth, '@cardstack/base/').realmServerURL,
      'http://localhost:4201/',
    );
  });

  test('a prefix-form realm id with no resolver gets no token', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(secretSeed);
    let auth = createPrerenderAuth(userId, {
      '@cardstack/base/': ['read'],
      'http://localhost:4202/test/': ['read'],
    });
    let sessions = JSON.parse(auth) as Record<string, string>;
    assert.deepEqual(Object.keys(sessions), ['http://localhost:4202/test/']);
  });

  test('a realm-authority session carries the claim on every token, and an ordinary one on none', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let permissions = {
      'http://localhost:4202/test/': ['read' as const, 'realm-owner' as const],
      'http://localhost:4202/other/': ['read' as const],
    };

    let authority = createPrerenderAuth(userId, permissions, {
      realmAuthority: true,
    });
    let authoritySessions = JSON.parse(authority) as Record<string, string>;
    for (let realm of Object.keys(permissions)) {
      assert.true(
        claimsFor(authority, realm).realmAuthority,
        `the token for ${realm} says it is a realm-authority session`,
      );
      assert.deepEqual(
        claimsFor(authority, realm).renderSession,
        { scope: 'owner-read-set' },
        `the token for ${realm} is a render session`,
      );
      assert.throws(
        () => verifyJWT(authoritySessions[realm], secretSeed),
        `the token for ${realm} is not signed with the bare seed`,
      );
    }

    let ordinary = createPrerenderAuth(userId, permissions);
    for (let realm of Object.keys(permissions)) {
      assert.strictEqual(
        claimsFor(ordinary, realm).realmAuthority,
        undefined,
        `the token for ${realm} carries no claim`,
      );
      assert.strictEqual(
        claimsFor(ordinary, realm).renderSession,
        undefined,
        `the token for ${realm} is not a render session`,
      );
    }
  });

  test('until render sessions are switched on, a realm-authority session is the older one, under the bare seed', function (assert) {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
      undefined,
      { mintRenderSessions: () => false },
    );
    let realm = 'http://localhost:4202/test/';
    let sessions = JSON.parse(
      createPrerenderAuth(
        userId,
        { [realm]: ['read', 'realm-owner'] },
        { realmAuthority: true },
      ),
    ) as Record<string, string>;
    let claims = verifyJWT(sessions[realm], secretSeed);
    assert.true(claims.realmAuthority, 'it carries realm authority');
    assert.strictEqual(
      claims.renderSession,
      undefined,
      'it is not a render session',
    );
  });

  test('render sessions are minted only when BOXEL_MINT_RENDER_SESSIONS is true', function (assert) {
    let saved = process.env.BOXEL_MINT_RENDER_SESSIONS;
    try {
      delete process.env.BOXEL_MINT_RENDER_SESSIONS;
      assert.false(mintsRenderSessions(), 'off when unset');
      process.env.BOXEL_MINT_RENDER_SESSIONS = 'false';
      assert.false(mintsRenderSessions(), 'off when false');
      process.env.BOXEL_MINT_RENDER_SESSIONS = 'true';
      assert.true(mintsRenderSessions(), 'on when true');
    } finally {
      if (saved === undefined) {
        delete process.env.BOXEL_MINT_RENDER_SESSIONS;
      } else {
        process.env.BOXEL_MINT_RENDER_SESSIONS = saved;
      }
    }
  });

  test("a token is refused when it claims a family other than its key's", function (assert) {
    let claims = {
      user: userId,
      sessionRoom: '',
      realmAuthority: true as const,
      renderSession: { scope: 'owner-read-set' as const },
    };
    let underBareSeed = `Bearer ${createJWT(claims, secretSeed)}`;
    assert.throws(
      () => retrieveTokenClaim(underBareSeed, secretSeed),
      'a render session signed under the bare seed is refused there',
    );

    let underRenderKey = `Bearer ${createJWT(claims, renderSessionSecret(secretSeed))}`;
    assert.true(
      retrieveRenderSessionClaim(underRenderKey, secretSeed).realmAuthority,
      'a render session signed under its own key is accepted',
    );

    let plainUnderRenderKey = `Bearer ${createJWT(
      { user: userId, sessionRoom: '' },
      renderSessionSecret(secretSeed),
    )}`;
    assert.throws(
      () => retrieveRenderSessionClaim(plainUnderRenderKey, secretSeed),
      'a session that is not a render session is refused under the render key',
    );
  });

  module('the actor a render runs as', function () {
    let createPrerenderAuth = buildCreatePrerenderAuth(
      secretSeed,
      'http://realm-server.example',
    );
    let permissions = {
      'http://localhost:4202/test/': ['read' as const],
      'http://localhost:4202/other/': ['read' as const],
    };

    test('ordinary sessions for one user run as that user', function (assert) {
      assert.strictEqual(
        renderActorFor(createPrerenderAuth(userId, permissions)),
        userId,
      );
    });

    test('realm-authority sessions run as nobody', function (assert) {
      assert.strictEqual(
        renderActorFor(
          createPrerenderAuth(userId, permissions, { realmAuthority: true }),
        ),
        null,
      );
    });

    test('an anonymous render, with no session, runs as nobody', function (assert) {
      assert.strictEqual(renderActorFor('{}'), null);
    });

    test('sessions naming more than one user run as nobody', function (assert) {
      let mine = JSON.parse(
        createPrerenderAuth(userId, {
          'http://localhost:4202/test/': ['read'],
        }),
      );
      let theirs = JSON.parse(
        createPrerenderAuth('@someone-else:localhost', {
          'http://localhost:4202/other/': ['read'],
        }),
      );
      assert.strictEqual(
        renderActorFor(JSON.stringify({ ...mine, ...theirs })),
        null,
      );
    });

    test('auth that cannot be read runs as nobody', function (assert) {
      let nullPayload = `x.${Buffer.from('null').toString('base64url')}.y`;
      for (let [label, auth] of [
        ['not JSON', 'not json'],
        ['a token that is not a string', JSON.stringify({ realm: 42 })],
        ['a token that is not a JWT', JSON.stringify({ realm: 'opaque' })],
        [
          'a token whose claims are null',
          JSON.stringify({ realm: nullPayload }),
        ],
      ]) {
        assert.strictEqual(renderActorFor(auth), null, label);
      }
    });
  });
});
