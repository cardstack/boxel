import {
  getProfileManager,
  getUsernameFromMatrixId,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../../lib/profile-manager.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { DIM, FG_GREEN, FG_RED, FG_YELLOW, RESET } from '../../lib/colors.ts';
import {
  checkKeyValueSource,
  readKeyValue,
  type KeyValueSource,
} from '../../lib/key-value.ts';
import { destinationCovers } from '@cardstack/runtime-common/card-operations/destination-covers';
import { openBrowser } from '../../lib/open-browser.ts';
import { prompt } from '../../lib/prompt.ts';
import {
  realmServerRequest,
  secureSignIn,
  secureSignOut,
  SecureSessionRequestError,
} from '../../lib/secure-session.ts';
import {
  SsoTimeoutError,
  startLoopbackCallback,
  type PostedSecureSession,
} from '../../lib/sso-login.ts';
import {
  addUserKey,
  canonicalRealmUrl,
  deleteUserKey,
  findShare,
  findUserKey,
  getKeyUsage,
  listConnectableClients,
  listOwnShares,
  listRealmShares,
  listUserKeys,
  realmOpensToAnonymous,
  replaceUserKey,
  setKeyLimits,
  setUserKeyAnonymousUse,
  anonymousCapsClause,
  shareUserKey,
  completeOAuthConnect,
  startOAuthConnect,
  swapKeyIntoShare,
  unshareUserKey,
  type ConnectableClient,
  type KeyLimitChanges,
  type KeyLimitName,
  type KeyLimits,
  type KeyShare,
  type KeyUsage,
  type OAuthClientSettings,
  type OAuthConnectOutcome,
  type ServiceAccountDetails,
  type UserKeyMetadata,
} from '../../lib/user-keys.ts';
import { finishInSecureWindow, windowTimeout } from './approve.ts';

// The commands that manage the signed-in user's own keys and the shares that
// put them into realms. Keys belong to the user, so only the share commands
// name a realm.
//
// Reading (`list`, `show`, `shares`, `clients`, `usage`, and `limits` with
// nothing to change) and unsharing use the profile's ordinary realm-server
// session. A change that stores or hands out a key (`add`, `replace`,
// `delete`, `share`, `swap`, `connect`) takes a key write ticket for that
// change, which only a session signed in on the secure origin can mint, so
// those commands first make sure the profile holds one, opening the secure
// window's sign-in in the browser when it doesn't. Changing a key's limits
// takes that session too, with no ticket.
//
// A key's value is typed at a masked prompt or read with `--stdin` or
// `--key-file`, never taken as an argument, and nothing prints one. A refusal
// prints with the server's reason, and under `--json` the server's `errors`
// pass through unchanged.

// After Enter the masked prompt shows at most the last 4 characters, never
// more than a quarter of the value, and nothing of a value of 8 characters
// or fewer.
const REVEAL_LAST = 4;
const REVEAL_NONE_AT_OR_BELOW = 8;

export interface KeysCommandDeps {
  profileManager?: ProfileManager;
  // Injected by tests, which act as the browser.
  openBrowserFn?: (url: string) => Promise<boolean>;
  // Whether someone is there to finish a sign-in in the browser. Defaults to
  // whether stderr is a terminal.
  interactive?: boolean;
  // Injected by tests: where a value is typed, and the answer to `delete`'s
  // confirmation.
  input?: NodeJS.ReadStream;
  output?: NodeJS.WritableStream;
  confirmFn?: (question: string) => Promise<boolean>;
}

export interface Context {
  pm: ProfileManager;
  profileId: string;
  // Whether the profile is signed in with OAuth, whose token never reaches
  // key management: every keys call then uses a secure session held for the
  // one command (see `secureToken`).
  oauth: boolean;
  realmServerUrl: string;
  matrixUserId: string;
  json: boolean;
  deps: KeysCommandDeps;
}

export function context(
  json: boolean | undefined,
  deps: KeysCommandDeps,
): Context {
  let pm = deps.profileManager ?? getProfileManager();
  let active = pm.getActiveProfile();
  if (!active) {
    throw new Error(NO_ACTIVE_PROFILE_ERROR);
  }
  return {
    pm,
    profileId: active.id,
    oauth: Boolean(active.profile.oauth),
    realmServerUrl: active.profile.realmServerUrl,
    matrixUserId: active.profile.matrixUserId,
    json: Boolean(json),
    deps,
  };
}

// Progress for people. Under `--json` it goes to stderr, keeping stdout for
// the JSON.
export function say(ctx: Context, message: string): void {
  if (ctx.json) {
    console.error(message);
  } else {
    console.log(message);
  }
}

export function emit(ctx: Context, value: unknown, print: () => void): void {
  if (ctx.json) {
    cliLog.output(JSON.stringify(value, null, 2));
  } else {
    print();
  }
}

// Opens the secure window's sign-in in the browser and, unless `keep` is
// false, keeps the session it hands back on the active profile. The browser
// must sign in the profile's own account.
export async function signInToManageKeys(
  pm: ProfileManager,
  {
    openBrowserFn,
    timeoutMs,
    log = console.log,
    keep = true,
  }: {
    openBrowserFn?: (url: string) => Promise<boolean>;
    timeoutMs?: number;
    log?: (message: string) => void;
    keep?: boolean;
  } = {},
): Promise<PostedSecureSession> {
  let active = pm.getActiveProfile();
  if (!active) {
    throw new Error(NO_ACTIVE_PROFILE_ERROR);
  }
  let { profile } = active;
  let session = await secureSignIn({
    realmServerUrl: profile.realmServerUrl,
    username: getUsernameFromMatrixId(profile.matrixUserId),
    log,
    ...(openBrowserFn ? { openBrowserFn } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  if (session.userId !== profile.matrixUserId) {
    await secureSignOut(profile.realmServerUrl, session.token).catch(() => {});
    throw new Error(
      `The browser signed in ${session.userId}, but this profile is ` +
        `${profile.matrixUserId}. Run it again and sign in as ${profile.matrixUserId}.`,
    );
  }
  if (keep) {
    pm.setSecureSession(session);
  }
  return session;
}

// The secure sessions this process signed in for profiles signed in with
// OAuth, by profile. One is never written to the profiles file: it is a full
// realm-server session, which would put a credential that can do anything
// back on disk beside the OAuth token meant to replace one. It is ended when
// the command finishes (`endHeldSecureSessions`).
let heldSessions = new Map<
  string,
  { realmServerUrl: string; token: string; expiresAt: string }
>();

// Ends the held sessions when the command is interrupted (Ctrl+C, at a
// prompt or anywhere else), which skips `runKeysCommand`'s own ending of
// them, then exits as an interrupted command. Installed while one is held.
let onInterrupt: (() => void) | undefined;

function endHeldSessionsOnInterrupt(): void {
  if (onInterrupt) {
    return;
  }
  onInterrupt = () => {
    onInterrupt = undefined;
    void endHeldSecureSessions().finally(() => process.exit(130));
  };
  process.once('SIGINT', onInterrupt);
}

// Ends the secure sessions this process holds for OAuth profiles. A session
// that can't be ended is named, since it lasts until it expires.
export async function endHeldSecureSessions(): Promise<void> {
  if (onInterrupt) {
    process.removeListener('SIGINT', onInterrupt);
    onInterrupt = undefined;
  }
  let sessions = [...heldSessions.values()];
  heldSessions.clear();
  await Promise.all(
    sessions.map(async ({ realmServerUrl, token, expiresAt }) => {
      try {
        await secureSignOut(realmServerUrl, token);
      } catch (e) {
        console.error(
          `${FG_YELLOW}Couldn't end the browser sign-in this command used${RESET} ` +
            `(${e instanceof Error ? e.message : String(e)}). It ends on its own at ${new Date(expiresAt).toLocaleString()}.`,
        );
      }
    }),
  );
}

async function oauthSecureToken(ctx: Context): Promise<string> {
  let held = heldSessions.get(ctx.profileId);
  if (held) {
    return held.token;
  }
  let interactive =
    ctx.deps.interactive ??
    (ctx.deps.openBrowserFn ? true : Boolean(process.stderr.isTTY));
  if (!interactive) {
    throw new Error(
      'On a profile signed in with OAuth, every `boxel keys` command signs in through the browser, so it needs a terminal. ' +
        'Run it in a terminal, or use a profile signed in with Matrix (`BOXEL_PASSWORD=... boxel profile add -u <your Matrix ID>`).',
    );
  }
  say(
    ctx,
    'Managing keys needs you to sign in to Boxel in the browser, for this command only.',
  );
  let session = await signInToManageKeys(ctx.pm, {
    openBrowserFn: ctx.deps.openBrowserFn,
    log: (message) => say(ctx, message),
    keep: false,
  });
  heldSessions.set(ctx.profileId, {
    realmServerUrl: ctx.realmServerUrl,
    token: session.token,
    expiresAt: session.expiresAt,
  });
  endHeldSessionsOnInterrupt();
  return session.token;
}

// The profile's secure session, checked with the realm server, which ends
// one early on sign-out or a password change. Without a live one, signs in
// through the browser when someone is there to, and refuses otherwise.
export async function secureToken(ctx: Context): Promise<string> {
  if (ctx.oauth) {
    return oauthSecureToken(ctx);
  }
  let stored = ctx.pm.getSecureSession();
  if (stored) {
    try {
      await realmServerRequest(ctx.realmServerUrl, '_secure-session', {
        token: stored.token,
      });
      return stored.token;
    } catch (e) {
      if (!(e instanceof SecureSessionRequestError && e.status === 401)) {
        throw e;
      }
      ctx.pm.clearSecureSession();
    }
  }
  let interactive =
    ctx.deps.interactive ??
    (ctx.deps.openBrowserFn ? true : Boolean(process.stderr.isTTY));
  if (!interactive) {
    throw new Error(
      'Changing a key needs you to sign in through the browser. Run `boxel keys sign-in` in a terminal first',
    );
  }
  say(ctx, 'Changing a key needs you to sign in to Boxel in the browser.');
  let session = await signInToManageKeys(ctx.pm, {
    openBrowserFn: ctx.deps.openBrowserFn,
    log: (message) => say(ctx, message),
  });
  return session.token;
}

// The token for a keys call that needs no secure session. An OAuth profile
// has no realm-server session to use, so it uses its held secure session.
export async function ordinaryToken(ctx: Context): Promise<string> {
  if (ctx.oauth) {
    return oauthSecureToken(ctx);
  }
  return await ctx.pm.getOrRefreshServerToken();
}

// The masked prompt writes to stderr under `--json`, so its asterisks and the
// characters it reveals never land in the JSON on stdout.
function readValue(ctx: Context, source: KeyValueSource): Promise<string> {
  return readKeyValue(source, {
    input: ctx.deps.input,
    output: ctx.deps.output ?? (ctx.json ? process.stderr : undefined),
    revealLast: REVEAL_LAST,
    revealNoneAtOrBelow: REVEAL_NONE_AT_OR_BELOW,
  });
}

function describeShare(share: KeyShare, keyNames: Map<string, string>): string {
  // A realm's listing says when the service refused an active share's key;
  // `boxel keys swap` replaces it as it does a suspended share's.
  let state =
    share.state !== 'active'
      ? `${FG_RED}suspended${RESET} (${share.suspensionReason})`
      : share.keyRefused
        ? `${FG_YELLOW}active, key refused by the service${RESET}`
        : `${FG_GREEN}active${RESET}`;
  let key =
    share.keyId === undefined
      ? ''
      : share.keyId === null
        ? ', no key'
        : `, key ${keyNames.get(share.keyId) ?? share.keyId}`;
  return `${share.label} in ${share.realm}: ${state}${key}`;
}

function printKey(key: UserKeyMetadata): void {
  console.log(`${key.name}`);
  console.log(`  id: ${key.id}`);
  console.log(`  kind: ${key.kind}`);
  console.log(`  state: ${key.state}`);
  console.log(`  updated: ${key.updatedAt}`);
  if (key.anonymous !== undefined) {
    console.log(`  people who aren't signed in: ${anonymousUseOf(key)}`);
  }
  let { client, connection } = key.oauth ?? {};
  if (client) {
    console.log(`  client id: ${client.clientId}`);
    console.log(`  grant: ${client.grantType}`);
    if (client.authorizeURL) {
      console.log(`  authorization URL: ${client.authorizeURL}`);
    }
    console.log(`  token URL: ${client.tokenURL}`);
    console.log(`  scopes: ${client.scopes || 'none'}`);
    if (client.apiHosts.length > 0) {
      console.log(`  API hosts: ${client.apiHosts.join(', ')}`);
    }
    console.log(`  client state: ${client.state}`);
  }
  if (connection) {
    console.log(
      `  signs in through: ${connection.client.label ?? 'a client that is gone'} (${connection.client.kind})`,
    );
    console.log(`  scopes: ${connection.scopes || 'none'}`);
    console.log(`  connection: ${connection.status}`);
  }
  if (key.serviceAccount) {
    let { email, subject, scopes } = key.serviceAccount;
    console.log(`  service account: ${email}`);
    console.log(`  acts as: ${subject ?? 'the service account itself'}`);
    console.log(`  scopes: ${scopes.join(' ')}`);
  }
  if (key.grants) {
    if (key.grants.length === 0) {
      console.log('  grants: none');
    } else {
      console.log('  grants:');
      for (let grant of key.grants) {
        console.log(
          `    ${grant.destination}: ${grant.state}, approved ${grant.approvedAt} in the ${grant.approvedVia === 'cli' ? 'CLI' : 'secure window'}`,
        );
      }
    }
  }
}

export async function keysList(
  options: { json?: boolean } & KeysCommandDeps = {},
): Promise<UserKeyMetadata[]> {
  let ctx = context(options.json, options);
  let keys = await listUserKeys(ctx.realmServerUrl, await ordinaryToken(ctx));
  emit(ctx, keys, () => {
    if (keys.length === 0) {
      console.log(
        `You have no keys. ${DIM}Add one with \`boxel keys add <name>\`.${RESET}`,
      );
    }
    for (let key of keys) {
      console.log(
        `${key.name}  ${DIM}${key.state}, updated ${key.updatedAt}${RESET}`,
      );
    }
  });
  return keys;
}

export async function keysShow(
  name: string,
  options: { json?: boolean } & KeysCommandDeps = {},
): Promise<{ key: UserKeyMetadata; shares: KeyShare[] }> {
  let ctx = context(options.json, options);
  let token = await ordinaryToken(ctx);
  let key = await findUserKey(ctx.realmServerUrl, token, name);
  let shares = await listOwnShares(ctx.realmServerUrl, token, {
    keyId: key.id,
  });
  let shown = { key, shares };
  emit(ctx, shown, () => {
    printKey(key);
    if (shares.length === 0) {
      console.log('  shares: none');
    } else {
      console.log('  shares:');
      for (let share of shares) {
        console.log(
          `    ${describeShare(share, new Map([[key.id, key.name]]))}`,
        );
      }
    }
  });
  return shown;
}

// The kinds of key `add` takes. A `google-service-account` key is a Google
// service account's JSON key file, read with --key-file or --stdin, with the
// scopes its tokens ask for (--scope) and optionally the user to act as
// (--subject). An `oauth-client` key is an app registered with a vendor: its
// value is the client secret, entered as any secret, and its settings are
// options (--client-id, --authorize-url, --token-url, --scopes, ...). An
// OAuth connection is never added: `connect` makes one by signing in.
export const KEY_KINDS = [
  'static',
  'google-service-account',
  'oauth-client',
] as const;

export interface ServiceAccountOptions {
  kind?: string;
  // `false` is `replace --no-subject`: act as the service account itself.
  subject?: string | false;
  scope?: string[];
}

export interface OAuthClientOptions {
  clientId?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  grantType?: string;
  tokenAuth?: string;
  apiHost?: string[];
}

const OAUTH_CLIENT_OPTIONS = {
  clientId: '--client-id',
  authorizeUrl: '--authorize-url',
  tokenUrl: '--token-url',
  scopes: '--scopes',
  grantType: '--grant-type',
  tokenAuth: '--token-auth',
  apiHost: '--api-host',
} as const;

// Refuses a `--kind` that `add` doesn't take, before anything that would make
// the person wait.
function checkAddKind(kind: string): void {
  if (!(KEY_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--kind is one of: ${KEY_KINDS.join(', ')}`);
  }
}

// Refuses options that don't fit the key's kind. A service account's key file
// is JSON, so it is read from a file or stdin, never typed at the masked
// prompt, and it needs scopes: given with --scope, or for a replace, the ones
// the key has. A replace of a key whose details the server doesn't report has
// nothing to keep, so it needs the subject chosen too (--subject or
// --no-subject). Any other kind, an OAuth app's included, takes neither
// --subject nor --scope, and what its replacement may be is the realm
// server's to say.
function checkKindOptions(
  kind: string,
  options: ServiceAccountOptions & KeyValueSource,
  replacing?: { current: ServiceAccountDetails | undefined },
): void {
  let current = replacing?.current;
  if (kind === 'google-service-account') {
    if (!options.keyFile && !options.stdin) {
      throw new Error(
        "A Google service account's JSON key file is read with --key-file or --stdin",
      );
    }
    if (!options.scope?.length && !current?.scopes.length) {
      throw new Error(
        'A Google service account needs at least one --scope, such as https://www.googleapis.com/auth/spreadsheets',
      );
    }
    if (replacing && !current && options.subject === undefined) {
      throw new Error(
        "This key's details aren't known: give --subject <email>, or --no-subject to act as the service account itself",
      );
    }
  } else if (options.subject !== undefined || options.scope !== undefined) {
    throw new Error(
      '--subject and --scope are only for a google-service-account key',
    );
  }
}

// Refuses an OAuth client that lacks what every client needs, before
// anything that would make the person wait, and OAuth options on any other
// kind. The realm server checks the settings themselves.
function checkOAuthClientOptions(
  kind: string,
  options: OAuthClientOptions,
): void {
  let given = (
    Object.keys(OAUTH_CLIENT_OPTIONS) as (keyof OAuthClientOptions)[]
  ).filter((name) => options[name] !== undefined);
  if (kind !== 'oauth-client') {
    if (given.length > 0) {
      throw new Error(
        `${given.map((name) => OAUTH_CLIENT_OPTIONS[name]).join(', ')} ${given.length === 1 ? 'is' : 'are'} only for an oauth-client key`,
      );
    }
    return;
  }
  if (!options.clientId) {
    throw new Error('An OAuth client needs its --client-id');
  }
  if (!options.tokenUrl) {
    throw new Error('An OAuth client needs its --token-url');
  }
  let grantType = options.grantType ?? 'authorization_code';
  if (
    grantType !== 'authorization_code' &&
    grantType !== 'client_credentials'
  ) {
    throw new Error('--grant-type is authorization_code or client_credentials');
  }
  if (grantType === 'authorization_code' && !options.authorizeUrl) {
    throw new Error(
      'An OAuth client people sign in through needs its --authorize-url',
    );
  }
  if (grantType === 'client_credentials' && options.authorizeUrl) {
    throw new Error('A client_credentials client has no --authorize-url');
  }
  if (
    options.tokenAuth !== undefined &&
    options.tokenAuth !== 'client_secret_post' &&
    options.tokenAuth !== 'client_secret_basic'
  ) {
    throw new Error(
      '--token-auth is client_secret_post or client_secret_basic',
    );
  }
}

// An OAuth client's settings as the realm server takes them. Scopes may be
// given as several arguments or as one space-separated one.
function oauthClientSettings(
  kind: string,
  options: OAuthClientOptions,
): { oauth?: OAuthClientSettings } {
  if (kind !== 'oauth-client') {
    return {};
  }
  let scopes = (options.scopes ?? []).join(' ').trim();
  return {
    oauth: {
      clientId: options.clientId!,
      tokenUrl: options.tokenUrl!,
      ...(options.authorizeUrl ? { authorizeUrl: options.authorizeUrl } : {}),
      ...(options.grantType
        ? { grantType: options.grantType as OAuthClientSettings['grantType'] }
        : {}),
      ...(scopes ? { scopes } : {}),
      ...(options.tokenAuth
        ? { tokenAuth: options.tokenAuth as OAuthClientSettings['tokenAuth'] }
        : {}),
      ...(options.apiHost?.length ? { apiHosts: options.apiHost } : {}),
    },
  };
}

// Whether a value is a Google service account's JSON key file, which is only
// ever added as a google-service-account key: sent as it is, it would hand
// the private key to the API.
function isServiceAccountKeyFile(value: string): boolean {
  if (!value.trimStart().startsWith('{')) {
    return false;
  }
  try {
    return JSON.parse(value)?.type === 'service_account';
  } catch {
    return false;
  }
}

function checkNotAKeyFile(kind: string, value: string): void {
  if (kind !== 'google-service-account' && isServiceAccountKeyFile(value)) {
    throw new Error(
      "This is a Google service account's JSON key file. Add it with --kind google-service-account and the --scope its tokens may use",
    );
  }
}

// A service account's subject and scopes as entered. For a replace, `current`
// is what the key has now, and whatever isn't given is kept: its scopes
// without --scope, and the user it acts as without --subject or --no-subject.
function serviceAccountAttributes(
  kind: string,
  options: ServiceAccountOptions,
  current?: ServiceAccountDetails,
): { subject?: string; scopes?: string[] } {
  if (kind !== 'google-service-account') {
    return {};
  }
  let subject =
    options.subject === false
      ? undefined
      : (options.subject ?? current?.subject ?? undefined);
  return {
    ...(subject ? { subject } : {}),
    scopes: options.scope?.length ? options.scope : (current?.scopes ?? []),
  };
}

// The key's current scopes and subject, if a replace with this key file may
// keep them. Domain-wide delegation and the scopes it allows are granted per
// service account, so a key file for another service account keeps neither:
// its replace needs --scope and --subject or --no-subject, like a key whose
// details aren't known. Checked before a ticket is minted.
function keepableDetails(
  keyFile: string,
  options: ServiceAccountOptions,
  current: ServiceAccountDetails | undefined,
): ServiceAccountDetails | undefined {
  if (!current) {
    return undefined;
  }
  let email = keyFileEmail(keyFile);
  if (email === current.email) {
    return current;
  }
  if (!options.scope?.length || options.subject === undefined) {
    throw new Error(
      `This key file is for ${email ?? 'another service account'}, not ${current.email}. ` +
        'Delegation and scopes are granted per service account, so give --scope, and --subject <email> or --no-subject',
    );
  }
  return undefined;
}

function keyFileEmail(keyFile: string): string | undefined {
  try {
    let email = JSON.parse(keyFile)?.client_email;
    return typeof email === 'string' ? email : undefined;
  } catch {
    return undefined;
  }
}

// What a service account's replace kept of the key as it was, to say so.
function keptByReplace(
  options: ServiceAccountOptions,
  current: ServiceAccountDetails | undefined,
): string[] {
  if (!current) {
    return [];
  }
  let kept: string[] = [];
  if (!options.scope?.length) {
    kept.push(`Kept its scopes: ${current.scopes.join(' ')}`);
  }
  if (options.subject === undefined) {
    kept.push(
      current.subject
        ? `Kept acting as ${current.subject} (--no-subject acts as the service account itself)`
        : 'Kept acting as the service account itself (--subject acts as a user)',
    );
  }
  return kept;
}

export async function keysAdd(
  name: string,
  options: {
    json?: boolean;
    anonymous?: boolean;
    anonymousCap?: string;
    anonymousMonthlyCap?: string;
  } & KeyValueSource &
    ServiceAccountOptions &
    OAuthClientOptions &
    KeysCommandDeps = {},
): Promise<UserKeyMetadata> {
  let ctx = context(options.json, options);
  let kind = options.kind ?? 'static';
  // A new key has no cap to remove, so these take numbers only.
  let anonymousDailyCap =
    anonymousCapOption(options.anonymous, options.anonymousCap) ?? undefined;
  let anonymousMonthlyCap =
    anonymousCapOption(options.anonymous, options.anonymousMonthlyCap, {
      flag: '--anonymous-monthly-cap',
    }) ?? undefined;
  if (options.anonymous && kind === 'oauth-client') {
    throw new Error(
      "--anonymous isn't taken when adding an OAuth client: a sign-in app's people each connect their own account, so it never serves people who aren't signed in. For one that gets its own tokens (client_credentials), allow it after adding: `boxel keys anonymous <name> on`",
    );
  }
  checkAddKind(kind);
  checkKindOptions(kind, options);
  checkOAuthClientOptions(kind, options);
  checkKeyValueSource(options, ctx.deps.input ?? process.stdin);
  let token = await secureToken(ctx);
  let value = await readValue(ctx, options);
  checkNotAKeyFile(kind, value);
  let key = await addUserKey(ctx.realmServerUrl, token, {
    name,
    ...(options.kind ? { kind } : {}),
    value,
    ...serviceAccountAttributes(kind, options),
    ...oauthClientSettings(kind, options),
    ...(options.anonymous ? { anonymous: true } : {}),
    ...(anonymousDailyCap !== undefined ? { anonymousDailyCap } : {}),
    ...(anonymousMonthlyCap !== undefined ? { anonymousMonthlyCap } : {}),
  });
  emit(ctx, key, () => {
    if (kind === 'oauth-client' && options.grantType !== 'client_credentials') {
      console.log(`${FG_GREEN}Added the OAuth client ${key.name}.${RESET}`);
      console.log(
        `${DIM}Connect your account through it with \`boxel keys connect <name> --client ${key.name}\`, or share it into a realm for the people there to connect through.${RESET}`,
      );
      return;
    }
    console.log(`${FG_GREEN}Added the key ${key.name}.${RESET}`);
    console.log(
      `${DIM}It can't be sent anywhere until you approve an operation that uses it.${RESET}`,
    );
  });
  return key;
}

// A key is replaced with a value of its own kind: a service account with a
// new key file, keeping its scopes and the user it acts as unless new ones
// are given.
export async function keysReplace(
  name: string,
  options: { json?: boolean } & KeyValueSource &
    Omit<ServiceAccountOptions, 'kind'> &
    KeysCommandDeps = {},
): Promise<UserKeyMetadata> {
  let ctx = context(options.json, options);
  checkKeyValueSource(options, ctx.deps.input ?? process.stdin);
  let token = await secureToken(ctx);
  let {
    id,
    kind,
    serviceAccount: current,
  } = await findUserKey(ctx.realmServerUrl, token, name);
  checkKindOptions(kind, options, { current });
  let value = await readValue(ctx, options);
  checkNotAKeyFile(kind, value);
  let keep =
    kind === 'google-service-account'
      ? keepableDetails(value, options, current)
      : undefined;
  let key = await replaceUserKey(ctx.realmServerUrl, token, {
    keyId: id,
    value,
    ...serviceAccountAttributes(kind, options, keep),
  });
  emit(ctx, key, () => {
    console.log(`${FG_GREEN}Replaced the value of ${key.name}.${RESET}`);
  });
  if (kind === 'google-service-account') {
    for (let line of keptByReplace(options, keep)) {
      say(ctx, line);
    }
  }
  return key;
}

export async function confirm(
  ctx: Context,
  question: string,
): Promise<boolean> {
  if (ctx.deps.confirmFn) {
    return await ctx.deps.confirmFn(question);
  }
  let answer = await prompt(question);
  return /^y(es)?$/i.test(answer);
}

export async function keysDelete(
  name: string,
  options: { json?: boolean; yes?: boolean } & KeysCommandDeps = {},
): Promise<{ deleted: UserKeyMetadata; suspended: KeyShare[] }> {
  let ctx = context(options.json, options);
  // Checked before signing in, so a missing --yes never costs a browser trip.
  if (
    !options.yes &&
    (ctx.json || !(ctx.deps.confirmFn || process.stdin.isTTY))
  ) {
    throw new Error(
      'Pass --yes to delete a key without a terminal to confirm in',
    );
  }
  let token = await secureToken(ctx);
  let key = await findUserKey(ctx.realmServerUrl, token, name);
  let shares = (
    await listOwnShares(ctx.realmServerUrl, token, { keyId: key.id })
  ).filter((share) => share.state === 'active');
  if (!options.yes) {
    if (shares.length > 0) {
      console.log(`Deleting ${name} suspends these shares:`);
      for (let share of shares) {
        console.log(`  ${share.label} in ${share.realm}`);
      }
    } else {
      console.log(`${name} is in no share.`);
    }
    if (!(await confirm(ctx, `Delete ${name}? [y/N] `))) {
      throw new Error('Not deleted');
    }
  }
  await deleteUserKey(ctx.realmServerUrl, token, { keyId: key.id });
  let result = { deleted: key, suspended: shares };
  emit(ctx, result, () => {
    console.log(
      `${FG_GREEN}Deleted the key ${name}.${RESET}` +
        (shares.length > 0
          ? ` ${shares.length} share${shares.length === 1 ? '' : 's'} suspended.`
          : ''),
    );
  });
  return result;
}

// Sharing makes no choice about people who aren't signed in: that is the
// key's own setting (`keys add --anonymous`, `keys anonymous`). The command
// asks the realm first, as the secure window's share page does. Where the
// realm's policy lets such people make calls that send a shared key, sharing
// there means they will use the key: it warns so, and a key that doesn't
// allow them isn't shared there until its owner allows it for the key.
export async function keysShare(
  name: string,
  options: { realm: string; as?: string; json?: boolean } & KeysCommandDeps,
): Promise<KeyShare> {
  let ctx = context(options.json, options);
  let token = await secureToken(ctx);
  let key = await findUserKey(ctx.realmServerUrl, token, name);
  let opens = await warnWhereVisitorsWillUse(ctx, token, {
    realm: options.realm,
    key,
    name,
    doing: 'sharing',
  });
  let share = await shareUserKey(ctx.realmServerUrl, token, {
    keyId: key.id,
    realm: options.realm,
    label: options.as ?? name,
  });
  emit(ctx, share, () => {
    console.log(
      `${FG_GREEN}Shared ${name} into ${share.realm} as ${share.label}.${RESET}`,
    );
    if (opens) {
      console.log(`People who aren't signed in will use it there.`);
    }
  });
  return share;
}

// Whether a key can serve people who aren't signed in at all: a sign-in app
// or a connection is each person's own sign-in, so it never does.
function servesVisitors(key: UserKeyMetadata): boolean {
  if (key.kind === 'oauth-connection') {
    return false;
  }
  return (
    key.kind !== 'oauth-client' ||
    key.oauth?.client?.grantType === 'client_credentials'
  );
}

// Sharing or swapping a key into a realm whose policy lets people who aren't
// signed in make calls that send a shared key means they will use it, as the
// secure window's share and swap pages say. This asks the realm, refuses a
// key that doesn't allow anonymous use there (as the realm server does), and
// warns before going on. Answers whether the realm opens such calls.
async function warnWhereVisitorsWillUse(
  ctx: Context,
  token: string,
  {
    realm: given,
    key,
    name,
    doing,
  }: {
    realm: string;
    key: UserKeyMetadata;
    name: string;
    doing: 'sharing' | 'swapping';
  },
): Promise<boolean> {
  if (!servesVisitors(key)) {
    return false;
  }
  let realm = canonicalRealmUrl(given);
  let opens = await realmOpensToAnonymous(ctx.realmServerUrl, token, realm);
  if (!opens) {
    return false;
  }
  if (!key.anonymous) {
    throw new Error(
      `${realm} lets people who aren't signed in make calls that send a shared key, so ${doing} ${name} there means they will use it, and ${name} doesn't allow them. To put it there, allow it for the key first: \`boxel keys anonymous ${name} on\` (with an optional --cap <calls> a day and --monthly-cap <calls> a month)`,
    );
  }
  console.error(
    `${FG_YELLOW}Warning: ${doing} ${name} into ${realm} means people who aren't signed in will use it. The realm's policy lets anyone on the internet who opens its cards make calls that send a shared key, and read the responses. Their calls count against your quota and/or are billed to your account with the service${anonymousCapsClause(key)}.${RESET}`,
  );
  return true;
}

// An anonymous cap (`--anonymous-cap`, `--anonymous-monthly-cap`, or `--cap`
// and `--monthly-cap` with `on`), given only with `--anonymous` (or `on`): a
// whole number of calls, from 1. With `on`, `none` removes that cap (null)
// and keeps anonymous use on.
function anonymousCapOption(
  anonymous: boolean | undefined,
  cap: string | undefined,
  {
    flag = '--anonymous-cap',
    with: withFlag = '--anonymous',
    removable = false,
  } = {},
): number | null | undefined {
  if (cap === undefined) {
    return undefined;
  }
  if (!anonymous) {
    throw new Error(`${flag} is given with ${withFlag}`);
  }
  if (removable && cap.trim().toLowerCase() === 'none') {
    return null;
  }
  let calls = Number(cap);
  if (!/^\d+$/.test(cap.trim()) || calls < 1 || calls > 2_147_483_647) {
    throw new Error(
      `${flag} is a whole number of calls, from 1 to 2147483647${removable ? ', or none' : ''}`,
    );
  }
  return calls;
}

// How a key's setting for people who aren't signed in reads.
function anonymousUseOf(key: UserKeyMetadata): string {
  return key.anonymous
    ? `allowed${anonymousCapsClause(key)}, wherever a realm's policy lets them make the call`
    : 'not allowed';
}

// Whether people who aren't signed in may use one of the user's keys: its
// owner's setting for the key itself, which every realm it is shared into
// follows where that realm's policy lets them make the call. `off` clears
// both caps; `on` keeps a cap it doesn't name, and removes one named `none`.
export async function keysAnonymous(
  name: string,
  setting: string,
  options: {
    cap?: string;
    monthlyCap?: string;
    json?: boolean;
  } & KeysCommandDeps = {},
): Promise<UserKeyMetadata> {
  if (setting !== 'on' && setting !== 'off') {
    throw new Error('say on or off');
  }
  let anonymous = setting === 'on';
  let anonymousDailyCap = anonymousCapOption(anonymous, options.cap, {
    flag: '--cap',
    with: 'on',
    removable: true,
  });
  let anonymousMonthlyCap = anonymousCapOption(anonymous, options.monthlyCap, {
    flag: '--monthly-cap',
    with: 'on',
    removable: true,
  });
  let ctx = context(options.json, options);
  let token = await secureToken(ctx);
  let key = await findUserKey(ctx.realmServerUrl, token, name);
  let updated = await setUserKeyAnonymousUse(ctx.realmServerUrl, token, {
    keyId: key.id,
    anonymous,
    ...(anonymousDailyCap !== undefined ? { anonymousDailyCap } : {}),
    ...(anonymousMonthlyCap !== undefined ? { anonymousMonthlyCap } : {}),
  });
  emit(ctx, updated, () => {
    console.log(
      `${FG_GREEN}People who aren't signed in: ${anonymousUseOf(updated)} for ${name}.${RESET}`,
    );
  });
  return updated;
}

export async function keysUnshare(
  label: string,
  options: { realm: string; json?: boolean } & KeysCommandDeps,
): Promise<KeyShare> {
  let ctx = context(options.json, options);
  let share = await unshareUserKey(
    ctx.realmServerUrl,
    await ordinaryToken(ctx),
    {
      realm: options.realm,
      label,
    },
  );
  emit(ctx, share, () => {
    console.log(
      `${FG_GREEN}Took ${share.label} out of ${share.realm}.${RESET}`,
    );
  });
  return share;
}

// A swap moves every operation approved for the share to the new key, which
// grants the key each destination they send to. A swap whose key already has
// a grant covering each of them is made here; one that grants it a new
// destination is confirmed in the secure window's swap page, as an approval
// that does is (see `approve.ts`).
export async function keysSwap(
  label: string,
  options: {
    realm: string;
    key: string;
    timeout?: string;
    json?: boolean;
  } & KeysCommandDeps,
): Promise<KeyShare> {
  let ctx = context(options.json, options);
  let token = await secureToken(ctx);
  let key = await findUserKey(ctx.realmServerUrl, token, options.key);
  await warnWhereVisitorsWillUse(ctx, token, {
    realm: options.realm,
    key,
    name: options.key,
    doing: 'swapping',
  });
  let listed = (
    await listRealmShares(ctx.realmServerUrl, token, options.realm)
  ).find((s) => s.label === label);
  // Every grant counts, a rejected one too: the realm server reuses a grant
  // that covers the destination whatever its state, as an approval does.
  let grants = key.grants ?? [];
  let uncovered = [
    ...new Set(
      (listed?.operations ?? [])
        .map((o) => o.destination)
        .filter(
          (d): d is string =>
            d !== undefined &&
            !grants.some((g) => destinationCovers(g.destination, d)),
        ),
    ),
  ];
  let share: KeyShare;
  // A share that stopped working, suspended or holding a key the service
  // refused, takes the key through the window when the key has no grant for
  // where the share's operations send.
  let replaceable =
    listed !== undefined &&
    (listed.state === 'suspended' || listed.keyRefused === true);
  if (listed && replaceable && uncovered.length > 0) {
    let hosts = uncovered.map((d) => new URL(d).host).join(', ');
    say(
      ctx,
      `${label} is approved for requests to ${hosts}, which ${key.name} has no grant for.`,
    );
    let outcome = await finishInSecureWindow(ctx, {
      page: 'swap-key',
      fragment: { realm: listed.realm, share: listed.id, key: key.id },
      what: `sending ${key.name} to ${hosts}`,
      timeoutMs: windowTimeout(options.timeout),
    });
    let after = (
      await listRealmShares(ctx.realmServerUrl, token, options.realm)
    ).find((s) => s.id === listed.id);
    if (!after || after.state !== 'active' || after.keyId !== key.id) {
      throw new Error(
        outcome === 'cancelled'
          ? `Not swapped: the secure window was closed without putting ${key.name} into ${label}`
          : `The secure window closed without putting ${key.name} into ${label}`,
      );
    }
    share = after;
  } else {
    share = await swapKeyIntoShare(ctx.realmServerUrl, token, {
      realm: options.realm,
      label,
      keyId: key.id,
    });
  }
  emit(ctx, share, () => {
    console.log(
      `${FG_GREEN}${share.label} in ${share.realm} now holds ${key.name}.${RESET}`,
    );
  });
  return share;
}

export async function keysShares(
  options: { realm: string; json?: boolean } & KeysCommandDeps,
): Promise<KeyShare[]> {
  let ctx = context(options.json, options);
  let token = await ordinaryToken(ctx);
  let shares = await listRealmShares(ctx.realmServerUrl, token, options.realm);
  // The server names the key only in the user's own shares, by id.
  let keyNames = new Map<string, string>();
  if (!ctx.json && shares.some((share) => share.keyId)) {
    for (let key of await listUserKeys(ctx.realmServerUrl, token)) {
      keyNames.set(key.id, key.name);
    }
  }
  emit(ctx, shares, () => {
    if (shares.length === 0) {
      console.log(`${canonicalRealmUrl(options.realm)} has no shares.`);
    }
    for (let share of shares) {
      let owner =
        share.owner === null
          ? 'a former member of the realm'
          : share.owner === ctx.matrixUserId
            ? 'you'
            : share.owner;
      console.log(`${describeShare(share, keyNames)}, owner ${owner}`);
    }
  });
  return shares;
}

export interface LimitsOptions {
  realm?: string;
  // `<burst>/<refill per minute>`; either side may be `default`.
  rate?: string;
  daily?: string;
  monthly?: string;
  json?: boolean;
}

// A limit as typed: a number, or `default` for the platform's default. The
// realm server says which numbers a limit takes.
function limitValue(option: string, value: string): number | null {
  if (value.trim().toLowerCase() === 'default') {
    return null;
  }
  let number = Number(value);
  if (value.trim() === '' || !Number.isFinite(number)) {
    throw new Error(`${option} is a number, or default`);
  }
  return number;
}

function limitChanges(options: LimitsOptions): KeyLimitChanges {
  let changes: KeyLimitChanges = {};
  if (options.rate !== undefined) {
    // A bare `default` puts both halves back, as `--daily default` does its one.
    let parts =
      options.rate.trim().toLowerCase() === 'default'
        ? ['default', 'default']
        : options.rate.split('/');
    if (parts.length !== 2) {
      throw new Error(
        '--rate is <burst>/<refill per minute>, such as 25/15; either may be default, or default for both',
      );
    }
    changes.rateBurst = limitValue('--rate burst', parts[0]!);
    changes.rateRefillPerMinute = limitValue('--rate refill', parts[1]!);
  }
  if (options.daily !== undefined) {
    changes.dailyBudget = limitValue('--daily', options.daily);
  }
  if (options.monthly !== undefined) {
    changes.monthlyBudget = limitValue('--monthly', options.monthly);
  }
  return changes;
}

// Each limit in force, one line each, marked where it is the platform's
// default rather than one its owner set. The rate's two halves are marked
// apart, since either may be set without the other.
export function limitLines(what: string, limits: KeyLimits): string[] {
  let mark = (name: KeyLimitName) =>
    limits.set?.[name] === null ? ' (default)' : '';
  let monthlyDefault =
    limits.set?.monthlyBudget === null
      ? ` (default: ${limits.defaults?.monthlyBudgetDays ?? 30} × the daily budget)`
      : '';
  return [
    `Limits on ${what}:`,
    `  rate: ${limits.rateBurst} calls at once per caller${mark('rateBurst')}, refilled at ${limits.rateRefillPerMinute} a minute${mark('rateRefillPerMinute')}`,
    `  daily budget: ${limits.dailyBudget} calls${mark('dailyBudget')}`,
    `  monthly budget: ${limits.monthlyBudget} calls${monthlyDefault}`,
  ];
}

function printLimits(what: string, limits: KeyLimits): void {
  for (let line of limitLines(what, limits)) {
    console.log(line);
  }
}

// A share named by its label with `--realm`, or else one of the user's own
// keys by name.
async function limitedTarget(
  ctx: Context,
  token: string,
  name: string,
  realm: string | undefined,
): Promise<{
  what: string;
  target: { shareId: string } | { keyId: string };
  limits: KeyLimits | undefined;
}> {
  if (realm) {
    let share = await findShare(ctx.realmServerUrl, token, {
      realm,
      label: name,
    });
    return {
      what: `${share.label} in ${share.realm}`,
      target: { shareId: share.id },
      limits: share.limits,
    };
  }
  let key = await findUserKey(ctx.realmServerUrl, token, name);
  return { what: key.name, target: { keyId: key.id }, limits: key.limits };
}

// Shows or sets the limits on how much of a key interactive calls may spend:
// on a personal key, or with `--realm` on a share of one in that realm. Only
// the key's owner sets them, with a session signed in on the secure origin;
// a realm's other direct writers can read a share's but are refused changing
// them, by the realm server. Without a change, prints the limits in force.
export async function keysLimits(
  name: string,
  options: LimitsOptions & KeysCommandDeps,
): Promise<KeyLimits> {
  let ctx = context(options.json, options);
  let changes = limitChanges(options);
  let changing = Object.keys(changes).length > 0;
  let token = changing ? await secureToken(ctx) : await ordinaryToken(ctx);
  let {
    what,
    target,
    limits: current,
  } = await limitedTarget(ctx, token, name, options.realm);
  let limits = changing
    ? await setKeyLimits(ctx.realmServerUrl, token, target, changes)
    : current;
  if (!limits) {
    throw new Error(`The realm server didn't list the limits on ${what}`);
  }
  emit(ctx, limits, () => {
    if (changing) {
      console.log(`${FG_GREEN}Set the limits on ${what}.${RESET}`);
    }
    printLimits(what, limits);
  });
  return limits;
}

// The realm server names a caller only to someone who may see them in the
// realm: one the reader can't see comes `withheld`, without a name, and a
// call with no session comes without a name too.
function callerName(
  ctx: Context,
  { caller, withheld }: { caller: string | null; withheld?: boolean },
): string {
  if (withheld) {
    return "someone you can't see in the realm";
  }
  return caller === null
    ? 'anonymous'
    : caller === ctx.matrixUserId
      ? 'you'
      : caller;
}

function printBudget(label: string, use: KeyUsage['budgets']['day']): void {
  console.log(
    `  ${label}: ${use.used} of ${use.budget} calls ${DIM}(resets ${use.resetsAt})${RESET}`,
  );
}

function printUsage(ctx: Context, what: string, usage: KeyUsage): void {
  console.log(`Usage of ${what}:`);
  printBudget('today', usage.budgets.day);
  printBudget('this month', usage.budgets.month);
  console.log(`  calls since ${usage.since}: ${usage.calls}`);
  if (usage.lastUse) {
    let { at, operation, outcome } = usage.lastUse;
    console.log(
      `  last use: ${at}, ${operation} by ${callerName(ctx, usage.lastUse)} (${outcome})`,
    );
  } else {
    console.log('  last use: never');
  }
  if (usage.topCallers.length > 0) {
    console.log('  top callers:');
    for (let entry of usage.topCallers) {
      console.log(`    ${callerName(ctx, entry)}: ${entry.calls}`);
    }
  }
  if (usage.refusals.length > 0) {
    console.log('  refusals:');
    for (let { code, count } of usage.refusals) {
      console.log(`    ${code}: ${count}`);
    }
  }
  if (usage.vendorOutcomes.length > 0) {
    console.log('  vendor answers:');
    for (let { status, count, outcome } of usage.vendorOutcomes) {
      console.log(`    ${status}${outcome ? ` (${outcome})` : ''}: ${count}`);
    }
  }
  if (usage.grants.length > 0) {
    console.log('  grants:');
    for (let grant of usage.grants) {
      let state =
        grant.state === 'rejected'
          ? `${FG_RED}rejected${RESET}${grant.rejectedAt ? ` ${grant.rejectedAt}` : ''}`
          : grant.state;
      console.log(`    ${grant.destination}: ${state}`);
    }
  }
  printLimits(what, usage.limits);
}

// What a share or a personal key has served: its budgets' use this UTC day
// and month, its last use, top callers, refusals by reason, the vendor's
// answers and its grants. A personal key's usage is for its owner; a share's,
// named by its label with `--realm`, for the realm's direct writers. Reading
// needs no secure session.
export async function keysUsage(
  name: string,
  options: { realm?: string; json?: boolean } & KeysCommandDeps,
): Promise<KeyUsage> {
  let ctx = context(options.json, options);
  let token = await ordinaryToken(ctx);
  let { what, target } = await limitedTarget(ctx, token, name, options.realm);
  let usage = await getKeyUsage(ctx.realmServerUrl, token, target);
  emit(ctx, usage, () => printUsage(ctx, what, usage));
  return usage;
}

// How `connect --client` names a client: `platform:<name>` for one of
// Boxel's own, a share's label for one shared into the realm given with
// `--realm`, and otherwise the name of one of the user's own client keys.
function clientArgument(client: ConnectableClient): string {
  return client.kind === 'platform' ? `platform:${client.name}` : client.label;
}

export async function keysClients(
  options: { realm?: string; json?: boolean } & KeysCommandDeps = {},
): Promise<ConnectableClient[]> {
  let ctx = context(options.json, options);
  let clients = await listConnectableClients(
    ctx.realmServerUrl,
    await ordinaryToken(ctx),
    { realm: options.realm },
  );
  emit(ctx, clients, () => {
    if (clients.length === 0) {
      console.log(
        options.realm
          ? `There are no clients to connect through in ${canonicalRealmUrl(options.realm)}.`
          : 'There are no clients to connect through.',
      );
    }
    for (let client of clients) {
      let whose =
        client.kind === 'platform'
          ? `${client.label}, Boxel's own`
          : client.kind === 'share'
            ? `shared into ${canonicalRealmUrl(options.realm!)}`
            : 'yours';
      let scopes = client.scopes ? `, scopes ${client.scopes}` : '';
      console.log(
        `${clientArgument(client)}  ${DIM}${whose}, signs in at ${client.authorizeHost}${scopes}${RESET}`,
      );
    }
  });
  return clients;
}

// The client `--client` names, among those the user may connect through:
// `platform:<name>` for one of Boxel's own; otherwise a client shared into
// the `--realm` under that label, or, failing that, one of the user's own
// client keys of that name, which `clients --realm` lists too.
function findClient(
  clients: ConnectableClient[],
  argument: string,
  realm: string | undefined,
): ConnectableClient {
  let found: ConnectableClient | undefined;
  if (argument.startsWith('platform:')) {
    let name = argument.slice('platform:'.length);
    found = clients.find((c) => c.kind === 'platform' && c.name === name);
  } else {
    found =
      (realm
        ? clients.find((c) => c.kind === 'share' && c.label === argument)
        : undefined) ??
      clients.find((c) => c.kind === 'own' && c.label === argument);
  }
  if (!found) {
    throw new Error(
      realm
        ? `${canonicalRealmUrl(realm)} has no client shared as ${argument}, and you have no client of that name, to connect through. \`boxel keys clients --realm ${realm}\` lists them`
        : `You have no client named ${argument} to connect through. A client shared into a realm takes --realm; \`boxel keys clients\` lists them`,
    );
  }
  return found;
}

// How long a sign-in at a service lasts on the realm server.
const CONNECT_WINDOW_MS = 10 * 60 * 1000;

// Why a sign-in ended without a connection, as the realm server or the
// service names it, in the words `connect` says it.
const CONNECT_FAILURES: Record<string, string> = {
  expired:
    'The sign-in took too long, or was already used, so nothing was connected. Run it again to start a new one',
  denied:
    "The service didn't give Boxel access: the sign-in was cancelled there, or the service refused it. Nothing was connected",
  failed:
    "The service didn't complete the sign-in, so nothing was connected. Try again; if it keeps happening, the client's settings may need checking",
  'name-taken':
    'A key of that name was added while you were signing in, so nothing was connected. Connect again under another name',
};

// Signs in to a service through a client, in the browser, and keeps what the
// sign-in yields as the user's connection `name`. The CLI waits on a
// loopback port it names when it starts the sign-in. The service sends the
// browser back through the realm server's callback to the secure window's
// `connected` page, which hands the service's one-use code to that port once
// the user confirms; the CLI then finishes the sign-in with its own secure
// session, so the browser needs no Boxel session of its own. The code is
// useless without the PKCE verifier and client secret, which only the realm
// server holds, and no token the service issues reaches the CLI.
export async function keysConnect(
  name: string,
  options: {
    client: string;
    realm?: string;
    timeout?: string;
    json?: boolean;
  } & KeysCommandDeps,
): Promise<UserKeyMetadata> {
  let ctx = context(options.json, options);
  let timeoutSeconds =
    options.timeout === undefined ? undefined : Number(options.timeout);
  if (
    timeoutSeconds !== undefined &&
    !(Number.isFinite(timeoutSeconds) && timeoutSeconds >= 0)
  ) {
    throw new Error('--timeout is a number of seconds');
  }
  // Found with the ordinary session, so a client that isn't there never costs
  // a sign-in in the browser.
  let client = findClient(
    await listConnectableClients(ctx.realmServerUrl, await ordinaryToken(ctx), {
      realm: options.realm,
    }),
    options.client,
    options.realm,
  );
  let token = await secureToken(ctx);
  let listener = await startLoopbackCallback({
    timeoutMs: Math.min(
      CONNECT_WINDOW_MS,
      timeoutSeconds === undefined ? Infinity : timeoutSeconds * 1000,
    ),
  });
  let outcome: OAuthConnectOutcome;
  try {
    let started = await startOAuthConnect(ctx.realmServerUrl, token, {
      name,
      client: client.ref,
      cli: { port: listener.port, state: listener.state },
    });
    let open = ctx.deps.openBrowserFn ?? openBrowser;
    if (await open(started.authorizeUrl)) {
      say(ctx, `Opening your browser to sign in at ${client.authorizeHost}...`);
      say(ctx, `If it didn't open, visit:\n  ${started.authorizeUrl}`);
    } else {
      say(
        ctx,
        `Open this URL in your browser to sign in at ${client.authorizeHost}:\n  ${started.authorizeUrl}`,
      );
    }
    say(
      ctx,
      'Waiting for you to sign in, then to continue in the Boxel page the browser comes back to...',
    );
    let result;
    try {
      result = await listener.waitForResult();
    } catch (e) {
      if (e instanceof SsoTimeoutError) {
        throw new Error(
          "The sign-in wasn't finished in the browser in time, so nothing was connected. Run it again to start a new one",
        );
      }
      throw e;
    }
    if (result.kind !== 'oauth') {
      throw new Error('The browser returned a different kind of sign-in.');
    }
    outcome =
      'error' in result.outcome
        ? { error: result.outcome.error }
        : await completeOAuthConnect(ctx.realmServerUrl, token, result.outcome);
  } finally {
    listener.close();
  }
  if ('error' in outcome) {
    throw new Error(
      CONNECT_FAILURES[outcome.error] ?? CONNECT_FAILURES.failed!,
    );
  }
  let connectedId = outcome.connected;
  let key = (await listUserKeys(ctx.realmServerUrl, token)).find(
    (candidate) => candidate.id === connectedId,
  );
  if (!key) {
    throw new Error(
      `The connection was made, but ${name} isn't among your keys; \`boxel keys list\` shows what you have`,
    );
  }
  emit(ctx, key, () => {
    console.log(
      `${FG_GREEN}Connected ${key.name} through ${client.kind === 'platform' ? client.label : clientArgument(client)}.${RESET}`,
    );
    console.log(
      `${DIM}Nothing can use it until an operation is approved for it.${RESET}`,
    );
  });
  return key;
}

// Runs a command, printing a refusal with the server's status and reason.
// Under `--json` a refusal prints as `{ error: { status, reason, errors } }`
// on stdout, `errors` being the server's own, unchanged. A secure session the
// command signed in for an OAuth profile is ended when it finishes.
export async function runKeysCommand(
  json: boolean | undefined,
  fn: () => Promise<unknown> | unknown,
): Promise<void> {
  try {
    await fn();
  } catch (e: any) {
    process.exitCode = 1;
    if (json) {
      let error =
        e instanceof SecureSessionRequestError
          ? { status: e.status, reason: e.reason, errors: e.errors }
          : { reason: e?.message ?? String(e) };
      cliLog.output(JSON.stringify({ error }, null, 2));
      return;
    }
    let message =
      e instanceof SecureSessionRequestError
        ? `Refused (HTTP ${e.status}): ${e.reason || e.message}`
        : (e?.message ?? String(e));
    console.error(`${FG_RED}Error:${RESET} ${message}`);
  } finally {
    await endHeldSecureSessions();
  }
}
