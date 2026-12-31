// The BXL codemod's operator procedures, which only an operator with an
// operator token for `codemod` calls: starting its dry run, which reports on a
// realm and changes none of its files (`POST /_codemod/dry-runs`), and
// starting, pausing, resuming and canceling a batch, which converts realms
// (`/_codemod/batches`).

import { ensureTrailingSlash, param, query } from '@cardstack/runtime-common';
import {
  helperRealmsFirst,
  nextRealmsToConvert,
} from '@cardstack/runtime-common/codemod-batch-realms';
import { enqueueCodemodBatchAdvance } from '@cardstack/runtime-common/jobs/codemod-batch';
import { enqueueCodemodDryRuns } from '@cardstack/runtime-common/jobs/codemod-dry-run';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { conflict, notFound } from '../work-refusals.ts';

export const startCodemodDryRunsDescriptor: ServerDescriptor<'service'> = {
  name: 'startCodemodDryRuns',
  level: 'write',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'codemod' },
  },
};

// One realm, or every realm on the server.
export type StartCodemodDryRunsInput = { realmURL: string } | { all: true };

export interface CodemodDryRunsStarted {
  // How many realms were queued.
  realms: number;
  // The jobs they were queued in, which may hold other realms too.
  jobIds: number[];
}

// Queues the dry runs and answers without waiting for them. Each one's outcome
// is in the realm's `realm_codemods` row. Every realm is queued when all are
// asked for: the job records why it skips one.
export const startCodemodDryRuns: ServerProcedure<
  StartCodemodDryRunsInput,
  CodemodDryRunsStarted,
  'service',
  Pick<RealmServerDeps, 'dbAdapter' | 'queue'>
> = defineProcedure(
  startCodemodDryRunsDescriptor,
  async (input, { requester }, { dbAdapter, queue }) => {
    let named = 'realmURL' in input ? input.realmURL : undefined;
    let rows = (await query(dbAdapter, [
      'SELECT url FROM realm_registry',
      ...(named === undefined
        ? ['ORDER BY url']
        : ['WHERE url =', param(ensureTrailingSlash(named))]),
    ])) as { url: string }[];
    if (named !== undefined && rows.length === 0) {
      return notFound(requester, `${named} is not a realm on this server`);
    }
    let jobIds = await enqueueCodemodDryRuns(
      queue,
      rows.map(({ url }) => url),
      { goFirst: named !== undefined },
    );
    return { realms: rows.length, jobIds };
  },
);

// How long a realm's owner must have had its report before the realm is
// converted, unless the environment says otherwise.
const DEFAULT_NOTICE_PERIOD_DAYS = 14;

export function noticePeriodMs(): number {
  let configured = process.env.CODEMOD_NOTICE_PERIOD_DAYS;
  let days = configured ? Number(configured) : DEFAULT_NOTICE_PERIOD_DAYS;
  if (!Number.isFinite(days) || days < 0) {
    throw new Error(
      `CODEMOD_NOTICE_PERIOD_DAYS must be a number of days, not ${configured}`,
    );
  }
  return days * 24 * 60 * 60 * 1000;
}

export const startCodemodBatchDescriptor: ServerDescriptor<'service'> = {
  name: 'startCodemodBatch',
  level: 'write',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'codemod' },
  },
};

export interface StartCodemodBatchInput {
  // The realms to convert, or how many of the ones that are ready.
  realms: string[] | { next: number };
  // How many realms to have under way at once.
  atOnce: number;
  // Converts these realms even when their owners haven't had their reports for
  // the notice period, for where there is no one to notify.
  waiveNotice: boolean;
  // Converts again the files whose owners put them back.
  includeReverted: boolean;
}

export interface CodemodBatchStarted {
  batchId: number | null;
  // In the order they are started. Empty when none is ready, and then no batch
  // is.
  realmURLs: string[];
}

// Starts a batch and answers without waiting for it. Its progress is in its
// `codemod_batches` row. A realm that can't be converted is refused when its
// turn comes, and the batch goes on.
export const startCodemodBatch: ServerProcedure<
  StartCodemodBatchInput,
  CodemodBatchStarted,
  'service',
  Pick<RealmServerDeps, 'dbAdapter' | 'queue'>
