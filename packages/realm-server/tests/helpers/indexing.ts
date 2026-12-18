import type { MatrixEvent } from '@cardstack/base/matrix-event';
import { findRealmEvent, waitUntil } from './index.ts';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { trimJsonExtension } from '@cardstack/runtime-common';
import type { DBAdapter, Expression, Realm } from '@cardstack/runtime-common';
import { every, param, query } from '@cardstack/runtime-common';
import { laneFamilyPredicate } from '@cardstack/runtime-common/jobs/lane-family';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import type {
  IncrementalIndexEventContent,
  IncrementalIndexInitiationContent,
} from '@cardstack/base/matrix-event';
import { validate as uuidValidate } from 'uuid';

// The expectation for a write whose handler never reads the
// `X-Boxel-Client-Request-Id` header — the delete path, whose event omits the
// key. It is satisfied by an absent key and by an explicit `null` alike, so it
// stays a true statement about that path whichever way the field is spelled.
export const ABSENT_OR_NULL_CLIENT_REQUEST_ID: unique symbol = Symbol(
  'absent-or-null-client-request-id',
);

interface IncrementalIndexEventTestContext {
  assert: Assert;
  getMessagesSince: (since: number) => Promise<MatrixEvent[]>;
  realm: string;
  // What the incremental event must carry as `clientRequestId`: a string is
  // the write's `X-Boxel-Client-Request-Id` echoed back verbatim, `null` is a
  // handler that read the header and found none, and the sentinel above is a
  // handler that never reads it. Required, so each caller states which of the
  // three the write it makes produces.
  clientRequestId: string | null | typeof ABSENT_OR_NULL_CLIENT_REQUEST_ID;
  // What the event must carry as `versions`. `'written'` is a write that
  // stored bytes, so the event names a version for exactly the URL it wrote —
  // the hash itself varies with the fixture, so the check is that the key set
  // matches and the value is a non-empty string. `'absent'` is a request that
  // stored none, which is every delete. A record pins the hashes exactly, for
  // a caller that computed them from the bytes on disk.
  //
  // Required for the same reason `clientRequestId` is: absent, present-but-
  // empty and populated are three different statements about the write, and a
  // helper that defaulted would let a regression that stopped reporting
  // versions altogether pass every caller here.
  versions: 'written' | 'absent' | Record<string, string>;
  type?: string;
  timeout?: number;
}

export async function waitForIncrementalIndexEvent(
  getMessagesSince: (since: number) => Promise<MatrixEvent[]>,
  since: number,
  timeout = 5000,
) {
  // The initiation and completion events are broadcast without await
  // ordering (see Realm#sendIndexInitiationEvent + broadcastIncrementalInvalidationEvent),
  // so matrix sync can surface them in either order. Wait until BOTH are
  // visible so callers that re-fetch and assert on each event don't race.
  let lastSeenInitiation = false;
  let lastSeenIncremental = false;
  await waitUntil(
    async () => {
      let matrixMessages = await getMessagesSince(since);
      let sawInitiation = false;
      let sawIncremental = false;
      for (let m of matrixMessages) {
        if (
          m.type !== APP_BOXEL_REALM_EVENT_TYPE ||
          m.content.eventName !== 'index'
        ) {
          continue;
        }
        if (m.content.indexType === 'incremental-index-initiation') {
          sawInitiation = true;
        } else if (m.content.indexType === 'incremental') {
          sawIncremental = true;
        }
        if (sawInitiation && sawIncremental) {
          return true;
        }
      }
      lastSeenInitiation = sawInitiation;
      lastSeenIncremental = sawIncremental;
      return false;
    },
    {
      timeout,
      timeoutMessage: () =>
        `incremental index events not both received (initiation=${lastSeenInitiation}, incremental=${lastSeenIncremental}, since=${since})`,
    },
  );
}

