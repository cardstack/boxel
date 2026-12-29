import type { Command } from 'commander';
import { cliLog } from '../../lib/cli-log.ts';
import { FG_GREEN, RESET } from '../../lib/colors.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { operatorRequest } from '../../lib/seed-auth.ts';

// `boxel realm-server codemod`: the BXL codemod's dry run, which reports on a
// realm's definitions and changes none of its files, the release of that report
// to the people who administer the realm, and the batches that apply the codemod
// to realms. Authorized with the realm secret seed.

interface OperatorOptions {
  realmServerUrl: string;
  realmSecretSeed: string;
  fetch?: typeof globalThis.fetch;
}

export interface CodemodOptions extends OperatorOptions {
  // One realm, or every realm on the server.
  realms: { realmURL: string } | { all: true };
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
  return await call(options, 'POST', '_codemod/dry-runs', options.realms);
}

// Shows each realm's administrators its report, and starts the notice period of
// each realm that will be converted.
export async function releaseCodemodNotices(
  options: CodemodOptions,
): Promise<CodemodNoticesReleased> {
  return await call(
    options,
    'POST',
    '_codemod/notice-releases',
    options.realms,
  );
}

export interface CodemodBatchOptions extends OperatorOptions {
  // The realms to convert, or how many of the ones that are ready.
  realms: { realmURLs: string[] } | { next: number };
  // How many to have under way at once. One when absent.
  atOnce?: number;
  waiveNotice?: boolean;
  includeReverted?: boolean;
}

export interface CodemodBatchStarted {
  // Null when no realm was ready, and so no batch was started.
  batchId: number | null;
  realmURLs: string[];
}

// Starts a batch, and answers without waiting for it.
export async function startCodemodBatch({
  realms,
  atOnce,
  waiveNotice,
  includeReverted,
  ...options
}: CodemodBatchOptions): Promise<CodemodBatchStarted> {
  return await call(options, 'POST', '_codemod/batches', {
    ...realms,
    atOnce,
    waiveNotice,
    includeReverted,
  });
}

export interface CodemodBatchChanged {
  batchId: number;
  inFlight: string[];
  waiting: number;
}

// Pauses, resumes or cancels the open batch.
export async function changeCodemodBatch(
  options: OperatorOptions & { action: 'pause' | 'resume' | 'cancel' },
): Promise<CodemodBatchChanged> {
  return await call(options, 'PATCH', '_codemod/batches/open', {
    action: options.action,
  });
}

async function call<T>(
  options: OperatorOptions,
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
): Promise<T> {
  let { url, response } = await operatorRequest(
    options,
    'codemod',
    path,
    method,
    body,
  );
  if (!response.ok) {
    let text = await response.text().catch(() => '');
    throw new Error(
      `${method} ${url} answered HTTP ${response.status}: ${text.slice(0, 300)}`,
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
  start: (options: CodemodOptions) => Promise<T>,
  describe: (answer: T) => string,
): Promise<void> {
  if (Boolean(realm) === Boolean(all)) {
    throw new Error('Name one realm with --realm, or pass --all');
  }
  let answer = await start({
    realmServerUrl: realmServer,
    realmSecretSeed: await requiredSeed(),
    realms: realm ? { realmURL: realm } : { all: true },
  });
  if (json) {
    cliLog.output(JSON.stringify(answer, null, 2));
  } else {
    console.log(describe(answer));
  }
}

async function requiredSeed(): Promise<string> {
  let realmSecretSeed = await resolveRealmSecretSeed(true);
  if (!realmSecretSeed) {
    throw new Error('A realm secret seed is required');
  }
  return realmSecretSeed;
}

interface ApplyCliOptions {
  realmServer: string;
  realm?: string[];
  next?: string;
  atOnce?: string;
  waiveNotice?: boolean;
  includeReverted?: boolean;
  json?: boolean;
}

async function apply({
  realmServer,
  realm,
  next,
  atOnce,
  waiveNotice,
  includeReverted,
  json,
}: ApplyCliOptions): Promise<void> {
  if (Boolean(realm) === Boolean(next)) {
    throw new Error('Name realms with --realm, or pass --next <count>');
  }
  let started = await startCodemodBatch({
    realmServerUrl: realmServer,
    realmSecretSeed: await requiredSeed(),
    realms: realm ? { realmURLs: realm } : { next: Number(next) },
    ...(atOnce ? { atOnce: Number(atOnce) } : {}),
    waiveNotice,
    includeReverted,
  });
  if (json) {
    cliLog.output(JSON.stringify(started, null, 2));
  } else if (started.batchId === null) {
    console.log('No realm is ready to convert.');
  } else {
    console.log(
      `${FG_GREEN}Started batch ${started.batchId} of ${started.realmURLs.length} realm(s):${RESET}\n${started.realmURLs.join('\n')}\nIts progress is in its codemod_batches row.`,
    );
  }
}

async function change(
  action: 'pause' | 'resume' | 'cancel',
  { realmServer, json }: { realmServer: string; json?: boolean },
): Promise<void> {
  let changed = await changeCodemodBatch({
    realmServerUrl: realmServer,
    realmSecretSeed: await requiredSeed(),
    action,
  });
  if (json) {
    cliLog.output(JSON.stringify(changed, null, 2));
  } else {
    let done = { pause: 'Paused', resume: 'Resumed', cancel: 'Canceled' };
    console.log(
      `${FG_GREEN}${done[action]} batch ${changed.batchId}.${RESET} Realms under way: ${changed.inFlight.join(', ') || 'none'}. Realms waiting: ${changed.waiting}.`,
    );
  }
}

async function orExit(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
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
    .action((options: CodemodCliOptions) =>
      orExit(() =>
        run(
          options,
          startCodemodDryRuns,
          ({ realms }) =>
            `${FG_GREEN}Queued a dry run of ${realms} realm(s).${RESET} Each one's outcome is stored in its realm_codemods row.`,
        ),
      ),
    );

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
    .action((options: CodemodCliOptions) =>
      orExit(() =>
        run(
          options,
          releaseCodemodNotices,
          ({ released, alreadyReleased }) =>
            `${FG_GREEN}Released the notices of ${released} realm(s).${RESET} ${alreadyReleased} were out already.`,
        ),
      ),
    );

  codemod
    .command('apply')
    .description(
      'Start a batch that converts realms, each as one commit its owner can undo',
    )
    .requiredOption('--realm-server <url>', 'The realm server to run it on')
    .option('--realm <urls...>', 'The realms to convert')
    .option('--next <count>', 'Convert this many of the realms that are ready')
    .option(
      '--at-once <count>',
      'How many realms to have under way (default 1)',
    )
    .option(
      '--waive-notice',
      "Convert these realms even if their owners haven't had their reports for the notice period",
    )
    .option(
      '--include-reverted',
      'Convert again the files whose owners put them back (with --realm)',
    )
    .option('--json', 'Output JSON')
    .action((options: ApplyCliOptions) => orExit(() => apply(options)));

  for (let [action, description] of [
    ['pause', 'Start no more realms of the open batch'],
    ['resume', 'Go on with a paused batch'],
    ['cancel', 'End the open batch once the realms under way are done'],
  ] as const) {
    codemod
      .command(action)
      .description(description)
      .requiredOption('--realm-server <url>', 'The realm server it runs on')
      .option('--json', 'Output JSON')
      .action((options: { realmServer: string; json?: boolean }) =>
        orExit(() => change(action, options)),
      );
  }
}
