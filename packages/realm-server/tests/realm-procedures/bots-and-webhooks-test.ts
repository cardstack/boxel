import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { BOT_TRIGGER_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { noLimits } from '@cardstack/runtime-common/realm-procedures/contract';
import type { PgAdapter } from '@cardstack/postgres';
import type { QueuePublisher } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { execute } from '../../realm-procedures/server.ts';
import type { ServerProcedure } from '../../realm-procedures/procedure.ts';
import {
  addBotCommand,
  deleteBotCommand,
  listBotCommands,
} from '../../realm-procedures/procedures/bot-commands.ts';
import {
  listBotRegistrations,
  registerBot,
  unregisterBot,
} from '../../realm-procedures/procedures/bot-registrations.ts';
import {
  createIncomingWebhook,
  deleteIncomingWebhook,
  listIncomingWebhooks,
  rotateIncomingWebhookSecret,
} from '../../realm-procedures/procedures/incoming-webhooks.ts';
import {
  addWebhookCommand,
  deleteWebhookCommand,
  listWebhookCommands,
} from '../../realm-procedures/procedures/webhook-commands.ts';
import { receiveWebhookDelivery } from '../../realm-procedures/procedures/webhook-delivery.ts';
import { insertUser, setupDB, setupSecretsKeyring } from '../helpers/index.ts';
import { clearedDepsFor } from '../helpers/workspace-list.ts';
import type { RequestDocument } from '../../realm-procedures/procedures/bot-and-webhook-checks.ts';

// ============================================================================
// The bot and webhook routes' procedures, run through `execute` as every
// caller runs them: Clear, then the work. No server is mounted and no
// request is sent.
// ============================================================================

const SERVER = 'http://127.0.0.1:4444/';
const OWNER = '@owner:localhost';
const OTHER = '@other:localhost';
const NO_ACCOUNT = '@no-account:localhost';
const FILTER = {
  type: 'matrix-event',
  event_type: BOT_TRIGGER_EVENT_TYPE,
  content_type: 'greet',
};

function sessionOf(user: string): UserRequester {
  return {
    kind: 'user',
    bearer: user,
    via: 'session',
    issuedAt: Math.floor(Date.now() / 1000),
    limits: {},
  };
}

const PROCEDURES = {
  registerBot,
  listBotRegistrations,
  unregisterBot,
  addBotCommand,
  listBotCommands,
  deleteBotCommand,
  createIncomingWebhook,
  listIncomingWebhooks,
  deleteIncomingWebhook,
  rotateIncomingWebhookSecret,
  addWebhookCommand,
  listWebhookCommands,
  deleteWebhookCommand,
};

// The procedures whose input is the request body.
const BODY_PROCEDURES: ServerProcedure<
  { body: RequestDocument },
  any,
  'user',
  any
>[] = [
  registerBot,
  unregisterBot,
  addBotCommand,
  deleteBotCommand,
  createIncomingWebhook,
  deleteIncomingWebhook,
  rotateIncomingWebhookSecret,
  addWebhookCommand,
  deleteWebhookCommand,
];

module(`realm-procedures/${basename(import.meta.filename)}`, function (hooks) {
  let db: PgAdapter;
  let queue: QueuePublisher;

  // Creating a webhook seals its signing secret.
  setupSecretsKeyring(hooks);

  setupDB(hooks, {
    beforeEach: async (dbAdapter, publisher) => {
      db = dbAdapter;
      queue = publisher;
      await insertUser(db, OWNER, 'cus_owner', 'owner@example.com');
      await insertUser(db, OTHER, 'cus_other', 'other@example.com');
    },
  });

  async function run<I, O>(
    procedure: ServerProcedure<I, O, 'user', any>,
    requester: Requester,
    input: () => Promise<I>,
  ) {
    let executed = await execute(
      { ...clearedDepsFor(db, SERVER), dbAdapter: db },
      procedure,
      { requester, target: { kind: 'caller' }, input, transport: 'http' },
      noLimits,
    );
    return isRefusal(executed) ? executed : executed.result;
  }

  async function result<I, O>(
    procedure: ServerProcedure<I, O, 'user', any>,
    user: string,
    input: I,
  ): Promise<O> {
    let outcome = await run(procedure, sessionOf(user), async () => input);
    if (isRefusal(outcome)) {
      throw new Error(`refused: ${outcome.message}`);
    }
    return outcome as O;
  }

  async function refusal<I>(
    procedure: ServerProcedure<I, unknown, 'user', any>,
    requester: Requester,
    input: I,
  ) {
    let outcome = await run(procedure, requester, async () => input);
    if (!isRefusal(outcome)) {
      throw new Error(`not refused: ${JSON.stringify(outcome)}`);
    }
    return { code: outcome.reason.code, message: outcome.message };
  }

  test('each procedure asks a user about nothing but the caller, at read to list and at write otherwise, refusing the connector a write', function (assert) {
    let declared = Object.fromEntries(
      Object.entries(PROCEDURES).map(([name, { descriptor }]) => [
        name,
        [
          descriptor.name,
          descriptor.level,
          descriptor.target,
          descriptor.posture,
        ],
      ]),
    );
    let expected = Object.fromEntries(
      Object.keys(PROCEDURES).map((name) => [
        name,
        [
          name,
          name.startsWith('list') ? 'read' : 'write',
          'caller',
          name.startsWith('list')
            ? { callers: 'user' }
            : { callers: 'user', refusesConnector: true },
        ],
      ]),
    );
    assert.deepEqual(declared, expected);
  });

  test('a caller with no credential is refused before the body is read', async function (assert) {
    for (let procedure of BODY_PROCEDURES) {
      let outcome = await run(procedure, { kind: 'anonymous' }, async () => {
        throw new Error('the input was decoded for a caller Clear refused');
      });
      assert.strictEqual(
        isRefusal(outcome) ? outcome.reason.code : 'served',
        'authentication-required',
        procedure.descriptor.name,
      );
    }
  });

  // The account check comes before the body is parsed, so a caller with no
  // account who sends no JSON is told "user is not found".
  test('a caller with no Boxel account is refused before the body is validated', async function (assert) {
    for (let procedure of BODY_PROCEDURES) {
      assert.deepEqual(
        await refusal(procedure, sessionOf(NO_ACCOUNT), {
          body: { invalidJSON: true },
        }),
        { code: 'not-found', message: 'user is not found' },
        procedure.descriptor.name,
      );
    }
    assert.deepEqual(
      await refusal(listWebhookCommands, sessionOf(NO_ACCOUNT), {
        incomingWebhookId: 'not-a-uuid',
      }),
      { code: 'not-found', message: 'user is not found' },
    );
    assert.deepEqual(
      await refusal(registerBot, sessionOf(OWNER), {
        body: { invalidJSON: true },
      }),
      {
        code: 'invalid-input',
        message: 'Request body is not valid JSON-API - invalid JSON',
      },
      'a caller with an account is told the body is not JSON',
    );
  });

  test('a bot registration and its commands belong to the caller alone', async function (assert) {
    assert.deepEqual(
      await refusal(registerBot, sessionOf(OWNER), {
        body: {
          json: {
            data: { type: 'bot-registration', attributes: { username: OTHER } },
          },
        },
      }),
      { code: 'forbidden', message: 'username must match authenticated user' },
    );

    let registration = await result(registerBot, OWNER, {
      body: {
        json: {
          data: { type: 'bot-registration', attributes: { username: OWNER } },
        },
      },
    });
    let command = await result(addBotCommand, OWNER, {
      body: {
        json: {
          data: {
            type: 'bot-command',
            attributes: {
              botId: registration.id,
              command: 'http://localhost:4201/commands/greet',
              filter: FILTER,
            },
          },
        },
      },
    });
    assert.deepEqual(
      (await result(listBotCommands, OWNER, { botId: undefined })).map(
        ({ id, botId }) => ({ id, botId }),
      ),
      [{ id: command.id, botId: registration.id }],
    );
    assert.deepEqual(
      await result(listBotCommands, OTHER, { botId: registration.id }),
      [],
      "another user lists none of the owner's commands",
    );
    assert.deepEqual(
      await refusal(addBotCommand, sessionOf(OTHER), {
        body: {
          json: {
            data: {
              type: 'bot-command',
              attributes: {
                botId: registration.id,
                command: 'http://localhost:4201/commands/greet',
                filter: FILTER,
              },
            },
          },
        },
      }),
      {
        code: 'forbidden',
        message: 'bot registration belongs to a different user',
      },
    );
    assert.deepEqual(
      await refusal(deleteBotCommand, sessionOf(OTHER), {
        body: { json: { data: { id: command.id } } },
      }),
      { code: 'forbidden', message: 'bot command belongs to a different user' },
    );
    assert.deepEqual(
      await refusal(unregisterBot, sessionOf(OTHER), {
        body: { json: { data: { id: registration.id } } },
      }),
      {
        code: 'forbidden',
        message: 'bot registration belongs to a different user',
      },
    );

    await result(deleteBotCommand, OWNER, {
      body: { json: { data: { id: command.id } } },
    });
    await result(unregisterBot, OWNER, {
      body: { json: { data: { id: registration.id } } },
    });
    assert.deepEqual(await result(listBotRegistrations, OWNER, {}), []);
  });

  test('an incoming webhook and its commands belong to the caller alone', async function (assert) {
    let webhook = await result(createIncomingWebhook, OWNER, {
      body: {
        json: {
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: { header: 'X-Signature', encoding: 'hex' },
            },
          },
        },
      },
    });
    assert.strictEqual(typeof webhook.signingSecret, 'string');
    let listed = await result(listIncomingWebhooks, OWNER, {});
    assert.deepEqual(
      listed.map(({ row, signingSecret }) => ({ id: row.id, signingSecret })),
      [{ id: webhook.row.id, signingSecret: undefined }],
      'a list shows no signing secret',
    );

    let byId = { body: { json: { data: { id: webhook.row.id } } } };
    assert.deepEqual(
      await refusal(rotateIncomingWebhookSecret, sessionOf(OTHER), byId),
      {
        code: 'forbidden',
        message: 'incoming webhook belongs to a different user',
      },
    );
    assert.deepEqual(
      await refusal(addWebhookCommand, sessionOf(OTHER), {
        body: {
          json: {
            data: {
              type: 'webhook-command',
              attributes: {
                incomingWebhookId: webhook.row.id,
                command: 'http://localhost:4201/commands/on-push',
              },
            },
          },
        },
      }),
      {
        code: 'forbidden',
        message: 'incoming webhook belongs to a different user',
      },
    );

    let command = await result(addWebhookCommand, OWNER, {
      body: {
        json: {
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhook.row.id,
              command: 'http://localhost:4201/commands/on-push',
            },
          },
        },
      },
    });
    assert.deepEqual(
      (
        await result(listWebhookCommands, OWNER, {
          incomingWebhookId: webhook.row.id,
        })
      ).map(({ id }) => id),
      [command.id],
    );
    assert.deepEqual(
      await refusal(deleteWebhookCommand, sessionOf(OTHER), {
        body: { json: { data: { id: command.id } } },
      }),
      {
        code: 'forbidden',
        message: 'webhook command belongs to a different user',
      },
    );

    let rotated = await result(rotateIncomingWebhookSecret, OWNER, byId);
    assert.notStrictEqual(rotated.signingSecret, webhook.signingSecret);

    await result(deleteIncomingWebhook, OWNER, byId);
    assert.deepEqual(
      await refusal(rotateIncomingWebhookSecret, sessionOf(OWNER), byId),
      { code: 'not-found', message: 'incoming webhook is not found' },
      'a deleted webhook has no secret to rotate',
    );
    assert.strictEqual(
      await result(deleteIncomingWebhook, OWNER, byId),
      undefined,
      'deleting it again succeeds',
    );
  });

  test('a delivery enqueues its own webhook’s commands, as the webhook’s owner', async function (assert) {
    async function webhookWithCommand(user: string, command: string) {
      let webhook = await result(createIncomingWebhook, user, {
        body: {
          json: {
            data: {
              type: 'incoming-webhook',
              attributes: {
                verificationType: 'HMAC_SHA256_HEADER',
                verificationConfig: { header: 'X-Signature', encoding: 'hex' },
              },
            },
          },
        },
      });
      await result(addWebhookCommand, user, {
        body: {
          json: {
            data: {
              type: 'webhook-command',
              attributes: { incomingWebhookId: webhook.row.id, command },
            },
          },
        },
      });
      return webhook.row;
    }
    let owners = await webhookWithCommand(
      OWNER,
      'http://localhost:4201/commands/on-push',
    );
    await webhookWithCommand(OTHER, 'http://localhost:4201/commands/other');

    let sender: ServiceRequester = {
      kind: 'service',
      service: 'webhook',
      webhook: {
        id: owners.id,
        path: owners.webhook_path,
        owner: OWNER,
      },
    };
    let executed = await execute(
      {
        ...clearedDepsFor(db, SERVER),
        dbAdapter: db,
        queue,
        reconciler: { lookupOrMount: async () => undefined },
      } as any,
      receiveWebhookDelivery,
      {
        requester: sender,
        target: { kind: 'server' },
        input: async () => ({
          body: JSON.stringify({ ref: 'main' }),
          headers: { 'content-type': 'application/json' },
        }),
        transport: 'http',
      },
      noLimits,
    );
    assert.deepEqual(isRefusal(executed) ? executed : executed.result, {
      kind: 'received',
      commandsExecuted: 1,
      automationRunsStarted: 0,
    });
    let jobs = await db.execute(
      `SELECT args FROM jobs WHERE job_type = 'run-command'`,
    );
    assert.deepEqual(
      jobs.map(({ args }) => {
        let { command, runAs, realmUsername, commandInput } = args as Record<
          string,
          unknown
        >;
        return { command, runAs, realmUsername, commandInput };
      }),
      [
        {
          command: 'http://localhost:4201/commands/on-push',
          runAs: OWNER,
          realmUsername: OWNER,
          commandInput: { payload: { ref: 'main' } },
        },
      ],
      'only the delivered webhook’s command runs, as its owner',
    );
  });
});
