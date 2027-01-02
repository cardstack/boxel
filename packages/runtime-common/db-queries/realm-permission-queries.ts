import type { DBAdapter } from '../db.ts';
import type { RealmAction } from '../index.ts';
import type { RealmPermissions } from '../index.ts';
import {
  asExpressions,
  dbAdapterQuerier,
  param,
  query,
  separatedByCommas,
  type Expression,
  type Querier,
  upsert,
} from '../expression.ts';
import { aiBotUsername, submissionBotUsername } from '../constants.ts';
import { getMatrixUsername, isMatrixUserId } from '../matrix-client.ts';
import { isUserOfMatrixServer } from '../matrix-server-name.ts';
import {
  accountCheck,
  effectiveRealmPermissions,
} from '../realm-permission-checker.ts';

async function insertPermission(
  q: Querier,
  realmURL: URL,
  username: string,
  permissions: {
    read?: boolean;
    write?: boolean;
    realmOwner?: boolean;
  },
) {
  let { read, write, realmOwner: realm_owner } = permissions;
  read = !!read;
  write = !!write;
  realm_owner = !!realm_owner;
  let { valueExpressions, nameExpressions } = asExpressions({
    realm_url: realmURL.href,
    username,
    read,
    write,
    realm_owner,
  });

  await q(
    upsert(
      'realm_user_permissions',
      'realm_user_permissions_pkey',
      nameExpressions,
      valueExpressions,
    ),
  );
  if (!write) {
    await removeCopyEditor(q, realmURL, username);
  }
}

// Takes `write` on a realm's published copies from a user who can no longer
// write the realm: `admitPublishedRealmEditor` gave it to them as one of the
// realm's administrators. The copy's first publisher, whose row is
// `realm-owner` too, stays its editor.
async function removeCopyEditor(q: Querier, realmURL: URL, username: string) {
  await q([
    'DELETE from realm_user_permissions WHERE username =',
    param(username),
    `AND write = true AND realm_owner = false
     AND realm_url IN (SELECT url FROM realm_registry WHERE kind = 'published' AND source_url =`,
    param(realmURL.href),
    ')',
  ]);
}

async function removePermissions(q: Querier, realmURL: URL, username: string) {
  await q([
    'DELETE from realm_user_permissions WHERE username =',
    param(username),
    'and realm_url =',
    param(realmURL.href),
  ]);
  await removeCopyEditor(q, realmURL, username);
}

export async function removeRealmPermissions(
  dbAdapter: DBAdapter,
  realmURL: URL,
  querier?: Querier,
) {
  let q = querier ?? dbAdapterQuerier(dbAdapter);
  await q([
    'DELETE from realm_user_permissions WHERE realm_url =',
    param(realmURL.href),
  ]);
}

// Prefixed onto the realm URL to form the key of the lock a change to the
// realm's permission rows holds, so the key cannot coincide with any other
// advisory lock taken on a realm.
const PERMISSIONS_LOCK_NAMESPACE = 'realm-permissions:';

// Runs `change` in one transaction holding a lock on the realm's permission
// rows, so every change that reads the rows and writes them through here runs
// one at a time per realm, across replicas: each reads the rows the previous
// one wrote. The lock is a transaction-scoped advisory lock rather than row
// locks, which would let a change that inserts a row run alongside one that
// reads the others. SQLite runs every transaction on its one connection, so
// there is nothing to lock there.
export async function withRealmPermissionsLock<T>(
  dbAdapter: DBAdapter,
  realmURL: URL,
  change: (q: Querier) => Promise<T>,
): Promise<T> {
  return await dbAdapter.withTransaction(async (q) => {
    if (dbAdapter.kind === 'pg') {
      await q([
        'SELECT pg_advisory_xact_lock(hashtextextended(',
        param(`${PERMISSIONS_LOCK_NAMESPACE}${realmURL.href}`),
        ', 0))',
      ] as Expression);
    }
    return await change(q);
  });
}

export async function insertPermissions(
  dbAdapter: DBAdapter,
  realmURL: URL,
  permissions: RealmPermissions,
  querier?: Querier,
) {
  let q = querier ?? dbAdapterQuerier(dbAdapter);
  let insertPromises = Object.entries(permissions).map(
    ([user, userPermissions]) => {
      if (userPermissions == null || userPermissions.length === 0) {
        return removePermissions(q, realmURL, user);
      }

      return insertPermission(q, realmURL, user, {
        read: userPermissions.includes('read'),
        write: userPermissions.includes('write'),
        realmOwner: userPermissions.includes('realm-owner'),
      });
    },
  );

  await Promise.all(insertPromises);
}

export async function permissionsExist(dbAdapter: DBAdapter, realmURL: URL) {
  return (
    await query(dbAdapter, [
      `SELECT EXISTS(SELECT 1 FROM realm_user_permissions WHERE realm_url =`,
      param(realmURL.href),
      `) as has_rows`,
    ])
  )[0].has_rows;
}

