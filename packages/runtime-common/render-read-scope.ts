import type { DBAdapter } from './db.ts';
import { param, query } from './expression.ts';
import type { RealmPermissions } from './index.ts';
import { isReservedServiceAccount } from './db-queries/realm-permission-queries.ts';
import { ensureTrailingSlash } from './paths.ts';
import {
  accountCheck,
  effectiveRealmPermissions,
} from './realm-permission-checker.ts';

/**
 * What a render session may read besides the realm it renders: only a realm
 * every writer of the rendered realm could read themselves (ADR 051 §1.3,
 * which says who the writers are). The user the session reads as must also be
 * able to read the realm; that is the verifier's own check, not repeated here.
 *
 * Wherever the writers can't be told exactly, they are taken to be anyone, so
 * the render reads only what anyone may: a realm with no permission rows here
 * (a remote module's realm), one whose only writers are service accounts, and
 * one that names a policy.
 */

export interface RenderReadScope {
  // Whether the render of `renderedRealm` may read `realm`.
  mayRead(realm: string): Promise<boolean>;
}

type Writers =
  | { kind: 'anyone' }
  | { kind: 'signed-in' }
  | { kind: 'listed'; users: string[] };

// Long enough that the many reads one render makes of another realm cost one
// lookup, short enough that a permission change reaches renders in seconds.
const SCOPE_TTL_MS = 5_000;
// Kept per database adapter: a scope reads through the adapter it was built
// with, so it must never outlive that adapter or serve another one.
const scopeCaches = new WeakMap<
  DBAdapter,
  Map<string, { at: number; scope: RenderReadScope }>
>();

function sameRealm(a: string, b: string): boolean {
  return ensureTrailingSlash(a) === ensureTrailingSlash(b);
}

async function permissionsOf(
  dbAdapter: DBAdapter,
  realm: string,
): Promise<RealmPermissions> {
  let rows = (await query(dbAdapter, [
    `SELECT username, read, write, realm_owner FROM realm_user_permissions WHERE realm_url =`,
    param(realm),
  ])) as {
    username: string;
    read: boolean;
    write: boolean;
    realm_owner: boolean;
  }[];
  let permissions: RealmPermissions = {};
  for (let { username, read, write, realm_owner } of rows) {
    permissions[username] = [
      ...(read ? (['read'] as const) : []),
      ...(write ? (['write'] as const) : []),
      ...(realm_owner ? (['realm-owner'] as const) : []),
    ];
  }
  return permissions;
}

// Whether the realm's `realm.json` names a policy, read from the index the way
// `fetchRealmsNamingPolicy` reads it.
async function namesPolicy(
  dbAdapter: DBAdapter,
  realm: string,
): Promise<boolean> {
  // The pointer is tested here rather than in SQL, as the realm also runs on
  // SQLite, which has no regular-expression operator.
  let rows = (await query(dbAdapter, [
    `SELECT COALESCE(search_doc->>'policy', pristine_doc->'attributes'->>'policy', '') AS policy
     FROM boxel_index
     WHERE url =`,
    param(`${realm}realm.json`),
    `AND realm_url =`,
    param(realm),
    `AND type = 'instance'
     AND (is_deleted = FALSE OR is_deleted IS NULL)`,
  ])) as { policy: unknown }[];
  return rows.some(
    ({ policy }) => typeof policy === 'string' && /\S/.test(policy),
  );
}

