import type { Command } from 'commander';
import { cliLog } from '../../lib/cli-log.ts';
import { FG_GREEN, FG_YELLOW, RESET } from '../../lib/colors.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { operatorRequest } from '../../lib/seed-auth.ts';

// `boxel realm-server v1-sites`: the one-time migration of v1 published sites
// to host URLs (Host Mode v2). `dry-run` reports what the migration would do
// and changes nothing; `run` moves the sites that can move, deletes their
// copies and freezes the rest. Authorized with the realm secret seed.

export interface V1SiteReport {
  publishedRealmURL: string;
  sourceRealmURL: string;
  lastPublishedAt: number | null;
  action: 'move' | 'freeze' | 'hold';
  reason: string;
  detail: string;
  hostURL?: { url: string; kind: string; isCanonical: boolean };
  copyDeleted?: boolean;
}

export interface V1SiteMigrationReport {
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  totals: { move: number; freeze: number; hold: number };
  sources: {
    sourceRealmURL: string;
    owner?: string;
    canonicalHostURL?: string;
    renderedAgain: boolean;
    sites: V1SiteReport[];
  }[];
  owners: {
    owner: string;
    moving: string[];
    frozen: string[];
    held: string[];
    message: string;
  }[];
}

export interface V1SiteMigrationRun {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  report?: V1SiteMigrationReport;
  error?: string;
}

export interface V1SitesOptions {
  realmServerUrl: string;
  realmSecretSeed: string;
  fetch?: typeof globalThis.fetch;
}

async function operatorFetch(
  options: V1SitesOptions,
  path: string,
  method: 'GET' | 'POST',
): Promise<any> {
  let { url, response } = await operatorRequest(
    options,
    'v1-site-migration',
    path,
    method,
  );
  if (!response.ok) {
    let body = await response.text().catch(() => '');
    throw new Error(
      `${method} ${url} answered HTTP ${response.status}: ${body.slice(0, 300)}`,
    );
  }
  return response.json();
}

function query(params: Record<string, string | undefined>): string {
  let search = new URLSearchParams();
  for (let [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, value);
    }
  }
  let text = search.toString();
  return text ? `?${text}` : '';
}

export async function v1SitesDryRun(
  options: V1SitesOptions & { sunsetDate?: string },
): Promise<V1SiteMigrationReport> {
  return operatorFetch(
    options,
    `_v1-site-migration${query({ sunsetDate: options.sunsetDate })}`,
    'POST',
  );
}

export async function v1SitesStatus(
  options: V1SitesOptions,
): Promise<V1SiteMigrationRun> {
  return operatorFetch(options, '_v1-site-migration', 'GET');
}

// Starts the migration on the realm server that answers. With `wait`, polls
// that server until the run finishes. Behind a load balancer a poll can reach
// another task, which reports no run of its own, so run it against one task.
export async function v1SitesRun(
  options: V1SitesOptions & {
    staggerSeconds?: number;
    sunsetDate?: string;
    wait?: boolean;
    pollIntervalMs?: number;
  },
): Promise<V1SiteMigrationRun> {
  let state = (await operatorFetch(
    options,
    `_v1-site-migration${query({
      run: 'true',
      staggerSeconds:
        options.staggerSeconds === undefined
          ? undefined
          : String(options.staggerSeconds),
      sunsetDate: options.sunsetDate,
    })}`,
    'POST',
  )) as V1SiteMigrationRun;
  while (options.wait && state.running) {
    await new Promise((resolve) =>
      setTimeout(resolve, options.pollIntervalMs ?? 5000),
    );
    state = await v1SitesStatus(options);
    if (!state.running && state.startedAt === undefined) {
      throw new Error(
        'the realm server that answered has no migration run; another task may have answered the poll',
      );
    }
  }
  return state;
}