export async function fetchRealmPermissions(
  dbAdapter: DBAdapter,
  realmURL: URL,
  querier?: Querier,
): Promise<RealmPermissions> {
  let q = querier ?? dbAdapterQuerier(dbAdapter);
  let permissions = (await q([
    `SELECT username, read, write, realm_owner FROM realm_user_permissions WHERE realm_url =`,
    param(realmURL.href),
  ])) as {
    username: string;
    read: boolean;
    write: boolean;
    realm_owner: boolean;
  }[];

  return permissions.reduce(
    (permissionsAcc, { username, read, write, realm_owner }) => {
      let userPermissions: RealmPermissions['user'] = [];
      if (read) {
        userPermissions.push('read');
      }
      if (write) {
        userPermissions.push('write');
      }
      if (realm_owner) {
        userPermissions.push('realm-owner');
      }
      permissionsAcc[username as string] = userPermissions;
      return permissionsAcc;
    },
    {} as RealmPermissions,
  );
}

/**
 * One user's effective permissions in one realm — what `Realm#decide`
 * will compute for them, so this is the set to mint a session token from.
 *
 * Needs only the database and the paired homeserver's server name, so it
 * serves worker tasks, which run in a child process that holds no matrix
 * client. A `users` grant is resolved against the realm server's `users`
 * table (`accountCheck`), and only when the realm carries one and the user
 * is on the paired homeserver (ADR 004 §1.4).
 */
export async function fetchEffectiveRealmPermissions(
  dbAdapter: DBAdapter,
  realmURL: URL,
  username: string,
  matrixServerName: string,
): Promise<RealmAction[]> {
  let realmPermissions = await fetchRealmPermissions(dbAdapter, realmURL);
  return await effectiveRealmPermissions(
    realmPermissions,
    username,
    matrixServerName,
    accountCheck(dbAdapter, username),
  );
}

// The permission rows that grant to many accounts at once: `*` (everyone,
// Boxel account or not) and `users` (any user of the paired homeserver with a
// Boxel account).
const wildcardUsernames = new Set(['*', 'users']);

// Whether a permission row may be stored under `username`: `*`, `users`, or
// one user by their full Matrix id (ADR 006 §1.1). A row under any other
// name, such as a bare `mary` or an email address, names an account no one
// can sign in as, so it grants nothing.
export function isPermissionSubject(username: string): boolean {
  return wildcardUsernames.has(username) || isMatrixUserId(username);
}

// The platform's service accounts, by matrix localpart. `realm_server` is the
// account a deployed realm server signs in as.
const botLocalparts = new Set([
  aiBotUsername,
  submissionBotUsername,
  'realm_server',
]);

// A realm's own matrix user is `@realm/…` for a published realm and
// `@<name>_realm` for a bootstrap realm; the shared accounts that sync content
// into bootstrap realms are `@<name>_writer`; a test stack's realm server is
// `@<name>_realm-server`. Matching the naming convention, rather than listing
// the accounts, keeps a newly added bootstrap realm from counting as a person.
// Registration doesn't reserve the suffixes, so a person can pick one and be
// treated as a bot. That withholds what a person would get, such as counting
// as a direct writer. It also lets them invite, or be invited by, an end user
// they share no realm with (`/_invite-check` and the homeserver's invite
// module). The invite module judges an invite to an end user by every end
// user the room already holds, so the name can't put two end users who share
// no realm into one room (ADR 011 §1.5).
const botLocalpartSuffixes = ['_realm', '_writer', '_realm-server'];

// The localpart of `userId` when it is the full Matrix id of an account on
// `matrixServerName`. Undefined for an account on any other server, and for
// text that is no Matrix id, such as a wildcard row's `*` or `users`. Every
// service account the platform runs lives on the realm server's paired
// homeserver (ADR 004 §1.1), so an account elsewhere is never one of them,
// whatever it is called (ADR 004 §1.2).
function localpartOn(
  userId: string,
  matrixServerName: string,
): string | undefined {
  return isUserOfMatrixServer(userId, matrixServerName)
    ? getMatrixUsername(userId)
    : undefined;
}

// Whether `userId` is the account a published realm is registered under:
// `@realm/<directory>_<id>` on the paired homeserver.
export function isPublishedRealmAccount(
  userId: string,
  matrixServerName: string,
): boolean {
  return localpartOn(userId, matrixServerName)?.startsWith('realm/') ?? false;
}

// Whether `userId` is one of the platform's service accounts rather than a
// person: an account on the paired homeserver named by one of the conventions
// above. ADR 011 calls these service users; a room may hold any number of
// them beside one end user.
export function isBotAccount(
  userId: string,
  matrixServerName: string,
): boolean {
  let localpart = localpartOn(userId, matrixServerName);
  if (localpart === undefined) {
    return false;
  }
  return (
    localpart.startsWith('realm/') ||
    botLocalparts.has(localpart) ||
    botLocalpartSuffixes.some((suffix) => localpart.endsWith(suffix))
  );
}

// Whether a permission row makes `username` a direct writer: the row grants
// `write` and names a person by their full Matrix id. The `*` and `users`
// rows name no one, and a row stored under any other name, such as a bare
// `mary`, names an account no one can sign in as.
function isDirectWriterRow(
  username: string,
  write: boolean,
  matrixServerName: string,
): boolean {
  return (
    write &&
    isMatrixUserId(username) &&
    !isBotAccount(username, matrixServerName)
  );
}

// The realm endpoints `_create-realm` accepts.
export const realmEndpointPattern = /^[a-z0-9-]+$/;

// Where the realm an owner makes at an endpoint lives on a realm server.
export function realmURLFor(
  realmServerURL: URL,
  ownerUserId: string,
  endpoint: string,
): string {
  return new URL(
    `${realmServerURL.pathname.replace(/\/$/, '')}/${getMatrixUsername(ownerUserId)}/${endpoint}/`,
    realmServerURL,
  ).href;
}

