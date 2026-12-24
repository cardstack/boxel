// `mintDiagnosticSessions`: the diagnostic sessions an operator renders a
// live card under to see it as the indexer does (see `diagnostic-session.ts`
// in runtime-common), as a procedure. The work of
// `POST /_diagnostic-render-token`, whose adapter is the route's codec
// (`handlers/handle-diagnostic-render-token.ts`).
//
// The procedure admits nobody itself: the realm server's Clear admits only an
// operator whose token names `diagnostic-render`, which
// `operatorAuthorization` verified.
//
// The sessions read as the realm owner, with realm authority, in the realm
// that holds the card and — unless the request asks for that realm alone —
// in every realm the owner may read, which is the set the indexer's render
// carries. One session is minted per realm, keyed as the render tab looks
// them up, and each names its scope rather than listing the realms, so its
// size does not grow with the owner's read set. Each is read-only and lives
// for minutes. Every session of one mint shares an id, and the mint and each
// use of its sessions log on the diagnostic channel with that id and the
// operator's note.

import { randomUUID } from 'node:crypto';
import {
  DIAGNOSTIC_SESSION_LIFETIME_SEC,
  DIAGNOSTIC_SESSION_LOG_CHANNEL,
  diagnosticSessionSecret,
  ensureTrailingSlash,
  fetchUserPermissions,
  logger,
  type DiagnosticSessionClaim,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { ensureRealmOwnerPermissions } from '@cardstack/runtime-common/tasks/indexer';
import { createJWT } from '../../jwt.ts';
import { findOrMountRealm } from '../../lib/realm-routing.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// The note travels in every session of a mint, so it is kept short: who is
// asking and why fits, and the session map stays small for a large read set.
export const MAX_DIAGNOSTIC_NOTE_LENGTH = 300;

const log = logger(DIAGNOSTIC_SESSION_LOG_CHANNEL);

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'realms'
  | 'reconciler'
  | 'realmSecretSeed'
  | 'serverURL'
  | 'hostURL'
  | 'virtualNetwork'
>;

export interface MintDiagnosticSessionsInput {
  // The request body: `card` (the card's URL), `note` (who is asking and
  // why), and `realmOnly` (issue a session for the card's own realm alone).
  body: string;
  // The address the request came from, for the mint's log line.
  clientAddress?: string;
}

// The mint: the `boxel-session` map the render tab reads, the host app the
// render route is served from, and what the mint covers.
export interface DiagnosticSessions {
  id: string;
  card: string;
  realm: string;
  user: string;
  scope: DiagnosticSessionClaim['scope'];
  realms: string[];
  hostURL: string;
  mintedAt: string;
  expiresAt: string;
  session: string;
}

// What the route answers: the mint, or why there was none.
export type DiagnosticSessionsOutcome =
  | { kind: 'minted'; sessions: DiagnosticSessions }
  | { kind: 'bad-request'; message: string }
  | { kind: 'no-realm'; message: string };

// The call is about the server, and only an operator with a token for
// `diagnostic-render` makes it.
export const mintDiagnosticSessionsDescriptor = {
  name: 'mintDiagnosticSessions',
  level: 'read',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'diagnostic-render' },
  },
} as const satisfies ServerDescriptor<'service'>;

export const mintDiagnosticSessions: ServerProcedure<
  MintDiagnosticSessionsInput,
  DiagnosticSessionsOutcome,
  'service',
  Reads
> = defineProcedure(
  mintDiagnosticSessionsDescriptor,
  mintDiagnosticSessionsRun,
);

