import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  logger,
  param,
  query,
  type DBAdapter,
} from '@cardstack/runtime-common';
import type { Expression, Querier } from '@cardstack/runtime-common/expression';
import { destinationCovers } from '@cardstack/runtime-common/card-operations';
import {
  PLATFORM_SECRET_OWNER,
  sealedColumnsSelect,
  sealedFromColumns,
  type SecretBinding,
  type SecretsKeyring,
} from './secrets-at-rest/index.ts';
import {
  isOutboundDevAllowlisted,
  OutboundRefusedError,
  OutboundTimeoutError,
  outboundFetch,
} from './outbound/client.ts';
import { CredentialScrubber } from './outbound/scrubber.ts';
import { operatorNoteRefusal, type SystemKeyCaller } from './system-keys.ts';
import { normalizeGrantDestination } from './user-key-grants.ts';
import {
  consumeKeyWriteTicket,
  insertUserKeyIn,
  resealGrantMarkersIn,
  SEALED_COLUMN_VALUES,
  UserKeyError,
  userKeyBinding,
  validateUserKeyName,
  validateUserKeyValue,
  type UserKeyMetadata,
} from './user-keys.ts';

// OAuth clients and connections: two kinds of key.
//
// An **OAuth client** (`oauth-client`) is an app its owner registered with a
// vendor. The key's value is the client secret; `oauth_clients` holds what
// isn't secret: the client id, its grant, its endpoints, the scopes it asks
// for and the API hosts it serves. A client is shared into a realm like any
// key, so a realm's writer registers an app once and each teammate connects
// their own account through it; the client secret is stored once and nobody
// else sees it. Boxel registers clients of its own, the platform clients
// (`platform_oauth_clients`), managed by operators.
//
// An **OAuth connection** (`oauth-connection`) is one person's sign-in
// through a client. It is a personal key like any other: its owner approves
// operations to use it, and its access tokens are sent only under its own
// grants. Its value is the token that mints the rest: the refresh token, or
// for a vendor that issues none, the long-lived access token itself.
//
// **Connecting.** The secure window asks for a sign-in (`startConnect`) with
// its own session and a key write ticket, and is sent to the vendor's
// authorization page. The vendor sends the user back to the realm server
// (`completeConnect`), never to the app page, and the realm server exchanges
// the code for tokens at the client's token endpoint. No token passes through
// a browser. The `state` that ties the two together is stored only as its
// SHA-256, and the PKCE verifier is derived from it with the server's secret,
// so a sign-in in progress stores nothing that could complete it.
//
// The CLI connects without a browser session: it names its loopback listener
// when it starts the sign-in, the callback passes that on to the secure
// window's `connected` page, and the page hands the code to the CLI, which
// finishes the sign-in with its own secure session (`CliHandoff`).
//
// **Minting.** Access tokens live only in this process's memory
// (`OAuthTokens`), keyed by the connection (or by the `client_credentials`
// client), and are refreshed ahead of expiry. One refresh runs per key at a
// time in a process, and the refresh holds the key's row locked, so two
// processes never spend a rotating refresh token twice. A refresh that
// rotates the refresh token seals the new one in the same transaction.
//
// **What a refresh error means.** `invalid_grant`: the vendor has revoked the
// connection, which is marked `rejected` until its owner signs in again.
// `invalid_client` (or `unauthorized_client`): the client is broken, marked so
// until its secret is replaced, and every connection through it needs an
// administrator. A 5xx, a timeout, a dropped connection or
// `temporarily_unavailable` is retried with backoff, and is `unavailable`
// once the retries run out.
//
// **Connections follow their client.** A connection names its client; it
// never holds a copy of the client secret. Replacing a client's secret
// reaches every connection at once. A share of a client is followed through
// the share: a key a writer swaps in serves the connections already made, and
// a suspended or deleted share stops them refreshing until it is restored.
//
// **Grants.** What a connection's grant seals is a marker, not a token: a
// refresh token rotates on every refresh, and is only ever sent to a token
// endpoint, never to the grant's destination. Opening the marker under the
// grant's destination is what proves the grant was made by the realm server
// before an access token is attached (`createOrReuseGrantIn`).
//
// **API hosts.** A client may record the API hosts it serves, as
// destinations. They decide only where the secure window's connect mode
// offers it; where a connection's tokens may go is its grants alone.

const log = logger('realm:oauth');
// Operators' changes to platform clients are logged where changes to system
// keys are, never with a secret.
const operatorLog = logger('system-keys');

export type OAuthGrantType = 'authorization_code' | 'client_credentials';
export type OAuthTokenAuth = 'client_secret_post' | 'client_secret_basic';
export type OAuthClientState = 'active' | 'broken';
export type OAuthClientKind = 'own' | 'share' | 'platform';

export const CONNECT_REQUEST_TTL_MS = 10 * 60 * 1000;
export const OAUTH_CALLBACK_PATH = '/_oauth/callback';
export const PLATFORM_CLIENT_SECRET_FIELD = 'platform_oauth_clients.secret';

export interface OAuthClientSettings {
  clientId: string;
  grantType: OAuthGrantType;
  authorizeURL: string | null;
  tokenURL: string;
  scopes: string;
  tokenAuth: OAuthTokenAuth;
  apiHosts: string[];
}

// A client a person may connect through, as connect mode offers it. `ref`
// names it back to `startConnect`.
export interface ConnectableClient {
  ref: ClientRef;
  kind: OAuthClientKind;
  label: string;
  // A platform client's handle, such as `github`, which the CLI names it by.
  name?: string;
  clientId: string;
  scopes: string;
  apiHosts: string[];
  authorizeHost: string;
}

export type ClientRef =
  | { kind: 'own'; keyId: string }
  | { kind: 'share'; shareId: string }
  | { kind: 'platform'; clientId: string };

// --- Settings -----------------------------------------------------------

const MAX_SETTING_LENGTH = 2048;

// An endpoint the realm server sends a client's secret to, or the user to:
// `https:`, or `http:` for a host on the outbound guard's development
// allowlist, with no user info or fragment.
function validEndpoint(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length > MAX_SETTING_LENGTH) {
    throw new UserKeyError(400, `a client's ${what} is an absolute URL`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UserKeyError(400, `a client's ${what} is an absolute URL`);
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isOutboundDevAllowlisted(url.hostname))
  ) {
    throw new UserKeyError(400, `a client's ${what} is an https URL`);
  }
  if (url.username || url.password || url.hash) {
    throw new UserKeyError(
      400,
      `a client's ${what} carries no user info or fragment`,
    );
  }
  return url.href;
}

function validText(value: unknown, what: string, required: boolean): string {
  if (value === undefined || value === null) {
    if (required) {
      throw new UserKeyError(400, `a client needs its ${what}`);
    }
    return '';
  }
  if (typeof value !== 'string' || value.length > MAX_SETTING_LENGTH) {
    throw new UserKeyError(
      400,
      `a client's ${what} is text of at most ${MAX_SETTING_LENGTH} characters`,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new UserKeyError(
      400,
      `a client's ${what} can't contain control characters`,
    );
  }
  let trimmed = value.trim();
  if (required && trimmed.length === 0) {
    throw new UserKeyError(400, `a client needs its ${what}`);
  }
  return trimmed;
}

// A client's settings, as an owner or an operator writes them. A
// `client_credentials` client has no authorization page; an
// `authorization_code` client needs one.
export function validateOAuthClientSettings(raw: unknown): OAuthClientSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserKeyError(
      400,
      'an OAuth client names its client id and endpoints as `oauth`',
    );
  }
  let settings = raw as Record<string, unknown>;
  let allowed = new Set([
    'clientId',
    'grantType',
    'authorizeUrl',
    'tokenUrl',
    'scopes',
    'tokenAuth',
    'apiHosts',
  ]);
  for (let name of Object.keys(settings)) {
    if (!allowed.has(name)) {
      throw new UserKeyError(400, `'oauth.${name}' can't be set`);
    }
  }
  let grantType = settings.grantType ?? 'authorization_code';
  if (
    grantType !== 'authorization_code' &&
    grantType !== 'client_credentials'
  ) {
    throw new UserKeyError(
      400,
      `a client's grant is authorization_code or client_credentials`,
    );
  }
  let tokenAuth = settings.tokenAuth ?? 'client_secret_post';
  if (
    tokenAuth !== 'client_secret_post' &&
    tokenAuth !== 'client_secret_basic'
  ) {
    throw new UserKeyError(
      400,
      `a client authenticates with client_secret_post or client_secret_basic`,
    );
  }
  let authorizeURL: string | null = null;
  if (grantType === 'authorization_code') {
    authorizeURL = validEndpoint(settings.authorizeUrl, 'authorization URL');
  } else if (settings.authorizeUrl != null) {
    throw new UserKeyError(
      400,
      'a client_credentials client has no authorization URL',
    );
  }
  let apiHosts = settings.apiHosts ?? [];
  if (!Array.isArray(apiHosts) || apiHosts.length > 50) {
    throw new UserKeyError(
      400,
      `a client's API hosts are a list of at most 50 destinations`,
    );
  }
  return {
    clientId: validText(settings.clientId, 'client id', true),
    grantType,
    authorizeURL,
    tokenURL: validEndpoint(settings.tokenUrl, 'token URL'),
    scopes: validText(settings.scopes, 'scopes', false),
    tokenAuth,
    apiHosts: [...new Set(apiHosts.map((h) => normalizeGrantDestination(h)))],
  };
}

const CLIENT_COLUMNS = `client_id, grant_type, authorize_url, token_url, scopes, token_auth, api_hosts, state`;

function settingsOf(row: Record<string, unknown>): OAuthClientSettings {
  return {
    clientId: row.client_id as string,
    grantType: row.grant_type as OAuthGrantType,
    authorizeURL: (row.authorize_url as string | null) ?? null,
    tokenURL: row.token_url as string,
    scopes: row.scopes as string,
    tokenAuth: row.token_auth as OAuthTokenAuth,
    apiHosts: (row.api_hosts as string[] | null) ?? [],
  };
}

// --- Clients a person owns --------------------------------------------

