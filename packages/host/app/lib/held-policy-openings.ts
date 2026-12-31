import type { PolicyShareAudit } from '@cardstack/runtime-common';

import { KeyShareError } from './key-shares';

import type RealmServerService from '../services/realm-server';

// The shared-key openings a realm's policy holds back from people who aren't
// signed in, read and confirmed through the realm server under the user's own
// realm-server session. A policy whose rules its code computes can come to let
// such callers send a key shared into the realm without any save of its card,
// and the realm then holds that opening back until one of its direct writers
// allows it (`policy-share-audit.ts` in runtime-common).

function heldURL(realmServer: RealmServerService): string {
  return new URL('_policy-held-openings', realmServer.url).href;
}

async function refusal(response: Response): Promise<KeyShareError> {
  let detail: string | undefined;
  try {
    let body = await response.json();
    let [error] = body?.errors ?? [];
    detail =
      typeof error === 'string' ? error : (error?.detail ?? error?.title);
  } catch {
    // a body that isn't JSON leaves the status to speak for itself
  }
  return new KeyShareError(
    response.status,
    detail ?? `the realm server answered ${response.status}`,
  );
}

// What the realm's policy holds back, as the audit a direct writer confirms
// it from: null when nothing it holds back would open a shared key, and
// undefined when the user isn't one of the realm's direct writers.
export async function heldPolicyOpenings(
  realmServer: RealmServerService,
  realm: string,
): Promise<PolicyShareAudit | null | undefined> {
  let url = new URL(heldURL(realmServer));
  url.searchParams.set('realm', realm);
  let response = await realmServer.authedFetch(url.href, {
    headers: { Accept: 'application/vnd.api+json' },
  });
  if (response.status === 403) {
    return undefined;
  }
  if (!response.ok) {
    throw await refusal(response);
  }
  let { data } = (await response.json()) as {
    data: { attributes: { audit: PolicyShareAudit } } | null;
  };
  return data?.attributes.audit ?? null;
}

// Allows what the realm's policy holds back, as `audit` showed it. Refused
// with a 409 when what is held back has changed since.
export async function confirmHeldPolicyOpenings(
  realmServer: RealmServerService,
  realm: string,
  audit: PolicyShareAudit,
): Promise<void> {
  let response = await realmServer.authedFetch(heldURL(realmServer), {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.api+json',
      'Content-Type': 'application/vnd.api+json',
    },
    body: JSON.stringify({
      data: {
        type: 'policy-held-openings',
        attributes: { realm, confirmation: audit.confirmation },
      },
    }),
  });
  if (response.status === 409) {
    // What is held, or what allowing it opens, changed since it was shown.
    throw new KeyShareError(
      409,
      'The held calls changed while you were reviewing them. Review them again.',
    );
  }
  if (!response.ok) {
    throw await refusal(response);
  }
}
