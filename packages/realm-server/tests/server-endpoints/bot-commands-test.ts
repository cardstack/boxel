import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import { realmSecretSeed, insertUser } from '../helpers/index.ts';
import { param, query, uuidv4 } from '@cardstack/runtime-common';
import { setupServerEndpointsTest } from './helpers.ts';

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('Realm Server Endpoints', function (hooks) {
    let context = setupServerEndpointsTest(hooks);

    test('requires auth to add bot command', async function (assert) {
      let response = await context.request.post('/_bot-commands').send({});
      assert.strictEqual(response.status, 401, 'HTTP 401 status');
    });

    test('requires auth to list bot commands', async function (assert) {
      let response = await context.request.get('/_bot-commands');
      assert.strictEqual(response.status, 401, 'HTTP 401 status');
    });

    test('can add bot command for registered bot', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: botRegistrationId,
              command: 'https://example.com/bot/command/default',
              filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'create-listing-pr',
              },
            },
          },
        });

      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.strictEqual(
        response.body.data.attributes.botId,
        botRegistrationId,
        'response includes botId',
      );
      assert.strictEqual(
        response.body.data.attributes.command,
        'https://example.com/bot/command/default',
        'response includes command',
      );
      assert.deepEqual(
        response.body.data.attributes.filter,
        {
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        },
        'response includes filter',
      );
      assert.ok(response.body.data.id, 'response includes id');
      assert.ok(
        response.body.data.attributes.createdAt,
        'response includes createdAt',
      );

      let rows = await context.dbAdapter.execute(
        `SELECT id, bot_id, command, command_filter, created_at FROM bot_commands`,
      );
      assert.strictEqual(rows.length, 1, 'one bot command is persisted');
      assert.ok(rows[0].id, 'id is persisted');
      assert.strictEqual(
        rows[0].bot_id,
        botRegistrationId,
        'bot_id is persisted',
      );
      assert.strictEqual(
        rows[0].command,
        'https://example.com/bot/command/default',
        'command is persisted',
      );
      assert.deepEqual(
        rows[0].command_filter,
        {
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        },
        'filter is persisted',
      );
      assert.ok(rows[0].created_at, 'created_at is persisted');
    });

    module('realms a bot command names', function (hooks) {
      let matrixUserId = '@user:localhost';
      let botRegistrationId: string;

      hooks.beforeEach(async function () {
        await insertUser(
          context.dbAdapter,
          matrixUserId,
          'cus_123',
          'user@example.com',
        );
        botRegistrationId = uuidv4();
        await query(context.dbAdapter, [
          `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
          param(botRegistrationId),
          `,`,
          param(matrixUserId),
          `,`,
          `CURRENT_TIMESTAMP`,
          `)`,
        ]);
      });

      function authorization() {
        return `Bearer ${createRealmServerJWT(
          { user: matrixUserId, sessionRoom: 'session-room-test' },
          realmSecretSeed,
        )}`;
      }

      function addBotCommand(realms: unknown) {
        return context.request
          .post('/_bot-commands')
          .set('Accept', 'application/vnd.api+json')
          .set('Content-Type', 'application/vnd.api+json')
          .set('Authorization', authorization())
          .send({
            data: {
              type: 'bot-command',
              attributes: {
                botId: botRegistrationId,
                command: 'https://example.com/bot/command/default',
                filter: {
                  type: 'matrix-event',
                  event_type: 'app.boxel.bot-trigger',
                  content_type: 'summarize-notes',
                },
                ...(realms === undefined ? {} : { realms }),
              },
            },
          });
      }

      test('stores the realms a bot command names, each with its trailing slash, and lists them', async function (assert) {
        let response = await addBotCommand([
          'http://localhost:4201/alice-notes',
          'http://localhost:4201/alice-notes/',
          'http://localhost:4201/alice-drafts/',
        ]);

        assert.strictEqual(response.status, 201, 'HTTP 201 status');
        let expected = [
          'http://localhost:4201/alice-notes/',
          'http://localhost:4201/alice-drafts/',
        ];
        assert.deepEqual(response.body.data.attributes.realms, expected);

        let rows = await context.dbAdapter.execute(
          `SELECT realms FROM bot_commands`,
        );
        assert.deepEqual(rows[0].realms, expected, 'realms are persisted');

        let list = await context.request
          .get('/_bot-commands')
          .set('Accept', 'application/vnd.api+json')
          .set('Authorization', authorization());
        assert.strictEqual(list.status, 200, 'HTTP 200 status');
        assert.deepEqual(list.body.data[0].attributes.realms, expected);
      });

      test('a bot command that names no realms stores none', async function (assert) {
        for (let realms of [undefined, null, []]) {
          let response = await addBotCommand(realms);
          assert.strictEqual(response.status, 201, 'HTTP 201 status');
          assert.strictEqual(response.body.data.attributes.realms, null);
        }
        let rows = await context.dbAdapter.execute(
          `SELECT realms FROM bot_commands`,
        );
        assert.deepEqual(
          rows.map((row) => row.realms),
          [null, null, null],
          'no realms are persisted',
        );
      });

      test('rejects realms that are not a list of realm URLs', async function (assert) {
        for (let [realms, error] of [
          ['http://localhost:4201/alice-notes/', 'realms must be an array'],
          [[42], 'realms must be an array'],
          [['not a url'], 'invalid realm URL: not a url'],
          [['file:///etc/'], 'invalid realm URL: file:///etc/'],
          [
            ['http://alice:secret@localhost:4201/alice-notes/'],
            'a realm URL has no user name, password, query or fragment',
          ],
          [
            ['http://localhost:4201/alice-notes/?x=1'],
            'a realm URL has no user name, password, query or fragment',
          ],
          [
            ['http://localhost:4201/alice-notes/#top'],
            'a realm URL has no user name, password, query or fragment',
          ],
          [
            Array.from(
              { length: 33 },
              (_, i) => `http://localhost:4201/realm-${i}/`,
            ),
            'realms names at most 32 realms',
          ],
        ] as [unknown, string][]) {
          let response = await addBotCommand(realms);
          assert.strictEqual(
            response.status,
            400,
            `HTTP 400 for ${JSON.stringify(realms)}`,
          );
          assert.true(
            response.text.includes(error),
            `the error says ${error}: ${response.text}`,
          );
          assert.false(
            response.text.includes('secret'),
            'the error never repeats a password',
          );
        }
        let rows = await context.dbAdapter.execute(
          `SELECT id FROM bot_commands`,
        );
        assert.strictEqual(rows.length, 0, 'no bot command is persisted');
      });
    });

    test('accepts @cardstack/boxel-host command specifier', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let commandSpecifier = '@cardstack/boxel-host/commands/show-card/default';
      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: botRegistrationId,
              command: commandSpecifier,
              filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'show-card',
              },
            },
          },
        });

      assert.strictEqual(response.status, 201, 'HTTP 201 status');
      assert.strictEqual(
        response.body.data.attributes.command,
        commandSpecifier,
        'persists scoped command specifier',
      );
    });

    test('lists bot commands for authenticated user', async function (assert) {
      let matrixUserId = '@user:localhost';
      let otherMatrixUserId = '@other-user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      await insertUser(
        context.dbAdapter,
        otherMatrixUserId,
        'cus_124',
        'other@example.com',
      );

      let botRegistrationId = uuidv4();
      let otherBotRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(otherBotRegistrationId),
        `,`,
        param(otherMatrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      await query(context.dbAdapter, [
        `INSERT INTO bot_commands (id, bot_id, command, command_filter, created_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(botRegistrationId),
        `,`,
        param('https://example.com/bot/command/default'),
        `,`,
        param({
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        }),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);
      await query(context.dbAdapter, [
        `INSERT INTO bot_commands (id, bot_id, command, command_filter, created_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(otherBotRegistrationId),
        `,`,
        param('https://example.com/bot/command/default'),
        `,`,
        param({
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        }),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .get('/_bot-commands')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        );

      assert.strictEqual(response.status, 200, 'HTTP 200 status');
      assert.strictEqual(response.body.data.length, 1, 'returns one row');
      assert.strictEqual(
        response.body.data[0].attributes.botId,
        botRegistrationId,
        'returns bot command for user registration',
      );
    });

    test('rejects bot command for a different user', async function (assert) {
      let matrixUserId = '@user:localhost';
      let otherMatrixUserId = '@other-user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );
      await insertUser(
        context.dbAdapter,
        otherMatrixUserId,
        'cus_124',
        'other@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(otherMatrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: botRegistrationId,
              command: 'https://example.com/bot/command/default',
              filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'create-listing-pr',
              },
            },
          },
        });

      assert.strictEqual(response.status, 403, 'HTTP 403 status');
    });

    test('rejects bot command when bot registration is missing', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: uuidv4(),
              command: 'https://example.com/bot/command/default',
              filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'create-listing-pr',
              },
            },
          },
        });

      assert.strictEqual(response.status, 404, 'HTTP 404 status');
    });

    test('rejects bot command with invalid botId', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: 'not-a-uuid',
              command: 'https://example.com/bot/command/default',
              filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'create-listing-pr',
              },
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('rejects invalid command', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: botRegistrationId,
              command: '   ',
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('rejects missing command or filter', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let baseRequest = context.request
        .post('/_bot-commands')
        .set('Accept', 'application/vnd.api+json')
        .set('Content-Type', 'application/vnd.api+json')
        .set(
          'Authorization',
          `Bearer ${createRealmServerJWT(
            { user: matrixUserId, sessionRoom: 'session-room-test' },
            realmSecretSeed,
          )}`,
        );

      let missingCommandResponse = await baseRequest.send({
        data: {
          type: 'bot-command',
          attributes: {
            botId: botRegistrationId,
            filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'create-listing-pr',
            },
          },
        },
      });
      assert.strictEqual(
        missingCommandResponse.status,
        400,
        'HTTP 400 status for missing command',
      );

      let missingFilterResponse = await baseRequest.send({
        data: {
          type: 'bot-command',
          attributes: {
            botId: botRegistrationId,
            command: 'https://example.com/bot/command/default',
          },
        },
      });
      assert.strictEqual(
        missingFilterResponse.status,
        400,
        'HTTP 400 status for missing filter',
      );
    });

    test('rejects non-matrix filter type', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .post('/_bot-commands')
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
            type: 'bot-command',
            attributes: {
              botId: botRegistrationId,
              command: 'https://example.com/bot/command/default',
              filter: {
                type: 'http-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'create-listing-pr',
              },
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('deletes bot commands when bot registration is removed', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      await query(context.dbAdapter, [
        `INSERT INTO bot_commands (id, bot_id, command, command_filter, created_at) VALUES (`,
        param(uuidv4()),
        `,`,
        param(botRegistrationId),
        `,`,
        param('https://example.com/bot/command/default'),
        `,`,
        param({
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        }),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let deleteResponse = await context.request
        .delete('/_bot-registration')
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
            type: 'bot-registration',
            id: botRegistrationId,
          },
        });

      assert.strictEqual(deleteResponse.status, 204, 'HTTP 204 status');

      let rows = await context.dbAdapter.execute(
        `SELECT id FROM bot_commands WHERE bot_id = '${botRegistrationId}'`,
      );
      assert.strictEqual(
        rows.length,
        0,
        'bot commands are deleted with registration',
      );
    });

    test('can delete bot command', async function (assert) {
      let matrixUserId = '@user:localhost';
      await insertUser(
        context.dbAdapter,
        matrixUserId,
        'cus_123',
        'user@example.com',
      );

      let botRegistrationId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_registrations (id, username, created_at) VALUES (`,
        param(botRegistrationId),
        `,`,
        param(matrixUserId),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let botCommandId = uuidv4();
      await query(context.dbAdapter, [
        `INSERT INTO bot_commands (id, bot_id, command, command_filter, created_at) VALUES (`,
        param(botCommandId),
        `,`,
        param(botRegistrationId),
        `,`,
        param('https://example.com/bot/command/default'),
        `,`,
        param({
          type: 'matrix-event',
          event_type: 'app.boxel.bot-trigger',
          content_type: 'create-listing-pr',
        }),
        `,`,
        `CURRENT_TIMESTAMP`,
        `)`,
      ]);

      let response = await context.request
        .delete('/_bot-commands')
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
            type: 'bot-command',
            id: botCommandId,
          },
        });

      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let rows = await context.dbAdapter.execute(
        `SELECT id FROM bot_commands WHERE id = '${botCommandId}'`,
      );
      assert.strictEqual(rows.length, 0, 'bot command is deleted');
    });
  });
});
