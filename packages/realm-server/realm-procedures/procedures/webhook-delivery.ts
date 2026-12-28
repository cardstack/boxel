// `receiveWebhookDelivery`: a delivery to an incoming webhook, as a
// procedure. The work of `POST /_webhooks/:webhookPath`, which the webhook's
// sender calls, with a signature over the delivery that
// `incomingWebhookAuthorization` checked by the webhook's signing secret.
//
// The delivery enqueues the `webhook_commands` registered for the webhook
// that its filters match, and starts a run of each switched-on automation
// whose card names the webhook in a webhook trigger
// (`startWebhookAutomationRuns`). The two are independent: an automation's
// run never depends on a command, nor a command on an automation. Both act as
// the webhook's owner, whom the clearance's requester names.
//
// The outcome asks the sender to deliver again when:
//
// - An automation failed to take the delivery, the sender gave the delivery
//   an id, and no command was enqueued. The redelivery carries the same id,
//   so it finds the runs the first delivery made and tries the automation
//   that failed again. Without a sender's id a redelivery would start every
//   automation's runs a second time, and once a command is enqueued a
//   redelivery would run it again (a command has no key to join on), so in
//   either case the delivery is received and the failed automation is left
//   to its cron backstop.
// - Commands matched and none could be enqueued. A sender that gave no id
//   then starts the delivery's automation runs again on the redelivery.