async function mintDiagnosticSessionsRun(
  { body: rawBody, clientAddress }: MintDiagnosticSessionsInput,
  { requester }: ServerClearance<AdmittedRequester<'service'>>,
  {
    dbAdapter,
    realms,
    reconciler,
    realmSecretSeed,
    serverURL,
    hostURL,
    virtualNetwork,
  }: Reads,
): Promise<DiagnosticSessionsOutcome> {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { kind: 'bad-request', message: 'the body is not JSON' };
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { kind: 'bad-request', message: 'the body must be a JSON object' };
  }
  let { card, note, realmOnly } = body;
  if (typeof note !== 'string' || !note.trim()) {
    return {
      kind: 'bad-request',
      message: 'a note saying who is asking and why is required',
    };
  }
  if (note.length > MAX_DIAGNOSTIC_NOTE_LENGTH) {
    return {
      kind: 'bad-request',
      message: `the note is longer than ${MAX_DIAGNOSTIC_NOTE_LENGTH} characters`,
    };
  }
  if (realmOnly !== undefined && typeof realmOnly !== 'boolean') {
    return { kind: 'bad-request', message: 'realmOnly must be a boolean' };
  }
  let cardURL: URL;
  try {
    cardURL = new URL(String(card));
  } catch {
    return { kind: 'bad-request', message: 'card must be a URL' };
  }
  let realm = await findOrMountRealm(cardURL, {
    realms,
    reconciler,
    dbAdapter,
  });
  if (!realm) {
    return {
      kind: 'no-realm',
      message: `no realm on this server holds ${cardURL.href}`,
    };
  }

  // The indexer's render carries a session for every realm the owner may
  // read, and is always given read on the realm it renders.
  let owner = await realm.getRealmOwnerUserId();
  let ownerPermissions: RealmPermissions = realmOnly
    ? { [realm.url]: ['read'] }
    : ensureRealmOwnerPermissions(
        await fetchUserPermissions(dbAdapter, {
          userId: owner,
          includePublicRealms: true,
        }),
        realm.url,
      );
  // Permission maps key a realm by its id, which may be a prefix-form
  // identifier; the session map keeps that key, as the render tab looks
  // sessions up by it, and the claim records the URL it resolves to, which
  // is what a realm checks it against.
  let issued: { key: string; url: string }[] = [];
  for (let [key, actions] of Object.entries(ownerPermissions)) {
    if (!actions?.includes('read')) {
      continue;
    }
    try {
      issued.push({
        key,
        url: ensureTrailingSlash(virtualNetwork.toURL(key).href),
      });
    } catch (e: any) {
      log.warn(
        `not issuing a diagnostic session for realm ${key}: it does not resolve to a URL: ${e?.message ?? e}`,
      );
    }
  }

  let claim: DiagnosticSessionClaim = {
    id: randomUUID(),
    note,
    card: cardURL.href,
    scope: realmOnly ? 'realm' : 'owner-read-set',
    realm: ensureTrailingSlash(realm.url),
  };
  let issuedRealms = issued.map(({ url }) => url);
  let secret = diagnosticSessionSecret(realmSecretSeed);
  let realmServerURL = ensureTrailingSlash(serverURL);
  let sessions: Record<string, string> = {};
  for (let { key } of issued) {
    sessions[key] = createJWT(
      {
        user: owner,
        realm: key,
        permissions: ['read'],
        sessionRoom: '',
        realmServerURL,
        realmAuthority: true,
        diagnostic: claim,
      },
      DIAGNOSTIC_SESSION_LIFETIME_SEC,
      secret,
    );
  }
  let mintedAt = new Date();
  let expiresAt = new Date(
    mintedAt.getTime() + DIAGNOSTIC_SESSION_LIFETIME_SEC * 1000,
  );

  let signedAt =
    requester.service === 'operator'
      ? new Date(requester.issuedAt * 1000).toISOString()
      : 'at an unknown time';
  log.info(
    `diagnostic session ${claim.id} minted for card ${claim.card} as ${owner}, scoped to ${claim.scope === 'realm' ? `its realm ${claim.realm}` : `the owner's read set (${issuedRealms.join(', ')} at the mint)`} until ${expiresAt.toISOString()}; operator note: ${JSON.stringify(note)}; from ${clientAddress ? clientAddress : 'an unknown address'}, operator token signed ${signedAt}`,
  );

  return {
    kind: 'minted',
    sessions: {
      id: claim.id,
      card: claim.card,
      realm: realm.url,
      user: owner,
      scope: claim.scope,
      realms: issuedRealms,
      hostURL: ensureTrailingSlash(hostURL.href),
      mintedAt: mintedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      session: JSON.stringify(sessions),
    },
  };
}
