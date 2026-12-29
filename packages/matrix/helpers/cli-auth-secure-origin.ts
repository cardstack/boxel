import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getMatrixTestContext } from './index.ts';
import { keyWriteTicketStatus } from './secure-origin-pages.ts';
import { appURL, secureOriginURL } from '../support/isolated-realm-server.ts';
import { browserLogin } from '../../boxel-cli/src/lib/sso-login.ts';
import type { BrowserLoginResult } from '../../boxel-cli/src/lib/sso-login.ts';

const HOST_URL = new URL('/', appURL).href;

// `browserLogin` against the secure origin, with `openBrowser` driving the
// page it opens.
export async function signInForProfile(
  openBrowser: (link: string) => Promise<void>,
): Promise<BrowserLoginResult> {
  let { matrixUrl } = getMatrixTestContext();
  return await browserLogin({
    matrixUrl: matrixUrl!,
    hostUrl: HOST_URL,
    secureOriginUrl: secureOriginURL,
    log: () => {},
    openBrowserFn: async (link) => {
      await openBrowser(link);
      return true;
    },
  });
}

// The Matrix device the CLI redeemed the login token for is its own, and
// works.
export async function expectOwnDevice(
  auth: BrowserLoginResult,
  userId: string,
) {
  let { matrixUrl } = getMatrixTestContext();
  expect(auth.userId).toBe(userId);
  let whoami = await fetch(`${matrixUrl}/_matrix/client/v3/account/whoami`, {
    headers: { Authorization: `Bearer ${auth.accessToken}` },
  });
  expect(whoami.status).toBe(200);
  expect(await whoami.json()).toMatchObject({
    user_id: userId,
    device_id: auth.deviceId,
  });
}

// The secure session handed beside it authorizes key changes, as `boxel keys`
// uses it.
export async function expectSecureSession(
  page: Page,
  auth: BrowserLoginResult,
  userId: string,
) {
  expect(auth.secureSession?.userId).toBe(userId);
  expect(await keyWriteTicketStatus(page, auth.secureSession!.token)).toBe(201);
}
