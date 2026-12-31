// A user's site names on the Boxel site domain, as procedures: whether one is
// free (`checkBoxelDomainAvailability`), the caller's claim for a realm
// (`readClaimedBoxelDomain`), claiming one (`claimBoxelDomain`) and releasing
// a claim (`releaseClaimedBoxelDomain`). The work of
// `/_check-boxel-domain-availability` and `/_boxel-claimed-domains`, which
// the routes' adapters (`handlers/handle-*-boxel-*domain*.ts`) and any caller
// in the process call alike.
//
// Any signed-in user may call them, about nothing but themselves: a claim
// only holds a site name for its user, and serves nothing until an
// administrator of a realm mounts the realm there (`procedures/host-urls.ts`).
// Each reads its input as the request carried it and checks it itself.
// `readClaimedBoxelDomain`, `claimBoxelDomain` and
// `releaseClaimedBoxelDomain` look the caller's account up before they read
// their input, so a caller with no account is answered 404 whatever it sent.

import {
  asExpressions,
  insert,
  param,
  query,
  update,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { validateSubdomain } from '../../lib/user-subdomain-validation.ts';
import { normalizeRealmURL } from '../../utils/realm-url.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  conflict,
  invalidInput,
  notFound,
  unprocessable,
} from '../work-refusals.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter' | 'domainsForPublishedRealms'>;

type Cleared = ServerClearance<AdmittedRequester<'user'>>;

export interface BoxelDomainAvailability {
  available: boolean;
  hostname: string;
  // Why the name can never be claimed, such as an invalid subdomain.
  error?: string;
  // Why a valid name isn't free: the caller's own workspace that holds it.
  // Absent when someone else holds it.
  reason?: string;
}

// A site name the caller claimed, for the realm it names.
export interface ClaimedBoxelDomain {
  id: string;
  hostname: string;
  subdomain: string;
  sourceRealmURL: string;
}

export interface CheckBoxelDomainAvailabilityInput {
  // The `subdomain` query parameter, as sent.
  subdomain: string | undefined;
}

export interface ReadClaimedBoxelDomainInput {
  // The `source_realm_url` query parameter, as sent.
  sourceRealmURL: string | undefined;
}

export interface ClaimBoxelDomainInput {
  // The request body, as sent: a `claimed-domain` JSON:API resource.
  body: string;
}

export interface ReleaseClaimedBoxelDomainInput {
  claimedDomainId: string | undefined;
}

export const checkBoxelDomainAvailabilityDescriptor: ServerDescriptor<'user'> =
  {
    name: 'checkBoxelDomainAvailability',
    level: 'read',
    target: 'caller',
    posture: { callers: 'user' },
  };

export const readClaimedBoxelDomainDescriptor: ServerDescriptor<'user'> = {
  name: 'readClaimedBoxelDomain',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user' },
};

// Claiming and releasing a domain change the caller's account, which the
// connector never does.
export const claimBoxelDomainDescriptor: ServerDescriptor<'user'> = {
  name: 'claimBoxelDomain',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
};

export const releaseClaimedBoxelDomainDescriptor: ServerDescriptor<'user'> = {
  name: 'releaseClaimedBoxelDomain',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
};

export const checkBoxelDomainAvailability: ServerProcedure<
  CheckBoxelDomainAvailabilityInput,
  BoxelDomainAvailability,
  'user',
  Reads
> = defineProcedure(
  checkBoxelDomainAvailabilityDescriptor,
  checkBoxelDomainAvailabilityRun,
);

export const readClaimedBoxelDomain: ServerProcedure<
  ReadClaimedBoxelDomainInput,
  ClaimedBoxelDomain,
  'user',
  Reads
> = defineProcedure(
  readClaimedBoxelDomainDescriptor,
  readClaimedBoxelDomainRun,
);

export const claimBoxelDomain: ServerProcedure<
  ClaimBoxelDomainInput,
  ClaimedBoxelDomain,
  'user',
  Reads
> = defineProcedure(claimBoxelDomainDescriptor, claimBoxelDomainRun);

