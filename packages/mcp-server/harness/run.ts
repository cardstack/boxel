// One run: a scenario, in one client, in one arm. Seeds a fresh workspace,
// writes the harness grant, starts the harness proxy and the scenario's
// fault, runs the session, reads the run's tool-call lines and the workspace
// back, grades it, and cleans up: the grant is deleted and the workspace taken
// off the user's list, whatever happened.

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { armPlugins } from './arms.ts';
import { codexSignIn } from './clients/codex.ts';
import {
  IndexingHold,
  listProcesses,
  stackWorkers,
} from './faults/hold-indexing.ts';
import { startProxy } from './faults/proxy.ts';
import { grade, type Judge } from './grade.ts';
import { formatTranscript } from './report.ts';
import { runSession } from './session.ts';
import {
  endGrant,
  logSize,
  mcpResource,
  mintGrant,
  readToolCallLines,
  sleep,
  waitForIndexing,
  type StackSession,
} from './stack.ts';
import type {
  ArmName,
  ClientName,
  Finding,
  Scenario,
  Verdict,
} from './types.ts';

const STOPPED = 'stopped before the session started';

const CARD_WRITE_TOOLS = new Set(['boxel_create_cards', 'boxel_update_cards']);

export interface RunContext {
  stack: StackSession;
  db: pg.Client;
  repoRoot: string;
  packageRoot: string;
  // The folder this invocation's results go in.
  resultsDir: string;
  models: Record<ClientName, string>;
  timeoutMs: number;
  // Leave each run's workspace in place, to open its cards after. Only the
  // last run's stays on the user's list: each run takes the others off it.
  keep: boolean;
  // Whether the CLI was told to stop. A run checks it before each step that
  // takes long, and stops with its cleanup.
  stopping: () => boolean;
  judge?: Judge;
  // Holds in force, so the CLI can resume them if it is interrupted.
  activeHolds: Set<IndexingHold>;
}

export interface RunResult {
  scenario: string;
  client: ClientName;
  arm: ArmName;
  verdict: Verdict;
  // Why the run was skipped, or the first check that failed.
  reason?: string;
  findings: Finding[];
  turns?: number;
  toolCalls?: number;
  costUsd?: number;
  durationMs?: number;
  dir?: string;
}

