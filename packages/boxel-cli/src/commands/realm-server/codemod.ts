import type { Command } from 'commander';
import { cliLog } from '../../lib/cli-log.ts';
import { FG_GREEN, RESET } from '../../lib/colors.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { operatorRequest } from '../../lib/seed-auth.ts';

// `boxel realm-server codemod`: the BXL codemod's dry run, which reports on a
// realm's definitions and changes none of its files, and the release of that
// report to the people who administer the realm. Authorized with the realm
// secret seed.

export interface CodemodOptions {
  realmServerUrl: string;
  realmSecretSeed: string;
  // One realm, or every realm on the server.
  realms: { realmURL: string } | { all: true };
  fetch?: typeof globalThis.fetch;
}

export interface CodemodDryRunStarted {
  realms: number;
  jobIds: number[];
}

export interface CodemodNoticesReleased {
  released: number;
  alreadyReleased: number;
}

// Queues the dry runs, and answers without waiting for them.
export async function startCodemodDryRuns(
  options: CodemodOptions,
): Promise<CodemodDryRunStarted> {
  return await post(options, '_codemod/dry-runs');
}

// Shows each realm's administrators its report, and starts the notice period of
// each realm that will be converted.
export async function releaseCodemodNotices(
  options: CodemodOptions,
): Promise<CodemodNoticesReleased> {
  return await post(options, '_codemod/notice-releases');
}

async function post<T>(options: CodemodOptions, path: string): Promise<T> {
  let { url, response } = await operatorRequest(
    options,
    'codemod',
    path,
    'POST',
    options.realms,
  );
  if (!response.ok) {
    let body = await response.text().catch(() => '');
    throw new Error(
      `POST ${url} answered HTTP ${response.status}: ${body.slice(0, 300)}`,
    );
  }
  return (await response.json()) as T;
}

interface CodemodCliOptions {
  realmServer: string;
  realm?: string;
  all?: boolean;
  json?: boolean;
}

async function run<T>(
  { realmServer, realm, all, json }: CodemodCliOptions,
  call: (options: CodemodOptions) => Promise<T>,
  describe: (answer: T) => string,
): Promise<void> {
  if (Boolean(realm) === Boolean(all)) {
    throw new Error('Name one realm with --realm, or pass --all');
  }
  let realmSecretSeed = await resolveRealmSecretSeed(true);
  if (!realmSecretSeed) {
    throw new Error('A realm secret seed is required');
  }
  let answer = await call({
    realmServerUrl: realmServer,
    realmSecretSeed,
    realms: realm ? { realmURL: realm } : { all: true },
  });
  if (json) {
    cliLog.output(JSON.stringify(answer, null, 2));
  } else {
    console.log(describe(answer));
  }
}

function exitWithError(e: unknown): never {
  console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

export function registerCodemodCommand(realmServer: Command): void {
  let codemod = realmServer
    .command('codemod')
    .description(
      'Run the codemod that rewrites JavaScript computed fields as BXL',
    );

  codemod
    .command('dry-run')
    .description(
      "Queue a dry run of one realm or of every realm, which stores a report and changes none of the realm's files",
    )
    .requiredOption('--realm-server <url>', 'The realm server to run it on')
    .option('--realm <url>', 'The realm to run')
    .option('--all', 'Run every realm on the server')
    .option('--json', 'Output JSON')
    .action(async (options: CodemodCliOptions) => {
      try {
        await run(
          options,
          startCodemodDryRuns,
          ({ realms }) =>
            `${FG_GREEN}Queued a dry run of ${realms} realm(s).${RESET} Each one's outcome is stored in its realm_codemods row.`,
        );
      } catch (e) {
        exitWithError(e);
      }
    });

  codemod
    .command('release-notices')
    .description(
      "Show the people who administer a realm, or every realm with something to report, the dry run's report, and start the notice period of each realm that will be converted",
    )
    .requiredOption('--realm-server <url>', 'The realm server to run it on')
    .option('--realm <url>', 'The realm whose notice to release')
    .option(
      '--all',
      'Release the notice of every realm with something to report',
    )
    .option('--json', 'Output JSON')
    .action(async (options: CodemodCliOptions) => {
      try {
        await run(
          options,
          releaseCodemodNotices,
          ({ released, alreadyReleased }) =>
            `${FG_GREEN}Released the notices of ${released} realm(s).${RESET} ${alreadyReleased} were out already.`,
        );
      } catch (e) {
        exitWithError(e);
      }
    });
}