export const releaseClaimedBoxelDomain: ServerProcedure<
  ReleaseClaimedBoxelDomainInput,
  void,
  'user',
  Pick<RealmServerDeps, 'dbAdapter'>
> = defineProcedure(
  releaseClaimedBoxelDomainDescriptor,
  releaseClaimedBoxelDomainRun,
);

// The Boxel site domain site names are claimed under. A server configured
// without one fails every call that needs it.
function boxelSiteDomainOf({ domainsForPublishedRealms }: Reads): string {
  let boxelSiteDomain = domainsForPublishedRealms?.boxelSite;
  if (!boxelSiteDomain) {
    throw new Error('domainsForPublishedRealms.boxelSite is required');
  }
  return boxelSiteDomain;
}

async function checkBoxelDomainAvailabilityRun(
  { subdomain }: CheckBoxelDomainAvailabilityInput,
  clearance: Cleared,
  deps: Reads,
): Promise<BoxelDomainAvailability | Refusal> {
  let boxelSiteDomain = boxelSiteDomainOf(deps);
  if (subdomain === undefined) {
    return unprocessable(
      clearance.requester,
      'subdomain query parameter is required',
    );
  }
  let validation = validateSubdomain(subdomain);
  let hostname = `${subdomain}.${boxelSiteDomain}`;
  let available = false;
  let error: string | undefined;
  let reason: string | undefined;
  if (!validation.valid) {
    error = validation.error;
  } else {
    let results = await query(deps.dbAdapter, [
      `SELECT id FROM claimed_domains_for_sites WHERE hostname = `,
      param(hostname),
      ` AND removed_at IS NULL`,
    ]);
    available = results.length === 0;
    if (!available) {
      let user = await getUserByMatrixUserId(
        deps.dbAdapter,
        clearance.requester.bearer,
      );
      reason = user
        ? await heldByCallerReason(deps.dbAdapter, hostname, user.id)
        : undefined;
    }
  }
  return { available, hostname, error, reason };
}

// Why the caller can't claim a site name they already claimed, naming the
// workspace that holds it so they know where to free it. Undefined when
// someone else holds the name, whose workspace isn't the caller's to see, and
// when the claim names no workspace in the registry, which the caller
// couldn't open.
async function heldByCallerReason(
  dbAdapter: Reads['dbAdapter'],
  hostname: string,
  userId: string,
  sourceRealmURL?: string,
): Promise<string | undefined> {
  let [claim] = await query(dbAdapter, [
    `SELECT r.url AS realm_url
       FROM claimed_domains_for_sites c
       JOIN realm_registry r ON r.id = c.realm_id
       WHERE c.hostname = `,
    param(hostname),
    ` AND c.user_id = `,
    param(userId),
    ` AND c.removed_at IS NULL`,
  ]);
  if (!claim) {
    return undefined;
  }
  let realmURL = String(claim.realm_url);
  if (realmURL === sourceRealmURL) {
    return `This workspace already holds ${hostname}`;
  }
  return `Your workspace ${realmURL} holds ${hostname}. Unmount it or unclaim the site name there before you claim it for another workspace.`;
}

async function readClaimedBoxelDomainRun(
  { sourceRealmURL: rawSourceRealmURL }: ReadClaimedBoxelDomainInput,
  clearance: Cleared,
  deps: Reads,
): Promise<ClaimedBoxelDomain | Refusal> {
  let boxelSiteDomain = boxelSiteDomainOf(deps);
  let { requester } = clearance;
  let user = await getUserByMatrixUserId(deps.dbAdapter, requester.bearer);
  if (!user) {
    return notFound(requester, 'user is not found');
  }
  if (!rawSourceRealmURL) {
    return invalidInput(
      requester,
      'source_realm_url query parameter is required',
    );
  }
  let parsedSourceRealmURL = normalizeRealmURL(rawSourceRealmURL);
  if (!parsedSourceRealmURL) {
    return invalidInput(
      requester,
      'source_realm_url query parameter must be a valid URL',
    );
  }
  let sourceRealmURL = parsedSourceRealmURL.href;

  // The request names the realm by its URL. The claim names it by its
  // registry id, so the URL is resolved to the id through the registry, and
  // the answer carries the realm's URL as the registry has it.
  let claims = await query(deps.dbAdapter, [
    `SELECT c.id, c.hostname, r.url AS realm_url, c.claimed_at
         FROM claimed_domains_for_sites c
         JOIN realm_registry r ON r.id = c.realm_id
         WHERE c.user_id = `,
    param(user.id),
    ` AND r.url = `,
    param(sourceRealmURL),
    ` AND c.removed_at IS NULL`,
  ]);
  if (claims.length === 0) {
    return notFound(requester, 'No hostname claim found for this realm');
  }
  let claim = claims[0];
  let hostname = String(claim.hostname);
  let suffix = `.${boxelSiteDomain}`;
  return {
    id: claim.id as string,
    hostname,
    subdomain: hostname.slice(0, hostname.length - suffix.length),
    sourceRealmURL: String(claim.realm_url),
  };
}

