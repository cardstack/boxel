import {
  isBotCommandFilter,
  logger,
  param,
  query,
  userInitiatedPriority,
  type DBAdapter,
  type QueuePublisher,
  type RunCommandResponse,
} from '@cardstack/runtime-common';
import { enqueueRunCommandJob } from '@cardstack/runtime-common/jobs/run-command';
import { parseNamedRealms } from '@cardstack/runtime-common/run-command-request';
import type { BotTriggerContent as BotTriggerEventContent } from '@cardstack/base/matrix-event';
import { isSubmissionRejection } from './submission-rejected-error.ts';

const log = logger('bot-runner');

export interface EnqueueRunCommandOptions {
  runAs: string;
  realmURL: string;
  command: string;
  commandInput: Record<string, any> | null;
  // Realms besides `realmURL` the command holds a session for, each held to
  // `runAs`'s permissions there.
  realms?: string[] | null;
  concurrencyGroup?: string;
}

export type EnqueueRunCommandFn = (
  opts: EnqueueRunCommandOptions,
) => Promise<RunCommandResponse>;

export interface BotCommandHandler {
  matches(eventContent: BotTriggerEventContent): boolean;
  handle(
    runAs: string,
    eventContent: BotTriggerEventContent,
  ): Promise<RunCommandResponse | void>;
}

export function makeEnqueueRunCommand(
  queuePublisher: QueuePublisher,
  dbAdapter: DBAdapter,
): EnqueueRunCommandFn {
  return async function enqueueRunCommand({
    runAs,
    realmURL,
    command,
    commandInput,
    realms,
    concurrencyGroup,
  }) {
    let job = await enqueueRunCommandJob(
      {
        realmURL,
        realmUsername: runAs,
        runAs,
        command,
        commandInput,
        realms: realms ?? null,
        dedupeKey: null,
      },
      queuePublisher,
      dbAdapter,
      userInitiatedPriority,
      concurrencyGroup ? { concurrencyGroup } : undefined,
    );
    return await job.done;
  };
}

interface BotCommandRegistration {
  type: string;
  command: string;
  // The realms the registration names, which its runs hold a session for
  // besides the trigger's realm.
  realms: string[] | null;
}

export class CommandRunner {
  private enqueueRunCommand: EnqueueRunCommandFn;
  private dbAdapter: DBAdapter;
  private handlers: BotCommandHandler[];

  constructor(
    dbAdapter: DBAdapter,
    queuePublisher: QueuePublisher,
    handlers: BotCommandHandler[] = [],
  ) {
    this.dbAdapter = dbAdapter;
    this.handlers = handlers;
    this.enqueueRunCommand = makeEnqueueRunCommand(queuePublisher, dbAdapter);
  }

  async maybeEnqueueCommand(
    runAs: string,
    eventContent: BotTriggerEventContent,
    registrationId: string,
  ): Promise<void | RunCommandResponse> {
    try {
      let allowedCommands =
        await this.getCommandsForRegistration(registrationId);
      if (
        !allowedCommands.length ||
        typeof eventContent.type !== 'string' ||
        !allowedCommands.some((entry) => entry.type === eventContent.type)
      ) {
        return;
      }

      if (
        !eventContent?.input ||
        typeof eventContent.input !== 'object' ||
        Array.isArray(eventContent.input)
      ) {
        return;
      }

      let realmURL =
        typeof eventContent.realm === 'string' ? eventContent.realm : undefined;
      let commandRegistration = allowedCommands.find(
        (entry) => entry.type === eventContent.type,
      );
      let command = commandRegistration?.command?.trim();

      if (!realmURL || !command) {
        log.warn(
          'bot trigger missing required input for command (need realmURL and command)',
          { realmURL, command },
        );
        return;
      }

      let handler = this.handlers.find((h) => h.matches(eventContent));
      if (handler) {
        return await handler.handle(runAs, eventContent);
      }

      return await this.enqueueRunCommand({
        runAs,
        realmURL,
        command,
        commandInput: eventContent.input as Record<string, unknown>,
        realms: await this.realmsForRunner(
          commandRegistration?.realms ?? null,
          registrationId,
          runAs,
        ),
      });
    } catch (error) {
      let level = isSubmissionRejection(error)
        ? ('warn' as const)
        : ('error' as const);
      log[level]('error in maybeEnqueueCommand', {
        runAs,
        eventType: eventContent.type,
        error,
      });
      throw error;
    }
  }

  // The realms a registration names are its owner's to name: a run holds a
  // session for each, so they reach a run only when the owner is the one
  // running the command. A trigger another user sends runs with the realm it
  // names alone, so the registration's command never holds that user's
  // sessions for realms the user didn't choose.
  private async realmsForRunner(
    realms: string[] | null,
    registrationId: string,
    runAs: string,
  ): Promise<string[] | null> {
    if (!realms) {
      return null;
    }
    let rows = await query(this.dbAdapter, [
      `SELECT username FROM bot_registrations WHERE id = `,
      param(registrationId),
    ]);
    return rows[0]?.username === runAs ? realms : null;
  }

  private async getCommandsForRegistration(
    registrationId: string,
  ): Promise<BotCommandRegistration[]> {
    let rows = await query(this.dbAdapter, [
      `SELECT command_filter, command, realms FROM bot_commands WHERE bot_id = `,
      param(registrationId),
    ]);

    let commands: BotCommandRegistration[] = [];
    for (let row of rows) {
      let filter = row.command_filter;
      if (!isBotCommandFilter(filter)) {
        continue;
      }
      if (typeof row.command !== 'string' || !row.command.trim()) {
        continue;
      }
      let namedRealms = parseNamedRealms(row.realms);
      if (!namedRealms.ok) {
        log.warn('bot command names realms that cannot be read, skipping', {
          registrationId,
          command: row.command,
          error: namedRealms.error,
        });
        continue;
      }
      commands.push({
        type: filter.content_type,
        command: row.command,
        realms: namedRealms.realms,
      });
    }
    return commands;
  }
}
