// The table a run prints: one row per scenario, client and arm, with how
// many runs passed, the first check that failed, and the numbers the arms are
// compared on (turns, tool calls, cost, time), as medians over repeats.

import type { RunResult } from './run.ts';
import type { Transcript } from './types.ts';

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
    // A harness failure didn't test the model, so it isn't counted for or
    // against it.
    let graded = ran.filter((run) => run.verdict !== 'harness-failure');
    let harnessFailures = ran.length - graded.length;
    let passed = graded.filter((run) => run.verdict === 'pass').length;
    let result = !ran.length
      ? 'skipped'
      : runs.length === 1
        ? first.verdict
        : [
            graded.length ? `${passed}/${graded.length} pass` : '',
            harnessFailures
              ? `${harnessFailures} harness failure${harnessFailures > 1 ? 's' : ''}`
              : '',
          ]
            .filter(Boolean)
            .join(', ');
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

// One run's conversation, readable: the prompt, each tool call with its input
// and the start of what it answered, and the final answer. The workspace's
// URL reads as `<workspace>/`.
export function formatTranscript(
  prompt: string,
  transcript: Transcript,
  realmUrl: string,
): string {
  let clip = (text: string, max: number) =>
    clipLine(text.split(realmUrl).join('<workspace>/'), max);
  let out = ['## Prompt', '', quote(prompt), '', '## Tool calls', ''];
  transcript.toolCalls.forEach((call, i) => {
    out.push(
      `${i + 1}. \`${call.tool}\`${call.isError ? ' (error)' : ''}`,
      '',
      `   \`${clip(JSON.stringify(call.input) ?? '', 300)}\``,
      '',
      `   → ${clip(call.result ?? '', 300)}`,
      '',
    );
  });
  out.push('## Final answer', '', quote(transcript.finalAnswer), '');
  return out.join('\n');
}

function quote(text: string): string {
  return text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function clipLine(text: string, max: number): string {
  let line = text.replace(/\s+/g, ' ').replace(/`/g, "'");
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
