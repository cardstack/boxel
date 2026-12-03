import type { Command } from 'commander';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from '../../lib/profile-manager.ts';
import { BOLD, DIM, FG_CYAN, FG_RED, RESET } from '../../lib/colors.ts';

const MUTUALLY_EXCLUSIVE_FLAGS_ERROR =
  '--all-accessible and --hidden are mutually exclusive';

export interface RealmSummary {
  url: string;
  hidden: boolean;
  archived: boolean;
}

export interface ListRealmsResult {
  realms: RealmSummary[];
  error?: string;
}

export interface ListRealmsOptions {
  allAccessible?: boolean;
  hidden?: boolean;
  includeArchived?: boolean;
  profileManager?: ProfileManager;
}

interface ListCliOptions {
  json?: boolean;
  allAccessible?: boolean;
  hidden?: boolean;
  includeArchived?: boolean;
}

/**
 * List realms accessible to the active profile.
 *
 * Calls `_realm-auth` to discover the user's accessible non-archived
 * realms, then marks each as `hidden` based on whether it appears in the
 * `app.boxel.realms` Matrix account data (the UI realm list).
 *
 * Archived realms are hidden by default (matching the workspace
 * chooser). With `--include-archived`, the owner-only `_archived-realms`
 * endpoint is consulted and the caller's archived realms are appended
 * with `archived: true`.
 *
 * Default mode shows only non-hidden, non-archived realms;
 * `--all-accessible` shows everything accessible; `--hidden` shows only
 * hidden non-archived ones.
 *
 * A profile signed in with OAuth can't call `_realm-auth`, so it lists the
 * realms on its workspace list that the realm server says it can still open
 * (`reachableRealms` in `GET /_user-realms`), with the archived ones among
 * them under `--include-archived`. It refuses `--all-accessible` and
 * `--hidden`.
 */
