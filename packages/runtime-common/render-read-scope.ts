import type { DBAdapter } from './db.ts';
import { param, query } from './expression.ts';
import type { RealmPermissions } from './index.ts';
import { isBotAccount } from './db-queries/realm-permission-queries.ts';
import {
  accountCheck,
  effectiveRealmPermissions,
} from './realm-permission-checker.ts';

/**
 * What a render session may read besides the realm it renders (ADR 051 §1.3).
 *
 * A render runs whatever code is in the realm it renders, and anyone who may
 * put code there can make it read through the render's session. So a render
 * reads another realm only when every such writer could read that realm
 * themselves: the code then reads nothing its writer couldn't already. A realm
 * with a single owner loses nothing; a shared realm loses exactly the reads
 * one of its writers would gain.
 *
 * The writers are worked out from what the database holds:
 *
 * - Each person whose permission row on the rendered realm grants `write`.
 *   The platform's service accounts (`isBotAccount`) are left out: they are
 *   the platform itself, not someone who could plant code.
 * - Its `users` row granting `write`: any signed-in user, so the other realm
 *   must be readable by every signed-in user (its `*` or `users` row).
 * - Its `*` row granting `write`, or a policy named in its `realm.json`:
 *   anyone, since a policy can admit callers by a rule that names no one,
 *   writers who aren't signed in included, and an instance a policy lets a
 *   caller write chooses which module renders it. The other realm must then
 *   be readable by everyone (its `*` row).
 *
 * The user the session reads as must also be able to read the realm. That is
 * the verifier's own check, made before this one, and not repeated here.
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
  let slash = (s: string) => (s.endsWith('/') ? s : `${s}/`);
  return slash(a) === slash(b);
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
  let rows = (await query(dbAdapter, [
    `SELECT 1 AS named FROM boxel_index
     WHERE url =`,
    param(`${realm}realm.json`),
    `AND realm_url =`,
    param(realm),
    `AND type = 'instance'
     AND (is_deleted = FALSE OR is_deleted IS NULL)
     AND COALESCE(search_doc->>'policy', pristine_doc->'attributes'->>'policy', '') ~ '[^[:space:]]'`,
  ])) as { named: number }[];
  return rows.length > 0;
}

async function writersOf(
  dbAdapter: DBAdapter,
  realm: string,
  matrixServerName: string,
): Promise<Writers> {
  let permissions = await permissionsOf(dbAdapter, realm);
  let writes = (username: string) =>
    (permissions[username] ?? []).some(
      (action) => action === 'write' || action === 'realm-owner',
    );
  if (writes('*') || (await namesPolicy(dbAdapter, realm))) {
    return { kind: 'anyone' };
  }
  if (writes('users')) {
    return { kind: 'signed-in' };
  }
  return {
    kind: 'listed',
    users: Object.keys(permissions).filter(
      (username) =>
        username !== '*' &&
        username !== 'users' &&
        writes(username) &&
        !isBotAccount(username, matrixServerName),
    ),
  };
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