// Adds an OAuth client to the owner's keys: its secret as the key's value and
// its settings beside it, with a ticket to `add`, as any key.
export async function addOAuthClient(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    owner,
    name,
    value,
    oauth,
    ticket,
  }: {
    owner: string;
    name: unknown;
    value: unknown;
    oauth: unknown;
    ticket: unknown;
  },
): Promise<UserKeyMetadata> {
  let validName = validateUserKeyName(name);
  let secret = validateUserKeyValue(value);
  let settings = validateOAuthClientSettings(oauth);
  return await dbAdapter.withTransaction(async (txQuery) => {
    await consumeKeyWriteTicket(txQuery, owner, ticket, {
      action: 'add',
      keyId: null,
      realmURL: null,
      shareId: null,
    });
    let key = await insertUserKeyIn(txQuery, keyring, {
      id: randomUUID(),
      owner,
      name: validName,
      kind: 'oauth-client',
      value: secret,
    });
    await txQuery([
      `INSERT INTO oauth_clients (key_id, client_id, grant_type, authorize_url, token_url, scopes, token_auth, api_hosts) VALUES (`,
      param(key.id),
      `, `,
      param(settings.clientId),
      `, `,
      param(settings.grantType),
      `, `,
      param(settings.authorizeURL),
      `, `,
      param(settings.tokenURL),
      `, `,
      param(settings.scopes),
      `, `,
      param(settings.tokenAuth),
      `, ARRAY(SELECT jsonb_array_elements_text(`,
      param(JSON.stringify(settings.apiHosts)),
      `::jsonb)))`,
    ]);
    return key;
  });
}

// What the key listing says about an OAuth key, beside its metadata: for a
// client, its settings and state; for a connection, the client it was made
// through, the scopes granted, and whether it needs reconnecting
// (`rejected`, or `app-replaced`: its share holds another app for the same
// service, which a reconnect signs in through) or an administrator
// (`needs-admin`).
export interface OAuthKeyDescription {
  client?: OAuthClientSettings & { state: OAuthClientState };
  connection?: {
    // `ref` names the client back to `startConnect`, for a reconnect; null
    // once the client is gone.
    client: {
      kind: OAuthClientKind;
      label: string | null;
      ref: ClientRef | null;
    };
    scopes: string;
    status: 'active' | 'rejected' | 'app-replaced' | 'needs-admin';
  };
}

export async function describeOAuthKeys(
  dbAdapter: DBAdapter,
  owner: string,
  keys: UserKeyMetadata[],
): Promise<Map<string, OAuthKeyDescription>> {
  let described = new Map<string, OAuthKeyDescription>();
  let clientIds = keys
    .filter((k) => k.kind === 'oauth-client')
    .map((k) => k.id);
  let connectionIds = keys
    .filter((k) => k.kind === 'oauth-connection')
    .map((k) => k.id);
  if (clientIds.length > 0) {
    let rows = await query(dbAdapter, [
      `SELECT c.key_id, ${CLIENT_COLUMNS.split(', ')
        .map((c) => `c.${c}`)
        .join(
          ', ',
        )} FROM oauth_clients c JOIN user_keys k ON k.id = c.key_id WHERE k.owner = `,
      param(owner),
    ]);
    for (let row of rows) {
      described.set(row.key_id as string, {
        client: {
          ...settingsOf(row),
          state: row.state as OAuthClientState,
        },
      });
    }
  }
  if (connectionIds.length > 0) {
    let rows = await query(dbAdapter, [
      `SELECT k.id, k.state AS key_state, n.client_kind, n.scopes, ${CLIENT_RESOLUTION_COLUMNS}
         FROM oauth_connections n JOIN user_keys k ON k.id = n.key_id
         ${CLIENT_RESOLUTION_JOINS}
        WHERE k.owner = `,
      param(owner),
    ]);
    for (let row of rows) {
      let client = resolvedClientOf(row);
      described.set(row.id as string, {
        connection: {
          client: {
            kind: row.client_kind as OAuthClientKind,
            label: client.label,
            ref: clientRefOf(row),
          },
          scopes: row.scopes as string,
          status:
            row.key_state === 'rejected'
              ? 'rejected'
              : client.usable
                ? 'active'
                : clientFixOf(row)?.kind === 'connection'
                  ? 'app-replaced'
                  : 'needs-admin',
        },
      });
    }
  }
  return described;
}

// --- Platform clients ---------------------------------------------------

export function platformClientBinding(
  id: string,
  tokenURL: string,
): SecretBinding {
  return {
    field: PLATFORM_CLIENT_SECRET_FIELD,
    owner: PLATFORM_SECRET_OWNER,
    id,
    destination: tokenURL,
  };
}

export interface PlatformOAuthClient extends OAuthClientSettings {
  id: string;
  name: string;
  label: string;
  state: OAuthClientState;
  createdAt: string;
  updatedAt: string;
}

const PLATFORM_COLUMNS = `id, name, label, ${CLIENT_COLUMNS}, created_at, updated_at`;

function toPlatformClient(row: Record<string, unknown>): PlatformOAuthClient {
  return {
    id: row.id as string,
    name: row.name as string,
    label: row.label as string,
    ...settingsOf(row),
    state: row.state as OAuthClientState,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

const PLATFORM_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PLATFORM_HISTORY_SHOWN = 20;

export type PlatformClientAction = 'add' | 'replace' | 'delete';

// One entry in a platform client's history. The caller's address and the
// time its operator token was signed are what the server observed; null
// where it couldn't tell.
export interface PlatformClientChange {
  action: PlatformClientAction;
  name: string;
  clientId: string;
  note: string;
  keyId: string | null;
  changedAt: string;
  clientAddress: string | null;
  tokenIssuedAt: string | null;
}

const UNKNOWN_CALLER: SystemKeyCaller = {
  clientAddress: null,
  tokenIssuedAt: null,
};

// Every change to a platform client carries an operator note, by the rules
// system keys' notes follow, and the note may not contain the secret being
// sent or the one the client holds, so neither reaches the history or the
// log.
function validPlatformNote(
  note: unknown,
  secrets: (string | undefined)[],
): string {
  let refusal = operatorNoteRefusal(note);
  if (refusal) {
    throw new UserKeyError(400, refusal);
  }
  if (secrets.some((secret) => secret && (note as string).includes(secret))) {
    throw new UserKeyError(400, 'the note must not contain the secret');
  }
  return note as string;
}

// The secret a platform client holds, or undefined when it doesn't open,
// which leaves nothing a note could carry.
function currentPlatformSecret(
  keyring: SecretsKeyring,
  row: Record<string, unknown>,
): string | undefined {
  let sealed = sealedFromColumns(row, 'secret');
  if (!sealed) {
    return undefined;
  }
  try {
    return keyring.open(
      sealed,
      platformClientBinding(row.id as string, row.token_url as string),
    );
  } catch {
    return undefined;
  }
}

// The history row written in the same statement as the change: `changed` is
// the statement's CTE, whose rows carry the client's id, name, vendor client
// id and the data key its secret is sealed under.
function recordPlatformChangeIn(
  changed: string,
  action: PlatformClientAction,
  note: string,
  caller: SystemKeyCaller,
): Expression {
  return [
    `, recorded AS (INSERT INTO platform_oauth_client_history (platform_client_id, name, client_id, action, note, key_id, client_address, token_issued_at) SELECT id, name, client_id, `,
    param(action),
    `::varchar, `,
    param(note),
    `::text, secret_key_id, `,
    param(caller.clientAddress),
    `::varchar, `,
    param(caller.tokenIssuedAt),
    `::bigint FROM ${changed})`,
  ];
}

function logPlatformChange(
  action: PlatformClientAction,
  client: { id: string; name: string; clientId: string },
  keyId: string | null,
  note: string,
  caller: SystemKeyCaller,
): void {
  let signed =
    caller.tokenIssuedAt == null
      ? 'unknown'
      : new Date(caller.tokenIssuedAt * 1000).toISOString();
  operatorLog.info(
    `platform OAuth client ${action}: ${client.name} (id ${client.id}, client id ${client.clientId}${keyId ? `, data key ${keyId}` : ''}) from ${caller.clientAddress ?? 'an unknown address'}, token signed ${signed}. Note: ${JSON.stringify(note)}`,
  );
}

export async function listPlatformClients(
  dbAdapter: DBAdapter,
): Promise<PlatformOAuthClient[]> {
  let rows = await query(dbAdapter, [
    `SELECT ${PLATFORM_COLUMNS} FROM platform_oauth_clients ORDER BY name`,
  ]);
  return rows.map(toPlatformClient);
}

// One platform client and the most recent changes recorded under its name,
// newest first. A client deleted and added again under the same name shows
// the changes to both.
export async function getPlatformClient(
  dbAdapter: DBAdapter,
  name: string,
): Promise<{ client: PlatformOAuthClient; history: PlatformClientChange[] }> {
  let [row] = await query(dbAdapter, [
    `SELECT ${PLATFORM_COLUMNS} FROM platform_oauth_clients WHERE name = `,
    param(name),
  ]);
  if (!row) {
    throw new UserKeyError(404, 'no such platform client');
  }
  let history = await query(dbAdapter, [
    `SELECT action, name, client_id, note, key_id, changed_at, client_address, token_issued_at FROM platform_oauth_client_history WHERE name = `,
    param(name),
    ` ORDER BY changed_at DESC, id DESC LIMIT ${PLATFORM_HISTORY_SHOWN}`,
  ]);
  return {
    client: toPlatformClient(row),
    history: history.map((change) => ({
      action: change.action as PlatformClientAction,
      name: change.name as string,
      clientId: change.client_id as string,
      note: change.note as string,
      keyId: (change.key_id as string | null) ?? null,
      changedAt: new Date(change.changed_at as string).toISOString(),
      clientAddress: (change.client_address as string | null) ?? null,
      tokenIssuedAt:
        change.token_issued_at == null
          ? null
          : new Date(Number(change.token_issued_at) * 1000).toISOString(),
    })),
  };
}

// Adds a client Boxel registered with a vendor. Only an authorization-code
// client is a platform client: people connect through it.
export async function addPlatformClient(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    name,
    label,
    secret,
    oauth,
    note,
    caller = UNKNOWN_CALLER,
  }: {
    name: unknown;
    label: unknown;
    secret: unknown;
    oauth: unknown;
    note: unknown;
    caller?: SystemKeyCaller;
  },
): Promise<PlatformOAuthClient> {
  if (typeof name !== 'string' || !PLATFORM_NAME.test(name)) {
    throw new UserKeyError(
      400,
      'a platform client is named by lower-case letters, digits and dashes',
    );
  }
  let validLabel = validText(label, 'label', true);
  let validSecret = validateUserKeyValue(secret);
  let validNote = validPlatformNote(note, [validSecret]);
  let settings = validateOAuthClientSettings(oauth);
  if (settings.grantType !== 'authorization_code') {
    throw new UserKeyError(
      400,
      'a platform client is one people connect through: authorization_code',
    );
  }
  let id = randomUUID();
  let sealed = keyring.seal(
    validSecret,
    platformClientBinding(id, settings.tokenURL),
  );
  let rows = await query(dbAdapter, [
    `WITH added AS (INSERT INTO platform_oauth_clients (id, name, label, client_id, grant_type, authorize_url, token_url, scopes, token_auth, api_hosts, secret_ciphertext, secret_nonce, secret_tag, secret_key_id) VALUES (`,
    param(id),
    `, `,
    param(name),
    `, `,
    param(validLabel),
    `, `,
    param(settings.clientId),
    `, 'authorization_code', `,
    param(settings.authorizeURL),
    `, `,
    param(settings.tokenURL),
    `, `,
    param(settings.scopes),
    `, `,
    param(settings.tokenAuth),
    `, ARRAY(SELECT jsonb_array_elements_text(`,
    param(JSON.stringify(settings.apiHosts)),
    `::jsonb)), `,
    ...SEALED_COLUMN_VALUES(sealed),
    `) ON CONFLICT (name) DO NOTHING RETURNING ${PLATFORM_COLUMNS}, secret_key_id)`,
    ...recordPlatformChangeIn('added', 'add', validNote, caller),
    ` SELECT * FROM added`,
  ]);
  if (rows.length === 0) {
    throw new UserKeyError(409, `a platform client named ${name} exists`);
  }
  let client = toPlatformClient(rows[0]);
  logPlatformChange('add', client, sealed.keyId, validNote, caller);
  return client;
}

// Replaces a platform client's secret, which also clears a broken state.
export async function replacePlatformClientSecret(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    name,
    secret,
    note,
    caller = UNKNOWN_CALLER,
  }: { name: string; secret: unknown; note: unknown; caller?: SystemKeyCaller },
): Promise<PlatformOAuthClient> {
  let validSecret = validateUserKeyValue(secret);
  validPlatformNote(note, [validSecret]);
  let client = await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery([
      `SELECT id, token_url, ${sealedColumnsSelect('secret')} FROM platform_oauth_clients WHERE name = `,
      param(name),
      ` FOR UPDATE`,
    ]);
    if (!row) {
      throw new UserKeyError(404, 'no such platform client');
    }
    let validNote = validPlatformNote(note, [
      validSecret,
      currentPlatformSecret(keyring, row),
    ]);
    let sealed = keyring.seal(
      validSecret,
      platformClientBinding(row.id as string, row.token_url as string),
    );
    let [updated] = await txQuery([
      `WITH replaced AS (UPDATE platform_oauth_clients SET (secret_ciphertext, secret_nonce, secret_tag, secret_key_id, state, broken_at, updated_at) = (`,
      ...SEALED_COLUMN_VALUES(sealed),
      `, 'active', NULL, NOW()) WHERE id = `,
      param(row.id as string),
      ` RETURNING ${PLATFORM_COLUMNS}, secret_key_id)`,
      ...recordPlatformChangeIn('replaced', 'replace', validNote, caller),
      ` SELECT * FROM replaced`,
    ]);
    return {
      client: toPlatformClient(updated),
      keyId: sealed.keyId,
      note: validNote,
    };
  });
  logPlatformChange(
    'replace',
    client.client,
    client.keyId,
    client.note,
    caller,
  );
  return client.client;
}