// Whether `realmURL` is where `_create-realm` puts a realm `userId` makes on
// the realm server at `realmServerURL`.
function isInOwnNamespace(
  realmURL: URL,
  userId: string,
  realmServerURL: URL,
): boolean {
  let endpoint = realmURL.pathname.split('/').filter(Boolean).pop();
  return (
    endpoint !== undefined &&
    realmEndpointPattern.test(endpoint) &&
    realmURL.href === realmURLFor(realmServerURL, userId, endpoint)
  );
}

/**
 * Whether `userId` administers the realm at `realmURL`, whose permissions
 * these are: their own row grants `write` (ADR 024 §1.3), and they are a
 * person, as `isDirectWriter` answers it. A service account's `write` admits
 * administering only a realm it created under its own name on this realm
 * server, so the write it holds on a shared realm never lets it delete,
 * archive or publish that realm. It is still no direct writer there: nothing
 * a realm takes on in a person's name is taken on in a service account's.
 * `realm-owner` plays no part: it names the user the realm is indexed as, not
 * an authority (ADR 006 §1.2).
 *
 * A person counts by any well-formed Matrix id, whether or not it names an
 * account. So a mistyped id with `write` counts too, and the realm's last
 * real administrator may drop their own `write` and leave only it. That is
 * accepted (ADR 006 §1.2): requiring a Boxel account (a `users` row) would
 * also refuse handing a realm to a collaborator who has not signed in yet,
 * and an id on another homeserver (ADR 004) can't be checked that way at all.
 */
export function isRealmAdministrator(
  permissions: RealmPermissions,
  userId: string,
  matrixServerName: string,
  realmURL: URL,
  realmServerURL: URL,
): boolean {
  let write = permissions[userId]?.includes('write') ?? false;
  return (
    isDirectWriterRow(userId, write, matrixServerName) ||
    (write &&
      isBotAccount(userId, matrixServerName) &&
      isInOwnNamespace(realmURL, userId, realmServerURL))
  );
}

/**
 * The users a realm's permission rows name: every row but `*` and `users`.
 * These are the users whose realm lists change when the realm is archived,
 * restored or deleted.
 */
export function namedRealmUsers(permissions: RealmPermissions): string[] {
  return Object.keys(permissions).filter(
    (username) => !wildcardUsernames.has(username),
  );
}

/**
 * Whether `userId` is a direct writer of the realm: a person whose own
 * permission row grants `write`. It is the narrower question asked before a
 * realm takes something on in a person's name, such as a shared key or an
 * automation they pay for, so it answers for that person alone. A
 * `*` or `users` row grants write to everyone it matches without naming
 * anyone, a bot account acts for the platform rather than a person, and a
 * policy grant admits a write without making its caller a writer of the
 * realm, so none of them counts. `matrixServerName` names the paired
 * homeserver, the only server a bot account can be on.
 *
 * Read fresh on each call, like every permission check, so a removed row
 * stops counting at once.
 */
export async function isDirectWriter(
  dbAdapter: DBAdapter,
  realmURL: URL,
  userId: string,
  matrixServerName: string,
): Promise<boolean> {
  let [row] = (await query(dbAdapter, [
    `SELECT write FROM realm_user_permissions WHERE realm_url =`,
    param(realmURL.href),
    `AND username =`,
    param(userId),
  ])) as { write: boolean }[];
  return !!row && isDirectWriterRow(userId, row.write, matrixServerName);
}

/**
 * Whether two users each hold a permission row that names them in the same
 * realm and grants them something: the condition under which ADR 011 §1.2
 * lets Boxel reveal each one's Matrix id to the other. Both arguments are
 * full Matrix ids, so the `*` and `users` rows, which name no one, can't
 * match either side; a policy grant is not a row at all. Read fresh on each
 * call, like every permission check, so a removed row stops counting at once.
 */
export async function shareARealmGrant(
  dbAdapter: DBAdapter,
  userIdA: string,
  userIdB: string,
): Promise<boolean> {
  if (wildcardUsernames.has(userIdA) || wildcardUsernames.has(userIdB)) {
    return false;
  }
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM realm_user_permissions a`,
    `JOIN realm_user_permissions b ON a.realm_url = b.realm_url`,
    `WHERE a.username =`,
    param(userIdA),
    `AND b.username =`,
    param(userIdB),
    `AND (a.read OR a.write OR a.realm_owner)`,
    `AND (b.read OR b.write OR b.realm_owner)`,
    `LIMIT 1`,
  ]);
  return rows.length > 0;
}

/**
 * `isDirectWriter`, asked inside the caller's transaction with the person's
 * permission row locked until it ends. Anything that takes something on in a
 * person's name on the strength of the answer asks it this way, so a change
 * to that row made meanwhile waits for the caller's work to commit and then
 * sees it.
 */
export async function isDirectWriterLocked(
  txQuerier: Querier,
  realmURL: URL,
  userId: string,
  matrixServerName: string,
): Promise<boolean> {
  let [row] = (await txQuerier([
    `SELECT write FROM realm_user_permissions WHERE realm_url =`,
    param(realmURL.href),
    `AND username =`,
    param(userId),
    `FOR SHARE`,
  ])) as { write: boolean }[];
  return !!row && isDirectWriterRow(userId, row.write, matrixServerName);
}

/**
 * The realm's direct writers, as `isDirectWriter` answers it, in username
 * order.
 */
export async function fetchDirectWriters(
  dbAdapter: DBAdapter,
  realmURL: URL,
  matrixServerName: string,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT username, write FROM realm_user_permissions WHERE write = true AND realm_url =`,
    param(realmURL.href),
    `ORDER BY username`,
  ])) as { username: string; write: boolean }[];
  return rows
    .filter(({ username, write }) =>
      isDirectWriterRow(username, write, matrixServerName),
    )
    .map(({ username }) => username);
}

