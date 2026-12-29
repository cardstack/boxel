// The BXL codemod's operator procedure: starting its dry run, which reports on
// a realm and changes none of its files. The work of
// `POST /_codemod/dry-runs`, which only an operator with an operator token for
// `codemod` calls.

import { ensureTrailingSlash, param, query } from '@cardstack/runtime-common';
import { enqueueCodemodDryRuns } from '@cardstack/runtime-common/jobs/codemod-dry-run';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { notFound } from '../work-refusals.ts';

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