// Deletes a platform client. Its connections stay, needing an administrator,
// and a client added again under the same name doesn't take them back.
export async function deletePlatformClient(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    name,
    note,
    caller = UNKNOWN_CALLER,
  }: { name: string; note: unknown; caller?: SystemKeyCaller },
): Promise<PlatformOAuthClient> {
  validPlatformNote(note, []);
  let deleted = await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery([
      `SELECT id, token_url, ${sealedColumnsSelect('secret')} FROM platform_oauth_clients WHERE name = `,
      param(name),
      ` FOR UPDATE`,
    ]);
    if (!row) {
      throw new UserKeyError(404, 'no such platform client');
    }
    let validNote = validPlatformNote(note, [
      currentPlatformSecret(keyring, row),
    ]);
    let [removed] = await txQuery([
      `WITH deleted AS (DELETE FROM platform_oauth_clients WHERE id = `,
      param(row.id as string),
      ` RETURNING ${PLATFORM_COLUMNS}, secret_key_id)`,
      ...recordPlatformChangeIn('deleted', 'delete', validNote, caller),
      ` SELECT * FROM deleted`,
    ]);
    return { client: toPlatformClient(removed), note: validNote };
  });
  logPlatformChange('delete', deleted.client, null, deleted.note, caller);
  return deleted.client;
}

// --- Which clients connect mode offers --------------------------------

// The clients a person may connect through, in the order connect mode
// offers them: the authorization-code clients shared into `realmURL` (whose
// shares are active), the platform's, then their own. A realm that shares a
// client for a service has chosen the app its people use there, so the
// platform's client for the same service isn't offered beside it.
// With a destination, only clients that name an API host covering it, so
// connect mode offers what serves the operation. A client's secret and its
// owner are never part of the answer.
export async function listConnectableClients(
  dbAdapter: DBAdapter,
  {
    owner,
    realmURL,
    destination,
    reconnect,
    mayUseShare = async () => false,
  }: {
    owner: string;
    realmURL?: string;
    destination?: string;
    // A connection of the owner's: only the client it signs in through,
    // which a reconnect must use, wherever that client is shared.
    reconnect?: string;
    // Whether the owner may sign in through a share of the realm at
    // `realmURL`, as starting a sign-in asks: a reconnect through a share
    // offers its client only then.
    mayUseShare?: (realmURL: string) => Promise<boolean>;
  },
): Promise<ConnectableClient[]> {
  // A client that names no API hosts isn't held to any, as a key's API hosts
  // aren't when it is sent (`apiHostsOfKeySql`).
  let serves = (apiHosts: string[]) =>
    destination === undefined ||
    apiHosts.length === 0 ||
    apiHosts.some((host) => destinationCovers(host, destination));
  let platform: ConnectableClient[] = [];
  let shared: ConnectableClient[] = [];
  let own: ConnectableClient[] = [];
  let describe = (
    row: Record<string, unknown>,
    ref: ClientRef,
    kind: OAuthClientKind,
    label: string,
  ): ConnectableClient => ({
    ref,
    kind,
    label,
    clientId: row.client_id as string,
    scopes: row.scopes as string,
    apiHosts: (row.api_hosts as string[]) ?? [],
    authorizeHost: new URL(row.authorize_url as string).host,
  });
  if (reconnect !== undefined) {
    let uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(reconnect)) {
      return [];
    }
    let [row] = await query(dbAdapter, [
      `SELECT ${CLIENT_RESOLUTION_COLUMNS}, s.id AS share_ref,
              COALESCE(own.scopes, shared.scopes, p.scopes) AS scopes,
              COALESCE(own.api_hosts, shared.api_hosts, p.api_hosts) AS api_hosts
         FROM oauth_connections n JOIN user_keys k ON k.id = n.key_id
         ${CLIENT_RESOLUTION_JOINS}
        WHERE n.key_id = `,
      param(reconnect),
      ` AND k.owner = `,
      param(owner),
    ]);
    let ref = row ? clientRefOf(row) : null;
    if (!row || !ref) {
      return [];
    }
    // A reconnect is what pins the connection to the client its reference
    // names now, so a share that holds another working sign-in app for the
    // connection's service offers that app (`clientFixOf` answers
    // `app-replaced`), to an owner who may still sign in through the share.
    let fix = clientFixOf(row);
    let resolved = resolvedClientOfRef(row);
    if (
      (fix && fix.kind !== 'connection') ||
      !resolved.usable ||
      !resolved.authorizeURL ||
      (ref.kind === 'share' &&
        !(await mayUseShare(row.share_realm_url as string)))
    ) {
      return [];
    }
    return [
      describe(
        {
          client_id: resolved.clientId,
          scopes: row.scopes,
          api_hosts: row.api_hosts,
          authorize_url: resolved.authorizeURL,
        },
        ref,
        ref.kind,
        resolved.label ?? '',
      ),
    ];
  }
  for (let row of await query(dbAdapter, [
    `SELECT id, name, label, ${CLIENT_COLUMNS} FROM platform_oauth_clients WHERE state = 'active' ORDER BY label`,
  ])) {
    if (serves(row.api_hosts as string[])) {
      platform.push({
        ...describe(
          row,
          { kind: 'platform', clientId: row.id as string },
          'platform',
          row.label as string,
        ),
        name: row.name as string,
      });
    }
  }
  if (realmURL) {
    for (let row of await query(dbAdapter, [
      `SELECT s.id AS share_id, s.label, ${CLIENT_COLUMNS.split(', ')
        .map((c) => `c.${c}`)
        .join(', ')}
         FROM key_shares s JOIN oauth_clients c ON c.key_id = s.key_id
        WHERE s.realm_url = `,
      param(realmURL),
      ` AND s.state = 'active' AND c.state = 'active' AND c.grant_type = 'authorization_code' ORDER BY s.label`,
    ])) {
      if (serves(row.api_hosts as string[])) {
        shared.push(
          describe(
            row,
            { kind: 'share', shareId: row.share_id as string },
            'share',
            row.label as string,
          ),
        );
      }
    }
  }
  for (let row of await query(dbAdapter, [
    `SELECT k.id, k.name, ${CLIENT_COLUMNS.split(', ')
      .map((c) => `c.${c}`)
      .join(', ')}
       FROM oauth_clients c JOIN user_keys k ON k.id = c.key_id
      WHERE k.owner = `,
    param(owner),
    ` AND c.state = 'active' AND c.grant_type = 'authorization_code' ORDER BY k.name`,
  ])) {
    if (serves(row.api_hosts as string[])) {
      own.push(
        describe(
          row,
          { kind: 'own', keyId: row.id as string },
          'own',
          row.name as string,
        ),
      );
    }
  }
  // A platform client gives way only to a shared client for the same
  // service: one whose API hosts overlap its own. Without a destination, a
  // realm that shares an app for one service still gets the platform's for
  // the others.
  let overlaps = (a: string[], b: string[]) =>
    a.some((x) =>
      b.some((y) => destinationCovers(x, y) || destinationCovers(y, x)),
    );
  let unshadowed = platform.filter(
    (client) => !shared.some((s) => overlaps(s.apiHosts, client.apiHosts)),
  );
  return [...shared, ...unshadowed, ...own];
}

