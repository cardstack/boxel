import type * as JSONTypes from 'json-typescript';

import type { Task } from './index.ts';

import { jobIdentity, type RunCommandResponse } from '../index.ts';
import {
  isAutomationCommand,
  isAutomationJobInput,
} from '../automation-run-command.ts';
import { prepareRunCommand } from '../run-command-request.ts';
import { taskAutomationChangeReporter } from '../automation-change-events.ts';
import { taskRunChangeReporter } from '../automation-run-events.ts';
import { runAutomationAttempt } from './run-automation.ts';
import { isEqual } from 'lodash-es';
import {
  registerQueueJobDefinition,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
} from '../queue.ts';

export interface RunCommandArgs extends JSONTypes.Object {
  realmURL: string;
  realmUsername: string;
  runAs: string;
  command: string;
  commandInput: JSONTypes.Object | null;
  // Further realms the command reads or writes, beyond `realmURL`. The
  // command's tab holds a session for `realmURL` and for these, and for no
  // other realm `runAs` can reach. A job queued without the field names none.
  realms: string[] | null;
  // Opt-in deduplication. A publisher that knows its invocation is
  // idempotent (a scheduled sync, a periodic sweep) sets this so a second
  // identical enqueue joins the pending or running job instead of running
  // the command again. Ordinary run-command jobs pass null: they execute
  // arbitrary commands with side effects, and two identical requests can
  // legitimately mean two executions.
  dedupeKey: string | null;
}

// Coalescing is opt-in via `dedupeKey`. Without a key every enqueue inserts,
// so a command that writes files, creates rooms or sends events is never
// silently collapsed into an earlier request. With a key, a twin is a job of
// the same type carrying the same key and identical args; it produces the
// same result, so the second caller can wait on it. This is what keeps a
// scheduled command that is enqueued from several worker tasks at once (one
// cron tick per task) down to a single run.
function chooseRunCommandCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates, inFlightCandidates } = context;
  let incomingKey = dedupeKeyOf(incoming.args);
  if (!incomingKey) {
    return { type: 'insert' };
  }
  let isTwin = (candidate: { jobType: string; args: unknown }) =>
    candidate.jobType === incoming.jobType &&
    dedupeKeyOf(candidate.args) === incomingKey &&
    isEqual(comparableArgs(candidate.args), comparableArgs(incoming.args));
  let twin = candidates.find(isTwin) ?? inFlightCandidates.find(isTwin);
  if (!twin) {
    return { type: 'insert' };
  }
  return { type: 'join', jobId: twin.id };
}

// A job queued without `realms` names no further realm, the same as one
// whose `realms` is null, so the two are twins.
function comparableArgs(args: unknown): unknown {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    let { realms, ...rest } = args as Record<string, unknown>;
    return realms == null ? rest : { ...rest, realms };
  }
  return args;
}

function dedupeKeyOf(args: unknown): string | undefined {
  if (args && typeof args === 'object' && 'dedupeKey' in args) {
    let key = (args as { dedupeKey?: unknown }).dedupeKey;
    return typeof key === 'string' && key.length > 0 ? key : undefined;
  }
  return undefined;
}

registerQueueJobDefinition({
  jobType: 'run-command',
  coalesce: chooseRunCommandCoalesceDecision,
});

export { runCommand };

// Runs a command from a queue job. Publishers reach this either because the
// invocation must outlive the request that asked for it (a webhook delivery, a
// scheduled sync) or because they want the queue's serialization while waiting
// on the result — `bot-runner`'s command runner awaits `job.done` under a
// concurrency group it chooses itself.
//
// A command run this way holds a worker for its whole browser-side duration,
// so it must not wait on anything that itself needs a worker: with no other
// worker free, that work can only start once this job gives up its worker,
// which is after its timeout has already failed it — and that failure lands on
// the job, past any `try`/`catch` the command wrote.
//
// Persisting cards is safe despite that, because a write from a prerender tab
// indexes deferred and answers from its own serialization rather than awaiting
// an `incremental-index` job (see `DURING_PRERENDER_HEADER`). What is still
// unsafe is any command that waits for indexed state to catch up — a drain, a
// read-back of a card it just wrote, a full reindex it awaits.
//
// A job that names the automation command runs one attempt of an automation
// run instead (`runAutomationAttempt`): its input names the run, and the run's
// own row, token and time limit take the place of `runAs`'s prerender auth and
// the render timeout.
//
// Any other command holds sessions only for `realmURL` and the `realms` its
// publisher named (`prepareRunCommand`).
const runCommand: Task<RunCommandArgs, RunCommandResponse> = ({
  reportStatus,
  log,
  dbAdapter,
  prerenderer,
  createPrerenderAuth,
  matrixServerName,
  definitionLookup,
  virtualNetwork,
  mintRunToken,
  automationAdmissionChecks,
  meteredCharges,
  reportRealmEvent,
}) =>
  async function (args) {
    let { jobInfo, realmURL, realmUsername, runAs, command, commandInput } =
      args;
    log.debug(
      `${jobIdentity(jobInfo)} starting run-command for job: ${JSON.stringify({
        realmURL,
        realmUsername,
        runAs,
        command,
      })}`,
    );
    reportStatus(jobInfo, 'start');

    if (isAutomationCommand(command)) {
      try {
        if (!isAutomationJobInput(commandInput)) {
          let message = `${jobIdentity(jobInfo)} an automation run's job names no run`;
          log.error(message);
          return { status: 'error', error: message };
        }
        let result = await runAutomationAttempt(
          {
            dbAdapter,
            definitionLookup,
            virtualNetwork,
            prerenderer,
            mintRunToken,
            matrixServerName,
            admissionChecks: automationAdmissionChecks,
            meteredCharges,
            reportRunChange: taskRunChangeReporter({
              dbAdapter,
              virtualNetwork,
              reportRealmEvent,
              log,
            }),
            reportAutomationChange: taskAutomationChangeReporter({
              virtualNetwork,
              reportRealmEvent,
              log,
            }),
            log,
          },
          commandInput,
          args.dedupeKey,
          jobInfo,
        );
        // The run row holds the outcome; the job answers it too, for a
        // caller that waits on the job.
        return {
          status: 'ready',
          cardResultString: JSON.stringify({
            runId: commandInput.runId,
            ...result,
          }),
        };
      } finally {
        reportStatus(jobInfo, 'finish');
      }
    }

    let outcome = await prepareRunCommand({
      dbAdapter,
      matrixServerName,
      createPrerenderAuth,
      realmURL,
      runAs,
      command,
      commandInput,
      realms: args.realms,
    });
    if (!outcome.ok) {
      let message = `${jobIdentity(jobInfo)} ${outcome.error}`;
      log.error(message, outcome.context);
      reportStatus(jobInfo, 'finish');
      return {
        status: 'error',
        error: message,
      };
    }

    let result = await prerenderer.runCommand({
      userId: outcome.prepared.userId,
      auth: outcome.prepared.auth,
      command: outcome.prepared.command,
      commandInput: outcome.prepared.commandInput,
      priority: jobInfo?.priority,
    });

    reportStatus(jobInfo, 'finish');
    return result;
  };
