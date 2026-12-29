import { expect, test } from '../../fixtures.ts';
import type { Page, TestInfo } from '@playwright/test';
import {
  fillRegistration,
  followEmailLink,
  uniqueName,
} from '../../../helpers/secure-origin-pages.ts';
import {
  expectOwnDevice,
  expectSecureSession,
  signInForProfile,
} from '../../../helpers/cli-auth-secure-origin.ts';

// `boxel profile add` where the Matrix server lets anyone register, as
// production's does: this run's Synapse is started from the
// `test-without-registration-token` template, so the register page the CLI's
// sign-in page links to has no invite step.

async function snapshot(testInfo: TestInfo, page: Page, name: string) {
  await testInfo.attach(name, {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
}

test.describe('boxel profile add on the secure origin where registration is open', () => {
  test('creating an account hands the new account to the CLI', async ({
    page,
  }, testInfo) => {
    let username = uniqueName('cli-auth-reg');
    let email = `${username}@example.com`;

    let auth = await signInForProfile(async (link) => {
      await page.goto(link);
      await page.locator('[data-test-secure-register]').click();
      await expect(page).toHaveURL(/\/register(\?|#|$)/);
      await fillRegistration(page, {
        name: 'CLI Auth Registrant',
        email,
        username,
      });
      await page.getByLabel('Confirm Password').press('Enter');
      await expect(page.locator('[data-test-email-validation]')).toHaveText(
        'Please check your email to complete registration',
      );
      await expect(page.locator('[data-test-secure-cli-wait]')).toHaveText(
        "The CLI stops waiting after 30 minutes. If signing in doesn't reach it, run boxel profile add again.",
      );
      await snapshot(testInfo, page, 'cli-auth-5-register-check-email');
      await followEmailLink(page, email, 'Verify Email');
    });

    await expectOwnDevice(auth, `@${username}:localhost`);
    await expectSecureSession(page, auth, `@${username}:localhost`);
  });
});
