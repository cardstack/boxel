// `appendScriptRunLog`: an automation run's script lines, as a procedure
// (ADR 055 §1.1, §1.3). The work of `POST <realm>_run-log`, which the run's
// tab sends as its script runs: its console, activity, milestones and
// uncaught error. They go to the run's log, never the realm. The route serves
// it through `Realm.serve`, under the clearance the realm's Clear granted the
// run.

import {
  RUN_LOG_MAX_REQUEST_BYTES,
  scriptRunLogLines,
  type RunLogLine,
} from '../../automation-run-log.ts';
import { admittedRun, type Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';
import type { Refusal } from '../refusal-value.ts';
import { workRefusal } from '../work-refusal.ts';

export interface AppendScriptRunLogInput {
  // The size the request declares (`Content-Length`), and its body as text,
  // which is not read where the declared size is already too large.
  declaredBytes: number;
  text: string | undefined;
  // Values no stored line may carry: the run's token.
  secrets: string[];
}

// How many lines the log stored, and how many it dropped for want of room.
export interface ScriptRunLogAppended {
  runId: string;
  stored: number;
  dropped: number;
}

// The run's lines go to its log, never the realm, so a run's write reaches
// it while the run stages everything else. Only a run in its own realm sends
// them.
export const APPEND_SCRIPT_RUN_LOG: RealmDescriptor = {
  name: 'run-log.append',
  level: 'write',
  posture: {
    aclOnly: true,
    takesRunWrites: true,
    admitsOnlyRuns: {
      from: 'own-realm',
      refusal: {
        detail: "Only an automation run writes its log, in the run's own realm",
      },
    },
  },
};

export const appendScriptRunLog: RealmProcedure<
  AppendScriptRunLogInput,
  ScriptRunLogAppended,
  Pick<RealmProcedureHost, 'appendScriptRunLog'>
> = defineProcedure(APPEND_SCRIPT_RUN_LOG, append);

async function append(
  { declaredBytes, text, secrets }: AppendScriptRunLogInput,
  clearance: Clearance,
  host: Pick<RealmProcedureHost, 'appendScriptRunLog'>,
): Promise<ScriptRunLogAppended | Refusal> {
  let run = admittedRun(clearance);
  let refuse = (status: number, code: string, detail: string) =>
    workRefusal(
      clearance,
      { code: 'run-refused', error: { status, code, detail } },
      detail,
    );
  if (
    declaredBytes > RUN_LOG_MAX_REQUEST_BYTES ||
    text === undefined ||
    text.length > RUN_LOG_MAX_REQUEST_BYTES
  ) {
    return refuse(
      413,
      'too-large',
      `A run's log request carries at most ${RUN_LOG_MAX_REQUEST_BYTES} bytes`,
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, 'invalid-body', 'The body is not JSON');
  }
  let parsed = scriptRunLogLines(body);
  if (!parsed.ok) {
    return refuse(400, 'invalid-body', parsed.error);
  }
  let lines: RunLogLine[] = parsed.lines;
  let { stored, dropped } = await host.appendScriptRunLog(run, lines, secrets);
  return { runId: run.runId, stored, dropped };
}
