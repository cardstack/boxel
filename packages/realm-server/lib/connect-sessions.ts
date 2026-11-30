import {
  fetchEffectiveRealmPermissions,
  param,
  query,
  type DBAdapter,
  type Querier,
} from '@cardstack/runtime-common';
import {
  CONNECT_SESSION_LIFETIME_SEC,
  connectSessionSecret,
} from '@cardstack/runtime-common/connect-session';
import { createJWT } from '../jwt.ts';
import { hostKey, type HostURLResolver } from './realm-host-urls.ts';

// Boxel Connect (ADR 052): connections made on a host URL, and the connect
// sessions that name them.

export interface ConnectSession {
  token: string;
  realmURL: string;
  connectionId: string;
  expiresAt: string;
}

// Why a page's host URL can't be connected on, for the refusal.
export type ConnectRefusal =
  | 'insecure-page'
  | 'no-host-url'
  | 'not-at-root'
  | 'connect-off';

interface ConnectHostURL {
  id: string;
  realmId: string;
  realmURL: string;
}

// The host URL a page is on, when visitors may connect there: it is at the
// root of its host, so its origin serves one realm, and its administrators
// turned Connect on (ADR 052 §1.1). The resolver picks the host URL as a
// request on the page would be routed; the row is then read fresh, so a
// switch turned off a moment ago is seen.
export async function connectableHostURL(
  dbAdapter: DBAdapter,
  resolver: HostURLResolver,
  page: URL,
  serverURL: URL,
): Promise<{ ok: ConnectHostURL } | { refused: ConnectRefusal }> {
  // The session travels in the page's address, so it goes only over the
  // scheme the realm server itself is served on: https in a deployment.
  if (page.protocol !== serverURL.protocol) {
    return { refused: 'insecure-page' };
  }
  let match = await resolver.resolve(page);
  if (!match) {
    return { refused: 'no-host-url' };
  }
  let hostURL = new URL(match.hostURL);
  let [row] = (await query(dbAdapter, [
    `SELECT h.id, h.realm_id, h.path_prefix, h.connect_enabled, r.url`,
    `FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id`,
    `WHERE h.host =`,
    param(hostKey(hostURL)),
    `AND h.path_prefix =`,
    param(hostURL.pathname),
  ])) as {
    id: string;
    realm_id: string;
    path_prefix: string;
    connect_enabled: boolean;
    url: string;
  }[];
  if (!row) {
    return { refused: 'no-host-url' };
  }
  if (row.path_prefix !== '/') {
    return { refused: 'not-at-root' };
  }
  if (!row.connect_enabled) {
    return { refused: 'connect-off' };
  }
  return { ok: { id: row.id, realmId: row.realm_id, realmURL: row.url } };
}

// Records a connection for `user` on the host URL, and mints its connect
// session for the host URL's realm. The session's permissions are the user's
// effective set there, the set the realm matches it against; a user the realm
// admits only through its policy gets none.
export async function connect(
  {
    dbAdapter,
    realmSecretSeed,
    serverURL,
    matrixServerName,
  }: {
    dbAdapter: DBAdapter;
    realmSecretSeed: string;
    serverURL: string;
    matrixServerName: string;
  },
  user: string,
  hostURL: ConnectHostURL,
): Promise<ConnectSession | undefined> {
  let permissions = await fetchEffectiveRealmPermissions(
    dbAdapter,
    new URL(hostURL.realmURL),
    user,
    matrixServerName,
  );
  // Inserted only while the switch is still on, so a switch turned off after
  // the check above leaves no live row behind.
  let [row] = (await query(dbAdapter, [
    `INSERT INTO realm_connections (user_id, realm_id, host_url_id) SELECT`,
    param(user),
    `, realm_id, id FROM realm_host_urls WHERE id =`,
    param(hostURL.id),
    `AND realm_id =`,
    param(hostURL.realmId),
    `AND connect_enabled AND path_prefix = '/' RETURNING id`,
  ])) as { id: string }[];
  if (!row) {
    return undefined;
  }
  let token = createJWT(
    {
      user,
      realm: hostURL.realmURL,
      sessionRoom: undefined,
      permissions,
      realmServerURL: serverURL,
      connect: { id: row.id },
    },
    CONNECT_SESSION_LIFETIME_SEC,
    connectSessionSecret(realmSecretSeed),
  );
  let exp = JSON.parse(
    Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
  ).exp as number;
  return {
    token,
    realmURL: hostURL.realmURL,
    connectionId: row.id,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

// Ends every live connection made on a host URL, as turning its Connect off
// does (ADR 052 §1.1). A realm already refuses their sessions once the switch
// is off; this records that they ended.
export async function endHostURLConnections(
  querier: Querier,
  hostURLId: string,
): Promise<void> {
  await querier([
    `UPDATE realm_connections SET ended_at = now() WHERE ended_at IS NULL AND host_url_id =`,
    param(hostURLId),
  ]);
}
