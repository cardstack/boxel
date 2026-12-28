import type * as JSONTypes from 'json-typescript';
import type { Task } from './index.ts';
import { heartbeatJob, jobIdentity } from '../index.ts';
import {
  registerQueueJobDefinition,
  type QueueCoalesceContext,
  type QueueCoalesceDecision,
} from '../queue.ts';
import { taskAutomationChangeReporter } from '../automation-change-events.ts';
import { taskRunChangeReporter } from '../automation-run-events.ts';
import { tickAutomations } from '../automation-tick.ts';
import { endCoveredCreditWaits } from '../automations.ts';
import { readRunDeclaration } from '../automation-run-limits.ts';
import { startDueWaitingRuns } from '../ai-batch-waits.ts';
import { dropFinishedAIBatchRequests } from '../ai-batches.ts';
import { dropExpiredPreviewFiles } from '../automation-runs.ts';
import { now as clockNow } from '../clock.ts';

// The cron enqueues this job with no arguments; the tick handles whatever is
// due when it runs.
export type AutomationTickArgs = JSONTypes.Object;

export interface AutomationTickResult extends JSONTypes.Object {
  automations: number;
  started: number;
  skipped: number;
  unreadable: number;
  agreementExceeded: number;
  failed: number;
  // Waiting runs whose batch was answered or due, by what came of starting
  // their next pass.
  passesStarted: number;
  passesFailed: number;
  // Open batches runs wait on, by what reading their status found.
  batchesEnded: number;
  batchesOpen: number;
  batchesUnread: number;
  // Automations whose wait for credits ended because their payer's credits
  // cover a run again.
  creditWaitsEnded: number;
}

export { automationTick };

// Every worker manager fires the cron each minute. A tick that arrives while
// another is still waiting to start joins it, since the waiting one handles
// whatever is due when it runs. A tick that arrives while another is running
// is queued behind it in the concurrency group: the running one read the time
// when it started, so a slot that came due since is the next tick's.
function chooseAutomationTickCoalesceDecision(
  context: QueueCoalesceContext,
): QueueCoalesceDecision {
  let { incoming, candidates } = context;
  let twin = candidates.find(
    (candidate) => candidate.jobType === incoming.jobType,
  );
  return twin ? { type: 'join', jobId: twin.id } : { type: 'insert' };
}

registerQueueJobDefinition({
  jobType: 'automation-tick',
  coalesce: chooseAutomationTickCoalesceDecision,
});

