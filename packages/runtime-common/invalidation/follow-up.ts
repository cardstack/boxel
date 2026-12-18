// The follow-up job of an index pass that ran out of validation rounds.
//
// A pass whose rows peer commits keep making stale re-visits them a few
// times, then commits what it has and enqueues, in the same transaction, a
// job that indexes what was left stale again. A row it commits can be older
// than the row a later write's patch had put in, and the follow-up puts it
// right. Both are commits the refresher did not make, so the fields that read
// their rows have to be made due against each. The pass's own landing is
// told by whoever waited for it; nothing waits for the follow-up, so this
// does, and tells its landing the same way, and that of any follow-up it in
// turn enqueues.

import { mapIncrementalDoneResult } from '../jobs/indexing.ts';
import type { QueuePublisher } from '../queue.ts';
import type { LandedScope } from '../derived-fields/refresh.ts';

// Waits for the follow-up job `jobId` and each one after it, calling
// `landed` as each finishes. A follow-up that fails may still have written
// error rows, and what it was to index is not known here, so its landing is
// told with no scope, which looks at everything. A queue that cannot be
// waited on resolves at once, leaving the realm's next start to catch up.
export async function followUpLandings(
  queue: QueuePublisher,
  jobId: number,
  landed: (scope?: LandedScope) => void,
): Promise<void> {
  let seen = new Set<number>();
  let next: number | undefined = jobId;
  while (next !== undefined && !seen.has(next) && queue.waitFor) {
    seen.add(next);
    let result;
    try {
      result = await queue.waitFor(next, mapIncrementalDoneResult(null));
    } catch {
      landed();
      return;
    }
    landed({
      urls: result.invalidations,
      ...(result.invalidatedTypes !== undefined
        ? { types: result.invalidatedTypes }
        : {}),
    });
    next = result.phaseTimings?.followUpJobId;
  }
}