export async function expectIncrementalIndexEvent(
  url: string, // <>.gts OR <>.json OR <>.* OR <>/
  since: number,
  opts: IncrementalIndexEventTestContext,
) {
  let {
    assert,
    getMessagesSince,
    realm,
    clientRequestId,
    versions,
    type,
    timeout,
  } = opts;

  type = type ?? 'CardDef';

  let endsWithSlash = url.endsWith('/'); // new card def is being created
  let hasExtension = /\.[^/]+$/.test(url);

  if (!hasExtension && !endsWithSlash) {
    throw new Error('Invalid file path');
  }
  await waitForIncrementalIndexEvent(getMessagesSince, since, timeout);

  let messages = await getMessagesSince(since);
  let incrementalIndexInitiationEventContent = findRealmEvent(
    messages,
    'index',
    'incremental-index-initiation',
  )?.content as IncrementalIndexInitiationContent;

  let incrementalEventContent = findRealmEvent(messages, 'index', 'incremental')
    ?.content as IncrementalIndexEventContent;

  let targetUrl = url;
  if (endsWithSlash) {
    let maybeLocalId = incrementalEventContent.invalidations[0]
      .split('/')
      .pop();
    // check if the card identifier is a UUID
    assert.true(uuidValidate(maybeLocalId!), 'card identifier is a UUID');
    assert.strictEqual(
      incrementalEventContent.invalidations[0],
      `${realm}${type}/${maybeLocalId}`,
    );
    targetUrl = `${realm}${type}/${maybeLocalId}.json`;
  }

  // For instances, the updatedFile includes .json extension but invalidations don't
  // For source files, both updatedFile and invalidations include the full path with extension
  let invalidation = targetUrl.endsWith('.json')
    ? trimJsonExtension(targetUrl)
    : targetUrl;

  if (!incrementalIndexInitiationEventContent || !incrementalEventContent) {
    let realmEventSummary = messages
      .filter((m) => m.type === APP_BOXEL_REALM_EVENT_TYPE)
      .map((m) => ({
        eventName: (m.content as { eventName?: string })?.eventName,
        indexType: (m.content as { indexType?: string })?.indexType,
        updatedFile: (m.content as { updatedFile?: string })?.updatedFile,
        invalidations: (m.content as { invalidations?: string[] })
          ?.invalidations,
        originServerTs: m.origin_server_ts,
      }));
    console.error(
      `[expectIncrementalIndexEvent] missing event(s) for url=${url} since=${since} realm=${realm}. ` +
        `initiationPresent=${Boolean(
          incrementalIndexInitiationEventContent,
        )} incrementalPresent=${Boolean(
          incrementalEventContent,
        )}. realm events seen (${realmEventSummary.length}): ` +
        JSON.stringify(realmEventSummary),
    );
    if (!incrementalIndexInitiationEventContent) {
      throw new Error('Incremental index initiation event not found');
    }
    throw new Error('Incremental event content not found');
  }
  assert.deepEqual(incrementalIndexInitiationEventContent, {
    eventName: 'index',
    indexType: 'incremental-index-initiation',
    updatedFile: targetUrl,
    realmURL: realm,
  });

  let expectedIncrementalContent: any = {
    eventName: 'index',
    indexType: 'incremental',
    invalidations: [invalidation],
    realmURL: realm,
  };

  let actualContent = { ...incrementalEventContent };
  if (clientRequestId === ABSENT_OR_NULL_CLIENT_REQUEST_ID) {
    assert.ok(
      actualContent.clientRequestId == null,
      `incremental event carries no client request id (got ${JSON.stringify(
        actualContent.clientRequestId,
      )})`,
    );
  } else {
    assert.strictEqual(
      actualContent.clientRequestId,
      clientRequestId,
      `incremental event carries clientRequestId ${JSON.stringify(
        clientRequestId,
      )}`,
    );
  }
  delete actualContent.clientRequestId;
  // The committed realm generation varies with the fixture's indexing
  // history; assert its shape and compare the rest exactly.
  if (actualContent.generation !== undefined) {
    let hasPositiveGeneration =
      typeof actualContent.generation === 'number' &&
      actualContent.generation > 0;
    assert.true(
      hasPositiveGeneration,
      `incremental event carries a positive generation: ${actualContent.generation}`,
    );
    delete actualContent.generation;
  }
  // Which adoption chains a pass touches depends on the fixture's card
  // content, so assert that the pass reported them at all — a subscriber
  // falls back to an unconditional re-run without them — and let the callers
  // that know their fixture's types check the membership.
  assert.true(
    Array.isArray(actualContent.invalidatedTypes),
    'incremental event carries the types its pass touched',
  );
  delete actualContent.invalidatedTypes;

  // The post-write version of each card the request wrote directly. Compared
  // here rather than left to the structural comparison below, because the hash
  // is a function of the fixture's bytes and only a caller that computed it can
  // state it — so the shared check is over the key set, which the caller's own
  // `url` already determines.
  if (versions === 'absent') {
    assert.strictEqual(
      actualContent.versions,
      undefined,
      'the request stored no bytes, so the event names no versions',
    );
  } else if (versions === 'written') {
    assert.deepEqual(
      Object.keys(actualContent.versions ?? {}),
      [invalidation],
      'the event names a version for exactly the url this write stored',
    );
    let reported = actualContent.versions?.[invalidation];
    assert.true(
      typeof reported === 'string' && reported.length > 0,
      `the version for ${invalidation} is a non-empty string: ${JSON.stringify(
        reported,
      )}`,
    );
  } else {
    assert.deepEqual(
      actualContent.versions,
      versions,
      'the event names the versions the caller computed from the stored bytes',
    );
  }
  delete actualContent.versions;

  assert.deepEqual(actualContent, expectedIncrementalContent);
  return incrementalEventContent;
}

