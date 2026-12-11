import type Koa from 'koa';
import { logger, SupportedMimeType } from '@cardstack/runtime-common';
import { setContextResponse } from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import {
  migrateV1Sites,
  type V1SiteMigrationOptions,
  type V1SiteMigrationReport,
} from '../lib/v1-site-migration.ts';

// The operator endpoints for the one-time migration of v1 published sites to
// host URLs (`lib/v1-site-migration.ts`), reached with an operator token for
// `v1-site-migration`.
//
//   POST /_v1-site-migration              a dry run: the report, changing
//                                         nothing
//   POST /_v1-site-migration?run=true     starts the migration on this
//                                         process, in the background, and
//                                         answers 202
//   GET  /_v1-site-migration              this process's run: whether it is
//                                         running, and its report once done
//
// `staggerSeconds` sets the wait between two realms' renders, and
// `sunsetDate` the date the owners' notices give for frozen sites.

const log = logger('realm-server:v1-site-migration');

interface MigrationRunState {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  report?: V1SiteMigrationReport;
  error?: string;
}

let state: MigrationRunState = { running: false };

// Test affordance: forget this process's run between tests.
export function resetV1SiteMigrationRun(): void {
  state = { running: false };
}

export function currentV1SiteMigrationRun(): MigrationRunState {
  return state;
}

async function respond(
  ctxt: Koa.Context,
  status: number,
  body: unknown,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body, null, 2), {
      status,
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}

export function handleV1SiteMigrationStatus(): (
  ctxt: Koa.Context,
  next: Koa.Next,
) => Promise<void> {
  return async function (ctxt: Koa.Context) {
    await respond(ctxt, 200, state);
  };
}

export function handleV1SiteMigration(
  args: CreateRoutesArgs,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context) {
    let params = ctxt.URL.searchParams;
    let run = params.get('run') === 'true';
    let staggerSeconds = params.get('staggerSeconds');
    if (staggerSeconds !== null && !/^\d+$/.test(staggerSeconds)) {
      await respond(ctxt, 400, {
        errors: ['staggerSeconds must be a whole number of seconds'],
      });
      return;
    }
    let opts: V1SiteMigrationOptions = {
      dryRun: !run,
      ...(staggerSeconds !== null
        ? { staggerMs: Number(staggerSeconds) * 1000 }
        : {}),
      ...(params.get('sunsetDate')
        ? { sunsetDate: params.get('sunsetDate')! }
        : {}),
    };
    let host = {
      dbAdapter: args.dbAdapter,
      matrixClient: args.matrixClient,
      reconciler: args.reconciler,
      queue: args.queue,
      hostURLResolver: args.hostURLResolver,
      hostURLDomains: args.hostURLDomains,
      domainsForPublishedRealms: args.domainsForPublishedRealms,
      realmsRootPath: args.realmsRootPath,
      serverURL: args.serverURL,
    };

    if (!run) {
      try {
        await respond(ctxt, 200, await migrateV1Sites(host, opts));
      } catch (error) {
        log.error('the v1 site migration dry run failed:', error);
        await respond(ctxt, 500, { errors: [String(error)] });
      }
      return;
    }

    if (state.running) {
      await respond(ctxt, 409, {
        errors: ['the v1 site migration is already running on this server'],
        ...state,
      });
      return;
    }
    state = { running: true, startedAt: new Date().toISOString() };
    let current = state;
    void migrateV1Sites(host, opts).then(
      (report) => {
        current.running = false;
        current.finishedAt = new Date().toISOString();
        current.report = report;
      },
      (error: unknown) => {
        log.error('the v1 site migration failed:', error);
        current.running = false;
        current.finishedAt = new Date().toISOString();
        current.error = String(error);
      },
    );
    await respond(ctxt, 202, state);
  };
}