interface ClaimedBoxelDomainJSON {
  data: {
    type: 'claimed-domain';
    attributes: {
      source_realm_url: string;
      hostname: string;
    };
  };
}

async function claimBoxelDomainRun(
  { body }: ClaimBoxelDomainInput,
  clearance: Cleared,
  deps: Reads,
): Promise<ClaimedBoxelDomain | Refusal> {
  let boxelSiteDomain = boxelSiteDomainOf(deps);
  let { dbAdapter } = deps;
  let { requester } = clearance;
  let user = await getUserByMatrixUserId(dbAdapter, requester.bearer);
  if (!user) {
    return notFound(requester, 'user is not found');
  }

  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (_error) {
    return invalidInput(
      requester,
      'Request body is not valid JSON-API - invalid JSON',
    );
  }
  try {
    assertIsClaimBoxelClaimedDomainJSON(json);
  } catch (e: any) {
    return invalidInput(
      requester,
      `Request body is not valid JSON-API - ${e.message}`,
    );
  }

  let { source_realm_url: rawSourceRealmURL, hostname } = json.data.attributes;
  let parsedSourceRealmURL = normalizeRealmURL(rawSourceRealmURL);
  if (!parsedSourceRealmURL) {
    return invalidInput(
      requester,
      'json.data.attributes.source_realm_url must be a valid URL',
    );
  }
  let sourceRealmURL = parsedSourceRealmURL.href;

  let trimmedHostname = hostname.trim();
  let normalizedHostname = trimmedHostname.toLowerCase();
  if (trimmedHostname !== normalizedHostname) {
    return unprocessable(requester, 'Hostname must be lowercase');
  }
  let suffix = `.${boxelSiteDomain}`;
  if (normalizedHostname === boxelSiteDomain) {
    return unprocessable(requester, 'Hostname must include a subdomain');
  }
  if (!normalizedHostname.endsWith(suffix)) {
    return unprocessable(requester, `Hostname must end with ${suffix}`);
  }
  let subdomain = normalizedHostname.slice(
    0,
    normalizedHostname.length - suffix.length,
  );
  if (!subdomain) {
    return unprocessable(requester, 'Hostname must include a subdomain');
  }
  let validation = validateSubdomain(subdomain);
  if (!validation.valid) {
    return unprocessable(requester, validation.error ?? '');
  }

  let existingClaims = await query(dbAdapter, [
    `SELECT id FROM claimed_domains_for_sites WHERE hostname = `,
    param(normalizedHostname),
    ` AND removed_at IS NULL`,
  ]);
  if (existingClaims.length > 0) {
    return unprocessable(
      requester,
      (await heldByCallerReason(
        dbAdapter,
        normalizedHostname,
        user.id,
        sourceRealmURL,
      )) ?? 'Hostname is already claimed',
    );
  }

  // The claim names its realm by registry id, so it stays with the realm if
  // the realm's URL changes. The request names the realm by its URL, which is
  // resolved to the id here.
  let realmRows = (await query(dbAdapter, [
    `SELECT id FROM realm_registry WHERE url = `,
    param(sourceRealmURL),
  ])) as { id: string }[];
  if (realmRows.length === 0) {
    return notFound(requester, `Realm not found: ${sourceRealmURL}`);
  }

  let { valueExpressions, nameExpressions } = asExpressions({
    user_id: user.id,
    hostname: normalizedHostname,
    realm_id: realmRows[0].id,
    source_realm_url: sourceRealmURL,
    claimed_at: Math.floor(Date.now() / 1000),
  });
  let result = await query(
    dbAdapter,
    insert('claimed_domains_for_sites', nameExpressions, valueExpressions),
  );
  return {
    id: result[0]?.id as string,
    hostname: normalizedHostname,
    subdomain,
    sourceRealmURL,
  };
}

