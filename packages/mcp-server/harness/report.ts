// The table a run prints: one row per scenario, client and arm, with how
// many runs passed, the first check that failed, and the numbers the arms are
// compared on (turns, tool calls, cost, time), as medians over repeats.

import type { RunResult } from './run.ts';

export function formatReport(results: readonly RunResult[]): string {
  let groups = new Map<string, RunResult[]>();
  for (let result of results) {
    let key = `${result.scenario}|${result.client}|${result.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), result]);
  }
  let rows = [
    '| Scenario | Client | Arm | Result | First failure | Turns | Tool calls | Cost (US$) | Time (s) |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (let runs of groups.values()) {
    let [first] = runs;
    let ran = runs.filter((run) => run.verdict !== 'skipped');
    let passed = ran.filter((run) => run.verdict === 'pass').length;
    let result = !ran.length
      ? 'skipped'
      : runs.length === 1
        ? first.verdict
        : `${passed}/${ran.length} pass`;
    let failure = runs.find((run) => run.verdict !== 'pass')?.reason ?? '';
    rows.push(
      `| ${[
        first.scenario,
        first.client,
        first.arm,
        result,
        failure.replace(/\|/g, '/').slice(0, 120),
        median(ran.map((run) => run.turns)),
        median(ran.map((run) => run.toolCalls)),
        median(
          ran.map((run) => run.costUsd),
          4,
        ),
        median(
          ran.map((run) => run.durationMs && run.durationMs / 1000),
          0,
        ),
      ].join(' | ')} |`,
    );
  }
  let cost = results.reduce((sum, run) => sum + (run.costUsd ?? 0), 0);
  rows.push(
    '',
    `Total reported cost: US$${cost.toFixed(4)} (Codex reports tokens, not cost).`,
  );
  return rows.join('\n');
}

function median(values: (number | undefined)[], digits?: number): string {
  let known = values
    .filter((value): value is number => typeof value === 'number')
    .sort((a, b) => a - b);
  if (!known.length) {
    return '';
  }
  let mid = Math.floor(known.length / 2);
  let value = known.length % 2 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
  return digits === undefined ? String(value) : value.toFixed(digits);
}