export interface DirectWriterRealm {
  url: string;
  // From the realm's indexed `realm.json`; null until that is indexed.
  name: string | null;
}

/**
 * The realms `userId` is a direct writer of, as `isDirectWriter` answers it,
 * named from each realm's indexed `realm.json` so that listing them mounts
 * none of them. Archived realms and published snapshots are left out. A
 * permission row is all this reads, so a caller that offers these realms
 * checks that each is still served. In URL order.
 */
export async function fetchDirectWriterRealms(
  dbAdapter: DBAdapter,
  userId: string,
  matrixServerName: string,
): Promise<DirectWriterRealm[]> {
  return (await fetchNamedRealmRows(dbAdapter, userId, 'write'))
    .filter(({ username, write }) =>
      isDirectWriterRow(username, write, matrixServerName),
    )
    .map(({ realm_url, name }) => ({ url: realm_url, name }));
}

/**
 * The realms `userId` can read by a permission row of their own, named and
 * filtered as `fetchDirectWriterRealms` does. A realm readable by everyone
 * (`*`) or by every signed-in user (`users`) isn't one of theirs, so it isn't
 * listed. In URL order.
 */
export async function fetchOwnReadableRealms(
  dbAdapter: DBAdapter,
  userId: string,
): Promise<DirectWriterRealm[]> {
  return (await fetchNamedRealmRows(dbAdapter, userId, 'read')).map(
    ({ realm_url, name }) => ({ url: realm_url, name }),
  );
}

// The user's own permission rows granting `action`, with each realm's name
// from its indexed `realm.json`, leaving out archived realms and published
// snapshots.
async function fetchNamedRealmRows(
  dbAdapter: DBAdapter,
  userId: string,
  action: 'read' | 'write',
) {
  return (await query(dbAdapter, [
    `SELECT rup.realm_url, rup.username, rup.write,
            config.pristine_doc->'attributes'->'cardInfo'->>'name' AS name
     FROM realm_user_permissions rup
     LEFT JOIN realm_registry rr
       ON rr.url = rup.realm_url AND rr.kind = 'published'
     LEFT JOIN boxel_index config
       ON config.url = rup.realm_url || 'realm.json'
      AND config.realm_url = rup.realm_url
      AND config.type = 'instance'
      AND (config.is_deleted = FALSE OR config.is_deleted IS NULL)
     WHERE rr.url IS NULL AND rup.${action} = true AND rup.username =`,
    param(userId),
    `AND rup.realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)
     ORDER BY rup.realm_url`,
  ])) as {
    realm_url: string;
    username: string;
    write: boolean;
    name: string | null;
  }[];
}

export async function fetchUserPermissions(
  dbAdapter: DBAdapter,
  args: {
    userId: string;
    onlyOwnRealms?: boolean;
    // Archived realms are sealed: by default they're omitted from this
    // enumeration so _realm-auth, multi-realm authorization, the indexer
    // sweep, etc. see only active realms. Set true to include them.
    // The archive-management endpoints reach archived realms by URL via
    // fetchRealmPermissions / fetchArchivedRealmsForAdministrator instead, so
    // they bypass this filter and don't need the opt-in.
    includeArchived?: boolean;
    // Realms readable by everyone (a `'*'` read row) are reachable by every
    // user, so they aren't part of a user's own set: by default only realms
    // the user has a row of their own for are returned. Set true to add the
    // world-readable realms too, as anything that authorizes or renders on
    // the user's behalf needs. Ignored with `onlyOwnRealms`.
    includePublicRealms?: boolean;
  },
): Promise<{
  [realm: string]: RealmAction[];
}> {
  const {
    userId,
    onlyOwnRealms = false,
    includeArchived = false,
    includePublicRealms = false,
  } = args;
  // Rendered inline into each arm below rather than appended once, so the
  // own-rows arm and the public arm filter archived realms the same way.
  const excludeArchivedSql = includeArchived
    ? ''
    : `AND realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)`;
  let permissions: {
    realm_url: string;
    read: boolean;
    write: boolean;
    realm_owner: boolean;
  }[];

  // The user's own permission rows — only the ones they own when
  // `onlyOwnRealms` — leaving out published snapshots and, unless asked for,
  // archived realms.
  let ownRows: Expression = [
    `SELECT realm_url, read, write, realm_owner FROM realm_user_permissions WHERE username =`,
    param(userId),
    `${onlyOwnRealms ? 'AND realm_owner = true' : ''}
     AND realm_url NOT IN (SELECT url FROM realm_registry WHERE kind = 'published')
     ${excludeArchivedSql}`,
  ];
  // The world-readable realms the user has no row of their own for. UNION
  // deduplicates, and the NOT IN keeps a user's own row the one that counts.
  let publicRows: Expression =
    includePublicRealms && !onlyOwnRealms
      ? [
          `UNION
           SELECT realm_url, true as read, false as write, false as realm_owner FROM realm_user_permissions WHERE username = '*' AND read = true
           AND realm_url NOT IN (SELECT realm_url FROM realm_user_permissions WHERE username =`,
          param(userId),
          `)
           AND realm_url NOT IN (SELECT url FROM realm_registry WHERE kind = 'published')
           ${excludeArchivedSql}`,
        ]
      : [];
  permissions = (await query(dbAdapter, [...ownRows, ...publicRows])) as {
    realm_url: string;
    read: boolean;
    write: boolean;
    realm_owner: boolean;
  }[];

  return permissions.reduce(
    (permissionsAcc, { realm_url, read, write, realm_owner }) => {
      let userPermissions: RealmAction[] = [];
      if (read) {
        userPermissions.push('read');
      }
      if (write) {
        userPermissions.push('write');
      }
      if (realm_owner) {
        userPermissions.push('realm-owner');
      }
      permissionsAcc[realm_url as string] = userPermissions;
      return permissionsAcc;
    },
    {} as { [realm: string]: RealmAction[] },
  );
}

