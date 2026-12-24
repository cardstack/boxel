import type { Page } from '@playwright/test';

import { expect, test } from './fixtures.ts';
import { appURL, secureOriginURL } from '../support/isolated-realm-server.ts';
import { getSynapseURL } from '../support/environment-config.ts';
import {
  createUser,
  createSubscribedUser,
  createSubscribedUserAndLogin,
  setupPermissions,
  assertLoggedIn,
} from '../helpers/index.ts';

// Exercises Synapse's login_via_existing_session feature (MSC3882), which the
// test homeserver config enables. A client holding an access token mints a
// short-lived, single-use login token and hands a session off to the browser
// via ?loginToken — the pre-authenticated hand-off this repo consumes in the
// <SecureSignIn> component (packages/host/app/components/matrix/secure-sign-in.gts)
// when logged out, and in the index route (packages/host/app/routes/index.gts)
// to switch accounts when already logged in.
//
// A ?loginToken is one the app never asked for, so it names its account and
// signs in only once the user agrees (ADR 005 §1.7), unless the browser is
// already signed in as that account.
//
// NOTE: Synapse rate-limits get_token to one request per minute per user id
// (hardcoded in the servlet — no rc_* setting relaxes it), so every test here
// mints for a freshly registered user.
async function mintLoginToken(
  accessToken: string,
): Promise<{ login_token: string; expires_in_ms: number }> {
  let response = await fetch(
    `${getSynapseURL()}/_matrix/client/v1/login/get_token`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({}),
    },
  );
  expect(
    response.status,
    'get_token succeeds for an authenticated caller',
  ).toBe(200);
  return response.json();
}

// Agrees to the account a ?loginToken names, once the app asks.
async function confirmSignIn(page: Page, userId: string) {
  await expect(page.locator('[data-test-confirm-sign-in-account]')).toHaveText(
    userId,
  );
  await page.locator('[data-test-confirm-sign-in-accept]').click();
}