import type { IncomingHttpHeaders } from 'http';
import { param, query } from '@cardstack/runtime-common';
import { readRunDeclaration } from '@cardstack/runtime-common/automation-run-limits';
import {
  startWebhookAutomationRuns,
  webhookDeliveryId,
  type WebhookDelivery,
  type WebhookRunOutcome,
} from '@cardstack/runtime-common/automation-webhook-runs';
import type { RealmResourceIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import { enqueueRunCommandJob } from '@cardstack/runtime-common/jobs/run-command';
import { parseNamedRealms } from '@cardstack/runtime-common/run-command-request';
import { userInitiatedPriority } from '@cardstack/runtime-common/queue';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { getFilterHandler } from '../../handlers/webhook-filter-handlers.ts';
import {
  realmServerAutomationChangeReporter,
  realmServerRunChangeReporter,
} from '../../lib/run-change-reporter.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'queue'
  | 'definitionLookup'
  | 'virtualNetwork'
  | 'reconciler'
  | 'matrixServerName'
>;

export interface WebhookDeliveryInput {
  // The delivery's body as it was signed.
  body: string;
  headers: IncomingHttpHeaders;
}

export type WebhookDeliveryOutcome =
  | {
      kind: 'received';
      commandsExecuted: number;
      automationRunsStarted: number;
    }
  // The sender should deliver again.
  | { kind: 'redeliver'; message: string }
  // The webhook's commands couldn't be read, so nothing ran.
  | { kind: 'commands-unreadable' };

// The call is about the server, and only an incoming webhook's sender makes
// it.
export const receiveWebhookDeliveryDescriptor: ServerDescriptor<'service'> = {
  name: 'receiveWebhookDelivery',
  level: 'write',
  target: 'server',
  posture: { callers: 'service', service: { name: 'webhook' } },
};

export const receiveWebhookDelivery: ServerProcedure<
  WebhookDeliveryInput,
  WebhookDeliveryOutcome,
  'service',
  Reads
> = defineProcedure(
  receiveWebhookDeliveryDescriptor,
  receiveWebhookDeliveryRun,
);

async function receiveWebhookDeliveryRun(
  { body, headers }: WebhookDeliveryInput,
  { requester }: ServerClearance<AdmittedRequester<'service'>>,
  deps: Reads,
): Promise<WebhookDeliveryOutcome> {
  if (requester.service !== 'webhook') {
    throw new Error(
      `receiveWebhookDelivery was cleared for the ${requester.service} service`,
    );
  }
  let { webhook } = requester;
  let { dbAdapter, queue } = deps;

  let commandRows;
  try {
    commandRows = await query(dbAdapter, [
      `SELECT id, incoming_webhook_id, command, command_filter, realms`,
      `FROM webhook_commands WHERE incoming_webhook_id = `,
      param(webhook.id),
    ]);
  } catch (_error) {
    return { kind: 'commands-unreadable' };
  }

  // The payload, parsed for the command filters.
  let payload: Record<string, any> = {};
  // The body as an automation run's `webhookPayload`: its JSON, or its text
  // when it isn't JSON.
  let automationPayload: WebhookDelivery['payload'] = body;
  try {
    automationPayload = JSON.parse(body);
    payload = automationPayload as Record<string, any>;
  } catch (_error) {
    console.warn('Failed to parse webhook payload for filtering');
  }

  let executedCommands = 0;
  let matchedCommands = 0;
  for (let commandRow of commandRows) {
    let commandFilter = commandRow.command_filter as Record<string, any> | null;
    let filterHandler = getFilterHandler(commandFilter);
    if (
      commandFilter &&
      !(await filterHandler.matches(payload, headers, commandFilter, dbAdapter))
    ) {
      continue;
    }

    matchedCommands++;
    let commandURL = commandRow.command as string;
    let realmURL: string;
    let commandInput: Record<string, any>;
    try {
      realmURL = await filterHandler.getRealmURL(
        commandFilter ?? {},
        commandURL,
        payload,
        headers,
        dbAdapter,
      );
      commandInput = await filterHandler.buildCommandInput(
        payload,
        headers,
        commandFilter ?? {},
        dbAdapter,
      );
    } catch (error) {
      console.error(
        `Failed to build command context for command ${commandURL}, skipping:`,
        error,
      );
      continue;
    }

    // The realms the registration names, which the run holds a session for
    // besides `realmURL`, each held to the webhook owner's permissions.
    let namedRealms = parseNamedRealms(commandRow.realms);
    if (!namedRealms.ok) {
      console.error(
        `Webhook command ${commandURL} names realms that cannot be read, skipping: ${namedRealms.error}`,
      );
      continue;
    }

    try {
      await enqueueRunCommandJob(
        {
          realmURL,
          realmUsername: webhook.owner,
          runAs: webhook.owner,
          command: commandURL,
          commandInput,
          realms: namedRealms.realms,
          dedupeKey: null,
        },
        queue,
        dbAdapter,
        userInitiatedPriority,
      );
      executedCommands++;
    } catch (error) {
      console.error(`Failed to enqueue webhook command ${commandURL}:`, error);
    }
  }

  let deliveryId = webhookDeliveryId(headers, automationPayload);
  let automationRuns = await startAutomationRuns(deps, {
    webhookPath: webhook.path,
    owner: webhook.owner,
    deliveryId: deliveryId.id,
    payload: automationPayload,
  });
  let failedAutomations = automationRuns.filter(
    ({ kind }) => kind === 'failed',
  ).length;

  if (
    failedAutomations > 0 &&
    deliveryId.fromSender &&
    executedCommands === 0
  ) {
    return {
      kind: 'redeliver',
      message: `${failedAutomations} automations failed to take the delivery`,
    };
  }
  if (matchedCommands > 0 && executedCommands === 0) {
    return {
      kind: 'redeliver',
      message: `All ${matchedCommands} matched commands failed to process`,
    };
  }
  return {
    kind: 'received',
    commandsExecuted: executedCommands,
    automationRunsStarted: automationRuns.reduce(
      (count, outcome) =>
        outcome.kind === 'started'
          ? count + outcome.runs.filter(({ created }) => created).length
          : count,
      0,
    ),
  };
}

// Starts the automation runs the delivery starts, logging what each automation
// did that a person looking for a missing run needs: a failure, a pause, and
// a card that can't be read.
async function startAutomationRuns(
  deps: Reads,
  delivery: WebhookDelivery,
): Promise<WebhookRunOutcome[]> {
  let { dbAdapter, definitionLookup, virtualNetwork, queue } = deps;
  let outcomes: WebhookRunOutcome[];
  try {
    outcomes = await startWebhookAutomationRuns(dbAdapter, delivery, {
      queue,
      virtualNetwork,
      matrixServerName: deps.matrixServerName,
      readDeclaration: (automationId) =>
        readRunDeclaration({
          dbAdapter,
          definitionLookup,
          virtualNetwork,
          automationId,
        }),
      reportRunChange: realmServerRunChangeReporter(deps),
      reportAutomationChange: realmServerAutomationChangeReporter(deps),
    });
  } catch (error) {
    console.error(
      `Failed to find the automations delivery ${delivery.deliveryId} to webhook ${delivery.webhookPath} starts:`,
      error,
    );
    return [
      {
        kind: 'failed',
        automationId: 'unknown' as RealmResourceIdentifier,
        error,
      },
    ];
  }
  for (let outcome of outcomes) {
    if (outcome.kind === 'failed') {
      console.error(
        `Automation ${outcome.automationId} failed to take delivery ${delivery.deliveryId} to webhook ${delivery.webhookPath}:`,
        outcome.error,
      );
    } else if (outcome.kind === 'paused') {
      console.warn(
        outcome.reason === 'webhook-owner-lost-access'
          ? `Automation ${outcome.automationId} paused: the owner of webhook ${delivery.webhookPath} is no longer a direct writer of its realm`
          : `Automation ${outcome.automationId} paused on a delivery to webhook ${delivery.webhookPath}: ${outcome.reason}`,
      );
    } else if (outcome.kind === 'skipped' && outcome.reason === 'unreadable') {
      console.warn(
        `Automation ${outcome.automationId} took no delivery to webhook ${delivery.webhookPath}: its card doesn't read as an automation`,
      );
    }
  }
  return outcomes;
}