// The permissions each of `realmURLs` enforces for the user
// (`effectiveRealmPermissions`: their own row, `*` and `users`), which is what
// a session for that realm has to claim, since the realm refuses a session
// whose claim differs. A realm with no row that grants the user anything, or
// a published snapshot, gets an empty list.
export async function fetchEffectivePermissionsByRealm(
  dbAdapter: DBAdapter,
  {
    userId,
    realmURLs,
    matrixServerName,
  }: { userId: string; realmURLs: string[]; matrixServerName: string },
): Promise<{ [realm: string]: RealmAction[] }> {
  let byRealm = await fetchRowsThatCanGrantUser(dbAdapter, userId, realmURLs);
  let hasAccount = accountCheckOnce(dbAdapter, userId);
  let permissions: { [realm: string]: RealmAction[] } = {};
  for (let url of realmURLs) {
    permissions[url] = await effectiveRealmPermissions(
      byRealm.get(url)?.permissions ?? {},
      userId,
      matrixServerName,
      hasAccount,
    );
  }
  return permissions;
}

// The rows of `realmURLs` that can grant the user anything (their own, `*`
// and `users`), by realm, each realm marked archived or not. Published
// snapshots are left out.
async function fetchRowsThatCanGrantUser(
  dbAdapter: DBAdapter,
  userId: string,
  realmURLs: string[],
): Promise<Map<string, { permissions: RealmPermissions; archived: boolean }>> {
  let byRealm = new Map<
    string,
    { permissions: RealmPermissions; archived: boolean }
  >();
  if (realmURLs.length === 0) {
    return byRealm;
  }
  let rows = (await query(dbAdapter, [
    `SELECT rup.realm_url, rup.username, rup.read, rup.write, rup.realm_owner, rm.archived_at
     FROM realm_user_permissions rup
     LEFT JOIN realm_metadata rm ON rm.url = rup.realm_url
     WHERE rup.realm_url IN (`,
    ...separatedByCommas(realmURLs.map((url) => [param(url)])),
    `) AND rup.username IN (`,
    param(userId),
    `, '*', 'users')
     AND rup.realm_url NOT IN (SELECT url FROM realm_registry WHERE kind = 'published')`,
  ] as Expression)) as {
    realm_url: string;
    username: string;
    read: boolean;
    write: boolean;
    realm_owner: boolean;
    archived_at: string | null;
  }[];
  for (let row of rows) {
    let realm = byRealm.get(row.realm_url);
    if (!realm) {
      realm = { permissions: {}, archived: row.archived_at != null };
      byRealm.set(row.realm_url, realm);
    }
    let actions: RealmAction[] = [];
    if (row.read) actions.push('read');
    if (row.write) actions.push('write');
    if (row.realm_owner) actions.push('realm-owner');
    realm.permissions[row.username] = actions;
  }
  return byRealm;
}

// The account check, asked at most once however many realms carry a `users`
// row.
function accountCheckOnce(
  dbAdapter: DBAdapter,
  userId: string,
): () => Promise<boolean> {
  let checkAccount = accountCheck(dbAdapter, userId);
  let account: Promise<boolean> | undefined;
  return () => (account ??= checkAccount());
}

export interface EditablePublishedRealm {
  url: string;
  sourceRealmURL: string;
  // The editor's own permissions there, `write` among them.
  permissions: RealmAction[];
  // Whether this call gave the editor `write`.
  granted: boolean;
}

/**
 * The published copies `userId` may edit, most recently published first, each
 * one a realm they can write once this returns: one they published first (the
 * row `realm-owner` names them in), and one whose source realm they
 * administer. The publish gives none of them `write` on the copy, and people
 * become administrators of a source long after it, so an editor without
 * `write` on a copy is given it here. Someone who stops administering the
 * source loses it with that permission (`removeCopyEditor`).
 *
 * Editors are people. A service account is given nothing, the copy's own
 * among them, whose row is `realm-owner` too, and nor is a `*` or `users` row.
 * Reading a copy or its source makes nobody an editor. Archived copies are
 * left out.
 */