export function validateClientRef(raw: unknown): ClientRef {
  let uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let ref = raw as Record<string, unknown> | null;
  let id = (value: unknown) => {
    if (typeof value !== 'string' || !uuid.test(value)) {
      throw new UserKeyError(404, 'no such client');
    }
    return value;
  };
  if (ref && typeof ref === 'object') {
    if (ref.kind === 'own') {
      return { kind: 'own', keyId: id(ref.keyId) };
    }
    if (ref.kind === 'share') {
      return { kind: 'share', shareId: id(ref.shareId) };
    }
    if (ref.kind === 'platform') {
      return { kind: 'platform', clientId: id(ref.clientId) };
    }
  }
  throw new UserKeyError(
    400,
    `a client is named as {kind: 'own', keyId}, {kind: 'share', shareId} or {kind: 'platform', clientId}`,
  );
}

// --- Resolving the client a connection mints through ------------------

// The columns and joins that resolve a connection's client however it is
// named. A share is followed to the key it holds now, so a key a writer
// swaps into it serves the connections made through it.
const CLIENT_RESOLUTION_COLUMNS = `
  n.client_key_id, n.client_share_id, n.platform_client_id,
  n.client_id AS pinned_client_id, n.token_url AS pinned_token_url,
  s.state AS share_state, s.label AS share_label, s.realm_url AS share_realm_url, s.key_id AS share_key_id,
  own.key_id AS own_key_id, own.state AS own_state, own.grant_type AS own_grant_type,
  own.client_id AS own_client_id, own.token_url AS own_token_url, own.token_auth AS own_token_auth, own.authorize_url AS own_authorize_url,
  ok.owner AS own_owner, ok.name AS own_name,
  shared.key_id AS shared_key_id, shared.state AS shared_state, shared.grant_type AS shared_grant_type,
  shared.client_id AS shared_client_id, shared.token_url AS shared_token_url, shared.token_auth AS shared_token_auth, shared.authorize_url AS shared_authorize_url,
  NULLIF(shared.api_hosts, '{}') AS shared_api_hosts,
  (SELECT array_agg(g.destination) FROM user_key_grants g WHERE g.key_id = n.key_id) AS grant_destinations,
  sk.owner AS shared_owner,
  p.id AS platform_id, p.label AS platform_label, p.state AS platform_state,
  p.client_id AS platform_client, p.token_url AS platform_token_url, p.token_auth AS platform_token_auth, p.authorize_url AS platform_authorize_url`;

const CLIENT_RESOLUTION_JOINS = `
  LEFT JOIN oauth_clients own ON own.key_id = n.client_key_id
  LEFT JOIN user_keys ok ON ok.id = own.key_id
  LEFT JOIN key_shares s ON s.id = n.client_share_id
  LEFT JOIN oauth_clients shared ON shared.key_id = s.key_id
  LEFT JOIN user_keys sk ON sk.id = shared.key_id
  LEFT JOIN platform_oauth_clients p ON p.id = n.platform_client_id`;

// A scalar SQL expression for the API hosts the key whose id `keyId` names
// is good at: an OAuth client's own, or an OAuth connection's client's,
// however the connection names it. Null where that is unrestricted: any
// other kind of key, or a client that names no API hosts (they are optional,
// and nothing holds a request to them). Empty for a connection whose client
// is gone, which mints nothing. Its aliases are its own, so `keyId` may name
// a column of any outer query.
export function apiHostsOfKeySql(keyId: string): string {
  return `COALESCE(
    (SELECT NULLIF(ah_c.api_hosts, '{}') FROM oauth_clients ah_c WHERE ah_c.key_id = ${keyId}),
    (SELECT CASE
              WHEN ah_own.key_id IS NULL AND ah_shared.key_id IS NULL AND ah_p.id IS NULL THEN '{}'
              ELSE NULLIF(COALESCE(ah_own.api_hosts, ah_shared.api_hosts, ah_p.api_hosts), '{}')
            END
       FROM oauth_connections ah_n
       LEFT JOIN oauth_clients ah_own ON ah_own.key_id = ah_n.client_key_id
       LEFT JOIN key_shares ah_s ON ah_s.id = ah_n.client_share_id
       LEFT JOIN oauth_clients ah_shared ON ah_shared.key_id = ah_s.key_id
       LEFT JOIN platform_oauth_clients ah_p ON ah_p.id = ah_n.platform_client_id
      WHERE ah_n.key_id = ${keyId}))`;
}

// A key's API hosts, as `apiHostsOfKeySql` reads them: null for a key that
// names none, else the hosts, in either form `arrayColumn` takes.
export function apiHostList(value: unknown): string[] | null {
  return value === null || value === undefined ? null : arrayColumn(value);
}

// Whether a key whose API hosts are `apiHosts` (`apiHostList`) has a
// credential that is good at `destination`. An OAuth connection's tokens, or
// an OAuth client's own, are good only at the API hosts its client names, as
// the connect page offers clients for a destination. Any other key's
// credential is taken wherever it is sent.
export function apiHostsServe(
  apiHosts: string[] | null,
  destination: string,
): boolean {
  return (
    apiHosts === null ||
    apiHosts.some((host) => destinationCovers(host, destination))
  );
}

// An aggregated array column, as the adapter returns it: an array, or
// Postgres' text form of one.
export function arrayColumn(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value as string[];
  }
  if (typeof value === 'string') {
    let inner = value.replace(/^\{|\}$/g, '');
    return inner === ''
      ? []
      : inner.split(',').map((item) => item.replace(/^"|"$/g, ''));
  }
  return [];
}

// A SQL condition that the key whose id `keyId` names is a credential a
// request can send. An OAuth client people sign in through (`authorization_code`)
// never is: only the connections made through it are, and a share of one is
// how a realm's people connect their own accounts.
export function sendableKeySql(keyId: string): string {
  return `NOT EXISTS (SELECT 1 FROM oauth_clients sk_c WHERE sk_c.key_id = ${keyId} AND sk_c.grant_type <> 'client_credentials')`;
}

interface ResolvedClient {
  usable: boolean;
  label: string | null;
  // Where its secret is and how it opens, when usable.
  secretFrom?:
    | { kind: 'key'; keyId: string; owner: string }
    | { kind: 'platform'; id: string };
  clientId?: string;
  tokenURL?: string;
  authorizeURL?: string | null;
  tokenAuth?: OAuthTokenAuth;
}

function clientRefOf(row: Record<string, unknown>): ClientRef | null {
  if (row.client_key_id) {
    return { kind: 'own', keyId: row.client_key_id as string };
  }
  if (row.client_share_id) {
    return { kind: 'share', shareId: row.client_share_id as string };
  }
  if (row.platform_client_id) {
    return { kind: 'platform', clientId: row.platform_client_id as string };
  }
  return null;
}

function resolvedClientOf(row: Record<string, unknown>): ResolvedClient {
  let resolved = resolvedClientOfRef(row);
  return clientFixOf(row, resolved) ? { ...resolved, usable: false } : resolved;
}

// Which part of the client a connection or connect request names keeps it
// from minting (see `MintingFix`), or nothing when it may. This is the one
// judgment of whether a client is usable: `resolvedClientOf` reads it, and so
// does `mintingFix`, which says whose action fixes it.
function clientFixOf(
  row: Record<string, unknown>,
  resolved = resolvedClientOfRef(row),
): MintingFix | undefined {
  // A connection is pinned to the client its tokens were issued to: one
  // whose share now holds another client (another id, another token
  // endpoint) can't mint through it.
  let pinnedElsewhere =
    row.pinned_client_id != null &&
    (resolved.clientId !== row.pinned_client_id ||
      resolved.tokenURL !== row.pinned_token_url);
  let usable = resolved.usable && !pinnedElsewhere;
  if (row.client_key_id) {
    return usable
      ? undefined
      : {
          kind: 'client',
          clientKeyId: row.client_key_id as string,
          owner: row.own_owner as string,
        };
  }
  if (row.client_share_id) {
    if (usable) {
      return undefined;
    }
    if (row.share_state !== 'active' || row.share_key_id == null) {
      return {
        kind: 'share',
        shareId: row.client_share_id as string,
        realmURL: row.share_realm_url as string,
      };
    }
    // An active share that holds no sign-in app for the connection's service
    // (a `client_credentials` client, a key that isn't a client at all,
    // another service's app, or an app whose API hosts don't cover every
    // destination the connection has a grant for) offers no app to sign in
    // again through: a reconnect keeps the connection's grants, and sending
    // holds a key only to its kind, not to its client's API hosts. The payer
    // connects through a client that exists, and approves the operation for
    // the new connection.
    if (
      row.shared_key_id == null ||
      row.shared_grant_type !== 'authorization_code' ||
      !sameTokenOrigin(row.pinned_token_url, row.shared_token_url) ||
      !sharedAppCoversGrants(row)
    ) {
      return { kind: 'gone', cause: 'share-holds-no-app' };
    }
    // The share holds a sign-in app that is broken, whichever app it is:
    // that app's owner replaces its secret.
    if (row.shared_state !== 'active') {
      return {
        kind: 'client',
        clientKeyId: row.shared_key_id as string,
        owner: row.shared_owner as string,
      };
    }
    // The share holds a working sign-in app for the same service (its token
    // endpoint on the same origin) other than the one the connection's tokens
    // were issued to. Signing in again through the share issues tokens from
    // that app and pins the connection to it.
    return {
      kind: 'connection',
      cause: 'app-replaced',
      shareId: row.client_share_id as string,
      realmURL: row.share_realm_url as string,
    };
  }
  if (row.platform_client_id) {
    return usable ? undefined : { kind: 'platform' };
  }
  return { kind: 'gone' };
}

// Whether the sign-in app a connection's share holds now is good at every
// destination the connection has a grant for (`apiHostsServe`), so a
// reconnect through it, which keeps those grants, sends its tokens only
// where its API hosts allow.
function sharedAppCoversGrants(row: Record<string, unknown>): boolean {
  if (row.grant_destinations == null) {
    return true;
  }
  let apiHosts = apiHostList(row.shared_api_hosts);
  return arrayColumn(row.grant_destinations).every((destination) =>
    apiHostsServe(apiHosts, destination),
  );
}

