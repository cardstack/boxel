// The realm's indexing control as procedures (ADR 055 §1.1, §1.3): canceling
// its indexing jobs (`POST _cancel-indexing-job`), queueing a reindex (`POST
// _reindex`) or a full reindex (`POST _full-reindex`), and invalidating URLs
// (`POST _invalidate`). Each route serves its procedure through `Realm.serve`,
// under the clearance the realm's Clear granted the call.
//
// Each administers the realm's index rather than acting on a card, so no
// policy grant reaches it, and the realm ACL alone decides who may call it, at
// write (`RouteOptions.aclOnly`). None reads or answers anything of the
// realm's content: each result is the fact that the work was done.

import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { invalidInput } from '../work-refusal.ts';

export const CANCEL_INDEXING_JOB: RealmDescriptor = {
  name: 'indexing-job.cancel',
  level: 'write',
  posture: { aclOnly: true },
};

export const QUEUE_REINDEX: RealmDescriptor = {
  name: 'reindex.queue',
  level: 'write',
  posture: { aclOnly: true },
};

export const QUEUE_FULL_REINDEX: RealmDescriptor = {
  name: 'full-reindex.queue',
  level: 'write',
  posture: { aclOnly: true },
};

export const INVALIDATE_URLS: RealmDescriptor = {
  name: 'urls.invalidate',
  level: 'write',
  posture: { aclOnly: true },
};

export interface CancelIndexingJobInput {
  // Whether the realm's jobs still waiting to run are canceled too, beside
  // the ones running.
  cancelPending: boolean;
}

export const cancelIndexingJob: RealmProcedure<
  CancelIndexingJobInput,
  void,
  Pick<RealmProcedureHost, 'cancelIndexingJobs'>
> = defineProcedure(CANCEL_INDEXING_JOB, async ({ cancelPending }, _, host) => {
  await host.cancelIndexingJobs(cancelPending ? 'all' : 'running');
});

// A reindex re-indexes the files whose modification time moved since the
// realm last indexed them; a full reindex forgets those times first, so it
// re-indexes every file. Each returns once the job is queued, not once it
// has run.
export const queueReindex: RealmProcedure<
  void,
  void,
  Pick<RealmProcedureHost, 'queueReindex'>
> = defineProcedure(QUEUE_REINDEX, async (_input, _clearance, host) => {
  await host.queueReindex({ clearLastModified: false });
});

export const queueFullReindex: RealmProcedure<
  void,
  void,
  Pick<RealmProcedureHost, 'queueReindex'>
> = defineProcedure(QUEUE_FULL_REINDEX, async (_input, _clearance, host) => {
  await host.queueReindex({ clearLastModified: true });
});

export interface InvalidateURLsInput {
  // The request's body, `{ data: { attributes: { urls } } }`, as JSON, or
  // why it isn't JSON.
  body: { json: unknown } | { unreadable: string };
}

// The URLs are re-indexed as if each had been written, together with what
// depends on them, and the realm's subscribers are told what the pass
// invalidated. Each URL must be in the realm; a body that names none, or any
// that isn't one, is refused whole (`invalid-input`).
export const invalidateURLs: RealmProcedure<
  InvalidateURLsInput,
  void,
  Pick<RealmProcedureHost, 'paths' | 'invalidateIndex'>
> = defineProcedure(INVALIDATE_URLS, invalidate);

async function invalidate(
  { body }: InvalidateURLsInput,
  clearance: Clearance,
  host: Pick<RealmProcedureHost, 'paths' | 'invalidateIndex'>,
): Promise<void | Refusal> {
  if ('unreadable' in body) {
    return invalidInput(
      clearance,
      `The request body was not json: ${body.unreadable}`,
    );
  }
  // JSON `null` parses, but has no `data` to read the urls from.
  let json = body.json as {
    data?: { attributes?: { urls?: unknown } };
  } | null;
  let rawURLs = json?.data?.attributes?.urls;
  if (rawURLs === undefined) {
    return invalidInput(clearance, `The request body was missing urls`);
  }
  if (!Array.isArray(rawURLs)) {
    return invalidInput(clearance, `urls must be an array of URL strings`);
  }

  let seen = new Set<string>();
  let urls: URL[] = [];
  for (let rawURL of rawURLs) {
    if (typeof rawURL !== 'string') {
      return invalidInput(clearance, `urls must be an array of URL strings`);
    }
    let parsedURL: URL;
    try {
      parsedURL = new URL(rawURL);
    } catch (e: any) {
      return invalidInput(
        clearance,
        `urls contains an invalid URL: ${rawURL} (${e.message})`,
      );
    }
    if (!host.paths.inRealm(parsedURL)) {
      return invalidInput(clearance, `URL is not in realm: ${parsedURL.href}`);
    }
    if (!seen.has(parsedURL.href)) {
      seen.add(parsedURL.href);
      urls.push(parsedURL);
    }
  }

  await host.invalidateIndex(urls, clearance.effectiveUser ?? null);
}
