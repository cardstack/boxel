import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createHmac } from 'crypto';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import {
  realmSecretSeed,
  insertIncomingWebhookRow,
  insertUser,
  setupSecretsKeyring,
} from '../helpers/index.ts';
import {
  insertPermissions,
  param,
  query,
  uuidv4,
} from '@cardstack/runtime-common';
import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  runCommand as runCommandTask,
  type RunCommandArgs,
} from '@cardstack/runtime-common/tasks/run-command';
import { setupServerEndpointsTest } from './helpers.ts';
import { logLinesDuring } from '../helpers/log-capture.ts';
import {
  extractRealmFromPrBody,
  extractBranchNameFromPayload,
} from '../../handlers/webhook-filter-handlers.ts';

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('Webhook Receiver Endpoint', function (hooks) {
    let context = setupServerEndpointsTest(hooks);
    setupSecretsKeyring(hooks);

    test('returns 404 for unknown webhook path', async function (assert) {
      let response = await context.request
        .post('/_webhooks/whk_nonexistent')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ event: 'test' }));

      assert.strictEqual(response.status, 404, 'HTTP 404 status');
    });

    test('returns 401 for invalid HMAC signature', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let createResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookPath = createResponse.body.data.attributes.webhookPath;

      let payload = JSON.stringify({ event: 'push', ref: 'refs/heads/main' });

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', 'sha256=invalidsignature')
        .send(payload);

      assert.strictEqual(response.status, 401, 'HTTP 401 status');
    });

    test('returns 200 for valid HMAC_SHA256_HEADER signature with hex encoding', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let createResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookPath = createResponse.body.data.attributes.webhookPath;
      let signingSecret = createResponse.body.data.attributes.signingSecret;

      let payload = JSON.stringify({ event: 'push', ref: 'refs/heads/main' });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.deepEqual(
        response.body,
        { status: 'received', commandsExecuted: 0, automationRunsStarted: 0 },
        'response indicates receipt with no commands executed',
      );
    });

    test('the receiver verifies with the sealed secret', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      let signingSecret = 'a'.repeat(64);
      await insertIncomingWebhookRow(context.dbAdapter, {
        username: matrixUserId,
        webhookPath: 'whk_sealed',
        signingSecret,
      });
      let payload = JSON.stringify({ event: 'push' });

      let response = await context.request
        .post('/_webhooks/whk_sealed')
        .set('Content-Type', 'application/json')
        .set(
          'X-Hub-Signature-256',
          'sha256=' +
            createHmac('sha256', signingSecret)
              .update(payload, 'utf8')
              .digest('hex'),
        )
        .send(payload);

      assert.strictEqual(response.status, 200);
    });

    test("a webhook whose sealed secret doesn't open verifies nothing, and is reported", async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      let signingSecret = 'b'.repeat(64);
      await insertIncomingWebhookRow(context.dbAdapter, {
        username: matrixUserId,
        webhookPath: 'whk_tampered',
        signingSecret,
      });
      // A sealed value that no longer opens.
      await context.dbAdapter.execute(
        `UPDATE incoming_webhooks SET signing_secret_tag = decode(repeat('00', 16), 'hex')
         WHERE webhook_path = 'whk_tampered'`,
      );
      let payload = JSON.stringify({ event: 'push' });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let status: number | undefined;
      let lines = await logLinesDuring(
        ['incoming-webhook-secrets'],
        async () => {
          let response = await context.request
            .post('/_webhooks/whk_tampered')
            .set('Content-Type', 'application/json')
            .set('X-Hub-Signature-256', signature)
            .send(payload);
          status = response.status;
        },
      );

      assert.strictEqual(
        status,
        500,
        'a delivery signed with the secret is not accepted',
      );
      let errors = lines.filter(({ level }) => level === 'error');
      assert.strictEqual(errors.length, 1, 'the receiver reports the row');
      assert.false(
        errors[0].message.includes(signingSecret),
        'the report never carries the secret',
      );
    });

    test('returns 200 for valid signature with base64 encoding', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let createResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Shopify-Hmac-SHA256',
                encoding: 'base64',
              },
            },
          },
        });

      let webhookPath = createResponse.body.data.attributes.webhookPath;
      let signingSecret = createResponse.body.data.attributes.signingSecret;

      let payload = JSON.stringify({
        event: 'order_created',
        id: 12345,
      });
      let signature = createHmac('sha256', signingSecret)
        .update(payload, 'utf8')
        .digest('base64');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Shopify-Hmac-SHA256', signature)
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
    });

    test('returns 401 when signature header is missing', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      await insertIncomingWebhookRow(context.dbAdapter, {
        username: matrixUserId,
        webhookPath: 'whk_noheader',
        signingSecret: 'testsecret123',
      });

      let payload = JSON.stringify({ event: 'test' });

      let response = await context.request
        .post('/_webhooks/whk_noheader')
        .set('Content-Type', 'application/json')
        .send(payload);

      assert.strictEqual(
        response.status,
        401,
        'HTTP 401 when signature header is missing',
      );
    });

    test('is a public endpoint (no JWT required)', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let createResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookPath = createResponse.body.data.attributes.webhookPath;
      let signingSecret = createResponse.body.data.attributes.signingSecret;

      let payload = JSON.stringify({ test: true });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      // No Authorization header set - this should still work
      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .send(payload);

      // Should be 200 (not 401 from JWT middleware)
      assert.strictEqual(
        response.status,
        200,
        'webhook receiver does not require JWT',
      );
    });

    test('executes webhook command when signature is valid', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      // Create webhook
      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register webhook command
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: null,
            },
          },
        });

      // Send webhook with valid signature
      let payload = JSON.stringify({
        action: 'opened',
        pull_request: { number: 123 },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.status,
        'received',
        'webhook was received',
      );
      assert.strictEqual(
        response.body.commandsExecuted,
        1,
        'command was enqueued for execution',
      );
    });

    test('an application/octet-stream delivery reaches its command with its payload', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      let auth = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;
      let created = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', auth)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });
      let { webhookPath, signingSecret } = created.body.data.attributes;
      let command = 'http://test-realm/commands/on-octet-stream';
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', auth)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: created.body.data.id,
              command,
              filter: null,
            },
          },
        });

      let payload = JSON.stringify({ ref: 'refs/heads/main', size: 3 });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');
      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/octet-stream')
        .set('X-Hub-Signature-256', signature)
        .send(payload);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.commandsExecuted, 1);

      let [job] = (await query(context.dbAdapter, [
        `SELECT args FROM jobs WHERE job_type = 'run-command' AND args->>'command' = `,
        param(command),
      ])) as { args: RunCommandArgs }[];
      assert.deepEqual(
        job?.args.commandInput,
        { payload: { ref: 'refs/heads/main', size: 3 } },
        'the command gets the payload the signature covered',
      );
    });

    test('runs a webhook command with the realms its registration names, holding a session for a named private realm', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      let workRealm = 'http://localhost:4201/user-work/';
      let notesRealm = 'http://localhost:4201/user-notes/';
      // The webhook's owner can write the realm the command runs against and
      // read a private notes realm. Another private realm the owner can read
      // is named by nobody.
      await insertPermissions(context.dbAdapter, new URL(workRealm), {
        [matrixUserId]: ['read', 'write'],
      });
      await insertPermissions(context.dbAdapter, new URL(notesRealm), {
        [matrixUserId]: ['read'],
      });
      await insertPermissions(
        context.dbAdapter,
        new URL('http://localhost:4201/user-unnamed/'),
        { [matrixUserId]: ['read'] },
      );

      let signingSecret = 'realms-signing-secret';
      let incomingWebhookId = await insertIncomingWebhookRow(
        context.dbAdapter,
        {
          username: matrixUserId,
          webhookPath: 'whk_named_realms',
          signingSecret,
        },
      );
      let authorization = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;
      let registered = await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', authorization)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId,
              command: `${workRealm}summarize-notes/default`,
              filter: { realmUrl: workRealm },
              realms: [notesRealm],
            },
          },
        });
      assert.strictEqual(registered.status, 201, registered.text);

      let payload = JSON.stringify({ action: 'opened' });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');
      let response = await context.request
        .post('/_webhooks/whk_named_realms')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .send(payload);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.body.commandsExecuted, 1);

      let [job] = (await query(context.dbAdapter, [
        `SELECT args FROM jobs WHERE job_type = 'run-command' AND args->>'command' = `,
        param(`${workRealm}summarize-notes/default`),
      ])) as { args: RunCommandArgs }[];
      assert.deepEqual(
        job?.args.realms,
        [notesRealm],
        'the job names the realms the registration names',
      );

      // The worker runs the job: its tab holds a session for the private
      // realm the registration names, and none for the realm nobody named.
      let mintedPermissions: Record<string, unknown> | undefined;
      let ranCommand: { commandInput?: Record<string, any> | null } | undefined;
      let task = runCommandTask({
        dbAdapter: context.dbAdapter,
        queuePublisher: context.publisher,
        indexWriter: {} as any,
        prerenderer: {
          prerenderModule: async () => {
            throw new Error('not used');
          },
          prerenderVisit: async () => {
            throw new Error('not used');
          },
          runCommand: async (args) => {
            ranCommand = args;
            return { status: 'ready', cardResultString: '{}' };
          },
        },
        definitionLookup: {} as any,
        virtualNetwork: context.virtualNetwork,
        log: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
          trace: () => {},
        } as any,
        matrixURL: 'http://localhost:8008',
        matrixServerName: 'localhost',
        getReader: () => ({}) as any,
        getAuthedFetch: async () => fetch,
        createPrerenderAuth: (_userId, permissions) => {
          mintedPermissions = permissions;
          return 'signed-auth-token';
        },
        reportStatus: () => {},
      } as TaskArgs);
      let result = await task({ ...job.args, jobInfo: { id: 1 } as any });

      assert.strictEqual(result.status, 'ready', 'the command ran');
      assert.deepEqual(mintedPermissions, {
        [workRealm]: ['read', 'write'],
        [notesRealm]: ['read'],
      });
      assert.deepEqual(ranCommand?.commandInput?.accessibleRealms, [
        workRealm,
        notesRealm,
      ]);
    });

    test('filters commands by event type', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      // Create webhook
      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register command filtered to 'push' events only
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        )
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: { type: 'github-event', eventType: 'push' },
            },
          },
        });

      // Send 'pull_request' event (should NOT execute command)
      let payload = JSON.stringify({
        action: 'opened',
        pull_request: { number: 123 },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        0,
        'command was filtered out by event type',
      );
    });

    test('command matched by eventType filter is pending execution', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register command with roomId and realm in filter
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'pull_request',
                roomId: '!room:localhost',
                realm: 'http://localhost:4201/submissions/',
              },
            },
          },
        });

      let payload = JSON.stringify({
        action: 'opened',
        pull_request: {
          number: 42,
          html_url: 'https://github.com/test/repo/pull/42',
          body: '- Workflow Card: [http://localhost:4201/user/realm/SubmissionWorkflowCard/abc-123](http://localhost:4201/user/realm/SubmissionWorkflowCard/abc-123)',
        },
        sender: { login: 'testuser' },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        1,
        'command was enqueued for execution',
      );
    });
  });

  module('Origin-based filtering', function (hooks) {
    let context = setupServerEndpointsTest(hooks);
    setupSecretsKeyring(hooks);

    test('rejects event when PR origin does not match filter realm', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register command for production realm
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'pull_request',
                realm: 'https://app.boxel.ai/submissions/',
              },
            },
          },
        });

      // Send event from a STAGING PR (different origin)
      let payload = JSON.stringify({
        action: 'opened',
        pull_request: {
          number: 100,
          body: '- Workflow Card: [https://realms-staging.stack.cards/user/realm/SubmissionWorkflowCard/abc-123](https://realms-staging.stack.cards/user/realm/SubmissionWorkflowCard/abc-123)',
        },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        0,
        'command was rejected because PR origin does not match filter realm',
      );
    });

    test('accepts event when PR origin matches filter realm', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register command for production realm
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'pull_request',
                realm: 'https://app.boxel.ai/submissions/',
              },
            },
          },
        });

      // Send event from a PRODUCTION PR (same origin)
      let payload = JSON.stringify({
        action: 'opened',
        pull_request: {
          number: 200,
          body: '- Workflow Card: [https://app.boxel.ai/richard.tan/my-realm/SubmissionWorkflowCard/def-456](https://app.boxel.ai/richard.tan/my-realm/SubmissionWorkflowCard/def-456)',
        },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        1,
        'command was accepted because PR origin matches filter realm',
      );
    });

    test('rejects event when realm cannot be resolved from payload', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'pull_request',
                realm: 'https://app.boxel.ai/submissions/',
              },
            },
          },
        });

      // Send event with no Workflow Card in PR body
      let payload = JSON.stringify({
        action: 'opened',
        pull_request: {
          number: 999,
          body: '## Summary\nNo submission card here',
        },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'pull_request')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        0,
        'command was rejected because realm could not be resolved (fail-closed)',
      );
    });
  });

  module('check_run DB lookup routing', function (hooks) {
    let context = setupServerEndpointsTest(hooks);
    setupSecretsKeyring(hooks);

    test('check_run event matches via PrCard DB lookup', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      // Insert a PrCard into boxel_index
      let prCardId = uuidv4();
      let prCardUrl = `https://app.boxel.ai/submissions/PrCard/${prCardId}`;
      await query(context.dbAdapter, [
        `INSERT INTO boxel_index (url, file_alias, realm_url, generation, type, pristine_doc, search_doc, deps, is_deleted, indexed_at)`,
        `VALUES (`,
        param(prCardUrl),
        `,`,
        param(prCardUrl),
        `,`,
        param('https://app.boxel.ai/submissions/'),
        `,`,
        param(1),
        `,`,
        param('instance'),
        `,`,
        `'{}'::jsonb`,
        `,`,
        `'{"prNumber": "55", "branchName": "feature/test-branch"}'::jsonb`,
        `,`,
        `'[]'::jsonb`,
        `,`,
        param(false),
        `,`,
        param(Date.now()),
        `)`,
      ]);

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'check_run',
                realm: 'https://app.boxel.ai/submissions/',
              },
            },
          },
        });

      let payload = JSON.stringify({
        action: 'completed',
        check_run: {
          id: 1,
          check_suite: { head_branch: 'feature/test-branch' },
          pull_requests: [{ number: 55 }],
        },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'check_run')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        1,
        'check_run matched via PrCard DB lookup',
      );
    });

    test('check_run event rejected when PrCard origin differs from filter realm', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let jwt = `Bearer ${createRealmServerJWT(
        { user: matrixUserId, sessionRoom: 'session-room-test' },
        realmSecretSeed,
      )}`;

      // Insert a PrCard in STAGING
      let prCardId = uuidv4();
      let prCardUrl = `https://realms-staging.stack.cards/submissions/PrCard/${prCardId}`;
      await query(context.dbAdapter, [
        `INSERT INTO boxel_index (url, file_alias, realm_url, generation, type, pristine_doc, search_doc, deps, is_deleted, indexed_at)`,
        `VALUES (`,
        param(prCardUrl),
        `,`,
        param(prCardUrl),
        `,`,
        param('https://realms-staging.stack.cards/submissions/'),
        `,`,
        param(1),
        `,`,
        param('instance'),
        `,`,
        `'{}'::jsonb`,
        `,`,
        `'{"branchName": "feature/staging-branch"}'::jsonb`,
        `,`,
        `'[]'::jsonb`,
        `,`,
        param(false),
        `,`,
        param(Date.now()),
        `)`,
      ]);

      let createWebhookResponse = await context.request
        .post('/_incoming-webhooks')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'incoming-webhook',
            attributes: {
              verificationType: 'HMAC_SHA256_HEADER',
              verificationConfig: {
                header: 'X-Hub-Signature-256',
                encoding: 'hex',
              },
            },
          },
        });

      let webhookId = createWebhookResponse.body.data.id;
      let webhookPath = createWebhookResponse.body.data.attributes.webhookPath;
      let signingSecret =
        createWebhookResponse.body.data.attributes.signingSecret;

      // Register command for PRODUCTION realm
      await context.request
        .post('/_webhook-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set('Authorization', jwt)
        .send({
          data: {
            type: 'webhook-command',
            attributes: {
              incomingWebhookId: webhookId,
              command: `http://test-realm/commands/process-github-event`,
              filter: {
                type: 'github-event',
                eventType: 'check_run',
                realm: 'https://app.boxel.ai/submissions/',
              },
            },
          },
        });

      // check_run — PrCard is in staging, command is production
      let payload = JSON.stringify({
        action: 'completed',
        check_run: {
          id: 2,
          check_suite: { head_branch: 'feature/staging-branch' },
          pull_requests: [{ number: 77 }],
        },
      });
      let signature =
        'sha256=' +
        createHmac('sha256', signingSecret)
          .update(payload, 'utf8')
          .digest('hex');

      let response = await context.request
        .post(`/_webhooks/${webhookPath}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', signature)
        .set('X-GitHub-Event', 'check_run')
        .send(payload);

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(
        response.body.commandsExecuted,
        0,
        'check_run rejected — PrCard origin (staging) does not match filter realm (production)',
      );
    });
  });

  module('extractRealmFromPrBody', function () {
    test('extracts realm from production Workflow Card URL', function (assert) {
      let body = [
        '## Summary',
        'Some description',
        '---',
        '- Listing Name: Recipe Card Definition',
        '- Room ID: `!IUlOGgAWjwfwemOykG:boxel.ai`',
        '- User ID: `@richard.tan:boxel.ai`',
        '- Number of Files: 1',
        '- Workflow Card: [https://app.boxel.ai/richard.tan/ric-test-1/SubmissionWorkflowCard/f0028a1c-777a-4d34-9f93-8f02667484d5](https://app.boxel.ai/richard.tan/ric-test-1/SubmissionWorkflowCard/f0028a1c-777a-4d34-9f93-8f02667484d5)',
      ].join('\n');

      assert.strictEqual(
        extractRealmFromPrBody(body),
        'https://app.boxel.ai/richard.tan/ric-test-1/',
      );
    });

    test('extracts realm from staging Workflow Card URL', function (assert) {
      let body = [
        '## Summary',
        '- Workflow Card: [https://realms-staging.stack.cards/chuan16/pure-creativity/SubmissionWorkflowCard/01166122-d67f-4950-a708-b451564b30cb](https://realms-staging.stack.cards/chuan16/pure-creativity/SubmissionWorkflowCard/01166122-d67f-4950-a708-b451564b30cb)',
      ].join('\n');

      assert.strictEqual(
        extractRealmFromPrBody(body),
        'https://realms-staging.stack.cards/chuan16/pure-creativity/',
      );
    });

    test('extracts realm from local Workflow Card URL', function (assert) {
      let body = [
        '## Summary',
        '- Workflow Card: [http://localhost:4201/experiments/SubmissionWorkflowCard/5e3c8a93-24b1-4143-958a-a65270110c52](http://localhost:4201/experiments/SubmissionWorkflowCard/5e3c8a93-24b1-4143-958a-a65270110c52)',
      ].join('\n');

      assert.strictEqual(
        extractRealmFromPrBody(body),
        'http://localhost:4201/experiments/',
      );
    });

    test('returns null when no Workflow Card line exists', function (assert) {
      let body = '## Summary\nSome PR description without submission card';
      assert.strictEqual(extractRealmFromPrBody(body), null);
    });

    test('returns null for null/undefined body', function (assert) {
      assert.strictEqual(extractRealmFromPrBody(null), null);
      assert.strictEqual(extractRealmFromPrBody(undefined), null);
    });
  });

  module('extractBranchNameFromPayload', function () {
    test('extracts branch name from pull_request event', function (assert) {
      assert.strictEqual(
        extractBranchNameFromPayload({
          action: 'opened',
          pull_request: { head: { ref: 'feature/my-branch' }, number: 1 },
        }),
        'feature/my-branch',
      );
    });

    test('extracts branch name from check_run event', function (assert) {
      assert.strictEqual(
        extractBranchNameFromPayload({
          action: 'completed',
          check_run: {
            check_suite: { head_branch: 'feature/ci-branch' },
            pull_requests: [{ number: 42 }],
          },
        }),
        'feature/ci-branch',
      );
    });

    test('extracts branch name from check_suite event', function (assert) {
      assert.strictEqual(
        extractBranchNameFromPayload({
          action: 'completed',
          check_suite: {
            head_branch: 'feature/suite-branch',
            pull_requests: [{ number: 99 }],
          },
        }),
        'feature/suite-branch',
      );
    });

    test('returns null when no branch name found', function (assert) {
      assert.strictEqual(
        extractBranchNameFromPayload({ action: 'created', comment: {} }),
        null,
      );
    });
  });
});