// Whether a connection pinned to the token endpoint `pinned` belongs to the
// same service as a client whose token endpoint is `tokenURL`: the two
// endpoints share an origin. A connection that records no endpoint is
// judged by its client alone.
function sameTokenOrigin(pinned: unknown, tokenURL: unknown): boolean {
  if (pinned == null) {
    return true;
  }
  try {
    return (
      new URL(pinned as string).origin === new URL(tokenURL as string).origin
    );
  } catch {
    return false;
  }
}

function resolvedClientOfRef(row: Record<string, unknown>): ResolvedClient {
  if (row.client_key_id) {
    return {
      usable: row.own_state === 'active',
      label: (row.own_name as string) ?? null,
      secretFrom: {
        kind: 'key',
        keyId: row.own_key_id as string,
        owner: row.own_owner as string,
      },
      clientId: row.own_client_id as string,
      tokenURL: row.own_token_url as string,
      authorizeURL: row.own_authorize_url as string | null,
      tokenAuth: row.own_token_auth as OAuthTokenAuth,
    };
  }
  if (row.client_share_id) {
    return {
      usable:
        row.share_state === 'active' &&
        row.shared_key_id != null &&
        row.shared_state === 'active' &&
        row.shared_grant_type === 'authorization_code',
      label: (row.share_label as string) ?? null,
      ...(row.shared_key_id
        ? {
            secretFrom: {
              kind: 'key' as const,
              keyId: row.shared_key_id as string,
              owner: row.shared_owner as string,
            },
            clientId: row.shared_client_id as string,
            tokenURL: row.shared_token_url as string,
            authorizeURL: row.shared_authorize_url as string | null,
            tokenAuth: row.shared_token_auth as OAuthTokenAuth,
          }
        : {}),
    };
  }
  if (row.platform_client_id) {
    return {
      usable: row.platform_state === 'active',
      label: (row.platform_label as string) ?? null,
      secretFrom: { kind: 'platform', id: row.platform_id as string },
      clientId: row.platform_client as string,
      tokenURL: row.platform_token_url as string,
      authorizeURL: row.platform_authorize_url as string | null,
      tokenAuth: row.platform_token_auth as OAuthTokenAuth,
    };
  }
  return { usable: false, label: null };
}

// The client a connect request or a connection names, with its secret
// opened, read in the caller's transaction. Throws `needs-admin` when it is
// gone, broken, or behind a share that is suspended.
async function openClientIn(
  txQuery: Querier,
  keyring: SecretsKeyring,
  ref: {
    client_key_id?: unknown;
    client_share_id?: unknown;
    platform_client_id?: unknown;
    // For a connection: the client its tokens were issued to.
    client_id?: unknown;
    token_url?: unknown;
  },
): Promise<MintingClient> {
  let [row] = await txQuery([
    `SELECT ${CLIENT_RESOLUTION_COLUMNS} FROM (SELECT `,
    param((ref.client_key_id as string | null) ?? null),
    `::uuid AS client_key_id, `,
    param((ref.client_share_id as string | null) ?? null),
    `::uuid AS client_share_id, `,
    param((ref.platform_client_id as string | null) ?? null),
    `::uuid AS platform_client_id, `,
    param((ref.client_id as string | null) ?? null),
    `::varchar AS client_id, `,
    param((ref.token_url as string | null) ?? null),
    `::varchar AS token_url, NULL::uuid AS key_id) n ${CLIENT_RESOLUTION_JOINS}`,
  ]);
  let resolved = row ? resolvedClientOf(row) : { usable: false, label: null };
  if (!resolved.usable || !resolved.secretFrom) {
    throw new OAuthTokenError('needs-admin', 'the OAuth client is unavailable');
  }
  let secret: string;
  if (resolved.secretFrom.kind === 'key') {
    let [key] = await txQuery([
      `SELECT ${sealedColumnsSelect('value')} FROM user_keys WHERE id = `,
      param(resolved.secretFrom.keyId),
    ]);
    let sealed = key ? sealedFromColumns(key, 'value') : undefined;
    if (!sealed) {
      throw new OAuthTokenError(
        'needs-admin',
        'the OAuth client is unavailable',
      );
    }
    secret = keyring.open(
      sealed,
      userKeyBinding(resolved.secretFrom.owner, resolved.secretFrom.keyId),
    );
  } else {
    let [platform] = await txQuery([
      `SELECT ${sealedColumnsSelect('secret')} FROM platform_oauth_clients WHERE id = `,
      param(resolved.secretFrom.id),
    ]);
    let sealed = platform ? sealedFromColumns(platform, 'secret') : undefined;
    if (!sealed) {
      throw new OAuthTokenError(
        'needs-admin',
        'the OAuth client is unavailable',
      );
    }
    secret = keyring.open(
      sealed,
      platformClientBinding(resolved.secretFrom.id, resolved.tokenURL!),
    );
  }
  return {
    secretFrom: resolved.secretFrom,
    clientId: resolved.clientId!,
    clientSecret: secret,
    tokenURL: resolved.tokenURL!,
    authorizeURL: resolved.authorizeURL ?? null,
    tokenAuth: resolved.tokenAuth!,
  };
}

interface MintingClient {
  secretFrom: NonNullable<ResolvedClient['secretFrom']>;
  clientId: string;
  clientSecret: string;
  tokenURL: string;
  authorizeURL: string | null;
  tokenAuth: OAuthTokenAuth;
}

// Marks a client broken after its token endpoint refused its credentials, so
// every connection through it reads as needing an administrator until its
// secret is replaced.
async function markClientBroken(
  dbAdapter: DBAdapter,
  client: MintingClient,
): Promise<void> {
  if (client.secretFrom.kind === 'key') {
    await query(dbAdapter, [
      `UPDATE oauth_clients SET state = 'broken', broken_at = NOW() WHERE key_id = `,
      param(client.secretFrom.keyId),
      ` AND state = 'active'`,
    ]);
  } else {
    await query(dbAdapter, [
      `UPDATE platform_oauth_clients SET state = 'broken', broken_at = NOW() WHERE id = `,
      param(client.secretFrom.id),
      ` AND state = 'active'`,
    ]);
  }
  log.warn(
    `an OAuth client (${client.secretFrom.kind === 'key' ? `key ${client.secretFrom.keyId}` : `platform ${client.secretFrom.id}`}) was refused by its token endpoint as invalid_client; its connections need an administrator`,
  );
}

// --- The token endpoint ---------------------------------------------------

export type OAuthTokenFailure = 'rejected' | 'needs-admin' | 'unavailable';

// Why a key couldn't mint an access token. The message never carries a
// token, a secret or the vendor's own description.
export class OAuthTokenError extends Error {
  readonly reason: OAuthTokenFailure;
  constructor(reason: OAuthTokenFailure, message: string) {
    super(message);
    this.name = 'OAuthTokenError';
    this.reason = reason;
  }
}

interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
}

interface OAuthSettings {
  // The pause before each retry of a token request that failed in a way that
  // may pass: a 5xx, a timeout, a dropped connection or
  // `temporarily_unavailable`.
  retryDelaysMs: number[];
  // How long one token request may take. Kept short, since a refresh holds
  // its connection's refresh lease meanwhile.
  tokenRequestTimeoutMs: number;
  // How long a refresh lease lasts, after which another process may take
  // the refresh over. Longer than every attempt and pause together.
  refreshLeaseMs: number;
  // How long before an access token expires it is refreshed, at most; a
  // short-lived token is refreshed halfway through its life.
  refreshLeadMs: number;
  now: () => number;
}

const DEFAULT_OAUTH_SETTINGS: OAuthSettings = {
  retryDelaysMs: [500, 2000],
  tokenRequestTimeoutMs: 15_000,
  refreshLeaseMs: 60_000,
  refreshLeadMs: 60_000,
  now: () => Date.now(),
};

let oauthSettings: OAuthSettings = { ...DEFAULT_OAUTH_SETTINGS };

export function configureOAuth(overrides: Partial<OAuthSettings>): void {
  oauthSettings = { ...oauthSettings, ...overrides };
}

export function resetOAuth(): void {
  oauthSettings = { ...DEFAULT_OAUTH_SETTINGS };
  tokenCache.clear();
}

// The error codes that mean the grant itself is refused: the code or refresh
// token is revoked, expired, already spent or never was. `invalid_grant` is
// the standard one; GitHub answers `bad_refresh_token` and
// `bad_verification_code`, and some vendors `expired_token`.
const REFUSED_GRANT = new Set([
  'invalid_grant',
  'bad_refresh_token',
  'bad_verification_code',
  'expired_token',
]);

// The error codes that mean the client is refused: its id or secret.
// GitHub answers `incorrect_client_credentials`.
const REFUSED_CLIENT = new Set([
  'invalid_client',
  'unauthorized_client',
  'incorrect_client_credentials',
]);

class TokenEndpointError extends Error {
  readonly oauthError: string | null;
  readonly status: number | null;
  constructor(oauthError: string | null, status: number | null) {
    super(
      `token endpoint answered ${status ?? 'nothing'}${oauthError ? ` ${oauthError}` : ''}`,
    );
    this.oauthError = oauthError;
    this.status = status;
  }
  get retryable(): boolean {
    return (
      this.status === null ||
      this.status >= 500 ||
      this.oauthError === 'temporarily_unavailable'
    );
  }
  // Whether the vendor may have acted on the request without the answer
  // arriving: no answer at all, or a 5xx. A refresh token may already have
  // been spent by such a request.
  get mayHaveActed(): boolean {
    return this.status === null || this.status >= 500;
  }
}

