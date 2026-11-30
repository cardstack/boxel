import { SupportedMimeType } from '@cardstack/runtime-common';

import type { RealmEventContent } from '@cardstack/base/matrix-event';

// A live search the realm holds as a rule (see the realm server's
// `lattice/live-queries.ts`). The tab registers its query and renews its
// lease by the query's hash; the realm answers with the page its watch keeps.
// When the realm's index event names the query's stand-in record, the page
// moved, and the tab reads it instead of searching.

export interface HeldPage {
  ids: string[];
  total: number;
}

export interface HeldAnswer {
  hash: string;
  leaseMs: number;
  // Absent before the query's first refresh.
  page?: HeldPage;
  generation?: number;
}

export interface RefusedAnswer {
  refused: string;
  message: string;
}

export async function askLiveQuery(
  fetch: typeof globalThis.fetch,
  realm: string,
  body: { query?: unknown; hash?: string; holder: string },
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

// The check mode: a tab that reads a held page also runs the search, and
// logs and shows the search's answer when the two differ. Off unless a test
// or a person debugging turns it on.
export function liveQueryCheckEnabled(): boolean {
  return (
    (globalThis as { __boxelLiveQueryCheck?: boolean })
      .__boxelLiveQueryCheck === true
  );
}
