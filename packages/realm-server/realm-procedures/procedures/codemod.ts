// The BXL codemod's operator procedure: starting its dry run, which reports on
// a realm and changes none of its files. The work of
// `POST /_codemod/dry-runs`, which only an operator with an operator token for
// `codemod` calls.

import { ensureTrailingSlash, param, query } from '@cardstack/runtime-common';
import { enqueueCodemodDryRuns } from '@cardstack/runtime-common/jobs/codemod-dry-run';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import {
  jsonObjectOf,
  operatorAnswer,
  type OperatorAnswer,
  type OperatorBody,
} from './system-keys.ts';

export const startCodemodDryRunsDescriptor: ServerDescriptor<'service'> = {
  name: 'startCodemodDryRuns',
  level: 'write',
  target: 'server',
  posture: {
    callers: 'service',
    service: { name: 'operator', scope: 'codemod' },
  },
};

// The body is `{ "realmURL": "…" }` for one realm, or `{ "all": true }`.
export type StartCodemodDryRunsInput = OperatorBody;

// Queues the dry runs and answers without waiting for them. Each one's outcome
// is in the realm's `realm_codemods` row. Every realm is queued when all are
// asked for: the job records why it skips one.
export const startCodemodDryRuns: ServerProcedure<
  StartCodemodDryRunsInput,
  OperatorAnswer,
  'service',
  Pick<RealmServerDeps, 'dbAdapter' | 'queue'>
> = defineProcedure(
  startCodemodDryRunsDescriptor,
  async ({ body }, _c, { dbAdapter, queue }) =>
    await operatorAnswer(async () => {
      let { realmURL, all } = jsonObjectOf(body);
      let isOne = typeof realmURL === 'string' && all === undefined;
      if (!isOne && !(all === true && realmURL === undefined)) {
        return {
          status: 400,
          body: {
            errors: ['name one realm as "realmURL", or send "all": true'],
          },
        };
      }
      let rows = (await query(dbAdapter, [
        'SELECT url FROM realm_registry',
        ...(isOne
          ? ['WHERE url =', param(ensureTrailingSlash(realmURL))]
          : ['ORDER BY url']),
      ])) as { url: string }[];
      if (isOne && rows.length === 0) {
        return {
          status: 404,
          body: { errors: [`${realmURL} is not a realm on this server`] },
        };
      }
      let jobIds = await enqueueCodemodDryRuns(
        queue,
        rows.map(({ url }) => url),
      );
      return { status: 202, body: { realms: rows.length, jobIds } };
    }),
);