export async function runScenario(
  context: RunContext,
  scenario: Scenario,
  client: ClientName,
  arm: ArmName,
  label: string,
): Promise<RunResult> {
  let base = { scenario: scenario.name, client, arm, findings: [] };
  let arms = armPlugins(arm, client, context);
  if ('skipped' in arms) {
    return { ...base, verdict: 'skipped', reason: arms.skipped };
  }
  let codexAuth = client === 'codex' ? codexSignIn() : undefined;
  if (client === 'codex' && !codexAuth) {
    return {
      ...base,
      verdict: 'skipped',
      reason: 'Codex is not signed in: run codex login, or set OPENAI_API_KEY',
    };
  }

  let dir = join(context.resultsDir, label);
  mkdirSync(dir, { recursive: true });
  let { stack, db } = context;
  let realmUrl = await stack.createWorkspace(
    `harness-${scenario.name}-${randomBytes(3).toString('hex')}`,
    'Pets',
  );
  let grantId: string | undefined;
  try {
    await stack.forgetOtherHarnessWorkspaces(realmUrl);
    for (let [path, body] of Object.entries(scenario.files)) {
      await stack.writeFile(realmUrl, path, body);
    }
    await waitForIndexing(db, realmUrl);
    let before = await stack.snapshot(realmUrl);

    let fault = scenario.fault;
    let hold =
      fault?.kind === 'hold-indexing'
        ? new IndexingHold(
            stackWorkers(
              listProcesses(),
              new URL(stack.config.realmServerUrl).host,
            ),
          )
        : undefined;
    if (hold && !hold.pids.length) {
      return {
        ...base,
        verdict: 'harness-failure',
        reason: 'no indexing worker to pause',
        findings: [],
      };
    }
    if (context.stopping()) {
      return { ...base, verdict: 'skipped', reason: STOPPED };
    }
    let grant = await mintGrant(db, {
      matrixUserId: stack.userId,
      resource: mcpResource(stack.config),
    });
    grantId = grant.grantId;
    let holdTimer: NodeJS.Timeout | undefined;
    // The hold starts as the first card write reaches the proxy, so the
    // write is saved with indexing paused however long the model read first.
    // Not a source write: its lint needs the workers, so while they're paused
    // it's refused (`lint-unavailable`) and saves nothing.
    let startHold = (tool: string) => {
      if (
        hold &&
        fault?.kind === 'hold-indexing' &&
        !holdTimer &&
        CARD_WRITE_TOOLS.has(tool)
      ) {
        context.activeHolds.add(hold);
        hold.pause();
        holdTimer = setTimeout(() => hold.resume(), fault.holdMs);
      }
    };
    let proxy = await startProxy({
      upstream: mcpResource(stack.config),
      token: grant.token,
      dropTool: fault?.kind === 'drop-answer' ? fault.tool : undefined,
      onCall: startHold,
    });
    let offset = logSize(stack.config.logFile);
    let session;
    try {
      if (context.stopping()) {
        return { ...base, verdict: 'skipped', reason: STOPPED };
      }
      session = await runSession({
        client,
        prompt: scenario.prompt,
        model: context.models[client],
        plugins: arms.plugins,
        mcpUrl: proxy.url,
        dir,
        timeoutMs: context.timeoutMs,
        codexAuthFile: codexAuth?.authFile,
      });
    } finally {
      clearTimeout(holdTimer);
      hold?.resume();
      if (hold) {
        context.activeHolds.delete(hold);
      }
      await proxy.close();
    }

    // The realm server writes a call's line as it answers; give the last
    // one a moment to reach the log file.
    await sleep(2_000);
    let lines = readToolCallLines(stack.config.logFile, offset, grant.grantId);
    await waitForIndexing(db, realmUrl);
    let snapshot = await stack.snapshot(realmUrl);
    let evidence = { transcript: session.transcript, lines, snapshot, before };
    let { verdict, findings } = await grade(scenario, evidence, {
      expectedPlugins: arms.plugins.map((plugin) => plugin.name),
      timedOut: session.timedOut,
      dropped: proxy.dropped[0],
      judge: context.judge,
    });
    if (session.timedOut) {
      findings.unshift({
        check: 'finished-in-time',
        ok: false,
        detail: `stopped after ${context.timeoutMs / 1000}s`,
      });
      if (verdict === 'pass') {
        verdict = 'model-failure';
      }
    }
    if (fault?.kind === 'drop-answer' && !proxy.dropped.length) {
      findings.push({
        check: 'fault-applied',
        ok: false,
        detail: `${fault.tool} was never called, so no answer was dropped`,
      });
      if (verdict === 'pass') {
        verdict = 'model-failure';
      }
    }
    writeFileSync(join(dir, 'lines.json'), JSON.stringify(lines, null, 2));
    writeFileSync(
      join(dir, 'transcript.md'),
      formatTranscript(scenario.prompt, session.transcript, realmUrl),
    );
    writeFileSync(
      join(dir, 'snapshot.json'),
      JSON.stringify({ before, after: snapshot }, null, 2),
    );
    let result: RunResult = {
      ...base,
      verdict,
      reason: findings.find((finding) => !finding.ok)?.check,
      findings,
      turns: session.transcript.turns,
      toolCalls: session.transcript.toolCalls.length,
      costUsd: session.transcript.costUsd,
      durationMs: session.durationMs,
      dir,
    };
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    if (grantId) {
      await endGrant(db, grantId);
    }
    if (context.keep) {
      console.error(`[harness] kept ${realmUrl}`);
    } else {
      await stack.forgetWorkspace(realmUrl);
      // A workspace left behind is only clutter, so a failed delete is said,
      // not thrown.
      await stack.deleteWorkspace(realmUrl).catch((error: unknown) => {
        console.error(
          `[harness] couldn't delete ${realmUrl}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }
}
