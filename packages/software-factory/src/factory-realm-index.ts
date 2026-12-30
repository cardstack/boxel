/**
 * Index-page bootstrap for the realm a factory run is tracked in: the control
 * realm, or the target realm when the run has no control realm.
 *
 * A new realm opens to a stock index page. For a realm the factory creates, we
 * replace that with an instance of `RealmDashboard` (defined in the
 * software-factory realm at `realm/realm-dashboard.gts`), so it opens to the
 * run's progress, issue board, run log, and telemetry.
 *
 * This only runs for realms the factory just created; a pre-existing
 * realm keeps whatever index page it already has.
 */

import type { BoxelCLIClient } from '@cardstack/boxel-cli/api';

import { extractEndpointFromRealmUrl } from './factory-target-realm.ts';
import { logger } from './logger.ts';
import {
  inferIssueTrackerModuleUrl,
  linkRelationshipToCard,
  toRealmRelativePath,
} from './realm-operations.ts';
import { writeCard } from './workspace-fs.ts';

let log = logger('factory-realm-index');

const INDEX_CARD_FILE = 'index.json';
const CARDS_GRID_FILE = 'cards-grid.json';

/**
 * Infer the `RealmDashboard` module URL from a target realm URL. The
 * card lives in the software-factory realm, which is mounted at
 * `<origin>/software-factory/`, mirroring `inferDarkfactoryModuleUrl`.
 */
export function inferRealmDashboardModuleUrl(targetRealm: string): string {
  let parsed = new URL(targetRealm);
  return new URL('software-factory/realm-dashboard', parsed.origin + '/').href;
}

/**
 * Realm-relative paths of the cards a dashboard links to. The board is seeded
 * along with the dashboard; the run cards land when the loop starts.
 */
export interface RealmDashboardLinks {
  board: string;
  runLog: string;
  runTelemetry: string;
}

/**
 * The files that make a realm open to the factory dashboard: a sibling
 * `cards-grid.json` holding an empty `CardsGrid` instance, which lists the
 * realm's cards in the dashboard's Artifacts tab, and an `index.json` adopting
 * `RealmDashboard`. The dashboard takes the name the factory gives the realm,
 * so that search results tell one realm's dashboard from another's.
 */
function realmDashboardFiles(
  realmUrl: string,
  links: RealmDashboardLinks,
): [path: string, content: string][] {
  let relationships = Object.fromEntries(
    Object.entries({ cardsGrid: 'cards-grid', ...links }).map(
      ([name, path]) => [name, { links: { self: `./${path}` } }],
    ),
  );
  let cardsGrid = {
    data: {
      type: 'card',
      meta: {
        adoptsFrom: { module: '@cardstack/base/cards-grid', name: 'CardsGrid' },
      },
    },
  };
  let index = {
    data: {
      type: 'card',
      attributes: {
        cardInfo: { name: extractEndpointFromRealmUrl(realmUrl) },
      },
      relationships,
      meta: {
        adoptsFrom: {
          module: inferRealmDashboardModuleUrl(realmUrl),
          name: 'RealmDashboard',
        },
      },
    },
  };
  return [
    [CARDS_GRID_FILE, JSON.stringify(cardsGrid, null, 2)],
    [INDEX_CARD_FILE, JSON.stringify(index, null, 2)],
  ];
}

/**
 * Set the target realm's index page to a `RealmDashboard`, overwriting the
 * default index that `create-realm` seeded. Writes to the workspace; the
 * caller syncs it to the realm afterwards.
 */
export async function writeRealmDashboardCard(
  workspaceDir: string,
  targetRealm: string,
  links: RealmDashboardLinks,
): Promise<void> {
  log.info(`Setting ${targetRealm} index page to RealmDashboard`);
  for (let [path, content] of realmDashboardFiles(targetRealm, links)) {
    let result = await writeCard(workspaceDir, path, content);
    if (!result.ok) {
      throw new Error(
        `Failed to write ${path}: ${result.error ?? 'unknown error'}`,
      );
    }
  }
}

/**
 * Set the control realm's index page to a `RealmDashboard`. Writes straight
 * to the realm: the workspace's `index.json` is the product realm's, so the
 * control realm's can't live there.
 */
export async function writeControlRealmDashboard(
  client: BoxelCLIClient,
  controlRealm: string,
  links: RealmDashboardLinks,
): Promise<void> {
  log.info(`Setting ${controlRealm} index page to RealmDashboard`);
  for (let [path, content] of realmDashboardFiles(controlRealm, links)) {
    let result = await client.write(controlRealm, path, content);
    if (!result.ok) {
      throw new Error(
        `Failed to write ${path} to ${controlRealm}: ${result.error ?? 'unknown error'}`,
      );
    }
  }
}

export interface LinkBoardToRealmIndexOptions {
  client: BoxelCLIClient;
  realmUrl: string;
  workspaceDir: string;
  /** From `inferDarkfactoryModuleUrl(realmUrl)`. */
  darkfactoryModuleUrl: string;
  /**
   * How many times to retry the IssueTracker search when it comes back
   * empty. The board is synced to the realm fire-and-forget (no
   * `waitForIndex`), so an empty result can just mean the indexer hasn't
   * caught up. Both callers, the in-loop hook and the post-loop backstop, set
   * this so the index isn't left on a board the agent replaced.
   */
  searchRetries?: number;
  /** Delay between empty-result retries. Defaults to `SEARCH_RETRY_DELAY_MS`. */
  searchRetryDelayMs?: number;
}

/**
 * Point the realm index's `board` relationship at the IssueTracker the
 * bootstrap agent created, once it exists in the realm.
 *
 * The index card starts out linked to the seeded board. If the bootstrap
 * agent made an IssueTracker of its own, this finds it and patches the
 * workspace `index.json` in place (preserving the other links).
 * Returns `true` when it modified the index so the caller can sync; a
 * no-op (no board indexed, or the link is already correct) returns
 * `false`.
 */
export async function linkBoardToRealmIndex(
  options: LinkBoardToRealmIndexOptions,
): Promise<boolean> {
  let { client, realmUrl, workspaceDir, darkfactoryModuleUrl } = options;
  let issueTrackerModuleUrl = inferIssueTrackerModuleUrl(darkfactoryModuleUrl);

  return linkRelationshipToCard({
    client,
    realmUrl,
    workspaceDir,
    cardFile: INDEX_CARD_FILE,
    relationshipKey: 'board',
    targetLabel: 'IssueTracker board',
    search: () =>
      client.search(realmUrl, {
        filter: {
          type: { module: issueTrackerModuleUrl, name: 'IssueTracker' },
        },
        // One board per bootstrapped realm; newest-first so a re-run that
        // somehow produced more than one links the most recently created.
        // linkProjectToSeedIssue selects the Project the same way, so the
        // board and the seed issue's project stay on the same generation.
        sort: [{ by: 'lastModified', direction: 'desc' as const }],
      }),
    buildLink: (id, realm) => `./${toRealmRelativePath(id, realm)}`,
    log,
    searchRetries: options.searchRetries,
    searchRetryDelayMs: options.searchRetryDelayMs,
  });
}