export async function listRealms(
  options: ListRealmsOptions = {},
): Promise<ListRealmsResult> {
  if (options.allAccessible && options.hidden) {
    return { realms: [], error: MUTUALLY_EXCLUSIVE_FLAGS_ERROR };
  }

  let pm = options.profileManager ?? getProfileManager();
  let active = pm.getActiveProfile();
  if (!active) {
    return { realms: [], error: NO_ACTIVE_PROFILE_ERROR };
  }

  let realmServerUrl = active.profile.realmServerUrl.replace(/\/$/, '');
  let summaries: RealmSummary[];
  // The workspace list: a realm outside it is hidden.
  let userRealmsSet: Set<string>;
  let archivedUrls: string[] | undefined;
  if (
    pm.serverKeepsWorkspaceList() &&
    (options.allAccessible || options.hidden)
  ) {
    // The realms an OAuth profile can reach beyond its workspace list come
    // from minting a token for each, which only a session can do: one minted
    // from a short-lived Matrix sign-in (`boxel:sign-in-as-you`).
    let serverToken: string;
    try {
      serverToken = await pm.getOrRefreshServerToken();
    } catch (err) {
      return {
        realms: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
    let accessible = await listAccessibleRealms(
      pm,
      realmServerUrl,
      (url, init) =>
        fetch(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            Authorization: serverToken,
          },
        }),
    );
    if ('error' in accessible) {
      return { realms: [], error: accessible.error };
    }
    summaries = accessible.summaries;
    userRealmsSet = accessible.userRealmsSet;
  } else if (pm.serverKeepsWorkspaceList()) {
    // The realm server leaves out the realms on the list the profile can no
    // longer open, and marks the archived ones, which archiving leaves on
    // the list.
    let reachable: { url: string; archived: boolean }[];
    try {
      reachable = await pm.getReachableUserRealms();
    } catch (err) {
      return {
        realms: [],
        error: `Failed to load UI realm list: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
    userRealmsSet = new Set(reachable.map(({ url }) => url));
    archivedUrls = reachable
      .filter(({ archived }) => archived)
      .map(({ url }) => url);
    summaries = reachable
      .filter(({ archived }) => !archived)
      .map(({ url }) => ({ url, hidden: false, archived: false }));
  } else {
    let accessible = await listAccessibleRealms(
      pm,
      realmServerUrl,
      (url, init) => pm.authedRealmServerFetch(url, init),
    );
    if ('error' in accessible) {
      return { realms: [], error: accessible.error };
    }
    summaries = accessible.summaries;
    userRealmsSet = accessible.userRealmsSet;
  }

  if (options.allAccessible) {
    // no filter
  } else if (options.hidden) {
    summaries = summaries.filter((r) => r.hidden);
  } else {
    summaries = summaries.filter((r) => !r.hidden);
  }

  if (options.includeArchived) {
    if (!archivedUrls) {
      let archived = await fetchArchivedRealms(pm, realmServerUrl);
      if ('error' in archived) {
        return { realms: [], error: archived.error };
      }
      archivedUrls = archived.urls;
    }

    let alreadyListed = new Set(summaries.map((r) => r.url));
    for (let url of archivedUrls) {
      if (alreadyListed.has(url)) {
        continue;
      }
      summaries.push({ url, hidden: !userRealmsSet.has(url), archived: true });
      alreadyListed.add(url);
    }
  }

  summaries.sort((a, b) => a.url.localeCompare(b.url));
  return { realms: summaries };
}

export function registerListCommand(realm: Command): void {
  realm
    .command('list')
    .alias('ls')
    .description('List realms accessible to the active profile')
    .option('--json', 'Output JSON')
    .option(
      '--all-accessible',
      'Show all accessible realms, including hidden ones',
    )
    .option('--hidden', "Show only realms not in the user's UI realm list")
    .option(
      '--include-archived',
      'Also list realms the caller owns that have been archived',
    )
    .action(async (opts: ListCliOptions) => {
      let result: ListRealmsResult;
      try {
        result = await listRealms({
          allAccessible: opts.allAccessible,
          hidden: opts.hidden,
          includeArchived: opts.includeArchived,
        });
      } catch (err) {
        console.error(
          `${FG_RED}Error:${RESET} ${err instanceof Error ? err.message : String(err)}`,
        );
        process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        if (result.error) process.exit(1);
        return;
      }

      if (result.error) {
        console.error(`${FG_RED}Error:${RESET} ${result.error}`);
        process.exit(1);
      }

      if (result.realms.length === 0) {
        console.log(`${DIM}No realms found.${RESET}`);
        return;
      }

      console.log(`${BOLD}${result.realms.length} realm(s):${RESET}`);
      for (let r of result.realms) {
        let tags: string[] = [];
        if (r.archived) tags.push('archived');
        if (r.hidden && !r.archived) tags.push('hidden');
        let tag = tags.length ? ` ${DIM}(${tags.join(', ')})${RESET}` : '';
        console.log(`  ${FG_CYAN}${r.url}${RESET}${tag}`);
      }
    });
}

// The realms the profile has archived (`GET /_archived-realms`).
async function fetchArchivedRealms(
  pm: ProfileManager,
  realmServerUrl: string,
): Promise<{ urls: string[] } | { error: string }> {
  let response = await pm.authedRealmServerFetch(
    `${realmServerUrl}/_archived-realms`,
    {
      method: 'GET',
      headers: { Accept: 'application/vnd.api+json' },
    },
  );
  if (!response.ok) {
    let text = await response.text();
    return {
      error: `Archived realms lookup failed: ${response.status} ${text}`,
    };
  }
  let body = (await response.json()) as { data?: Array<{ id?: string }> };
  return {
    urls: (body.data ?? [])
      .map((entry) => (entry?.id ? ensureTrailingSlash(entry.id) : null))
      .filter((u): u is string => u !== null),
  };
}

// Every realm the profile can reach, from the tokens `_realm-auth` mints for
// them, marked hidden where the workspace list doesn't name it.
async function listAccessibleRealms(
  pm: ProfileManager,
  realmServerUrl: string,
  serverFetch: (url: string, init: RequestInit) => Promise<Response>,
): Promise<
  { summaries: RealmSummary[]; userRealmsSet: Set<string> } | { error: string }
> {
  let response = await serverFetch(
    `${realmServerUrl}/_realm-auth?include-public=true`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    },
  );
  if (!response.ok) {
    let text = await response.text();
    return {
      error: `Realm auth lookup failed: ${response.status} ${text}`,
    };
  }
  let tokens = (await response.json()) as Record<string, string>;
  let accessibleUrls = Object.keys(tokens).map(ensureTrailingSlash);

  let userRealms: string[];
  try {
    userRealms = await pm.getUserRealms();
  } catch (err) {
    return {
      error: `Failed to load UI realm list: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  let userRealmsSet = new Set(userRealms.map(ensureTrailingSlash));

  return {
    summaries: accessibleUrls.map((url) => ({
      url,
      hidden: !userRealmsSet.has(url),
      archived: false,
    })),
    userRealmsSet,
  };
}
