// The scripted harness's command line. See the README's "Scripted harness".
//
//   pnpm harness [--scenario a,b] [--client claude,codex] [--arm bare,skills]
//                [--claude-model m] [--codex-model m] [--repeat n]
//                [--timeout seconds] [--keep]
//   pnpm harness list      the scenarios
//   pnpm harness release   resume the stack's workers after a killed run

import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listProcesses,
  stackWorkers,
  type IndexingHold,
} from './faults/hold-indexing.ts';
import { claudeJudge } from './judge.ts';
import { formatReport } from './report.ts';
import { runScenario, type RunResult } from './run.ts';
import { SCENARIOS } from './scenarios/index.ts';
import { stopRunningCommands } from './session.ts';
import { connectDatabase, stackConfig, StackSession } from './stack.ts';
import { ARMS, CLIENTS, type ArmName, type ClientName } from './types.ts';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '../..');

// The cheap models, so a full sweep costs cents.
const DEFAULT_MODELS: Record<ClientName, string> = {
  claude: 'claude-haiku-5-5',
  codex: 'gpt-6-luna',
};
const JUDGE_MODEL = 'claude-haiku-5-5';

interface Options {
  command: 'run' | 'list' | 'release';
  scenarios: string[];
  clients: ClientName[];
  arms: ArmName[];
  models: Record<ClientName, string>;
  repeat: number;
  timeoutMs: number;
  keep: boolean;
}

function parseArgs(argv: string[]): Options {
  let options: Options = {
    command: 'run',
    scenarios: SCENARIOS.map((scenario) => scenario.name),
    clients: [...CLIENTS],
    arms: [...ARMS],
    models: { ...DEFAULT_MODELS },
    repeat: 1,
    timeoutMs: 600_000,
    keep: false,
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value = () => {
      let next = argv[++i];
      if (next === undefined) {
        throw new Error(`${arg} needs a value`);
      }
      return next;
    };
    let list = () => value().split(',').filter(Boolean);
    if (arg === 'list' || arg === 'release' || arg === 'run') {
      options.command = arg;
    } else if (arg === '--scenario') {
      options.scenarios = list();
    } else if (arg === '--client') {
      options.clients = oneOf(list(), CLIENTS, arg);
    } else if (arg === '--arm') {
      options.arms = oneOf(list(), ARMS, arg);
    } else if (arg === '--claude-model') {
      options.models.claude = value();
    } else if (arg === '--codex-model') {
      options.models.codex = value();
    } else if (arg === '--repeat') {
      options.repeat = positive(value(), arg);
    } else if (arg === '--keep') {
      options.keep = true;
    } else if (arg === '--timeout') {
      options.timeoutMs = positive(value(), arg) * 1000;
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  let unknown = options.scenarios.filter(
    (name) => !SCENARIOS.some((scenario) => scenario.name === name),
  );
  if (unknown.length) {
    throw new Error(
      `unknown scenario ${unknown.join(', ')}; see: pnpm harness list`,
    );
  }
  return options;
}

function oneOf<T extends string>(
  values: string[],
  allowed: readonly T[],
  flag: string,
): T[] {
  for (let value of values) {
    if (!allowed.includes(value as T)) {
      throw new Error(`${flag} takes ${allowed.join(', ')}, not ${value}`);
    }
  }
  return values as T[];
}

function positive(value: string, flag: string): number {
  let n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} takes a positive whole number`);
  }
  return n;
}

async function main() {
  let options = parseArgs(process.argv.slice(2));
  if (options.command === 'list') {
    for (let scenario of SCENARIOS) {
      console.log(`${scenario.name.padEnd(24)} ${scenario.prompt}`);
    }
    return;
  }
  let config = stackConfig();
  if (options.command === 'release') {
    let pids = stackWorkers(
      listProcesses(),
      new URL(config.realmServerUrl).host,
    );
    for (let pid of pids) {
      process.kill(pid, 'SIGCONT');
    }
    console.log(`resumed ${pids.length} worker processes`);
    return;
  }

  // The first Ctrl-C resumes any hold and stops the current session, so its
  // run still removes its grant and workspace-list entry, and no further run
  // starts. A second one quits at once.
  let activeHolds = new Set<IndexingHold>();
  let stopping = false;
  for (let [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const) {
    process.on(signal, () => {
      for (let hold of activeHolds) {
        hold.resume();
      }
      if (stopping) {
        process.exit(code);
      }
      stopping = true;
      process.exitCode = code;
      console.error(
        '[harness] stopping after cleaning up this run; press Ctrl-C again to quit now',
      );
      stopRunningCommands();
    });
  }

  let stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let resultsDir = join(packageRoot, 'harness/results', stamp);
  mkdirSync(resultsDir, { recursive: true });
  let stack = await StackSession.signIn(config);
  let db = await connectDatabase(config);
  let context = {
    stack,
    db,
    repoRoot,
    packageRoot,
    resultsDir,
    models: options.models,
    timeoutMs: options.timeoutMs,
    keep: options.keep,
    stopping: () => stopping,
    judge: claudeJudge(JUDGE_MODEL),
    activeHolds,
  };
  let results: RunResult[] = [];
  try {
    runs: for (let name of options.scenarios) {
      let scenario = SCENARIOS.find((s) => s.name === name)!;
      for (let client of options.clients) {
        for (let arm of options.arms) {
          for (let n = 1; n <= options.repeat; n++) {
            if (stopping) {
              break runs;
            }
            let label = `${scenario.name}.${client}.${arm}${options.repeat > 1 ? `.${n}` : ''}`;
            console.error(`[harness] ${label}`);
            let result: RunResult;
            try {
              result = await runScenario(context, scenario, client, arm, label);
            } catch (error) {
              result = {
                scenario: scenario.name,
                client,
                arm,
                verdict: 'harness-failure',
                reason: error instanceof Error ? error.message : String(error),
                findings: [],
              };
            }
            console.error(
              `[harness] ${label}: ${result.verdict}${result.reason ? ` (${result.reason})` : ''}`,
            );
            results.push(result);
            if (result.verdict === 'skipped') {
              break;
            }
          }
        }
      }
    }
  } finally {
    await db.end();
  }
  let report = formatReport(results);
  writeFileSync(join(resultsDir, 'summary.md'), report);
  writeFileSync(
    join(resultsDir, 'results.json'),
    JSON.stringify(results, null, 2),
  );
  console.log(report);
  console.log(`\nResults: ${resultsDir}`);
  if (
    !stopping &&
    results.some(
      (r) => r.verdict === 'model-failure' || r.verdict === 'harness-failure',
    )
  ) {
    process.exitCode = 1;
  }
}

// Node reads its extra certificates only as it starts, so a run against an
// HTTPS stack with the development certificate starts itself again with
// mkcert's root trusted.
function trustDevCertificate(): boolean {
  if (process.env.NODE_EXTRA_CA_CERTS) {
    return false;
  }
  let caRoot: string;
  try {
    caRoot = execFileSync('mkcert', ['-CAROOT'], { encoding: 'utf8' }).trim();
  } catch {
    return false;
  }
  let child = spawn(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: join(caRoot, 'rootCA.pem') },
    // In a process group of its own, a terminal's Ctrl-C reaches it once:
    // through this process, which passes each signal on and waits for it,
    // since the run cleans up on one.
    detached: true,
  });
  for (let signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('close', (code) => (process.exitCode = code ?? 1));
  return true;
}

if (!trustDevCertificate()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