export interface PrerenderedHtmlRow {
  url: string;
  type: 'instance' | 'file';
  isolated_html: string | null;
  head_html: string | null;
  atom_html: string | null;
  embedded_html: Record<string, string> | null;
  fitted_html: Record<string, string> | null;
  markdown: string | null;
  deps: string[] | null;
  generation: number;
  is_deleted: boolean | null;
  error_doc: unknown | null;
  diagnostics: Record<string, unknown> | null;
  captures: Record<string, unknown> | null;
}

// Fetch a production `prerendered_html` row for assertions. Returns
// undefined when the URL has no row of that type (e.g. HTML that has not
// been rendered).
export async function prerenderedHtmlRowFor(
  dbAdapter: DBAdapter,
  url: string,
  type: 'instance' | 'file' = 'instance',
): Promise<PrerenderedHtmlRow | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT * FROM prerendered_html WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
  ] as Expression)) as unknown as PrerenderedHtmlRow[];
  return rows[0];
}

// The highest prerender_html job id currently on the realm's HTML channel, in
// any of its lanes
// (0 when the channel is empty). Capture this BEFORE a write, then pass it to
// settlePrerenderHtmlJobs as `afterJobId`. The index pass enqueues the
// prerender_html job fire-and-forget, so a settle that runs before that row is
// inserted would see only the already-resolved jobs left by earlier work (the
// fixture build settles its own jobs to `resolved`), find them all settled,
// and return before the new job exists — leaving it free to run and reseed
// caches afterward. Gating the settle on a job newer than this baseline closes
// that window.
export async function maxPrerenderHtmlJobId(
  dbAdapter: DBAdapter,
  realmURL: string | URL,
): Promise<number> {
  let concurrencyGroup = `prerender-html:${typeof realmURL === 'string' ? realmURL : realmURL.href}`;
  let rows = (await query(dbAdapter, [
    `SELECT COALESCE(MAX(id), 0)::int AS max_id FROM jobs WHERE`,
    ...laneFamilyPredicate(concurrencyGroup),
  ] as Expression)) as { max_id: number }[];
  return rows[0]?.max_id ?? 0;
}

// Ids of a realm's prerender-html jobs that rejected.
//
// A rejection never reaches the batch swap, so no row lands in
// `prerendered_html` and the published-HTML readiness predicate stays false
// for good. Anything polling that readiness would otherwise spend its entire
// budget on a render that has already failed, and report a stage name rather
// than the job that failed. Checking this alongside such a poll turns that
// into an immediate, named failure.
export async function rejectedPrerenderHtmlJobIds(
  dbAdapter: DBAdapter,
  realmURL: string | URL,
): Promise<number[]> {
  let concurrencyGroup = `prerender-html:${typeof realmURL === 'string' ? realmURL : realmURL.href}`;
  let rows = (await query(dbAdapter, [
    `SELECT j.id FROM jobs j WHERE j.status = 'rejected' AND`,
    ...laneFamilyPredicate(concurrencyGroup, 'j'),
  ] as Expression)) as { id: number }[];
  return rows.map((row) => row.id);
}

