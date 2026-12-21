import type * as JSONTypes from 'json-typescript';

import {
  ensureFullMatrixUserId,
  ensureTrailingSlash,
  fetchEffectiveRealmPermissions,
  fetchRealmPermissions,
  param,
  query,
  separatedByCommas,
  type DBAdapter,
  type Expression,
  type RealmPermissions,
} from './index.ts';
import { isAutomationCommand } from './automation-run-command.ts';

// The most realms a caller may name for one command. Each named realm costs a
// permission lookup, and each distinct set of realms gets tabs of its own.
export const MAX_NAMED_REALMS = 32;

export type ParseNamedRealmsResult =
  | { ok: true; realms: string[] | null }
  | { ok: false; error: string };

/**
 * Reads the realms a stored command registration (a webhook command or a bot
 * command) names for its runs: an array of at most `MAX_NAMED_REALMS` http(s)
 * realm URLs, each given its trailing slash, with repeats dropped. A missing,
 * null or empty value names no realm and reads as `null`. Whether the
 * registration's owner may reach each realm is judged when a command runs
 * (`prepareRunCommand`), against the permissions the owner holds then.
 */
export function parseNamedRealms(value: unknown): ParseNamedRealmsResult {
  if (value == null) {
    return { ok: true, realms: null };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: 'realms must be an array of realm URLs' };
  }
  let realms: string[] = [];
  for (let realm of value) {
    if (typeof realm !== 'string') {
      return { ok: false, error: 'realms must be an array of realm URLs' };
    }
    let url: URL;
    try {
      url = new URL(realm.trim());
    } catch {
      return { ok: false, error: `invalid realm URL: ${realm}` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, error: `invalid realm URL: ${realm}` };
    }
    // A realm URL is an origin and a path. Anything else could never match a
    // realm, and a user name or password would be a credential stored with
    // the registration and listed back, so the error doesn't repeat it.
    if (url.username || url.password || url.search || url.hash) {
      return {
        ok: false,
        error:
          'invalid realm URL: a realm URL has no user name, password, query or fragment',
      };
    }
    let normalized = ensureTrailingSlash(url.href);
    if (!realms.includes(normalized)) {
      realms.push(normalized);
    }
  }
  if (realms.length > MAX_NAMED_REALMS) {
    return {
      ok: false,
      error: `realms names at most ${MAX_NAMED_REALMS} realms`,
    };
  }
  return { ok: true, realms: realms.length > 0 ? realms : null };
}

// Everything a run-command invocation needs to reach the prerenderer.
export interface PreparedRunCommand {
  // The runner's full matrix user id. Also the prerender page-pool affinity
  // value, so commands run by the same user, holding sessions for the same
  // realms, share a tab.
  userId: string;
  // Per-realm JWT bundle covering the realm the command runs against and the
  // realms its caller named, and no other realm.
  auth: string;
  // Absolute module specifier of the command's exported class.
  command: string;
  commandInput: Record<string, unknown> | undefined;
}

export type PrepareRunCommandResult =
  | { ok: true; prepared: PreparedRunCommand }
  | {
      ok: false;
      error: string;
      // The rejected inputs, for a caller that logs structured context
      // alongside the message.
      context: { command: string; realmURL: string };
    };

/**
 * Resolves the permission gate, the prerender auth, and the command
 * specifier for one run-command invocation. Shared by the `/_run-command`
 * endpoint and the queued `run-command` job so both enforce the same gate
 * and accept the same command spellings.
 *
 * The auth bundle holds a session for the realm the command runs against and
 * for each realm in `realms`, which the caller names, and for no other realm.
 * The command's modules run as page code in its tab and can read every
 * session the tab holds, so a command never holds a session its caller didn't
 * ask for: a realm the runner can reach but nobody named stays out of the
 * tab. A public realm needs no session for the command to read it. A named
 * realm this realm server serves but the runner has no permissions in
 * refuses the command, naming that realm, rather than running it with less
 * than its caller asked for. A named realm this realm server doesn't serve
 * is left out.
 */