export async function admitPublishedRealmEditor(
  dbAdapter: DBAdapter,
  userId: string,
  matrixServerName: string,
): Promise<EditablePublishedRealm[]> {
  if (wildcardUsernames.has(userId) || isBotAccount(userId, matrixServerName)) {
    return [];
  }
  let rows = (await query(dbAdapter, [
    `SELECT rr.url, rr.source_url,
            COALESCE(own.write, false) AS write,
            COALESCE(own.realm_owner, false) AS realm_owner
     FROM realm_registry rr
     LEFT JOIN realm_user_permissions own
       ON own.realm_url = rr.url AND own.username =`,
    param(userId),
    `LEFT JOIN realm_user_permissions source
       ON source.realm_url = rr.source_url AND source.username =`,
    param(userId),
    `WHERE rr.kind = 'published'
       AND (own.realm_owner OR source.write)
       AND rr.url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)
     ORDER BY rr.last_published_at DESC, rr.url`,
  ])) as {
    url: string;
    source_url: string;
    write: boolean;
    realm_owner: boolean;
  }[];

  // What makes the user an editor may have been taken away since the read, so
  // each grant is made only where it still holds.
  let granted = new Set<string>();
  let ungranted = rows.filter(({ write }) => !write);
  let owned = ungranted.filter(({ realm_owner }) => realm_owner);
  if (owned.length > 0) {
    let grantedRows = (await query(dbAdapter, [
      `UPDATE realm_user_permissions SET read = true, write = true
       WHERE realm_owner = true AND username =`,
      param(userId),
      `AND realm_url IN (`,
      ...separatedByCommas(owned.map(({ url }) => [param(url)])),
      `) RETURNING realm_url`,
    ] as Expression)) as { realm_url: string }[];
    grantedRows.forEach(({ realm_url }) => granted.add(realm_url));
  }
  let administered = ungranted.filter(({ realm_owner }) => !realm_owner);
  if (administered.length > 0) {
    // Both rows are locked while the grant is written. An unpublish, or a
    // removal of the user's `write` on the source, that runs meanwhile either
    // waits and then removes the grant (`removeCopyEditor`), or has already
    // happened, and then nothing is granted.
    let grantedRows = (await query(dbAdapter, [
      `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
       SELECT rr.url, source.username, true, true, false
       FROM realm_registry rr
       JOIN realm_user_permissions source ON source.realm_url = rr.source_url
       WHERE rr.kind = 'published' AND source.write = true AND source.username =`,
      param(userId),
      `AND rr.url IN (`,
      ...separatedByCommas(administered.map(({ url }) => [param(url)])),
      `) FOR SHARE OF rr, source
       ON CONFLICT ON CONSTRAINT realm_user_permissions_pkey
       DO UPDATE SET read = true, write = true
       RETURNING realm_url`,
    ] as Expression)) as { realm_url: string }[];
    grantedRows.forEach(({ realm_url }) => granted.add(realm_url));
  }

  return rows
    .filter(({ url, write }) => write || granted.has(url))
    .map(({ url, source_url, realm_owner }) => ({
      url,
      sourceRealmURL: source_url,
      permissions: realm_owner
        ? ['read', 'write', 'realm-owner']
        : ['read', 'write'],
      granted: granted.has(url),
    }));
}

export interface ReachableRealm {
  url: string;
  archived: boolean;
  // What the user may do there: the permissions the realm enforces for them
  // (`effectiveRealmPermissions`), or, in an archived realm, their own row's,
  // which apply once it is restored. The user's, not a credential's: a
  // caller whose credential caps them holds them to its ceiling itself.
  actions: RealmAction[];
}

// Which of `realmURLs` the user can still open on this realm server, in the
// order given, each marked archived or not and with what the user may do
// there. A realm counts while the permissions it enforces for the user
// (`effectiveRealmPermissions`: their own row, `*` and `users`) include read
// or write. An archived realm is sealed, so it counts only for a user whose
// own row can write it, who may restore it, as
// `fetchArchivedRealmsForAdministrator` decides. Published snapshots don't
// count, and nor does a realm with no permission rows here: one that was
// deleted, which loses them all, or one another realm server serves.
export async function fetchReachableRealms(
  dbAdapter: DBAdapter,
  {
    userId,
    realmURLs,
    matrixServerName,
  }: { userId: string; realmURLs: string[]; matrixServerName: string },
): Promise<ReachableRealm[]> {
  let byRealm = await fetchRowsThatCanGrantUser(dbAdapter, userId, realmURLs);
  let hasAccount = accountCheckOnce(dbAdapter, userId);
  let reachable: ReachableRealm[] = [];
  for (let url of realmURLs) {
    let realm = byRealm.get(url);
    if (!realm) {
      continue;
    }
    if (realm.archived) {
      let own = realm.permissions[userId] ?? [];
      if (own.includes('write')) {
        reachable.push({ url, archived: true, actions: own });
      }
      continue;
    }
    let actions = await effectiveRealmPermissions(
      realm.permissions,
      userId,
      matrixServerName,
      hasAccount,
    );
    if (actions.includes('read') || actions.includes('write')) {
      reachable.push({ url, archived: false, actions });
    }
  }
  return reachable;
}