async function releaseClaimedBoxelDomainRun(
  { claimedDomainId }: ReleaseClaimedBoxelDomainInput,
  clearance: Cleared,
  { dbAdapter }: Pick<RealmServerDeps, 'dbAdapter'>,
): Promise<void | Refusal> {
  let { requester } = clearance;
  let user = await getUserByMatrixUserId(dbAdapter, requester.bearer);
  if (!user) {
    return notFound(requester, 'user is not found');
  }
  if (!claimedDomainId) {
    return unprocessable(requester, 'claimedDomainId is required');
  }

  // The claim is read and released in one transaction, holding the claim's
  // row, so a mount at its site name can't slip in between the check and the
  // release.
  let refusal = await dbAdapter.withTransaction(
    async (q): Promise<Refusal | null> => {
      let [claim] = (await q([
        `SELECT id, user_id, hostname FROM claimed_domains_for_sites WHERE id = `,
        param(claimedDomainId),
        ` AND removed_at IS NULL FOR UPDATE`,
      ])) as { id: string; user_id: string; hostname: string }[];
      if (!claim) {
        return unprocessable(
          requester,
          'No active hostname claim found for this claimed domain ID',
        );
      }
      if (claim.user_id !== user.id) {
        return unprocessable(
          requester,
          'You do not have permission to delete this hostname claim',
        );
      }
      // A site name a realm is mounted at belongs to that realm until the
      // realm's administrators unmount it (ADR 033 §1.6), which also frees
      // the name. Releasing the claim here would leave the host URL serving a
      // name anyone could claim.
      let mounted = await q([
        `SELECT 1 AS found FROM realm_host_urls WHERE kind = 'site-name' AND split_part(host, ':', 1) = `,
        param(claim.hostname),
        ` LIMIT 1`,
      ]);
      if (mounted.length > 0) {
        return conflict(
          requester,
          `A realm is mounted at ${claim.hostname}. Unmount it from the realm before you release the site name.`,
        );
      }
      // Soft delete by setting removed_at
      let { valueExpressions, nameExpressions } = asExpressions({
        removed_at: Math.floor(Date.now() / 1000),
      });
      await q([
        ...update(
          'claimed_domains_for_sites',
          nameExpressions,
          valueExpressions,
        ),
        ` WHERE id = `,
        param(claim.id),
      ]);
      return null;
    },
  );
  return refusal ?? undefined;
}

function assertIsClaimBoxelClaimedDomainJSON(
  json: any,
): asserts json is ClaimedBoxelDomainJSON {
  if (typeof json !== 'object') {
    throw new Error(`json must be an object`);
  }
  if (!('data' in json) || typeof json.data !== 'object') {
    throw new Error(`json is missing "data" object`);
  }
  let { data } = json;
  if (!('type' in data) || data.type !== 'claimed-domain') {
    throw new Error('json.data.type must be "claimed-domain"');
  }
  if (!('attributes' in data) || typeof data.attributes !== 'object') {
    throw new Error(`json.data is missing "attributes" object`);
  }
  let { attributes } = data;
  if (
    !('source_realm_url' in attributes) ||
    typeof attributes.source_realm_url !== 'string'
  ) {
    throw new Error(
      `json.data.attributes.source_realm_url is required and must be a string`,
    );
  }
  if (!('hostname' in attributes) || typeof attributes.hostname !== 'string') {
    throw new Error(
      `json.data.attributes.hostname is required and must be a string`,
    );
  }
}