// Writes `files` in one commit, then waits for the `prerender_html` job that
// commit starts. `write()` waits for the index pass but not for that job, and
// the job reads each written file through the `card+source` route and can load
// a module. A test that counts reads, compiles or cache hits after a write uses
// this, so that work does not land in what it counts.
//
// One commit starts one render job, so a job newer than the baseline taken
// before the commit is that job. Separate writes would each start their own
// job, inserted without being awaited, and a settle could see the first job
// resolved before the last one exists.
export async function writeAndSettlePrerenderHtml(
  dbAdapter: DBAdapter,
  realm: Realm,
  files: Record<string, string>,
): Promise<void> {
  let baseline = await maxPrerenderHtmlJobId(dbAdapter, realm.url);
  await realm.writeMany(new Map(Object.entries(files)));
  await settlePrerenderHtmlJobs(dbAdapter, realm.url, {
    afterJobId: baseline,
  });
}

// HTML lands on its own channel: the index pass fires a `prerender_html`
// job (fire-and-forget) and completes without waiting for it, so a test
// that writes and then asserts prerendered HTML must settle that channel
// first. Waits until the realm's `prerender-html:<realm>` lane family — its
// exclusive lane and every writer's lane — has no unfulfilled jobs and no
// active reservations, and fails
// loudly if any of its jobs rejected — a broken render should fail the
// test, not silently satisfy the wait.
//
// Pass `afterJobId` (a baseline from maxPrerenderHtmlJobId captured before the
// triggering write) when the point of settling is to wait for a job a specific
// write just spawned: the settle then also holds until a job newer than the
// baseline is visible, so the fire-and-forget enqueue can't be missed.
export async function settlePrerenderHtmlJobs(
  dbAdapter: DBAdapter,
  realmURL: string | URL,
  opts?: { timeout?: number; afterJobId?: number },
): Promise<void> {
  let concurrencyGroup = `prerender-html:${typeof realmURL === 'string' ? realmURL : realmURL.href}`;
  let afterJobId = opts?.afterJobId;
  let lastState = '';
  await waitUntil(
    async () => {
      // id/status/active_reservations drive the wait; the two ages are what
      // the timeout message needs to be actionable, and both are readable in
      // a test process. `job_progress` is not: it is populated by the
      // standalone worker-manager's event sink, and tests construct their
      // Worker without a `reportProgress`, so per-file render progress simply
      // does not exist here. Neither does an expired lease — a from-scratch
      // render's reservation is held for FROM_SCRATCH_JOB_TIMEOUT_SEC, orders
      // of magnitude beyond any settle budget — so lease expiry can't
      // discriminate anything either.
      //
      // What the ages do separate: reservation_age_sec near the wait's own
      // budget is a worker that claimed the job and is still inside the
      // render. A row with no reservation whose job_age_sec keeps climbing is
      // a job queued behind another holder of the channel, never claimed.
      let rows = (await query(dbAdapter, [
        `SELECT j.id, j.status,
           EXTRACT(EPOCH FROM (NOW() - j.created_at))::int AS job_age_sec,
           (SELECT COUNT(*)::int FROM job_reservations r
             WHERE r.job_id = j.id AND r.completed_at IS NULL) AS active_reservations,
           (SELECT MAX(EXTRACT(EPOCH FROM (NOW() - r.created_at)))::int
              FROM job_reservations r
             WHERE r.job_id = j.id AND r.completed_at IS NULL) AS reservation_age_sec
         FROM jobs j WHERE`,
        ...laneFamilyPredicate(concurrencyGroup, 'j'),
      ] as Expression)) as {
        id: number;
        status: string;
        job_age_sec: number;
        active_reservations: number;
        reservation_age_sec: number | null;
      }[];
      let rejected = rows.filter((row) => row.status === 'rejected');
      if (rejected.length > 0) {
        throw new Error(
          `prerender_html job(s) rejected for ${concurrencyGroup}: ${rejected
            .map((row) => row.id)
            .join(', ')}`,
        );
      }
      lastState = JSON.stringify(rows);
      if (afterJobId != null && !rows.some((row) => row.id > afterJobId!)) {
        // The write's job hasn't landed on the channel yet — keep waiting so we
        // don't settle on stale, already-resolved rows.
        return false;
      }
      return rows.every(
        (row) => row.status === 'resolved' && row.active_reservations === 0,
      );
    },
    {
      timeout: opts?.timeout ?? 30000,
      interval: 50,
      timeoutMessage: () =>
        `waiting for prerender_html jobs to settle for ${concurrencyGroup}; ` +
        `last state (a reservation_age_sec near this wait's budget is a worker still inside the render; ` +
        `a null reservation_age_sec with a climbing job_age_sec is a job that was never claimed): ` +
        lastState,
    },
  );
}