async function postToTokenEndpoint(
  client: MintingClient,
  fields: Record<string, string>,
): Promise<TokenResponse> {
  let body = new URLSearchParams(fields);
  let headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (client.tokenAuth === 'client_secret_basic') {
    headers.authorization = `Basic ${Buffer.from(
      `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`,
    ).toString('base64')}`;
  } else {
    body.set('client_id', client.clientId);
    body.set('client_secret', client.clientSecret);
  }
  // Only the client secret is registered: a vendor that answers with the
  // refresh token it was sent, unrotated, must hand it back intact.
  let scrubber = new CredentialScrubber();
  scrubber.register(client.clientSecret);
  let response: Response;
  try {
    response = await outboundFetch({
      url: client.tokenURL,
      method: 'POST',
      headers,
      body: body.toString(),
      sizePath: 'system-key',
      // A user's own or shared OAuth client names a token URL its owner typed.
      destinationSetBy:
        client.secretFrom.kind === 'platform' ? 'platform' : 'user',
      scrubber,
      // The body and the Authorization header carry the secrets, so a
      // redirect to another origin is never followed.
      sameOriginOnly: true,
      signal: AbortSignal.timeout(oauthSettings.tokenRequestTimeoutMs),
    });
  } catch (error) {
    if (error instanceof OutboundRefusedError) {
      // Never retried: the destination itself is refused.
      throw new TokenEndpointError('refused', 0);
    }
    if (error instanceof OutboundTimeoutError) {
      throw new TokenEndpointError(null, null);
    }
    throw new TokenEndpointError(null, null);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    // A body that broke partway, or passed the outbound size cap, is an
    // answer with nothing usable in it, the same as no answer at all.
    throw new TokenEndpointError(null, null);
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = Object.fromEntries(new URLSearchParams(text));
  }
  // GitHub answers a refused grant with 200 and an `error`.
  if (!response.ok || typeof parsed.error === 'string') {
    throw new TokenEndpointError(
      typeof parsed.error === 'string' ? parsed.error : null,
      response.status,
    );
  }
  if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new TokenEndpointError('no_access_token', response.status);
  }
  let expiresIn = Number(parsed.expires_in);
  return {
    accessToken: parsed.access_token,
    ...(typeof parsed.refresh_token === 'string' && parsed.refresh_token
      ? { refreshToken: parsed.refresh_token }
      : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresIn } : {}),
    ...(typeof parsed.scope === 'string' ? { scope: parsed.scope } : {}),
  };
}