// The realm a published realm was published from, whose writers put the code
// the published copy runs.
async function publishedFrom(
  dbAdapter: DBAdapter,
  realm: string,
): Promise<string | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT source_url FROM realm_registry WHERE kind = 'published' AND url IN (`,
    param(realm),
    `,`,
    param(realm.replace(/\/$/, '')),
    `)`,
  ])) as { source_url: string | null }[];
  let source = rows[0]?.source_url;
  return source ? ensureTrailingSlash(source) : undefined;
}

function unionOf(a: Writers, b: Writers): Writers {
  if (a.kind === 'anyone' || b.kind === 'anyone') {
    return { kind: 'anyone' };
  }
  if (a.kind === 'signed-in' || b.kind === 'signed-in') {
    return { kind: 'signed-in' };
  }
  return { kind: 'listed', users: [...new Set([...a.users, ...b.users])] };
}

// `realm` is spelled with its trailing slash. A published realm's writers
// include those of the realm it was published from, since its code is theirs.
async function writersOf(
  dbAdapter: DBAdapter,
  realm: string,
  matrixServerName: string,
  seen = new Set<string>(),
): Promise<Writers> {
  seen.add(realm);
  let permissions = await permissionsOf(dbAdapter, realm);
  let writes = (username: string) =>
    (permissions[username] ?? []).some(
      (action) => action === 'write' || action === 'realm-owner',
    );
  if (writes('*') || (await namesPolicy(dbAdapter, realm))) {
    return { kind: 'anyone' };
  }
  let own: Writers = writes('users')
    ? { kind: 'signed-in' }
    : {
        kind: 'listed',
        users: Object.keys(permissions).filter(
          (username) =>
            username !== '*' &&
            username !== 'users' &&
            writes(username) &&
            !isReservedServiceAccount(username, matrixServerName),
        ),
      };
  let source = await publishedFrom(dbAdapter, realm);
  if (source) {
    if (seen.has(source)) {
      return { kind: 'anyone' };
    }
    own = unionOf(
      own,
      await writersOf(dbAdapter, source, matrixServerName, seen),
    );
  }
  // No writer that can be named: take it that anyone could have written it.
  if (own.kind === 'listed' && own.users.length === 0) {
    return { kind: 'anyone' };
  }
  return own;
}

/**
 * The read scope of a render of `renderedRealm`. Built once per rendered realm
 * every few seconds, so a render's many reads of the same realms cost a lookup
 * each, not one per request.
 */
export async function renderReadScope(
  dbAdapter: DBAdapter,
  renderedRealm: string,
  matrixServerName: string,
): Promise<RenderReadScope> {
  renderedRealm = ensureTrailingSlash(renderedRealm);
  let scopeCache = scopeCaches.get(dbAdapter);
  if (!scopeCache) {
    scopeCache = new Map();
    scopeCaches.set(dbAdapter, scopeCache);
  }
  let key = `${matrixServerName}\n${renderedRealm}`;
  let cached = scopeCache.get(key);
  if (cached && Date.now() - cached.at < SCOPE_TTL_MS) {
    return cached.scope;
  }
  let writers = await writersOf(dbAdapter, renderedRealm, matrixServerName);
  let answers = new Map<string, Promise<boolean>>();
  let scope: RenderReadScope = {
    mayRead(realm: string) {
      realm = ensureTrailingSlash(realm);
      if (sameRealm(realm, renderedRealm)) {
        return Promise.resolve(true);
      }
      let answer = answers.get(realm);
      if (!answer) {
        answer = everyWriterReads(dbAdapter, writers, realm, matrixServerName);
        answers.set(realm, answer);
      }
      return answer;
    },
  };
  scopeCache.set(key, { at: Date.now(), scope });
  if (scopeCache.size > 1000) {
    for (let [k, { at }] of scopeCache) {
      if (Date.now() - at >= SCOPE_TTL_MS) {
        scopeCache.delete(k);
      }
    }
  }
  return scope;
}

async function everyWriterReads(
  dbAdapter: DBAdapter,
  writers: Writers,
  realm: string,
  matrixServerName: string,
): Promise<boolean> {
  let permissions = await permissionsOf(dbAdapter, realm);
  let grants = (username: string) =>
    (permissions[username] ?? []).includes('read');
  switch (writers.kind) {
    case 'anyone':
      return grants('*');
    case 'signed-in':
      return grants('*') || grants('users');
    case 'listed':
      for (let user of writers.users) {
        let actions = await effectiveRealmPermissions(
          permissions,
          user,
          matrixServerName,
          accountCheck(dbAdapter, user),
        );
        if (!actions.includes('read')) {
          return false;
        }
      }
      return true;
  }
}

/**
 * The part of `permissions` a render of `renderedRealm` may read: the
 * permission map a render session is minted from, narrowed so the render
 * holds no session for a realm it may not read.
 */
export async function narrowToRenderReadScope(
  dbAdapter: DBAdapter,
  renderedRealm: string,
  permissions: RealmPermissions,
  matrixServerName: string,
): Promise<RealmPermissions> {
  let scope = await renderReadScope(dbAdapter, renderedRealm, matrixServerName);
  let narrowed: RealmPermissions = {};
  for (let [realm, actions] of Object.entries(permissions)) {
    if (await scope.mayRead(realm)) {
      narrowed[realm] = actions;
    }
  }
  return narrowed;
}
