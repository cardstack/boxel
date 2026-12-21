import { expect, test } from '../../fixtures.ts';
import type { Page, TestInfo } from '@playwright/test';
import {
  appURL,
  secureOriginURL,
} from '../../../support/isolated-realm-server.ts';
import { getSharedSQLExecutor } from '../../../helpers/index.ts';
import {
  fillRegistration,
  followEmailLink,
  openSecurePage,
  signedInUser,
  uniqueName,
} from '../../../helpers/secure-origin-pages.ts';

// Creating an account on the secure origin where the Matrix server lets anyone
// register, as production's does. This run's Synapse is started from the
// `test-without-registration-token` template, so it asks for no invite code,
// and the register page has no step for one.

async function snapshot(testInfo: TestInfo, page: Page, name: string) {
  await testInfo.attach(name, {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
}

test.describe('The secure origin’s pages where registration is open', () => {
  test('creates an account, validating its email', async ({
    page,
  }, testInfo) => {
    let username = uniqueName('secure-reg');
    let email = `${username}@example.com`;
    let secure = await openSecurePage(page, 'sign-in');
    await secure.locator('[data-test-secure-register]').click();
    await expect(secure).toHaveURL(/\/register(\?|#|$)/);
    await expect(secure.getByLabel('Your Name')).toBeFocused();
    await expect(secure.locator('[data-test-register-btn]')).toBeDisabled();
    await expect(
      secure.locator(
        '[data-test-secure-field="username"] [data-test-input-group-suffix]',
      ),
    ).toHaveText('localhost');
    await snapshot(testInfo, secure, 'secure-register-1-form');

    await fillRegistration(secure, {
      name: 'Secure Registrant',
      email,
      username,
    });
    await snapshot(testInfo, secure, 'secure-register-2-filled');

    // The account's first sign-in fails once; trying again from the same page
    // signs in.
    let failedOnce = false;
    await secure.route(
      new URL('/_secure-session', appURL).href,
      async (route) => {
        if (!failedOnce && route.request().method() === 'POST') {
          failedOnce = true;
          await route.fulfill({
            status: 503,
            contentType: 'application/vnd.api+json',
            headers: { 'Access-Control-Allow-Origin': '*' },
            json: {
              errors: [
                {
                  status: '503',
                  code: 'unavailable',
                  detail:
                    'signing in is unavailable right now; try again later',
                },
              ],
            },
          });
          return;
        }
        await route.continue();
      },
    );
    await secure.getByLabel('Confirm Password').press('Enter');

    await expect(secure.locator('[data-test-email-validation]')).toHaveText(
      'Please check your email to complete registration',
    );
    await expect(secure.locator('[data-test-token-field]')).toBeHidden();
    await snapshot(testInfo, secure, 'secure-register-3-check-email');

    let validated = await followEmailLink(secure, email, 'Verify Email');
    // The link lands on the secure origin's own page.
    expect(new URL(validated.url()).origin).toBe(
      new URL(secureOriginURL).origin,
    );
    expect(new URL(validated.url()).pathname).toBe('/secure/verify-email');
    await expect(
      validated.locator('[data-test-email-validated]'),
    ).toBeVisible();
    await snapshot(testInfo, validated, 'secure-register-4-email-validated');

    // The page that asked carries on by itself, and ends signed in, once the
    // failed sign-in is tried again.
    await expect(secure.locator('[data-test-secure-error]')).toHaveText(
      'Signing in is unavailable right now; try again later.',
      { timeout: 60000 },
    );
    await secure.locator('[data-test-secure-retry-sign-in]').click();
    let user = await signedInUser(secure);
    expect(user).toBe(`@${username}:localhost`);
    await snapshot(testInfo, secure, 'secure-register-5-signed-in');

    // Set up as the app's first sign-in sets an account up, with no invite
    // code to record against the new user.
    let [record] = await getSharedSQLExecutor().executeSQL(
      `SELECT matrix_registration_token, session_room_id FROM users WHERE matrix_user_id = '${user}'`,
    );
    expect(record?.matrix_registration_token ?? null).toBeNull();
    expect(record?.session_room_id).toBeTruthy();

    // The secure origin is signed in as the new account, so the app's sign-in
    // goes there and comes straight back with the account's login token.
    await page.goto(appURL);
    await expect(
      page.locator('[data-test-operator-mode-stack="0"]'),
    ).toHaveCount(1, { timeout: 60_000 });
    await expect(page.locator('[data-test-profile-icon-button]')).toBeVisible();
    await page.locator('[data-test-profile-icon-button]').click();
    await expect(page.locator('[data-test-profile-icon-handle]')).toHaveText(
      user,
    );
  });
});