test.describe('login_via_existing_session', () => {
  test('a pre-authenticated client hands off a session to the browser via ?loginToken', async ({
    page,
  }) => {
    let { username, credentials } = await createSubscribedUser(
      'login-token-handoff',
    );
    await setupPermissions(credentials.userId, `${appURL}/`);

    let { login_token } = await mintLoginToken(credentials.accessToken);

    // The browser lands pre-authenticated with only the login token — no
    // username/password is ever entered.
    await page.goto(`${appURL}?loginToken=${login_token}`);
    await confirmSignIn(page, credentials.userId);

    await assertLoggedIn(page, {
      displayName: username,
      userId: credentials.userId,
    });

    // The single-use token is stripped from the URL so a refresh doesn't
    // re-trigger the (now spent) exchange, and the session persists.
    expect(new URL(page.url()).searchParams.has('loginToken')).toBe(false);
    await page.reload();
    await assertLoggedIn(page, {
      displayName: username,
      userId: credentials.userId,
    });
  });

  test('a ?loginToken switches accounts when the browser is already logged in as another user', async ({
    page,
  }) => {
    // User A is signed in in the browser.
    let userA = await createSubscribedUserAndLogin(page, 'account-switch-a');
    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });

    // User B hands off a session via a minted login token.
    let { username: usernameB, credentials: credentialsB } =
      await createSubscribedUser('account-switch-b');
    await setupPermissions(credentialsB.userId, `${appURL}/`);
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    // The switch must go straight from session A to session B: record whether
    // the password form ever mounts during the hand-off page load.
    await page.addInitScript(() => {
      let w = window as {
        __sawPasswordForm?: boolean;
        __passwordFormObserverInstalled?: boolean;
      };
      // Observe `document`, not `document.documentElement`: this init script
      // runs at document-start when documentElement can still be null, so
      // observing it would throw before the flag is set. subtree:true still
      // catches the sign-in fields wherever they mount.
      new MutationObserver(() => {
        if (
          document.querySelector('[data-test-credential-fields-frame="login"]')
        ) {
          w.__sawPasswordForm = true;
        }
      }).observe(document, { childList: true, subtree: true });
      w.__passwordFormObserverInstalled = true;
    });

    // Landing with ?loginToken while logged in as A switches to B, once the
    // user agrees.
    await page.goto(`${appURL}?loginToken=${login_token}`);
    await expect(
      page.locator('[data-test-confirm-sign-in-message]'),
    ).toContainText(`You're signed in as ${userA.credentials.userId}`);
    await confirmSignIn(page, credentialsB.userId);

    await assertLoggedIn(page, {
      displayName: usernameB,
      userId: credentialsB.userId,
    });
    let observed = await page.evaluate(() => {
      let w = window as {
        __sawPasswordForm?: boolean;
        __passwordFormObserverInstalled?: boolean;
      };
      return {
        installed: w.__passwordFormObserverInstalled,
        saw: w.__sawPasswordForm,
      };
    });
    expect(observed.installed, 'the password-form observer installed').toBe(
      true,
    );
    expect(
      observed.saw,
      'the login form never appears during the switch',
    ).toBeFalsy();
    // The single-use token is stripped so a refresh can't re-trigger the
    // (now spent) exchange.
    expect(new URL(page.url()).searchParams.has('loginToken')).toBe(false);
  });

  test('a ?loginToken with a cardPath deep-links into the card after switching accounts', async ({
    page,
  }) => {
    await createSubscribedUserAndLogin(page, 'account-switch-deeplink-a');

    let { username: usernameB, credentials: credentialsB } =
      await createSubscribedUser('account-switch-deeplink-b');
    await setupPermissions(credentialsB.userId, `${appURL}/`);
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    // The shape `boxel browse test/fadhlan --profile B` produces: a login
    // token plus a deep link into a card.
    await page.goto(
      `${appURL}?loginToken=${login_token}&cardPath=test/fadhlan`,
    );
    await confirmSignIn(page, credentialsB.userId);

    // The deep link survives the account switch: the card opens for the new
    // session instead of the dashboard.
    await expect(
      page.locator(`[data-test-stack-card="${appURL}/fadhlan"]`),
    ).toHaveCount(1);
    await assertLoggedIn(page, {
      displayName: usernameB,
      userId: credentialsB.userId,
    });
  });

  test('a failed token exchange while logged in shows the account-switch failure page', async ({
    page,
  }) => {
    let userA = await createSubscribedUserAndLogin(
      page,
      'account-switch-bad-token',
    );
    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });

    // A dead token (expired, spent, or bogus) is validated before any teardown,
    // so instead of switching or logging the user out, the app shows a failure
    // page — the current session stays intact behind it.
    await page.goto(`${appURL}?loginToken=not-a-real-token`);

    await expect(page.locator('[data-test-account-switch-failed]')).toHaveCount(
      1,
    );
    // The single-use token is still stripped so a refresh can't re-attempt it.
    expect(new URL(page.url()).searchParams.has('loginToken')).toBe(false);

    // Back to home recovers into the still-valid current account.
    await page.locator('[data-test-account-switch-back-home]').click();
    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });
  });

  test('a ?loginToken switches accounts even when the stored session is revoked server-side', async ({
    page,
  }) => {
    let userA = await createSubscribedUserAndLogin(
      page,
      'account-switch-stale-a',
    );
    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });

    // Revoke A's session server-side while leaving it persisted in the browser:
    // the days-old-session shape `boxel browse` targets, where the stored auth
    // is now dead. Booting it first would fail and drop the token, so the switch
    // has to run ahead of the boot.
    let accessTokenA = await page.evaluate(
      () => JSON.parse(localStorage.getItem('auth') ?? '{}').access_token,
    );
    let revoke = await fetch(`${getSynapseURL()}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessTokenA}` },
    });
    expect(revoke.status, 'A’s stored session is revoked server-side').toBe(
      200,
    );

    let { username: usernameB, credentials: credentialsB } =
      await createSubscribedUser('account-switch-stale-b');
    await setupPermissions(credentialsB.userId, `${appURL}/`);
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    await page.goto(`${appURL}?loginToken=${login_token}`);
    await confirmSignIn(page, credentialsB.userId);

    await assertLoggedIn(page, {
      displayName: usernameB,
      userId: credentialsB.userId,
    });
    expect(new URL(page.url()).searchParams.has('loginToken')).toBe(false);
  });

  test('switching accounts revokes the previous account server-side', async ({
    page,
  }) => {
    let userA = await createSubscribedUserAndLogin(
      page,
      'account-switch-revoke-a',
    );
    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });

    // Capture A's access token from the browser before the switch clears it.
    let accessTokenA = await page.evaluate(
      () => JSON.parse(localStorage.getItem('auth') ?? '{}').access_token,
    );
    let whoamiA = () =>
      fetch(`${getSynapseURL()}/_matrix/client/v3/account/whoami`, {
        headers: { Authorization: `Bearer ${accessTokenA}` },
      });
    expect(
      (await whoamiA()).status,
      'A’s token is valid before the switch',
    ).toBe(200);

    let { username: usernameB, credentials: credentialsB } =
      await createSubscribedUser('account-switch-revoke-b');
    await setupPermissions(credentialsB.userId, `${appURL}/`);
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    await page.goto(`${appURL}?loginToken=${login_token}`);
    await confirmSignIn(page, credentialsB.userId);
    await assertLoggedIn(page, {
      displayName: usernameB,
      userId: credentialsB.userId,
    });

    // The switch logs A out server-side even though A was never booted in this
    // browser session — the tear-down is handed A's captured auth. The switch
    // doesn't wait for that logout, so it can land after B is up.
    await expect
      .poll(async () => (await whoamiA()).status, {
        message: 'A’s token is rejected after the switch',
      })
      .toBe(401);
  });

  test('a ?loginToken for the account already stored asks nothing and leaves its session signed in', async ({
    page,
  }) => {
    let user = await createSubscribedUserAndLogin(page, 'same-account-token');
    await assertLoggedIn(page, {
      displayName: user.username,
      userId: user.credentials.userId,
    });
    let storedAccessToken = await page.evaluate(
      () => JSON.parse(localStorage.getItem('auth') ?? '{}').access_token,
    );

    let { login_token } = await mintLoginToken(user.credentials.accessToken);
    await page.goto(`${appURL}?loginToken=${login_token}`);
    await assertLoggedIn(page, {
      displayName: user.username,
      userId: user.credentials.userId,
    });
    await expect(page.locator('[data-test-confirm-sign-in]')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('loginToken')).toBe(false);

    // Another tab may be running the stored session, so it isn't logged out.
    let whoami = await fetch(
      `${getSynapseURL()}/_matrix/client/v3/account/whoami`,
      { headers: { Authorization: `Bearer ${storedAccessToken}` } },
    );
    expect(whoami.status, 'the stored session is still valid').toBe(200);
  });

  test('turning down a ?loginToken for another account stays signed in as the current one', async ({
    page,
  }) => {
    let userA = await createSubscribedUserAndLogin(page, 'decline-switch-a');
    let { credentials: credentialsB } =
      await createSubscribedUser('decline-switch-b');
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    // The app redeems the token to name its account; that session is the
    // one declining has to end.
    let redeemed = page.waitForResponse(
      (response) =>
        response.url().endsWith('/_matrix/client/v3/login') &&
        response.request().method() === 'POST',
    );
    await page.goto(`${appURL}?loginToken=${login_token}`);
    let { access_token: redeemedToken } = await (await redeemed).json();
    await expect(
      page.locator('[data-test-confirm-sign-in-account]'),
    ).toHaveText(credentialsB.userId);
    await page.locator('[data-test-confirm-sign-in-decline]').click();

    await assertLoggedIn(page, {
      displayName: userA.username,
      userId: userA.credentials.userId,
    });
    await expect
      .poll(
        async () =>
          (
            await fetch(`${getSynapseURL()}/_matrix/client/v3/account/whoami`, {
              headers: { Authorization: `Bearer ${redeemedToken}` },
            })
          ).status,
        { message: 'the session redeemed to name the account is ended' },
      )
      .toBe(401);
  });

  test('turning down a ?loginToken when the stored session is revoked goes on to sign in', async ({
    page,
  }) => {
    await createSubscribedUserAndLogin(page, 'decline-stale-a');
    let accessTokenA = await page.evaluate(
      () => JSON.parse(localStorage.getItem('auth') ?? '{}').access_token,
    );
    let revoke = await fetch(`${getSynapseURL()}/_matrix/client/v3/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessTokenA}` },
    });
    expect(revoke.status, 'A’s stored session is revoked server-side').toBe(
      200,
    );
    let { credentials: credentialsB } =
      await createSubscribedUser('decline-stale-b');
    let { login_token } = await mintLoginToken(credentialsB.accessToken);

    await page.goto(`${appURL}?loginToken=${login_token}`);
    await expect(
      page.locator('[data-test-confirm-sign-in-account]'),
    ).toHaveText(credentialsB.userId);
    await page.locator('[data-test-confirm-sign-in-decline]').click();

    // The stored session can't boot, so the confirmation page gives way to
    // signing in: the secure origin's sign-in, or the app's own sign-in page
    // when the user was sent to the secure origin moments ago.
    await expect
      .poll(async () => {
        let url = new URL(page.url());
        if (
          url.origin === new URL(secureOriginURL).origin &&
          url.pathname.endsWith('/sign-in')
        ) {
          return 'signing in';
        }
        return (await page
          .locator('[data-test-secure-sign-in-button]')
          .isVisible()) &&
          (await page.locator('[data-test-confirm-sign-in]').count()) === 0
          ? 'signing in'
          : 'stuck';
      })
      .toBe('signing in');
  });

  // ADR 005 §1.7: the login CSRF this guards against. Anyone can mint a token
  // for their own account and send it in the fragment form the secure origin
  // uses; a token the app never asked for signs nothing in.
  test('a crafted #loginToken for another account leaves the browser signed in as its own', async ({
    page,
  }) => {
    let victim = await createSubscribedUserAndLogin(page, 'crafted-link-a');
    let { credentials: attacker } =
      await createSubscribedUser('crafted-link-b');
    let { login_token } = await mintLoginToken(attacker.accessToken);

    // Away first: a navigation that changes only the fragment doesn't reload
    // the app.
    await page.goto('about:blank');
    await page.goto(`${appURL}#loginToken=${login_token}`);

    await assertLoggedIn(page, {
      displayName: victim.username,
      userId: victim.credentials.userId,
    });
    await expect(page.locator('[data-test-confirm-sign-in]')).toHaveCount(0);
    expect(new URL(page.url()).hash).not.toContain('loginToken');

    let unspent = await fetch(`${getSynapseURL()}/_matrix/client/v3/login`, {
      method: 'POST',
      body: JSON.stringify({ type: 'm.login.token', token: login_token }),
    });
    expect(unspent.status, 'the app never redeemed the token').toBe(200);
  });

  test('the minted token carries the configured 2-minute lifetime and exchanges for a new session', async () => {
    let { credentials } = await createUser('login-token');

    let { login_token, expires_in_ms } = await mintLoginToken(
      credentials.accessToken,
    );
    expect(login_token, 'a login token is returned').toBeTruthy();
    // token_timeout is configured as "2m" in the test homeserver.yaml; this is
    // the one assertion that catches the config block failing to reach Synapse.
    expect(expires_in_ms).toBe(120_000);

    let loginResponse = await fetch(
      `${getSynapseURL()}/_matrix/client/v3/login`,
      {
        method: 'POST',
        body: JSON.stringify({ type: 'm.login.token', token: login_token }),
      },
    );
    expect(loginResponse.status, 'login with the token succeeds').toBe(200);
    let session = (await loginResponse.json()) as {
      user_id: string;
      access_token: string;
      device_id: string;
    };
    expect(session.user_id).toBe(credentials.userId);
    expect(session.access_token, 'a fresh access token is issued').toBeTruthy();
    // The hand-off mints a new device independent of the caller's — a
    // separately-revocable session, not a copy of the minting one.
    expect(session.device_id).toBeTruthy();
    expect(session.device_id).not.toBe(credentials.deviceId);
  });

  test('a login token is single-use', async () => {
    let { credentials } = await createUser('login-token-reuse');
    let { login_token } = await mintLoginToken(credentials.accessToken);

    let first = await fetch(`${getSynapseURL()}/_matrix/client/v3/login`, {
      method: 'POST',
      body: JSON.stringify({ type: 'm.login.token', token: login_token }),
    });
    expect(first.status, 'the first exchange succeeds').toBe(200);

    let second = await fetch(`${getSynapseURL()}/_matrix/client/v3/login`, {
      method: 'POST',
      body: JSON.stringify({ type: 'm.login.token', token: login_token }),
    });
    expect(second.status, 'the token cannot be reused').toBe(403);
  });
});
