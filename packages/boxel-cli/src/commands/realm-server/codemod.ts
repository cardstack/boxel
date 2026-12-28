import type { Command } from 'commander';
import { cliLog } from '../../lib/cli-log.ts';
import { FG_GREEN, RESET } from '../../lib/colors.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { operatorRequest } from '../../lib/seed-auth.ts';

// `boxel realm-server codemod`: the BXL codemod's dry run, which reports on a
// realm's definitions and changes none of its files. Authorized with the realm
// secret seed.

export interface CodemodDryRunOptions {
  realmServerUrl: string;
  realmSecretSeed: string;
  // The realm to run, or every realm on the server.
  realms: { realmURL: string } | { all: true };
  fetch?: typeof globalThis.fetch;
}

export interface CodemodDryRunStarted {
  realms: number;
  jobIds: number[];
}

// Queues the dry runs, and answers without waiting for them.
export async function startCodemodDryRuns(
  options: CodemodDryRunOptions,
): Promise<CodemodDryRunStarted> {
  let { url, response } = await operatorRequest(
    options,
    'codemod',
    '_codemod/dry-runs',
    'POST',
    options.realms,
  );
  if (!response.ok) {
    let body = await response.text().catch(() => '');
    throw new Error(
      `POST ${url} answered HTTP ${response.status}: ${body.slice(0, 300)}`,
    );
  }
  return (await response.json()) as CodemodDryRunStarted;
}

interface DryRunCliOptions {
  realmServer: string;
  realm?: string;
  all?: boolean;
  json?: boolean;
}

async function dryRun({
  realmServer,
  realm,
  all,
  json,
}: DryRunCliOptions): Promise<void> {
  if (Boolean(realm) === Boolean(all)) {
    throw new Error('Name one realm with --realm, or pass --all');
  }
  let realmSecretSeed = await resolveRealmSecretSeed(true);
  if (!realmSecretSeed) {
    throw new Error('A realm secret seed is required');
  }
  let started = await startCodemodDryRuns({
    realmServerUrl: realmServer,
    realmSecretSeed,
    realms: realm ? { realmURL: realm } : { all: true },
  });
  if (json) {
    cliLog.output(JSON.stringify(started, null, 2));
  } else {
    console.log(
      `${FG_GREEN}Queued a dry run of ${started.realms} realm(s).${RESET} Each one's outcome is stored in its realm_codemods row.`,
    );
  }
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
    .action(async (options: DryRunCliOptions) => {
      try {
        await dryRun(options);
      } catch (e) {
        console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
    });
}