function printReport(report: V1SiteMigrationReport): void {
  console.log(
    report.dryRun
      ? `${FG_YELLOW}Dry run: nothing was changed.${RESET}`
      : `${FG_GREEN}Migration finished.${RESET}`,
  );
  console.log(
    `Move: ${report.totals.move}  Freeze: ${report.totals.freeze}  Hold: ${report.totals.hold}`,
  );
  for (let source of report.sources) {
    console.log(`\n${source.sourceRealmURL} (owner ${source.owner ?? 'none'})`);
    if (source.canonicalHostURL) {
      console.log(`  canonical host URL: ${source.canonicalHostURL}`);
    }
    for (let site of source.sites) {
      let target = site.hostURL
        ? ` -> ${site.hostURL.url} (${site.hostURL.kind}${site.hostURL.isCanonical ? ', canonical' : ''})`
        : '';
      console.log(
        `  ${site.action.toUpperCase()} ${site.publishedRealmURL}${target} [${site.reason}]`,
      );
      console.log(`    ${site.detail}`);
    }
  }
}

interface V1SitesCliOptions {
  realmServer: string;
  sunsetDate?: string;
  staggerSeconds?: string;
  json?: boolean;
  wait?: boolean;
}

async function seedOptions(
  options: V1SitesCliOptions,
): Promise<V1SitesOptions> {
  let realmSecretSeed = await resolveRealmSecretSeed(true);
  if (!realmSecretSeed) {
    throw new Error('A realm secret seed is required');
  }
  return { realmServerUrl: options.realmServer, realmSecretSeed };
}

async function run(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

function printRun(state: V1SiteMigrationRun, json?: boolean): void {
  if (json) {
    cliLog.output(JSON.stringify(state, null, 2));
  } else if (state.running) {
    console.log(`The migration is running, since ${state.startedAt}.`);
  } else if (state.error) {
    console.log(`${FG_YELLOW}The migration failed: ${state.error}${RESET}`);
  } else if (state.report) {
    printReport(state.report);
  } else {
    console.log('No migration has run on this server.');
  }
}

export function registerV1SitesCommand(realmServer: Command): void {
  let v1Sites = realmServer
    .command('v1-sites')
    .description(
      'Migrate v1 published sites to host URLs of their source realms, or freeze the ones that cannot move',
    );

  v1Sites
    .command('dry-run')
    .description(
      'Report, per site, whether it moves or is frozen and why, the host URLs and canonical one it would create, and what to tell each owner. Changes nothing',
    )
    .requiredOption('--realm-server <url>', 'The realm server to ask')
    .option('--sunset-date <date>', 'The sunset date the owner notices give')
    .option('--json', 'Output JSON')
    .action(async (options: V1SitesCliOptions) =>
      run(async () => {
        let report = await v1SitesDryRun({
          ...(await seedOptions(options)),
          sunsetDate: options.sunsetDate,
        });
        if (options.json) {
          cliLog.output(JSON.stringify(report, null, 2));
        } else {
          printReport(report);
        }
      }),
    );

  v1Sites
    .command('run')
    .description(
      'Move every v1 site that can move, delete its copy and render its realm again, staggered. Sites that cannot move are left frozen. Safe to run again',
    )
    .requiredOption('--realm-server <url>', 'The realm server to run it on')
    .option(
      '--stagger-seconds <seconds>',
      'Seconds between two realms’ renders (default 30)',
    )
    .option('--sunset-date <date>', 'The sunset date the owner notices give')
    .option('--wait', 'Wait for the run to finish and report it')
    .option('--json', 'Output JSON')
    .action(async (options: V1SitesCliOptions) =>
      run(async () => {
        let state = await v1SitesRun({
          ...(await seedOptions(options)),
          staggerSeconds:
            options.staggerSeconds === undefined
              ? undefined
              : Number(options.staggerSeconds),
          sunsetDate: options.sunsetDate,
          wait: options.wait,
        });
        printRun(state, options.json);
      }),
    );

  v1Sites
    .command('status')
    .description('Report the migration run on the realm server that answers')
    .requiredOption('--realm-server <url>', 'The realm server to ask')
    .option('--json', 'Output JSON')
    .action(async (options: V1SitesCliOptions) =>
      run(async () => {
        printRun(await v1SitesStatus(await seedOptions(options)), options.json);
      }),
    );
}
