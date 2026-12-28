// `signCaptureURLs`: capture-URL tokens minted for a list of this realm's
// `_capture/` URLs, as a procedure (ADR 055 §1.1, §1.3). The work of the
// signing route (`QUERY _sign-capture-urls`), which serves it through
// `Realm.serve`.
//
// A signed URL authorizes its own GET without a header, for the fetches the
// host's auth service worker cannot reach. Signing is gated as reading the
// realm, the gate the capture serve enforces, so a token grants nothing the
// caller doesn't already hold; it only makes that grant portable. A token
// binds the reader the call vouches for, the same reader a capture on the URL
// is drawn as and served to, since serving it trusts the user it names as
// that reader. A caller vouched for as no one (a public realm's anonymous
// reader, or a session the realm can't vouch for) gets the URLs back
// unsigned: there is no user to bind a token to, and none is needed where
// anonymous read already serves.
//
// A list that isn't 1 to `MAX_CAPTURE_URLS_PER_SIGNING_REQUEST` strings, and
// any URL that isn't one of this realm's `_capture/` URLs, refuse the whole
// call (`invalid-input`).

import {
  CAPTURE_URL_TOKEN_PARAM,
  CAPTURE_URL_TOKEN_SCOPE,
  CAPTURE_URL_TOKEN_TTL_MS,
  MAX_CAPTURE_URLS_PER_SIGNING_REQUEST,
  captureURLTokenBinding,
} from '../../capture-url-token.ts';
import { CAPTURE_SERVING_PREFIX, isCaptureServingPath } from '../../paths.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { invalidInput } from '../work-refusal.ts';

// The realm ACL alone admits a caller to the capture serve, so signing its
// URLs is answered on the ACL alone too.
export const SIGN_CAPTURE_URLS: RealmDescriptor = {
  name: 'capture-urls.sign',
  level: 'read',
  posture: { aclOnly: true },
};

// What the body's `urls` held, or `unreadable` for a body that isn't JSON
// with a `urls` member to read.
export type SignCaptureURLsInput = { urls: unknown } | 'unreadable';

export interface SignedCaptureURL {
  // The URL as the caller sent it.
  url: string;
  // The URL with its token, or the URL itself where no token was minted.
  signedUrl: string;
  // When the token expires, or null where none was minted.
  expiresAt: string | null;
}

export interface CaptureURLsSigned {
  signed: SignedCaptureURL[];
}

type Reads = Pick<
  RealmProcedureHost,
  'paths' | 'realmURL' | 'captureSigner' | 'signCaptureToken'
>;

export const signCaptureURLs: RealmProcedure<
  SignCaptureURLsInput,
  CaptureURLsSigned,
  Reads
> = defineProcedure(SIGN_CAPTURE_URLS, sign);

async function sign(
  input: SignCaptureURLsInput,
  clearance: Clearance,
  host: Reads,
): Promise<CaptureURLsSigned | Refusal> {
  if (input === 'unreadable') {
    return invalidInput(
      clearance,
      'Request body must be JSON with a "urls" array',
    );
  }
  let { urls } = input;
  if (
    !Array.isArray(urls) ||
    urls.length === 0 ||
    urls.length > MAX_CAPTURE_URLS_PER_SIGNING_REQUEST ||
    !urls.every((u): u is string => typeof u === 'string')
  ) {
    return invalidInput(
      clearance,
      `"urls" must be an array of 1-${MAX_CAPTURE_URLS_PER_SIGNING_REQUEST} strings`,
    );
  }
  let user = await host.captureSigner(clearance);
  let signed: SignedCaptureURL[] = [];
  for (let urlString of urls) {
    let url: URL;
    try {
      url = new URL(urlString);
    } catch {
      return invalidInput(clearance, `"${urlString}" is not a valid URL`);
    }
    if (!host.paths.inRealm(url)) {
      return invalidInput(
        clearance,
        `"${urlString}" is not in realm ${host.realmURL}`,
      );
    }
    let localPath = host.paths.local(url);
    if (!isCaptureServingPath(localPath)) {
      return invalidInput(
        clearance,
        `"${urlString}" is not a ${CAPTURE_SERVING_PREFIX} URL`,
      );
    }
    if (!user) {
      signed.push({ url: urlString, signedUrl: urlString, expiresAt: null });
      continue;
    }
    let token = host.signCaptureToken({
      user,
      realm: host.realmURL,
      scope: CAPTURE_URL_TOKEN_SCOPE,
      url: captureURLTokenBinding(localPath, url.searchParams),
    });
    let signedUrl = new URL(url.href);
    signedUrl.searchParams.set(CAPTURE_URL_TOKEN_PARAM, token);
    signed.push({
      url: urlString,
      signedUrl: signedUrl.href,
      expiresAt: new Date(Date.now() + CAPTURE_URL_TOKEN_TTL_MS).toISOString(),
    });
  }
  return { signed };
}