// The active realms whose indexed `realm.json` names a policy card. A realm a
// caller may not read can still answer them through its policy, so a render
// made as that caller carries a session for each of these alongside the realms
// its permissions name (see the capture task). It is read from the index, which
// lags a write to `realm.json` by an index pass. A pointer of only whitespace
// names no policy, as `namesNoRealmPolicy` reads it; a realm whose pointer it
// drops as malformed is listed anyway, and a session there lets its ACL judge
// the render as it would judge the user.
//
// Driven by the realms' permission rows, which every realm has (its owner's),
// so each realm costs one primary-key probe of its `realm.json` row rather
// than a pass over the index. Published realms are left out, as
// `fetchUserPermissions` leaves them out.
export async function fetchRealmsNamingPolicy(
  dbAdapter: DBAdapter,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT realms.realm_url
     FROM (SELECT DISTINCT realm_url FROM realm_user_permissions) realms
     JOIN boxel_index config
       ON config.url = realms.realm_url || 'realm.json'
      AND config.realm_url = realms.realm_url
      AND config.type = 'instance'
     WHERE (config.is_deleted = FALSE OR config.is_deleted IS NULL)
       AND COALESCE(config.search_doc->>'policy', config.pristine_doc->'attributes'->>'policy', '') ~ '[^[:space:]]'
       AND realms.realm_url NOT IN (SELECT url FROM realm_registry WHERE kind = 'published')
       AND realms.realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)`,
  ])) as { realm_url: string }[];
  return rows.map(({ realm_url }) => realm_url);
}

// The permissions a render as `userId` carries sessions for, by realm, so the
// cross-realm modules and cards it loads resolve: every realm the user may
// read, the world-readable ones included, and each realm that names a policy,
// with the user's effective permissions there, possibly none. A render tab
// never signs in to a realm on its own, so a policy realm's session is the one
// the realm's own sign-in would hand the user, and its ACL and policy judge
// the render's requests as the user's own. The realm being rendered carries
// `target.permissions`, the effective set the realm itself enforces: the
// per-user enumeration reads each realm's own row and its `*` row without
// unioning them, and never consults `users` rows.
export async function fetchRenderPermissions(
  dbAdapter: DBAdapter,
  userId: string,
  matrixServerName: string,
  target: { realm: string; permissions: RealmAction[] },
): Promise<RealmPermissions> {
  let permissions: RealmPermissions = await fetchUserPermissions(dbAdapter, {
    userId,
    includePublicRealms: true,
  });
  for (let realm of await fetchRealmsNamingPolicy(dbAdapter)) {
    permissions[realm] = await fetchEffectiveRealmPermissions(
      dbAdapter,
      new URL(realm),
      userId,
      matrixServerName,
    );
  }
  permissions[target.realm] = target.permissions;
  return permissions;
}

export async function fetchCatalogRealms(dbAdapter: DBAdapter) {
  // Catalog realms are the publicly-readable realms an operator has opted
  // into the catalog (`realm_metadata.show_as_catalog`), leaving out archived
  // realms and published snapshots — published rows live in realm_registry
  // with kind='published'.
  let results = (await query(dbAdapter, [
    `SELECT rup.realm_url
     FROM realm_user_permissions rup
     JOIN realm_metadata rm
       ON rm.url = rup.realm_url
      AND rm.show_as_catalog = true
      AND rm.archived_at IS NULL
     LEFT JOIN realm_registry rr
       ON rup.realm_url = rr.url AND rr.kind = 'published'
     WHERE rup.username = '*' AND rup.read = true AND rr.url IS NULL`,
  ])) as {
    realm_url: string;
  }[];

  return results;
}

/** What a realm can say, in its own `realm.json`, that it stays out of. */
export type RealmOptOut =
  | 'hiddenFromWorkspaceLists'
  | 'excludedFromFederatedSearch';

/**
 * Which of these realms opted out, as their indexed `realm.json` says, so
 * asking mounts none of them.
 */
export async function realmsThatOptOut(
  dbAdapter: DBAdapter,
  realmURLs: string[],
  optOut: RealmOptOut,
): Promise<Set<string>> {
  if (realmURLs.length === 0) {
    return new Set();
  }
  let rows = (await query(dbAdapter, [
    `SELECT realm_url FROM boxel_index
      WHERE type = 'instance'
        AND (is_deleted = FALSE OR is_deleted IS NULL)
        AND pristine_doc->'attributes'->>`,
    param(optOut),
    `= 'true' AND url IN (`,
    ...separatedByCommas(realmURLs.map((url) => [param(`${url}realm.json`)])),
    ')',
  ] as Expression)) as { realm_url: string }[];
  return new Set(rows.map(({ realm_url }) => realm_url));
}

export interface PublicRealmSummary {
  url: string;
  name: string | null;
  iconURL: string | null;
  backgroundURL: string | null;
}

// Every active source realm anyone may read, named and pictured from its
// indexed `realm.json` so listing them mounts none of them. A realm whose
// `realm.json` isn't indexed yet comes back with null display fields.
export async function fetchPublicRealmSummaries(
  dbAdapter: DBAdapter,
): Promise<PublicRealmSummary[]> {
  let rows = (await query(dbAdapter, [
    `SELECT rup.realm_url,
            config.pristine_doc->'attributes'->'cardInfo'->>'name' AS name,
            config.pristine_doc->'attributes'->>'iconURL' AS icon_url,
            config.pristine_doc->'attributes'->>'backgroundURL' AS background_url
     FROM realm_user_permissions rup
     JOIN realm_registry rr
       ON rr.url = rup.realm_url AND rr.kind <> 'published'
     LEFT JOIN boxel_index config
       ON config.url = rup.realm_url || 'realm.json'
      AND config.realm_url = rup.realm_url
      AND config.type = 'instance'
      AND (config.is_deleted = FALSE OR config.is_deleted IS NULL)
     WHERE rup.username = '*' AND rup.read = true
       AND rup.realm_url NOT IN (SELECT url FROM realm_metadata WHERE archived_at IS NOT NULL)
     ORDER BY rup.realm_url`,
  ])) as {
    realm_url: string;
    name: string | null;
    icon_url: string | null;
    background_url: string | null;
  }[];
  return rows.map(({ realm_url, name, icon_url, background_url }) => ({
    url: realm_url,
    name,
    iconURL: icon_url,
    backgroundURL: background_url,
  }));
}

/**
 * Every realm with the full Matrix id of the owner it is indexed as: the
 * owner its permissions name, and for a published realm whose permissions
 * name none, its source realm's owner, or failing that the owner its registry
 * row records. `matrixServerName` names the paired homeserver, which the
 * registry row's owner is on.
 */
export async function fetchAllRealmsWithOwners(
  dbAdapter: DBAdapter,
  matrixServerName: string,
): Promise<{ realm_url: string; owner_user_id: string }[]> {
  const [allOwners, publishedRealms] = (await Promise.all([
    query(dbAdapter, [
      `SELECT
        realm_url,
        username,
        realm_owner
      FROM realm_user_permissions
      WHERE realm_owner = true`,
    ]),
    query(dbAdapter, [
      `SELECT url AS published_realm_url, source_url AS source_realm_url, owner_username FROM realm_registry WHERE kind = 'published'`,
    ]),
  ])) as unknown as [
    { realm_url: string; username: string; realm_owner: boolean }[],
    {
      published_realm_url: string;
      source_realm_url: string;
      owner_username: string;
    }[],
  ];

  // Group by realm to handle multiple owners case
  const realmOwners = new Map<string, string[]>();
  for (const row of allOwners) {
    if (!realmOwners.has(row.realm_url)) {
      realmOwners.set(row.realm_url, []);
    }
    realmOwners.get(row.realm_url)!.push(row.username);
  }

  let ownerByRealm = new Map<string, string>();
  for (const [realmUrl, owners] of realmOwners) {
    ownerByRealm.set(realmUrl, preferredOwner(owners, matrixServerName)!);
  }

  // Published realms may not have realm_user_permissions entries in older data.
  // Fall back to the published realm's owner (or source realm owner) when missing.
  for (const publishedRealm of publishedRealms) {
    if (ownerByRealm.has(publishedRealm.published_realm_url)) {
      continue;
    }
    const sourceOwner = ownerByRealm.get(publishedRealm.source_realm_url);
    ownerByRealm.set(
      publishedRealm.published_realm_url,
      sourceOwner ??
        registryOwnerUserId(publishedRealm.owner_username, matrixServerName),
    );
  }

  return [...ownerByRealm].map(([realm_url, owner_user_id]) => ({
    realm_url,
    owner_user_id,
  }));
}

// The full Matrix id of the owner the realm at `realmURL` is indexed as, by
// the rule `fetchAllRealmsWithOwners` applies to every realm. Undefined for a
// realm with no owner either way.
export async function fetchRealmOwnerUserId(
  dbAdapter: DBAdapter,
  realmURL: string,
  matrixServerName: string,
): Promise<string | undefined> {
  let owner = await ownerByPermissions(dbAdapter, realmURL, matrixServerName);
  if (owner) {
    return owner;
  }
  let [published] = (await query(dbAdapter, [
    `SELECT source_url, owner_username FROM realm_registry WHERE kind = 'published' AND url =`,
    param(realmURL),
  ])) as { source_url: string | null; owner_username: string | null }[];
  if (!published) {
    return undefined;
  }
  let sourceOwner = published.source_url
    ? await ownerByPermissions(
        dbAdapter,
        published.source_url,
        matrixServerName,
      )
    : undefined;
  if (sourceOwner) {
    return sourceOwner;
  }
  return published.owner_username
    ? registryOwnerUserId(published.owner_username, matrixServerName)
    : undefined;
}

async function ownerByPermissions(
  dbAdapter: DBAdapter,
  realmURL: string,
  matrixServerName: string,
): Promise<string | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT username FROM realm_user_permissions WHERE realm_owner = true AND realm_url =`,
    param(realmURL),
  ])) as { username: string }[];
  return preferredOwner(
    rows.map(({ username }) => username),
    matrixServerName,
  );
}

// Of the users a realm's permissions name as its owner, the one it is indexed
// as: its human owner, where the realm's own account owns it too.
function preferredOwner(
  owners: string[],
  matrixServerName: string,
): string | undefined {
  if (owners.length > 1) {
    return (
      owners.find(
        (owner) => !isPublishedRealmAccount(owner, matrixServerName),
      ) ?? owners[0]
    );
  }
  return owners[0];
}

// The full Matrix id of the owner a `realm_registry` row records. The column
// holds the owner's localpart (a published realm's row names the realm's own
// `realm/…` account), and every account a realm server registers a realm
// under is on its paired homeserver, so that is the server the id is on. A
// row that already records a full id is read as it is.
function registryOwnerUserId(
  ownerUsername: string,
  matrixServerName: string,
): string {
  if (/^@[^:]+:.+$/.test(ownerUsername)) {
    return ownerUsername;
  }
  return `@${ownerUsername.replace(/^@/, '')}:${matrixServerName}`;
}