// The generation the realm's index channel is at — the value a fresh
// `prerendered_html` row's `generation` should equal.
export async function currentRealmGeneration(
  dbAdapter: DBAdapter,
  realmURL: string | URL,
): Promise<number | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT current_generation FROM realm_generations WHERE`,
    ...every([
      [
        'realm_url =',
        param(typeof realmURL === 'string' ? realmURL : realmURL.href),
      ],
    ]),
  ] as Expression)) as { current_generation: number }[];
  return rows[0]?.current_generation;
}

// The effective dependency graph for a row spans both channels — the index
// visit's edges on `boxel_index.deps` plus the edges only the format renders
// discover on `prerendered_html.deps` — matching what the invalidation
// fan-out consults. Settles the row's realm's prerender channel first (the
// render edges land when its fire-and-forget job completes), then returns
// the union.
export async function depsForIndexEntry(
  dbAdapter: DBAdapter,
  url: string,
  type: 'instance' | 'file' = 'instance',
): Promise<string[]> {
  let parseDeps = (rawDeps: string[] | string | null | undefined): string[] => {
    if (Array.isArray(rawDeps)) {
      return rawDeps;
    }
    if (typeof rawDeps === 'string') {
      return JSON.parse(rawDeps) as string[];
    }
    return [];
  };
  let indexRows = (await query(dbAdapter, [
    `SELECT deps, realm_url FROM boxel_index WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
    `ORDER BY generation DESC LIMIT 1`,
  ] as Expression)) as {
    deps: string[] | string | null;
    realm_url: string;
  }[];
  if (indexRows[0]?.realm_url) {
    await settlePrerenderHtmlJobs(dbAdapter, indexRows[0].realm_url);
  }
  let htmlRows = (await query(dbAdapter, [
    `SELECT deps FROM prerendered_html WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
  ] as Expression)) as { deps: string[] | string | null }[];
  return [
    ...new Set([
      ...parseDeps(indexRows[0]?.deps),
      ...parseDeps(htmlRows[0]?.deps),
    ]),
  ];
}

export async function indexedAtForIndexEntry(
  dbAdapter: DBAdapter,
  url: string,
  type: 'instance' | 'file' = 'instance',
): Promise<string | null> {
  let rows = (await query(dbAdapter, [
    `SELECT indexed_at FROM boxel_index WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
    `ORDER BY generation DESC LIMIT 1`,
  ] as Expression)) as { indexed_at: string | number | null }[];
  let value = rows[0]?.indexed_at ?? null;
  if (value == null) {
    return null;
  }
  return String(value);
}

export async function typeForIndexEntry(
  dbAdapter: DBAdapter,
  url: string,
): Promise<string | null> {
  let rows = (await query(dbAdapter, [
    `SELECT type FROM boxel_index WHERE`,
    ...every([['url =', param(url)]]),
    `ORDER BY generation DESC LIMIT 1`,
  ] as Expression)) as { type: string }[];
  return rows[0]?.type ?? null;
}