export async function prepareRunCommand({
  dbAdapter,
  matrixServerName,
  createPrerenderAuth,
  realmURL,
  runAs,
  command,
  commandInput,
  realms,
}: {
  dbAdapter: DBAdapter;
  // The paired homeserver's server name, which a bare `runAs` localpart is on.
  matrixServerName: string;
  createPrerenderAuth: (
    userId: string,
    permissions: RealmPermissions,
    opts?: { commandSession?: true },
  ) => string;
  realmURL: string;
  runAs: string;
  command: string;
  commandInput?: JSONTypes.Object | null;
  // Further realms the command reads or writes, beyond the one it runs
  // against. Each is held to the runner's own permissions there.
  realms?: readonly string[] | null;
}): Promise<PrepareRunCommandResult> {
  let normalizedRealmURL = ensureTrailingSlash(realmURL);
  let context = { command, realmURL: normalizedRealmURL };
  // The automation command runs only as an automation run, with the run's
  // token in a tab of its own (ADR 025 §1.3), never with the user's own
  // sessions.
  if (isAutomationCommand(command)) {
    return {
      ok: false,
      error: `${command} runs only as an automation run`,
      context,
    };
  }
  if (realms && realms.length > MAX_NAMED_REALMS) {
    return {
      ok: false,
      error: `a command names at most ${MAX_NAMED_REALMS} realms`,
      context,
    };
  }
  let normalizedCommand = normalizeCommandSpecifier(
    command,
    normalizedRealmURL,
  );
  if (!normalizedCommand) {
    return {
      ok: false,
      error: `invalid command specifier: ${command}`,
      context,
    };
  }
  let runAsUserId = ensureFullMatrixUserId(runAs, matrixServerName);
  // The effective set each realm itself enforces: its `users` and `*` grants
  // unioned with the runner's own row. A session token is rejected when its
  // permissions claim differs from that union in either direction, so on a
  // realm that carries a shared grant the runner's row alone is not a mintable
  // set.
  let permissions: RealmPermissions = {};
  for (let url of [
    normalizedRealmURL,
    ...(realms ?? []).map((realm) => ensureTrailingSlash(realm)),
  ]) {
    if (permissions[url]) {
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: `invalid realm URL: ${url}`, context };
    }
    let userPermissions = await fetchEffectiveRealmPermissions(
      dbAdapter,
      parsed,
      runAsUserId,
      matrixServerName,
    );
    if (userPermissions.length === 0) {
      // A realm this realm server holds no permissions for is one it
      // doesn't serve, such as a public realm on another realm server: a
      // session minted here would reach nothing there, so it is left out.
      if (
        url !== normalizedRealmURL &&
        Object.keys(await fetchRealmPermissions(dbAdapter, parsed)).length === 0
      ) {
        continue;
      }
      return {
        ok: false,
        error: `${runAs} does not have permissions in ${url}`,
        context,
      };
    }
    permissions[url] = userPermissions;
  }
  // The realm the command's module is served from: the tab loads the command
  // from there, so it holds a session for it too when the runner can reach
  // it. A runner who can't is left to the module load's own refusal.
  let moduleRealm = await realmServingModule(dbAdapter, normalizedCommand);
  if (moduleRealm && !permissions[moduleRealm]) {
    let moduleRealmPermissions = await fetchEffectiveRealmPermissions(
      dbAdapter,
      new URL(moduleRealm),
      runAsUserId,
      matrixServerName,
    );
    if (moduleRealmPermissions.length > 0) {
      permissions[moduleRealm] = moduleRealmPermissions;
    }
  }
  // Command sessions, so the tab holds nothing that reaches past these
  // realms (`command-session.ts`).
  let auth = createPrerenderAuth(runAsUserId, permissions, {
    commandSession: true,
  });
  let accessibleRealms = Object.keys(permissions);

  return {
    ok: true,
    prepared: {
      userId: runAsUserId,
      auth,
      command: normalizedCommand,
      // `accessibleRealms` names the realms the command holds a session for,
      // so it needn't re-derive the permission set itself.
      commandInput: commandInput
        ? { ...commandInput, accessibleRealms }
        : undefined,
    },
  };
}

// The realm whose URL is the longest prefix of an absolute module URL, among
// the realms that have permission rows; undefined for a prefix-form
// specifier (such as `@cardstack/catalog/…`) or a URL no such realm serves.
async function realmServingModule(
  dbAdapter: DBAdapter,
  moduleSpecifier: string,
): Promise<string | undefined> {
  let moduleURL: URL;
  try {
    moduleURL = new URL(moduleSpecifier);
  } catch {
    return undefined;
  }
  if (moduleURL.protocol !== 'http:' && moduleURL.protocol !== 'https:') {
    return undefined;
  }
  // Each prefix of the module's URL that ends in a slash, from its origin
  // down, so the lookup uses the permission table's key.
  let prefixes: string[] = [];
  let segments = moduleURL.pathname.split('/');
  for (let i = 1; i < segments.length; i++) {
    prefixes.push(`${moduleURL.origin}${segments.slice(0, i).join('/')}/`);
  }
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT realm_url FROM realm_user_permissions WHERE realm_url IN (`,
    ...separatedByCommas(prefixes.map((prefix) => [param(prefix)])),
    `)`,
  ] as Expression)) as { realm_url: string }[];
  return rows
    .map((row) => row.realm_url)
    .sort((a, b) => b.length - a.length)[0];
}

function normalizeCommandSpecifier(
  command: string,
  realmURL: string,
): string | undefined {
  let specifier = command.trim();
  if (!specifier) {
    return undefined;
  }

  // Bot command URLs address a command as `/commands/<name>/<export>` on the
  // realm server host, which names a command in the target realm — resolve
  // those against that realm. Every other spelling is already a module
  // specifier the host can resolve as-is.
  let path = toPathname(specifier);
  if (!path || !path.startsWith('/commands/')) {
    return specifier;
  }

  let [commandName, exportName = 'default'] = path
    .slice('/commands/'.length)
    .split('/');
  if (!commandName) {
    return undefined;
  }
  return `${ensureTrailingSlash(realmURL)}commands/${commandName}/${exportName || 'default'}`;
}

function toPathname(commandSpecifier: string): string | undefined {
  try {
    return new URL(commandSpecifier).pathname;
  } catch {
    return undefined;
  }
}