> = defineProcedure(
  startCodemodBatchDescriptor,
  async (
    { realms, atOnce, waiveNotice, includeReverted },
    { requester },
    { dbAdapter, queue },
  ) => {
    let notice = { periodMs: noticePeriodMs(), waived: waiveNotice };
    let realmURLs: string[];
    if (Array.isArray(realms)) {
      let named = [...new Set(realms.map(ensureTrailingSlash))];
      let known = new Set(
        (
          (await query(dbAdapter, [
            `SELECT url FROM realm_registry WHERE url IN
               (SELECT jsonb_array_elements_text(`,
            param(JSON.stringify(named)),
            '::jsonb))',
          ])) as { url: string }[]
        ).map(({ url }) => url),
      );
      let unknown = named.filter((url) => !known.has(url));
      if (unknown.length > 0) {
        return notFound(
          requester,
          `not realms on this server: ${unknown.join(', ')}`,
        );
      }
      realmURLs = await helperRealmsFirst(dbAdapter, named);
    } else {
      realmURLs = await nextRealmsToConvert(dbAdapter, realms.next, notice);
      if (realmURLs.length === 0) {
        return { batchId: null, realmURLs: [] };
      }
    }
    let [batch] = (await query(dbAdapter, [
      `INSERT INTO codemod_batches
         (waiting, at_once, notice_period_ms, notice_waived, include_reverted)
       VALUES (`,
      param(JSON.stringify(realmURLs)),
      '::jsonb,',
      param(atOnce),
      ',',
      param(notice.periodMs),
      '::bigint,',
      param(notice.waived),
      ',',
      param(includeReverted),
      ') ON CONFLICT DO NOTHING RETURNING id',
    ])) as { id: number }[];
    if (!batch) {
      return conflict(
        requester,
        'a batch is open already: wait for it to finish, or cancel it',
      );
    }
    await enqueueCodemodBatchAdvance(queue);
    return { batchId: batch.id, realmURLs };
  },
);

export const changeCodemodBatchDescriptor: ServerDescriptor<'service'> = {
  name: 'changeCodemodBatch',
  level: 'write',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'codemod' },
  },
};

export const CODEMOD_BATCH_ACTIONS = ['pause', 'resume', 'cancel'] as const;
export type CodemodBatchAction = (typeof CODEMOD_BATCH_ACTIONS)[number];

export interface CodemodBatchChanged {
  batchId: number;
  // The realms it has started and not finished with, and how many it has yet
  // to start.
  inFlight: string[];
  waiting: number;
}

// Pauses, resumes or cancels the open batch. A realm that is being converted
// is finished either way. A canceled batch can't be paused or resumed, and one
// that paused itself keeps its reason.
export const changeCodemodBatch: ServerProcedure<
  CodemodBatchAction,
  CodemodBatchChanged,
  'service',
  Pick<RealmServerDeps, 'dbAdapter' | 'queue'>
> = defineProcedure(
  changeCodemodBatchDescriptor,
  async (action, { requester }, { dbAdapter, queue }) => {
    let change = {
      pause: `paused_reason = COALESCE(paused_reason, 'operator')`,
      resume: 'paused_reason = NULL',
      cancel: `paused_reason = 'canceled', waiting = '[]'::jsonb`,
    }[action];
    let [batch] = (await query(dbAdapter, [
      `UPDATE codemod_batches SET ${change} WHERE finished_at IS NULL`,
      ...(action === 'cancel'
        ? []
        : [`AND paused_reason IS DISTINCT FROM 'canceled'`]),
      'RETURNING id, in_flight, waiting',
    ])) as {
      id: number;
      in_flight: { realmURL: string }[];
      waiting: string[];
    }[];
    if (!batch) {
      let open = await query(dbAdapter, [
        'SELECT 1 FROM codemod_batches WHERE finished_at IS NULL',
      ]);
      return open.length > 0
        ? conflict(requester, 'the open batch is canceled')
        : notFound(requester, 'no batch is open');
    }
    // A resumed batch starts its next realm, and a canceled one with nothing
    // under way is finished.
    await enqueueCodemodBatchAdvance(queue);
    return {
      batchId: batch.id,
      inFlight: batch.in_flight.map(({ realmURL }) => realmURL),
      waiting: batch.waiting.length,
    };
  },
);
