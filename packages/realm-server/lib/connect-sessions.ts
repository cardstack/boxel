import { createHash, randomBytes } from 'crypto';
import {
  dbAdapterQuerier,
  fetchEffectiveRealmPermissions,
  param,
  query,
  type DBAdapter,
} from '@cardstack/runtime-common';
import { CONNECT_CODE_LIFETIME_SEC } from '@cardstack/runtime-common/connect-session';
import { readConnectEnabled } from './boxel-connect.ts';
import { hostKey, hostURLsLockKey } from './realm-host-urls.ts';

// Boxel Connect (ADR 052), as the realm server sees it: which site a visitor
// may connect on, the connection row consent records, and the single-use code
// the site exchanges at the realm for a connect session.

// The path a site's host page answers a connect code on.
export const CONNECT_RETURN_PATH = '/_boxel-connect/return';

// Why a site can't be connected on.
export type ConnectRefusal =
  | 'connect-off'
  | 'not-canonical'
  | 'not-whole-origin'
  | 'unknown-site';

export const CONNECT_REFUSAL_TITLES: Record<ConnectRefusal, string> = {
  'connect-off': 'this site has not turned Connect on',
  'not-canonical': 'visitors connect only on a realm’s canonical host URL',
  'not-whole-origin':
    'visitors connect only on a host URL that is a whole origin',
  'unknown-site': 'this page is not on a host URL of any realm',
};

export interface ConnectSite {
  hostURLId: string;
  realmId: string;
  realmURL: string;
  // The site's origin, which is its canonical host URL without the trailing
  // slash.
  origin: string;
}

// The host URL a site's page is on, when visitors may connect there: Connect
// is on for the server, the host URL is the realm's canonical one, it is a
// whole origin (path prefix `/`, not a Boxel Space path), and its
// administrators turned Connect on. Read straight from the table, so a switch
// turned off a moment ago is seen.
export async function connectSite(
  dbAdapter: DBAdapter,
  page: URL,
): Promise<{ ok: ConnectSite } | { refused: ConnectRefusal }> {
  if (!readConnectEnabled()) {
    return { refused: 'connect-off' };
  }
  let rows = (await query(dbAdapter, [
    `SELECT h.id, h.realm_id, h.kind, h.path_prefix, h.is_canonical, h.connect_enabled, r.url`,
    `FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id`,
    `WHERE h.host =`,
    param(hostKey(page)),
    `ORDER BY length(h.path_prefix) DESC`,
  ])) as {
    id: string;
    realm_id: string;
    kind: string;
    path_prefix: string;
    is_canonical: boolean;
    connect_enabled: boolean;
    url: string;
  }[];
  let row = rows.find(
    (candidate) =>
      page.pathname.startsWith(candidate.path_prefix) ||
      `${page.pathname}/` === candidate.path_prefix,
  );
  if (!row) {
    return { refused: 'unknown-site' };
  }
  if (row.path_prefix !== '/' || row.kind === 'boxel-space') {
    return { refused: 'not-whole-origin' };
  }
  if (!row.is_canonical) {
    return { refused: 'not-canonical' };
  }
  if (!row.connect_enabled) {
    return { refused: 'connect-off' };
  }
  return {
    ok: {
      hostURLId: row.id,
      realmId: row.realm_id,
      realmURL: row.url.endsWith('/') ? row.url : `${row.url}/`,
      origin: page.origin,
    },
  };
}

// What the visitor may do in the site's realm, as the consent page shows it:
// `write`, `read`, or `policy` when only the realm's policy judges them.
export async function connectPermission(
  dbAdapter: DBAdapter,
  realmURL: string,
  user: string,
  matrixServerName: string,
): Promise<'read' | 'write' | 'policy'> {
  let permissions = await fetchEffectiveRealmPermissions(
    dbAdapter,
    new URL(realmURL),
    user,
    matrixServerName,
  );
  return permissions.includes('write')
    ? 'write'
    : permissions.includes('read')
      ? 'read'
      : 'policy';
}