// Sends a token request, retrying what may pass, and classifies what doesn't:
// a refused grant is the grant's fault (`rejected`), a refused client the
// client's (`needs-admin`). A refused grant after an attempt the vendor may
// have acted on is `unavailable` instead: that attempt may have spent the
// refresh token, so the refusal says nothing about the connection.
async function requestTokens(
  dbAdapter: DBAdapter,
  client: MintingClient,
  fields: Record<string, string>,
): Promise<TokenResponse> {
  let delays = oauthSettings.retryDelaysMs;
  let acted = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await postToTokenEndpoint(client, fields);
    } catch (error) {
      if (!(error instanceof TokenEndpointError)) {
        throw error;
      }
      if (error.oauthError && REFUSED_GRANT.has(error.oauthError) && !acted) {
        throw new OAuthTokenError(
          'rejected',
          'the vendor no longer accepts this connection; its owner signs in again',
        );
      }
      if (
        (error.oauthError && REFUSED_CLIENT.has(error.oauthError)) ||
        (error.status === 401 && error.oauthError === null)
      ) {
        await markClientBroken(dbAdapter, client);
        throw new OAuthTokenError(
          'needs-admin',
          'the OAuth client was refused by its token endpoint; an administrator of the client replaces its secret',
        );
      }
      acted ||= error.mayHaveActed;
      if (!error.retryable || attempt >= delays.length) {
        log.warn(`token request failed: ${error.message}`);
        throw new OAuthTokenError(
          'unavailable',
          'the token endpoint could not be reached; try again later',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

// --- Connecting -----------------------------------------------------------

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// The PKCE verifier for a sign-in, derived from its `state` with the server's
// secret, so nothing that would complete the sign-in is stored.
function codeVerifierFor(serverSecret: string, state: string): string {
  return createHmac('sha256', serverSecret)
    .update(`oauth-pkce\0${state}`)
    .digest('base64url');
}

export function oauthRedirectURI(serverURL: string): string {
  return new URL(OAUTH_CALLBACK_PATH, serverURL).href;
}

// Starts a sign-in through a client: spends the ticket (to `add` a key, or to
// `replace` the connection a reconnect names), records the request, and
// answers with the vendor's authorization URL to send the user to.
export async function startConnect(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    owner,
    name,
    reconnect,
    client,
    ticket,
    serverURL,
    serverSecret,
    mayUseShare,
    cli,
  }: {
    owner: string;
    name?: unknown;
    reconnect?: unknown;
    client: ClientRef;
    ticket: unknown;
    serverURL: string;
    serverSecret: string;
    // Whether the owner may connect through a share in its realm: they read it.
    mayUseShare: (realmURL: string) => Promise<boolean>;
    // The CLI's loopback listener, for a sign-in the CLI started: the
    // `connected` page hands the code to it, and the CLI finishes the
    // sign-in with its own secure session.
    cli?: CliHandoff;
  },
): Promise<{ authorizeURL: string; expiresAt: string }> {
  let reconnects: string | null = null;
  let reconnectsTokenURL: string | null = null;
  let validName: string;
  if (reconnect !== undefined) {
    if (typeof reconnect !== 'string') {
      throw new UserKeyError(400, 'a reconnect names the connection');
    }
    let [key] = await query(dbAdapter, [
      `SELECT k.name, k.kind, n.client_key_id, n.client_share_id, n.platform_client_id, n.token_url
         FROM user_keys k LEFT JOIN oauth_connections n ON n.key_id = k.id
        WHERE k.id = `,
      param(reconnect),
      ` AND k.owner = `,
      param(owner),
    ]);
    if (!key || key.kind !== 'oauth-connection') {
      throw new UserKeyError(404, 'no such connection');
    }
    // A reconnect signs in through the client the connection was made
    // through, and no other: the connection keeps its grants, which were
    // approved for that client's service. A share that holds another app
    // since must hold one for the same service (checked once the client is
    // opened).
    let current = clientRefOf(key);
    if (!current || JSON.stringify(current) !== JSON.stringify(client)) {
      throw new UserKeyError(
        409,
        current
          ? 'a connection is signed in again through the client it was made through'
          : 'the client this connection was made through is gone; connect a new account instead',
      );
    }
    // The share's app must also be good at every destination the connection
    // has a grant for, since the reconnect keeps them (`clientFixOf`).
    let [resolution] = await query(dbAdapter, [
      `SELECT ${CLIENT_RESOLUTION_COLUMNS}
         FROM oauth_connections n ${CLIENT_RESOLUTION_JOINS}
        WHERE n.key_id = `,
      param(reconnect),
    ]);
    if (resolution && clientFixOf(resolution)?.kind === 'gone') {
      throw new UserKeyError(
        409,
        "the app this connection's share holds can't keep this connection's approvals; connect a new account instead",
      );
    }
    reconnects = reconnect;
    reconnectsTokenURL = (key.token_url as string | null) ?? null;
    validName = key.name as string;
  } else {
    validName = validateUserKeyName(name);
    let [taken] = await query(dbAdapter, [
      `SELECT 1 FROM user_keys WHERE owner = `,
      param(owner),
      ` AND name = `,
      param(validName),
    ]);
    if (taken) {
      throw new UserKeyError(409, `you already have a key named ${validName}`);
    }
  }
  let refColumns = {
    client_key_id: client.kind === 'own' ? client.keyId : null,
    client_share_id: client.kind === 'share' ? client.shareId : null,
    platform_client_id: client.kind === 'platform' ? client.clientId : null,
  };
  if (client.kind === 'own') {
    let [own] = await query(dbAdapter, [
      `SELECT 1 FROM user_keys WHERE id = `,
      param(client.keyId),
      ` AND owner = `,
      param(owner),
    ]);
    if (!own) {
      throw new UserKeyError(404, 'no such client');
    }
  }
  if (client.kind === 'share') {
    let [share] = await query(dbAdapter, [
      `SELECT realm_url FROM key_shares WHERE id = `,
      param(client.shareId),
    ]);
    if (!share || !(await mayUseShare(share.realm_url as string))) {
      throw new UserKeyError(404, 'no such client');
    }
  }
  let state = randomBytes(32).toString('base64url');
  let expiresAt = new Date(Date.now() + CONNECT_REQUEST_TTL_MS);
  let opened = await dbAdapter.withTransaction(async (txQuery) => {
    await consumeKeyWriteTicket(
      txQuery,
      owner,
      ticket,
      reconnects
        ? {
            action: 'replace',
            keyId: reconnects,
            realmURL: null,
            shareId: null,
          }
        : { action: 'add', keyId: null, realmURL: null, shareId: null },
    );
    let opened: MintingClient;
    try {
      opened = await openClientIn(txQuery, keyring, refColumns);
    } catch (error) {
      if (error instanceof OAuthTokenError) {
        throw new UserKeyError(404, 'no such client');
      }
      throw error;
    }
    if (!opened.authorizeURL) {
      throw new UserKeyError(
        400,
        'a client_credentials client has no sign-in to connect through',
      );
    }
    if (reconnects && !sameTokenOrigin(reconnectsTokenURL, opened.tokenURL)) {
      throw new UserKeyError(
        409,
        "the app this connection's share holds signs in to another service; connect a new account instead",
      );
    }
    await txQuery([
      `DELETE FROM oauth_connect_requests WHERE expires_at <= NOW()`,
    ]);
    await txQuery([
      `INSERT INTO oauth_connect_requests (state_sha256, owner, name, client_kind, client_key_id, client_share_id, platform_client_id, client_id, token_url, reconnects_key_id, cli_port, cli_state, expires_at) VALUES (`,
      param(sha256(state)),
      `, `,
      param(owner),
      `, `,
      param(validName),
      `, `,
      param(client.kind),
      `, `,
      param(refColumns.client_key_id),
      `, `,
      param(refColumns.client_share_id),
      `, `,
      param(refColumns.platform_client_id),
      `, `,
      param(opened.clientId),
      `, `,
      param(opened.tokenURL),
      `, `,
      param(reconnects),
      `, `,
      param(cli?.port ?? null),
      `, `,
      param(cli?.state ?? null),
      `, `,
      param(expiresAt.toISOString()),
      `)`,
    ]);
    return opened;
  });
  let scopes = await clientScopes(dbAdapter, client);
  let authorize = new URL(opened.authorizeURL!);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', opened.clientId);
  authorize.searchParams.set('redirect_uri', oauthRedirectURI(serverURL));
  authorize.searchParams.set('state', state);
  if (scopes) {
    authorize.searchParams.set('scope', scopes);
  }
  authorize.searchParams.set(
    'code_challenge',
    createHash('sha256')
      .update(codeVerifierFor(serverSecret, state))
      .digest('base64url'),
  );
  authorize.searchParams.set('code_challenge_method', 'S256');
  return { authorizeURL: authorize.href, expiresAt: expiresAt.toISOString() };
}

async function clientScopes(
  dbAdapter: DBAdapter,
  client: ClientRef,
): Promise<string> {
  let rows =
    client.kind === 'platform'
      ? await query(dbAdapter, [
          `SELECT scopes FROM platform_oauth_clients WHERE id = `,
          param(client.clientId),
        ])
      : client.kind === 'own'
        ? await query(dbAdapter, [
            `SELECT scopes FROM oauth_clients WHERE key_id = `,
            param(client.keyId),
          ])
        : await query(dbAdapter, [
            `SELECT c.scopes FROM key_shares s JOIN oauth_clients c ON c.key_id = s.key_id WHERE s.id = `,
            param(client.shareId),
          ]);
  return (rows[0]?.scopes as string) ?? '';
}

// Where the CLI waits for a sign-in it started: a port on 127.0.0.1, and the
// value its listener expects back, which tells the sign-in apart from
// anything else on this machine that posts to the port.
export interface CliHandoff {
  port: number;
  state: string;
}

const CLI_STATE = /^[A-Za-z0-9_-]{16,128}$/;

export function validateCliHandoff(raw: unknown): CliHandoff {
  let handoff = raw as Record<string, unknown> | null;
  if (
    !handoff ||
    typeof handoff !== 'object' ||
    !Number.isInteger(handoff.port) ||
    (handoff.port as number) < 1 ||
    (handoff.port as number) > 65535 ||
    typeof handoff.state !== 'string' ||
    !CLI_STATE.test(handoff.state)
  ) {
    throw new UserKeyError(
      400,
      `the CLI names its listener as {port, state}: a port and 16 to 128 URL-safe characters`,
    );
  }
  return { port: handoff.port as number, state: handoff.state };
}

// The CLI listener a sign-in in progress hands its code to, when the CLI
// started it and it hasn't expired. Read by the callback, which finishes
// nothing: it only decides where the `connected` page sends the code.
export async function cliHandoffFor(
  dbAdapter: DBAdapter,
  state: string,
): Promise<CliHandoff | undefined> {
  let [row] = await query(dbAdapter, [
    `SELECT cli_port, cli_state FROM oauth_connect_requests WHERE state_sha256 = `,
    param(sha256(state)),
    ` AND expires_at > NOW() AND cli_port IS NOT NULL`,
  ]);
  return row
    ? { port: Number(row.cli_port), state: row.cli_state as string }
    : undefined;
}

export type ConnectOutcome =
  | { ok: true; keyId: string; reconnected: boolean }
  | {
      ok: false;
      // `expired`: no such sign-in in progress (unknown, used or too old).
      // `denied`: the user or the vendor declined. `failed`: the code
      // couldn't be exchanged. `name-taken`: the owner added a key of the
      // connection's name meanwhile.
      error: 'expired' | 'denied' | 'failed' | 'name-taken';
    };

// Finishes a sign-in: spends the request its `state` names (once, before it
// expires, and only for the person who started it), exchanges the code at the
// client's token endpoint with the derived PKCE verifier, and stores the
// connection. A reconnect replaces the connection's token and clears its
// rejection.
//
// The vendor sends the person back to the realm server's callback, which
// only hands the code and `state` on to the secure window's `connected` page,
// in its fragment. That page finishes the sign-in with its own secure
// session, so a sign-in completes only for the user who started it, in a
// window signed in as them. A sign-in started by one person and approved at
// the vendor by another (a link sent to a victim) never stores the victim's
// account under the person who started it.
export async function completeConnect(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  {
    owner: sessionUser,
    state,
    code,
    serverURL,
    serverSecret,
  }: {
    owner: string;
    state: unknown;
    code: unknown;
    serverURL: string;
    serverSecret: string;
  },
): Promise<ConnectOutcome> {
  if (typeof state !== 'string' || state.length === 0) {
    return { ok: false, error: 'expired' };
  }
  if (typeof code !== 'string' || !code) {
    return { ok: false, error: 'denied' };
  }
  let [request] = await query(dbAdapter, [
    `DELETE FROM oauth_connect_requests WHERE state_sha256 = `,
    param(sha256(state)),
    ` AND owner = `,
    param(sessionUser),
    ` AND expires_at > NOW() RETURNING *`,
  ]);
  if (!request) {
    return { ok: false, error: 'expired' };
  }
  // The request records the client it was started with, so a share swapped
  // to another client since can't finish it: the code and verifier go only
  // to the token endpoint they were issued for.
  let client: MintingClient;
  try {
    client = await openClientIn(
      (expression) => query(dbAdapter, expression),
      keyring,
      request,
    );
  } catch (error) {
    if (error instanceof OAuthTokenError) {
      return { ok: false, error: 'failed' };
    }
    throw error;
  }
  let tokens: TokenResponse;
  try {
    tokens = await requestTokens(dbAdapter, client, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: oauthRedirectURI(serverURL),
      code_verifier: codeVerifierFor(serverSecret, state),
    });
  } catch (error) {
    if (error instanceof OAuthTokenError) {
      return { ok: false, error: 'failed' };
    }
    throw error;
  }
  let owner = request.owner as string;
  let tokenKind = tokens.refreshToken ? 'refresh' : 'access';
  let value = tokens.refreshToken ?? tokens.accessToken;
  // An access token issued with no refresh token is the stored value, and
  // stops serving when the vendor said it expires.
  let accessExpiresAt =
    !tokens.refreshToken && tokens.expiresIn !== undefined
      ? new Date(oauthSettings.now() + tokens.expiresIn * 1000).toISOString()
      : null;
  let clientColumns = {
    client_kind: request.client_kind as OAuthClientKind,
    client_key_id: (request.client_key_id as string | null) ?? null,
    client_share_id: (request.client_share_id as string | null) ?? null,
    platform_client_id: (request.platform_client_id as string | null) ?? null,
  };
  let reconnects = request.reconnects_key_id as string | null;
  let keyId: string;
  // A new connection starts at generation 0; a reconnect moves it on.
  let generation = 0;
  try {
    keyId = await dbAdapter.withTransaction(async (txQuery) => {
      if (reconnects) {
        let sealed = keyring.seal(value, userKeyBinding(owner, reconnects));
        let [updated] = await txQuery([
          `UPDATE user_keys SET (value_ciphertext, value_nonce, value_tag, value_key_id, state, updated_at) = (`,
          ...SEALED_COLUMN_VALUES(sealed),
          `, 'active', NOW()) WHERE id = `,
          param(reconnects),
          ` AND owner = `,
          param(owner),
          ` AND kind = 'oauth-connection' RETURNING id`,
        ]);
        if (!updated) {
          throw new UserKeyError(404, 'no such connection');
        }
        await resealGrantMarkersIn(txQuery, keyring, owner, reconnects);
        await txQuery([
          `UPDATE oauth_connections SET (client_id, token_url, token_kind, scopes, access_expires_at, rejected_at, refreshing_until, generation) = (`,
          param(client.clientId),
          `, `,
          param(client.tokenURL),
          `, `,
          param(tokenKind),
          `, `,
          param(tokens.scope ?? ''),
          `, `,
          param(accessExpiresAt),
          `, NULL, NULL, generation + 1) WHERE key_id = `,
          param(reconnects),
          ` RETURNING generation`,
        ]).then(([row]) => {
          generation = Number(row.generation);
        });
        return reconnects;
      }
      let key = await insertUserKeyIn(txQuery, keyring, {
        id: randomUUID(),
        owner,
        name: request.name as string,
        kind: 'oauth-connection',
        value,
      });
      await txQuery([
        `INSERT INTO oauth_connections (key_id, client_kind, client_key_id, client_share_id, platform_client_id, client_id, token_url, token_kind, scopes, access_expires_at) VALUES (`,
        param(key.id),
        `, `,
        param(clientColumns.client_kind),
        `, `,
        param(clientColumns.client_key_id),
        `, `,
        param(clientColumns.client_share_id),
        `, `,
        param(clientColumns.platform_client_id),
        `, `,
        param(client.clientId),
        `, `,
        param(client.tokenURL),
        `, `,
        param(tokenKind),
        `, `,
        param(tokens.scope ?? ''),
        `, `,
        param(accessExpiresAt),
        `)`,
      ]);
      return key.id;
    });
  } catch (error) {
    if (error instanceof UserKeyError && error.status === 409) {
      return { ok: false, error: 'name-taken' };
    }
    if (error instanceof UserKeyError && error.status === 404) {
      return { ok: false, error: 'expired' };
    }
    throw error;
  }
  // The exchange's access token is the first one sent.
  tokenCache.remember(keyId, tokens, generation);
  return { ok: true, keyId, reconnected: reconnects !== null };
}

// --- Minting access tokens -----------------------------------------------

interface CachedToken {
  accessToken: string;
  // The connection's refresh generation it was minted at; null for a
  // `client_credentials` client, which has none.
  generation: number | null;
  // When to refresh it; null for a token the vendor gave no lifetime.
  refreshAt: number | null;
}

// What a key that mints tokens is now, read on every use: whether it may
// mint at all (its state, its client, an access-only token's expiry), and
// the connection's refresh generation. So a client that is deleted,
// unshared, suspended or broken stops a connection on its next call, not
// its next refresh.
interface MintingStatus {
  kind: 'oauth-client' | 'oauth-connection';
  generation: number | null;
}

async function mintingStatus(
  dbAdapter: DBAdapter,
  keyId: string,
): Promise<MintingStatus> {
  let [row] = await query(dbAdapter, [
    `SELECT k.kind, k.state AS key_state, n.token_kind, n.generation,
            n.access_expires_at,
            c.state AS client_state, ${CLIENT_RESOLUTION_COLUMNS}
       FROM user_keys k
       LEFT JOIN oauth_connections n ON n.key_id = k.id
       LEFT JOIN oauth_clients c ON c.key_id = k.id
       ${CLIENT_RESOLUTION_JOINS}
      WHERE k.id = `,
    param(keyId),
  ]);
  if (!row) {
    throw new OAuthTokenError('rejected', 'the key no longer exists');
  }
  if (row.kind === 'oauth-client') {
    if (row.client_state !== 'active') {
      throw new OAuthTokenError(
        'needs-admin',
        'the OAuth client was refused by its token endpoint; an administrator of the client replaces its secret',
      );
    }
    return { kind: 'oauth-client', generation: null };
  }
  if (row.kind !== 'oauth-connection') {
    throw new Error(`key ${keyId} doesn't mint tokens`);
  }
  let accessExpired =
    row.access_expires_at != null &&
    new Date(row.access_expires_at as string).getTime() <= oauthSettings.now();
  if (row.key_state === 'rejected' || accessExpired) {
    throw new OAuthTokenError(
      'rejected',
      'the vendor no longer accepts this connection; its owner signs in again',
    );
  }
  if (!resolvedClientOf(row).usable) {
    throw new OAuthTokenError(
      'needs-admin',
      'the OAuth client this connection signs in through is unavailable',
    );
  }
  return { kind: 'oauth-connection', generation: Number(row.generation) };
}

// Why an OAuth connection or `client_credentials` client can't mint a token
// now, from what the database records alone: the reason a call would be
// refused with (`rejected`: a connection its vendor refused, or an
// access-only token past its expiry; `needs-admin`: a client that is broken,
// deleted, unshared or suspended), or nothing when it may mint. Opens no key
// and asks no vendor, so a token endpoint that is failing right now
// (`unavailable`) shows only when a call asks it.
export async function mintingRefusal(
  dbAdapter: DBAdapter,
  keyId: string,
): Promise<OAuthTokenFailure | undefined> {
  try {
    await mintingStatus(dbAdapter, keyId);
    return undefined;
  } catch (error) {
    if (error instanceof OAuthTokenError) {
      return error.reason;
    }
    throw error;
  }
}

// What stops an OAuth connection or `client_credentials` client from minting,
// and so whose action fixes it, read from the database as `mintingRefusal`
// reads it:
// - `connection`: the vendor refused the connection, or its access-only token
//   expired; its owner signs in again. With `cause: 'app-replaced'`, the
//   realm's share of the client holds another working sign-in app than the
//   one the connection's tokens were issued to; its owner signs in again
//   through the share, which issues tokens from the app the share holds.
// - `client`: the client it mints through is broken: the connection's own
//   client, or the sign-in app its share holds; the client key's owner
//   replaces its secret.
// - `share`: the realm's share of the client is suspended, unshared or holds
//   no key; a direct writer of the share's realm resumes it, or swaps a key
//   in.
// - `platform`: a platform client is broken; an operator replaces its secret.
// - `gone`: the client the connection signed in through was deleted, or,
//   with `cause: 'share-holds-no-app'`, the realm's share of it holds a key
//   nobody signs in through; its owner connects through a client that exists.
// Nothing when the key may mint, or no longer exists.
export type MintingFix =
  | {
      kind: 'connection';
      cause?: 'app-replaced';
      // With `app-replaced`: the share the payer signs in again through.
      shareId?: string;
      realmURL?: string;
    }
  | { kind: 'client'; clientKeyId: string; owner: string }
  | { kind: 'share'; shareId: string; realmURL: string }
  | { kind: 'platform' }
  | { kind: 'gone'; cause?: 'share-holds-no-app' };

export async function mintingFix(
  dbAdapter: DBAdapter,
  keyId: string,
): Promise<MintingFix | undefined> {
  let [row] = await query(dbAdapter, [
    `SELECT k.kind, k.owner, k.state AS key_state, n.access_expires_at,
            c.state AS client_state, ${CLIENT_RESOLUTION_COLUMNS}
       FROM user_keys k
       LEFT JOIN oauth_connections n ON n.key_id = k.id
       LEFT JOIN oauth_clients c ON c.key_id = k.id
       ${CLIENT_RESOLUTION_JOINS}
      WHERE k.id = `,
    param(keyId),
  ]);
  if (!row) {
    return undefined;
  }
  if (row.kind === 'oauth-client') {
    return row.client_state === 'active'
      ? undefined
      : { kind: 'client', clientKeyId: keyId, owner: row.owner as string };
  }
  if (row.kind !== 'oauth-connection') {
    return undefined;
  }
  let accessExpired =
    row.access_expires_at != null &&
    new Date(row.access_expires_at as string).getTime() <= oauthSettings.now();
  if (row.key_state === 'rejected' || accessExpired) {
    return { kind: 'connection' };
  }
  return clientFixOf(row);
}

class OAuthTokens {
  #cache = new Map<string, CachedToken>();
  #inflight = new Map<string, Promise<string>>();

  clear() {
    this.#cache.clear();
    this.#inflight.clear();
  }

  forget(keyId: string) {
    this.#cache.delete(keyId);
  }

  remember(keyId: string, tokens: TokenResponse, generation: number | null) {
    let now = oauthSettings.now();
    let refreshAt: number | null = null;
    if (tokens.expiresIn !== undefined) {
      let lifetime = tokens.expiresIn * 1000;
      refreshAt =
        now + lifetime - Math.min(oauthSettings.refreshLeadMs, lifetime / 2);
    }
    this.#cache.set(keyId, {
      accessToken: tokens.accessToken,
      generation,
      refreshAt,
    });
  }

  // The current access token of a key that mints them: a connection, or a
  // `client_credentials` client. A cached token is used while it isn't due
  // and no other process has refreshed the connection since it was minted;
  // otherwise one refresh at a time runs per key in this process, and callers
  // that arrive meanwhile wait for it.
  //
  // A refresh in another process moves the connection's generation on, and a
  // token of an older generation is minted again: a vendor such as GitHub
  // revokes the previous access token when a refresh token is spent, so it
  // can't be trusted to still work. Processes serving one connection at the
  // same moment may therefore each refresh in turn; each refresh is
  // correct, only more frequent.
  async accessToken(
    dbAdapter: DBAdapter,
    keyring: SecretsKeyring,
    keyId: string,
  ): Promise<string> {
    let status = await mintingStatus(dbAdapter, keyId);
    let cached = this.#cache.get(keyId);
    if (
      cached &&
      cached.generation === status.generation &&
      (cached.refreshAt === null || oauthSettings.now() < cached.refreshAt)
    ) {
      return cached.accessToken;
    }
    let inflight = this.#inflight.get(keyId);
    if (inflight) {
      return await inflight;
    }
    let minting = this.#mint(dbAdapter, keyring, keyId, status).finally(() => {
      this.#inflight.delete(keyId);
    });
    this.#inflight.set(keyId, minting);
    return await minting;
  }

  async #mint(
    dbAdapter: DBAdapter,
    keyring: SecretsKeyring,
    keyId: string,
    status: MintingStatus,
  ): Promise<string> {
    let run = (expression: Parameters<Querier>[0]) =>
      query(dbAdapter, expression);
    if (status.kind === 'oauth-client') {
      let client = await openClientIn(run, keyring, { client_key_id: keyId });
      let tokens = await requestTokens(dbAdapter, client, {
        grant_type: 'client_credentials',
      });
      this.remember(keyId, tokens, null);
      return tokens.accessToken;
    }
    let lease = await this.#takeRefreshLease(dbAdapter, keyId);
    try {
      let [key] = await run([
        `SELECT k.owner, n.token_kind, n.client_key_id, n.client_share_id, n.platform_client_id, n.client_id, n.token_url, ${sealedColumnsSelect('value', 'k')}
           FROM user_keys k JOIN oauth_connections n ON n.key_id = k.id
          WHERE k.id = `,
        param(keyId),
      ]);
      let sealed = key ? sealedFromColumns(key, 'value') : undefined;
      if (!sealed) {
        throw new OAuthTokenError('rejected', 'the key no longer exists');
      }
      let owner = key.owner as string;
      let stored = keyring.open(sealed, userKeyBinding(owner, keyId));
      if (key.token_kind === 'access') {
        // A vendor that issues no refresh token issues a long-lived access
        // token; it is the stored value, sent as it is until it expires.
        this.remember(keyId, { accessToken: stored }, lease.generation);
        return stored;
      }
      let client = await openClientIn(run, keyring, key);
      let tokens: TokenResponse;
      try {
        tokens = await requestTokens(dbAdapter, client, {
          grant_type: 'refresh_token',
          refresh_token: stored,
        });
      } catch (error) {
        if (error instanceof OAuthTokenError && error.reason === 'rejected') {
          await run([
            `UPDATE user_keys SET state = 'rejected', updated_at = NOW() WHERE id = `,
            param(keyId),
          ]);
          await run([
            `UPDATE oauth_connections SET rejected_at = NOW() WHERE key_id = `,
            param(keyId),
          ]);
          this.#cache.delete(keyId);
          log.warn(`OAuth connection ${keyId} was refused as a dead grant`);
        }
        throw error;
      }
      // The rotated refresh token and the new generation are stored together,
      // under the lease, so the next refresh anywhere spends the new token.
      let generation = await dbAdapter.withTransaction(async (txQuery) => {
        if (tokens.refreshToken) {
          let resealed = keyring.seal(
            tokens.refreshToken,
            userKeyBinding(owner, keyId),
          );
          await txQuery([
            `UPDATE user_keys SET (value_ciphertext, value_nonce, value_tag, value_key_id) = (`,
            ...SEALED_COLUMN_VALUES(resealed),
            `) WHERE id = `,
            param(keyId),
          ]);
        }
        let [row] = await txQuery([
          `UPDATE oauth_connections SET generation = generation + 1, refreshing_until = NULL WHERE key_id = `,
          param(keyId),
          ` RETURNING generation`,
        ]);
        return Number(row.generation);
      });
      lease.released = true;
      this.remember(keyId, tokens, generation);
      return tokens.accessToken;
    } finally {
      if (!lease.released) {
        await run([
          `UPDATE oauth_connections SET refreshing_until = NULL WHERE key_id = `,
          param(keyId),
        ]);
      }
    }
  }

  // Takes the connection's refresh lease: only its holder refreshes, so a
  // rotating refresh token is spent once, and no database connection is held
  // while the token endpoint answers. Another process's lease is waited out;
  // a lease whose holder died lapses after `refreshLeaseMs`.
  async #takeRefreshLease(
    dbAdapter: DBAdapter,
    keyId: string,
  ): Promise<{ generation: number; released: boolean }> {
    let deadline = Date.now() + oauthSettings.refreshLeaseMs;
    for (;;) {
      let [row] = await query(dbAdapter, [
        `UPDATE oauth_connections SET refreshing_until = NOW() + `,
        param(`${oauthSettings.refreshLeaseMs} milliseconds`),
        `::interval WHERE key_id = `,
        param(keyId),
        ` AND (refreshing_until IS NULL OR refreshing_until < NOW()) RETURNING generation`,
      ]);
      if (row) {
        return { generation: Number(row.generation), released: false };
      }
      if (Date.now() > deadline) {
        throw new OAuthTokenError(
          'unavailable',
          'another refresh of this connection is taking too long; try again later',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

const tokenCache = new OAuthTokens();

export function oauthAccessToken(
  dbAdapter: DBAdapter,
  keyring: SecretsKeyring,
  keyId: string,
): Promise<string> {
  return tokenCache.accessToken(dbAdapter, keyring, keyId);
}