const automationTick: Task<AutomationTickArgs, AutomationTickResult> = ({
  aiBatchSettlement,
  automationAdmissionChecks,
  dbAdapter,
  queuePublisher,
  definitionLookup,
  virtualNetwork,
  log,
  reportStatus,
  reportRealmEvent,
}) =>
  async function (args) {
    let { jobInfo } = args;
    reportStatus(jobInfo, 'start');
    let reportRunChange = taskRunChangeReporter({
      dbAdapter,
      virtualNetwork,
      reportRealmEvent,
      log,
    });
    let reportAutomationChange = taskAutomationChangeReporter({
      virtualNetwork,
      reportRealmEvent,
      log,
    });
    try {
      let tag = `${jobIdentity(jobInfo)} automation-tick`;
      let outcomes = await tickAutomations(dbAdapter, {
        queue: queuePublisher,
        virtualNetwork,
        reportAutomationChange,
        reportRunChange,
        readDeclaration: (automationId) =>
          readRunDeclaration({
            dbAdapter,
            definitionLookup,
            virtualNetwork,
            automationId,
          }),
      });
      let result: AutomationTickResult = {
        automations: outcomes.length,
        started: 0,
        skipped: 0,
        unreadable: 0,
        agreementExceeded: 0,
        failed: 0,
        passesStarted: 0,
        passesFailed: 0,
        batchesEnded: 0,
        batchesOpen: 0,
        batchesUnread: 0,
        creditWaitsEnded: 0,
      };
      for (let outcome of outcomes) {
        switch (outcome.kind) {
          case 'enqueued':
            for (let trigger of outcome.triggers) {
              if (trigger.kind === 'started') {
                result.started++;
                await reportRunChange?.(trigger.runId);
                log.info(
                  `${tag}: automation ${outcome.automationId} trigger ${trigger.trigger} started run ${trigger.runId} (job ${trigger.jobId}) for ${trigger.slot}`,
                );
              } else {
                result.skipped++;
                log.info(
                  `${tag}: automation ${outcome.automationId} trigger ${trigger.trigger} skipped ${trigger.slot}: it joined pending run ${trigger.joinedRunId}`,
                );
              }
            }
            break;
          case 'not-due':
            log.info(
              `${tag}: automation ${outcome.automationId} had nothing due under its card as indexed; next run ${outcome.nextRun === null ? 'none' : new Date(outcome.nextRun * 1000).toISOString()}`,
            );
            break;
          case 'unreadable':
            result.unreadable++;
            log.warn(
              `${tag}: automation ${outcome.automationId} is due but its card can't be read, so nothing was enqueued${outcome.paused ? ' and it is paused with invalid-declaration' : ''}: ${outcome.message}`,
            );
            break;
          case 'agreement-exceeded':
            result.agreementExceeded++;
            log.warn(
              `${tag}: automation ${outcome.automationId} is due but its card asks for more than its caps snapshot (${outcome.reason}), so nothing was enqueued${outcome.paused ? ` and it is paused with ${outcome.reason}` : ''}`,
            );
            break;
          case 'failed':
            result.failed++;
            log.error(
              `${tag}: automation ${outcome.automationId} failed:`,
              outcome.error,
            );
            break;
        }
      }
      if (outcomes.length > 0) {
        log.info(
          `${tag}: ${result.automations} due, ${result.started} started, ${result.skipped} skipped, ${result.unreadable} unreadable, ${result.agreementExceeded} asking for more than agreed, ${result.failed} failed`,
        );
      }

      // OpenRouter's completion webhook starts a run's next pass once its
      // batch ends. As a backstop for a webhook that never arrives, the tick
      // reads the status of every open batch a run waits on first, so the
      // search below finds the batches that have ended.
      if (aiBatchSettlement?.checkWaiting) {
        try {
          let checked = await aiBatchSettlement.checkWaiting({
            onProgress: () => heartbeatJob(jobInfo?.reservationId),
          });
          result.batchesEnded = checked.ended;
          result.batchesOpen = checked.open;
          result.batchesUnread = checked.failed;
          if (checked.ended + checked.failed > 0) {
            log.info(
              `${tag}: read the status of waiting runs' open batches: ${checked.ended} ended, ${checked.open} still open, ${checked.failed} not read`,
            );
          }
        } catch (error) {
          log.error(`${tag}: reading waiting runs' batches failed:`, error);
        }
      }

      // Each run that waits on a batch goes on once the batch is answered
      // or its deadline passes, and its automation is active (ADR 030 §1.2).
      for (let pass of await startDueWaitingRuns(dbAdapter, {
        queue: queuePublisher,
        virtualNetwork,
      })) {
        switch (pass.kind) {
          case 'started':
            result.passesStarted++;
            await reportRunChange?.(pass.runId);
            log.info(
              `${tag}: run ${pass.runId} of automation ${pass.automationId} goes on after batch ${pass.batchId} (job ${pass.jobId})`,
            );
            break;
          case 'held':
            log.info(
              `${tag}: run ${pass.runId} of automation ${pass.automationId} keeps waiting: the automation was paused, began waiting for a key approval or was removed as the tick reached it`,
            );
            break;
          case 'failed':
            result.passesFailed++;
            log.error(
              `${tag}: starting the next pass of run ${pass.runId} of automation ${pass.automationId} failed:`,
              pass.error,
            );
            break;
        }
      }
      // A wait for credits ends once the payer's available credits cover a
      // run, and credits come back in ways the automation never hears of, so
      // each tick checks every wait.
      let endCreditWaits = automationAdmissionChecks?.endCreditWaits;
      if (endCreditWaits) {
        try {
          let { ended, failed } = await endCoveredCreditWaits(
            dbAdapter,
            endCreditWaits,
            { reportAutomationChange },
          );
          result.creditWaitsEnded = ended.length;
          for (let automation of ended) {
            log.info(
              `${tag}: automation ${automation.automationId} is active again: its payer's available credits cover a run`,
            );
          }
          for (let { payer, error } of failed) {
            log.error(
              `${tag}: checking the waits for credits of ${payer}'s automations failed:`,
              error,
            );
          }
        } catch (error) {
          log.error(`${tag}: reading waits for credits failed:`, error);
        }
      }
      // A batch's requests are kept until its run ends.
      try {
        await dropFinishedAIBatchRequests(dbAdapter);
      } catch (error) {
        log.error(`${tag}: dropping finished batches' requests failed:`, error);
      }
      // A Preview's staged files are temporary: each tick drops the files
      // of every Preview that finished more than `PREVIEW_FILES_KEPT_DAYS`
      // ago.
      try {
        let dropped = await dropExpiredPreviewFiles(
          dbAdapter,
          Math.floor(clockNow() / 1000),
        );
        for (let runId of dropped) {
          await reportRunChange?.(runId);
        }
        if (dropped.length > 0) {
          log.info(
            `${tag}: dropped the staged files of ${dropped.length} Preview run(s) past the days Boxel keeps them`,
          );
        }
      } catch (error) {
        log.error(`${tag}: dropping expired Preview files failed:`, error);
      }
      return result;
    } finally {
      reportStatus(jobInfo, 'finish');
    }
  };