function sha256Base64URL(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

// Whether the visitor's consent for this site and its workspace stands: they
// allowed it on the consent screen, and it hasn't been cleared since (by
// Disconnect, by a reused session, or by the host URL's Connect ending).
// It is the visitor's, not a device's: a browser the visitor hasn't used
// before is covered too, but is still signed in on the secure origin first.
export async function hasConnectConsent(
  dbAdapter: DBAdapter,
  { user, site }: { user: string; site: ConnectSite },
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM realm_connect_consents WHERE user_id =`,
    param(user),
    `AND origin =`,
    param(site.origin),
    `AND realm_url =`,
    param(site.realmURL),
    `AND host_url_id =`,
    param(site.hostURLId),
    `AND cleared_at IS NULL`,
  ]);
  return rows.length > 0;
}

// Records the visitor's consent: the live connection for this user, realm,
// host URL and device, created or kept, and a single-use code for it that the
// site exchanges at the realm within a minute. `allowed` is the visitor
// allowing it on the consent screen just now, which records their consent for
// the site and workspace; otherwise their standing consent is what lets the
// code be issued, and nothing about it changes. Answers `connect-off` when the
// host URL lost Connect in the meantime, and `consent-required` when the
// standing consent was cleared in the meantime.
export async function issueConnectCode(
  dbAdapter: DBAdapter,
  {
    user,
    site,
    deviceId,
    deviceLabel,
    nonceHash,
    allowed,
  }: {
    user: string;
    site: ConnectSite;
    deviceId: string;
    deviceLabel?: string;
    nonceHash: string;
    allowed: boolean;
  },
): Promise<string | 'connect-off' | 'consent-required'> {
  // Written under the lock that turning the switch off holds, which ends the
  // host URL's live connections in the same transaction as it clears the
  // switch. So the connection is either written before that end, and ended
  // with the rest, or after the switch is off, and not written at all.
  let connectionId = await dbAdapter.withWriteLock(
    hostURLsLockKey(site.realmId),
    async (txQuerier) => {
      let q = txQuerier ?? dbAdapterQuerier(dbAdapter);
      // Without the visitor allowing it just now, the standing consent is
      // read here, locked, in the transaction that writes the connection: a
      // Disconnect that cleared it first is seen, and one that comes after
      // waits for this connection and ends its own.
      if (!allowed) {
        let consent = await q([
          `SELECT 1 FROM realm_connect_consents WHERE user_id =`,
          param(user),
          `AND origin =`,
          param(site.origin),
          `AND realm_url =`,
          param(site.realmURL),
          `AND host_url_id =`,
          param(site.hostURLId),
          `AND cleared_at IS NULL FOR UPDATE`,
        ]);
        if (consent.length === 0) {
          return 'consent-required' as const;
        }
      }
      let [row] = (await q([
        `INSERT INTO realm_connections (user_id, realm_url, host_url_id, device_id, device_label)`,
        `SELECT`,
        param(user),
        `,`,
        param(site.realmURL),
        `, id,`,
        param(deviceId),
        `,`,
        param(deviceLabel ?? null),
        `FROM realm_host_urls WHERE id =`,
        param(site.hostURLId),
        `AND connect_enabled`,
        `ON CONFLICT (user_id, realm_url, host_url_id, device_id) WHERE ended_at IS NULL`,
        `DO UPDATE SET device_label = COALESCE(EXCLUDED.device_label, realm_connections.device_label)`,
        `RETURNING id`,
      ])) as { id: string }[];
      if (row && allowed) {
        await q([
          `INSERT INTO realm_connect_consents (user_id, origin, realm_url, host_url_id)`,
          `VALUES (`,
          param(user),
          `,`,
          param(site.origin),
          `,`,
          param(site.realmURL),
          `,`,
          param(site.hostURLId),
          `)`,
          `ON CONFLICT (user_id, origin, realm_url) DO UPDATE SET`,
          `host_url_id = EXCLUDED.host_url_id, consented_at = now(), cleared_at = NULL`,
        ]);
      }
      return row?.id ?? ('connect-off' as const);
    },
  );
  if (connectionId === 'connect-off' || connectionId === 'consent-required') {
    return connectionId;
  }
  let code = randomBytes(32).toString('base64url');
  await query(dbAdapter, [
    `INSERT INTO realm_connect_codes (code_hash, connection_id, nonce_hash, origin, expires_at) VALUES (`,
    param(sha256Base64URL(code)),
    `,`,
    param(connectionId),
    `,`,
    param(nonceHash),
    `,`,
    param(site.origin),
    `, now() + make_interval(secs =>`,
    param(CONNECT_CODE_LIFETIME_SEC),
    `))`,
  ]);
  return code;
}
