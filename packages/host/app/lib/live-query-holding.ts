import { SupportedMimeType } from '@cardstack/runtime-common';

import type { RealmEventContent } from '@cardstack/base/matrix-event';

// A live search the realm holds as a rule (see the realm server's
// `invalidation/live-queries.ts`). The tab registers its query and renews its
// lease by the query's hash; the realm answers with the page its watch keeps.
// When the realm's index event names the query's stand-in record, the page
// moved, and the tab reads it instead of searching.

export interface HeldPage {
  ids: string[];
  total: number;
}

// The page's state, as a derived field's `derived` annotation states its
// own: whether it is due, how it lags, why its last refresh failed.
export interface HeldState {
  pending: boolean;
  lag: string;
  error?: string;
}

export interface HeldAnswer {
  hash: string;
  leaseMs: number;
  // Absent before the query's first refresh.
  page?: HeldPage;
  generation?: number;
  derived?: HeldState;
}

export interface RefusedAnswer {
  refused: string;
  message: string;
}

export async function askLiveQuery(
  fetch: typeof globalThis.fetch,
  realm: string,
  body: { query?: unknown; hash?: string; holder: string; settled?: true },
): Promise<HeldAnswer | RefusedAnswer | undefined> {
  try {
    let response = await fetch(`${realm}_live-query`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSON,
        'Content-Type': SupportedMimeType.JSON,
        'X-HTTP-Method-Override': 'QUERY',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // A realm server without the route, or one that failed: the tab
      // searches for itself.
      return undefined;
    }
    return (await response.json()) as HeldAnswer | RefusedAnswer;
  } catch {
    return undefined;
  }
}

// Whether a realm event names the stand-in record of the query held under
// `hash`. Matched on the record's path and hash, whatever spelling of the
// realm the event carries.
export function namesHeldQuery(
  event: RealmEventContent,
  hash: string,
): boolean {
  let invalidations = (event as { invalidations?: unknown }).invalidations;
  return (
    Array.isArray(invalidations) &&
    invalidations.some(
      (url) => typeof url === 'string' && url.endsWith(`/_live-query/${hash}`),
    )
  );
}

// The state an event carries for the held query's page, when it carries
// one: an event that only says fields became due, or settled unchanged.
export function heldQueryState(
  event: RealmEventContent,
  hash: string,
): HeldState | undefined {
  let states = (event as { derivedStates?: unknown }).derivedStates;
  if (!states || typeof states !== 'object') {
    return undefined;
  }
  for (let [url, fields] of Object.entries(states)) {
    if (url.endsWith(`/_live-query/${hash}`)) {
      return (fields as { page?: HeldState } | undefined)?.page;
    }
  }
  return undefined;
}

// The check mode: a tab that reads a held page also runs the search, and
// logs and shows the search's answer when the two differ. Off unless a test
// or a person debugging turns it on.
export function liveQueryCheckEnabled(): boolean {
  return (
    (globalThis as { __boxelLiveQueryCheck?: boolean })
      .__boxelLiveQueryCheck === true
  );
}