// Effective error state spans both channels: index-pass failures live on
// `boxel_index.error_doc`, render failures on `prerendered_html.error_doc`
// (the latter counting only at-or-above the index row's generation, matching
// the read path). Settles the realm's prerender channel first so the render
// verdict is final.
export async function errorDocForIndexEntry(
  dbAdapter: DBAdapter,
  url: string,
  type: 'instance' | 'file' = 'instance',
): Promise<{ hasError: boolean; errorDoc: unknown | null } | null> {
  let parseDoc = (raw: unknown): unknown => {
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch (_err) {
        // Keep the original string when DB driver already returns serialized JSON.
        return raw;
      }
    }
    return raw;
  };
  let rows = (await query(dbAdapter, [
    `SELECT has_error, error_doc, generation, realm_url FROM boxel_index WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
    `ORDER BY generation DESC LIMIT 1`,
  ] as Expression)) as {
    has_error: boolean | null;
    error_doc: unknown | string | null;
    generation: number;
    realm_url: string;
  }[];
  let row = rows[0];
  if (!row) {
    return null;
  }
  if (row.realm_url) {
    await settlePrerenderHtmlJobs(dbAdapter, row.realm_url);
  }
  if (row.has_error) {
    return {
      hasError: true,
      errorDoc: parseDoc(row.error_doc) ?? null,
    };
  }
  let htmlRows = (await query(dbAdapter, [
    `SELECT error_doc, generation FROM prerendered_html WHERE`,
    ...every([
      ['url =', param(url)],
      ['type =', param(type)],
    ]),
  ] as Expression)) as {
    error_doc: unknown | string | null;
    generation: number;
  }[];
  let htmlRow = htmlRows[0];
  if (htmlRow?.error_doc != null && htmlRow.generation >= row.generation) {
    return {
      hasError: true,
      errorDoc: parseDoc(htmlRow.error_doc) ?? null,
    };
  }
  return {
    hasError: false,
    errorDoc: parseDoc(row.error_doc) ?? null,
  };
}

// Holds a realm's indexing lanes with work a worker has claimed and never
// finishes, which nothing runs: every index pass for the realm queues behind
// it until the returned function lets it go. The job and the reservation that
// stops a worker claiming it land in one statement. A bare job row on its own
// would be picked up by a worker that dies on its empty args, poisoning the
// realm's next index pass, so the lane is never left holding one.
// `changedURLs` is the change set the held job's args name, for a gate that
// waits only for passes indexing particular files.
//
// At the default, system-tier priority it holds only system-tier passes: the
// queue lets a writer's own pass, published at the user-initiated tier, past a
// running system-tier job of its family. To hold a write's pass, hold at
// `userInitiatedPriority`.
export async function holdIndexingLane(
  dbAdapter: DBAdapter,
  realmURL: string,
  {
    jobType = 'incremental-index',
    workerId = 'held-lane-test-worker',
    changedURLs,
    priority = 0,
  }: {
    jobType?: string;
    workerId?: string;
    changedURLs?: string[];
    priority?: number;
  } = {},
): Promise<() => Promise<void>> {
  let args = changedURLs
    ? { changes: changedURLs.map((url) => ({ url, operation: 'update' })) }
    : {};
  let [{ id: jobId }] = (await dbAdapter.execute(
    `WITH job AS (
       INSERT INTO jobs (job_type, concurrency_group, args, status, timeout, priority)
       VALUES ($1, $2, $4::jsonb, 'unfulfilled', 7200, $5)
       RETURNING id
     ), reservation AS (
       INSERT INTO job_reservations (job_id, worker_id, locked_until)
       SELECT id, $3, NOW() + INTERVAL '7200 seconds' FROM job
     )
     SELECT id FROM job`,
    {
      bind: [
        jobType,
        indexingConcurrencyGroup(realmURL),
        workerId,
        JSON.stringify(args),
        priority,
      ],
    },
  )) as unknown as { id: string }[];
  return async () => {
    await dbAdapter.execute('DELETE FROM job_reservations WHERE job_id = $1', {
      bind: [jobId],
    });
    await dbAdapter.execute('DELETE FROM jobs WHERE id = $1', {
      bind: [jobId],
    });
    // Removing a job wakes no worker, so the queue is told there is work, as
    // publishing one tells it.
    await dbAdapter.execute('NOTIFY jobs');
  };
}
