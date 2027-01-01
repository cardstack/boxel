import QUnit from 'qunit';
const { module, test } = QUnit;
import type {
  DBAdapter,
  ExecuteOptions,
  PgPrimitive,
  QueuePublisher,
} from '@cardstack/runtime-common';
import type {
  MatrixClient,
  MatrixEvent,
  Room,
  RoomMember,
} from 'matrix-js-sdk';
import type { GitHubClient } from '../lib/github.ts';
import { MatrixError } from 'matrix-js-sdk';
import { onMembershipEvent } from '../lib/membership-handler.ts';
import { onTimelineEvent } from '../lib/timeline-handler.ts';

function makeBotTriggerEvent(
  sender: string | null | undefined,
  originServerTs: number,
  contentType = 'show-card',
) {
  const BOT_TRIGGER_EVENT_TYPE = 'app.boxel.bot-trigger';
  let userId = sender ?? '@alice:localhost';
  return {
    event: {
      origin_server_ts: originServerTs,
      type: BOT_TRIGGER_EVENT_TYPE,
      content: {
        type: contentType,
        input: {},
        realm: 'http://localhost:4201/test/',
        userId,
      },
    },
    getSender: () => sender,
  } as unknown as MatrixEvent;
}

function makeRoom(membership: string, creator = '@alice:localhost') {
  return {
    getMyMembership: () => membership,
    getCreator: () => creator,
  } as unknown as Room;
}

// Synapse sends the invite as stripped state (MSC4319): type, state_key,
// content and sender only, with no origin_server_ts.
function makeStrippedInviteEvent(userId: string) {
  return {
    event: {
      type: 'm.room.member',
      state_key: userId,
      content: { membership: 'invite' },
      sender: '@alice:localhost',
    },
  } as unknown as MatrixEvent;
}

function makeMember(member: Partial<RoomMember>): RoomMember {
  return member as RoomMember;
}

function makeMatrixClient(client: Partial<MatrixClient>): MatrixClient {
  return client as MatrixClient;
}

module('membership handler', () => {
  const BOT = '@submissionbot:localhost';

  function botInvite(roomId: string) {
    return makeMember({
      membership: 'invite',
      userId: BOT,
      roomId,
      name: 'submissionbot',
    });
  }

  function makeHandler(client: Partial<MatrixClient>) {
    return onMembershipEvent({
      client: makeMatrixClient(client),
      authUserId: BOT,
    });
  }

  function matrixError(errcode: string, httpStatus: number, extra = {}) {
    return new MatrixError({ errcode, error: errcode, ...extra }, httpStatus);
  }

  test('auto-joins room after membership invite event for submissionbot', async (assert) => {
    let joinedRooms: string[] = [];
    let handle = makeHandler({
      joinRoom: async (roomId: string) => {
        joinedRooms.push(roomId);
        return makeRoom('join');
      },
    });

    await handle(makeStrippedInviteEvent(BOT), botInvite('!room-id:localhost'));

    assert.deepEqual(
      joinedRooms,
      ['!room-id:localhost'],
      'joins the invited room for the bot user',
    );
  });

  test('does not join when another user is invited', async (assert) => {
    let joinedRooms: string[] = [];
    let handle = makeHandler({
      joinRoom: async (roomId: string) => {
        joinedRooms.push(roomId);
        return makeRoom('join');
      },
    });

    await handle(
      makeStrippedInviteEvent('@alice:localhost'),
      makeMember({
        membership: 'invite',
        userId: '@alice:localhost',
        roomId: '!room-id:localhost',
        name: 'alice',
      }),
    );

    assert.deepEqual(joinedRooms, [], 'ignores invites for other users');
  });

  test('retries a join that hits the rate limit', async (assert) => {
    let attempts = 0;
    let handle = makeHandler({
      joinRoom: async () => {
        attempts++;
        if (attempts === 1) {
          throw matrixError('M_LIMIT_EXCEEDED', 429, { retry_after_ms: 1 });
        }
        return makeRoom('join');
      },
    });

    await handle(makeStrippedInviteEvent(BOT), botInvite('!room-id:localhost'));

    assert.strictEqual(attempts, 2, 'joins after waiting out the limit');
  });

  for (let [label, error] of [
    ['M_FORBIDDEN', () => matrixError('M_FORBIDDEN', 403)],
    ['M_NOT_FOUND', () => matrixError('M_NOT_FOUND', 404)],
    ['a room everyone has left', () => matrixError('M_UNKNOWN', 404)],
  ] as const) {
    test(`rejects the invite when the join fails with ${label}`, async (assert) => {
      let leftRooms: string[] = [];
      let handle = makeHandler({
        joinRoom: async () => {
          throw error();
        },
        leave: async (roomId: string) => {
          leftRooms.push(roomId);
          return {};
        },
      });

      await handle(
        makeStrippedInviteEvent(BOT),
        botInvite('!dead-room:localhost'),
      );

      assert.deepEqual(leftRooms, ['!dead-room:localhost'], 'rejects it');
    });
  }

  test('keeps the invite when joining fails for another reason', async (assert) => {
    let leftRooms: string[] = [];
    let handle = makeHandler({
      joinRoom: async () => {
        throw new Error('connection reset');
      },
      leave: async (roomId: string) => {
        leftRooms.push(roomId);
        return {};
      },
    });

    await handle(makeStrippedInviteEvent(BOT), botInvite('!room-id:localhost'));

    assert.deepEqual(leftRooms, [], 'leaves the invite pending');
  });

  test('survives a failure to reject the invite', async (assert) => {
    let leaveAttempts = 0;
    let handle = makeHandler({
      joinRoom: async () => {
        throw matrixError('M_FORBIDDEN', 403);
      },
      leave: async () => {
        leaveAttempts++;
        throw new Error('connection reset');
      },
    });

    await handle(
      makeStrippedInviteEvent(BOT),
      botInvite('!dead-room:localhost'),
    );

    assert.strictEqual(leaveAttempts, 1, 'tried to reject, and did not throw');
  });
});

module('timeline handler', () => {
  let dbAdapter: DBAdapter;
  let queuePublisher: QueuePublisher;
  let githubClient: GitHubClient;
  let publishedJobs: unknown[] = [];
  let queueJobDoneResult: unknown = undefined;
  let branchWrites: unknown[] = [];
  let createdBranches: unknown[] = [];
  let senderRegistrations: Record<string, PgPrimitive>[] = [];
  let submissionBotRegistrations: Record<string, PgPrimitive>[] = [];
  let commandsByRegistrationId = new Map<
    string,
    Record<string, PgPrimitive>[]
  >();

  dbAdapter = {
    kind: 'pg',
    notify: async () => {},
    isClosed: false,
    execute: async (sql: string, opts?: ExecuteOptions) => {
      if (sql.includes('FROM bot_registrations br')) {
        let username = opts?.bind?.[0];
        if (username === '@alice:localhost') {
          return senderRegistrations;
        }
        if (username === '@submissionbot:localhost') {
          return submissionBotRegistrations;
        }
        return [];
      }

      if (sql.includes('FROM bot_commands WHERE bot_id =')) {
        let registrationId = opts?.bind?.[0];
        if (typeof registrationId !== 'string') {
          return [];
        }
        return commandsByRegistrationId.get(registrationId) ?? [];
      }

      return [];
    },
    close: async () => {},
    getColumnNames: async () => [],
    withWriteLock: async (_url, fn) => fn(undefined),
    withFileWriteLocks: async (_url, _paths, fn) => fn(() => {}),
    withUserCostLock: async (_userId, fn) => fn(),
    withTransaction: async (fn) => fn(async () => []),
  } as DBAdapter;

  queuePublisher = {
    publish: async (job: unknown) => {
      publishedJobs.push(job);
      return { id: 1, done: Promise.resolve(queueJobDoneResult) } as any;
    },
    destroy: async () => {},
  };
  githubClient = {
    openPullRequest: async () => ({
      number: 1,
      html_url: 'https://example.com/pr/1',
    }),
    createBranch: async (params) => {
      createdBranches.push(params);
      return {
        ref: 'refs/heads/room-branch',
        sha: 'abc123',
      };
    },
    findPullRequest: async () => null,
    writeFileToBranch: async () => ({
      commitSha: 'def456',
    }),
    writeFilesToBranch: async (params) => {
      branchWrites.push(params);
      return {
        commitSha: 'def456',
      };
    },
  };

  test('enqueues command when event matches', async (assert) => {
    senderRegistrations = [];
    submissionBotRegistrations = [
      {
        id: 'bot-registration-1',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@submissionbot:localhost',
      },
    ];
    commandsByRegistrationId = new Map([
      [
        'bot-registration-1',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'show-card',
            },
            command: '@cardstack/boxel-host/commands/show-card/default',
          },
        ],
      ],
    ]);
    publishedJobs = [];
    queueJobDoneResult = undefined;
    branchWrites = [];
    createdBranches = [];

    let handleTimelineEvent = onTimelineEvent({
      authUserId: '@submissionbot:localhost',
      dbAdapter,
      queuePublisher,
      githubClient,
      startTime: 0,
    });

    await handleTimelineEvent(
      makeBotTriggerEvent('@alice:localhost', 1000),
      makeRoom('join'),
      false,
    );

    assert.strictEqual(publishedJobs.length, 1, 'enqueues run-command job');
    assert.deepEqual(
      publishedJobs[0],
      {
        jobType: 'run-command',
        concurrencyGroup: 'command:http://localhost:4201/test/',
        timeout: 60,
        priority: 10,
        args: {
          realmURL: 'http://localhost:4201/test/',
          realmUsername: '@alice:localhost',
          runAs: '@alice:localhost',
          dedupeKey: null,
          realms: null,
          command: '@cardstack/boxel-host/commands/show-card/default',
          commandInput: {},
        },
      },
      'enqueues expected command payload',
    );
  });

  test('handles pr-listing-create by writing files and opening a PR', async (assert) => {
    senderRegistrations = [];
    submissionBotRegistrations = [
      {
        id: 'bot-registration-2',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@submissionbot:localhost',
      },
    ];
    commandsByRegistrationId = new Map([
      [
        'bot-registration-2',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'pr-listing-create',
            },
            command:
              '@cardstack/catalog/commands/collect-submission-files/default',
          },
        ],
      ],
    ]);
    publishedJobs = [];
    queueJobDoneResult = {
      status: 'ready',
      cardResultString: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/catalog/AppListing/95cbe2c7-9b60-4afd-8a3c-1382b610e316',
          attributes: {
            allFileContents: [
              {
                filename: 'experiments/MyListing/listing.json',
                contents: '{"data":{"type":"card"}}',
              },
              {
                filename: 'experiments/MyListing/readme.md',
                contents: '# My Listing',
              },
            ],
          },
          links: {
            self: 'http://localhost:4201/catalog/AppListing/95cbe2c7-9b60-4afd-8a3c-1382b610e316',
          },
        },
      }),
    };
    branchWrites = [];
    createdBranches = [];

    let handleTimelineEvent = onTimelineEvent({
      authUserId: '@submissionbot:localhost',
      dbAdapter,
      queuePublisher,
      githubClient,
      startTime: 0,
    });

    await handleTimelineEvent(
      {
        event: {
          origin_server_ts: 1000,
          type: 'app.boxel.bot-trigger',
          content: {
            type: 'pr-listing-create',
            input: {
              roomId: '!abc123:localhost',
              listingId: 'http://localhost:4201/test/Listing/1',
              listingName: 'My Listing',
              branchName: 'a1b2c3-my-listing',
              realms: ['http://localhost:4201/alice-specs/'],
            },
            realm: 'http://localhost:4201/test/',
            userId: '@alice:localhost',
          },
        },
        getSender: () => '@alice:localhost',
      } as unknown as MatrixEvent,
      makeRoom('join'),
      false,
    );

    assert.strictEqual(
      publishedJobs.length,
      2,
      'enqueues collect-files and create-pr-card jobs for pr-listing-create',
    );
    assert.deepEqual(
      (publishedJobs[0] as any).args.realms,
      ['http://localhost:4201/alice-specs/'],
      'the collect command holds sessions for the realms the trigger names',
    );
    assert.strictEqual(
      (publishedJobs[1] as any).args.realms,
      null,
      "the bot's own create-pr-card command names none",
    );
    assert.strictEqual(
      createdBranches.length,
      1,
      'creates branch before committing',
    );
    assert.strictEqual(
      branchWrites.length,
      1,
      'writes fileContents to a commit',
    );
    let write = branchWrites[0] as Record<string, unknown>;
    assert.propContains(
      write,
      {
        owner: 'cardstack',
        repo: 'boxel-catalog',
      },
      'commit targets the expected repo/branch',
    );
    assert.true(
      write.branch?.toString().includes('my-listing'),
      'commit branch includes listing slug',
    );
    let folder = 'a1b2c3-my-listing';
    assert.deepEqual(
      write.files,
      [
        {
          path: `${folder}/experiments/MyListing/listing.json`,
          content: '{"data":{"type":"card"}}',
          isBinary: false,
        },
        {
          path: `${folder}/experiments/MyListing/readme.md`,
          content: '# My Listing',
          isBinary: false,
        },
      ],
      'commit payload wraps parsed files in {hash}-{slug} folder',
    );
    assert.true(
      write.message
        ?.toString()
        .startsWith('add My Listing changes [boxel-content-hash:'),
      'commit message includes listing name and content hash marker',
    );
  });

  test('does not duplicate pr-listing-create commit when both sender and bot have same registration', async (assert) => {
    senderRegistrations = [
      {
        id: 'sender-registration-1',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@alice:localhost',
      },
    ];
    submissionBotRegistrations = [
      {
        id: 'bot-registration-3',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@submissionbot:localhost',
      },
    ];
    commandsByRegistrationId = new Map([
      [
        'bot-registration-3',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'pr-listing-create',
            },
            command:
              '@cardstack/catalog/commands/collect-submission-files/default',
          },
        ],
      ],
      [
        'sender-registration-1',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'pr-listing-create',
            },
            command:
              '@cardstack/catalog/commands/collect-submission-files/default',
          },
        ],
      ],
    ]);
    publishedJobs = [];
    queueJobDoneResult = {
      status: 'ready',
      cardResultString: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            allFileContents: [
              {
                filename: 'catalog/Listing/listing.json',
                contents: '{}',
              },
            ],
          },
        },
      }),
    };
    branchWrites = [];
    createdBranches = [];

    let handleTimelineEvent = onTimelineEvent({
      authUserId: '@submissionbot:localhost',
      dbAdapter,
      queuePublisher,
      githubClient,
      startTime: 0,
    });

    await handleTimelineEvent(
      {
        event: {
          origin_server_ts: 1000,
          type: 'app.boxel.bot-trigger',
          content: {
            type: 'pr-listing-create',
            input: {
              roomId: '!room-id:localhost',
              listingId: 'http://localhost:4201/test/Listing/2',
              listingName: 'Dupe Test',
            },
            realm: 'http://localhost:4201/test/',
            userId: '@alice:localhost',
          },
        },
        getSender: () => '@alice:localhost',
      } as unknown as MatrixEvent,
      makeRoom('join'),
      false,
    );

    assert.strictEqual(
      publishedJobs.length,
      4,
      'current behavior enqueues collect-files + create-pr-card per matching registration',
    );
    assert.strictEqual(
      branchWrites.length,
      2,
      'writes fileContents for each matching registration path',
    );
  });

  test('ignores timeline events older than startTime', async (assert) => {
    senderRegistrations = [];
    submissionBotRegistrations = [
      {
        id: 'bot-registration-4',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@submissionbot:localhost',
      },
    ];
    commandsByRegistrationId = new Map([
      [
        'bot-registration-4',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'show-card',
            },
            command: '@cardstack/boxel-host/commands/show-card/default',
          },
        ],
      ],
    ]);
    publishedJobs = [];

    let handleTimelineEvent = onTimelineEvent({
      authUserId: '@submissionbot:localhost',
      dbAdapter,
      queuePublisher,
      githubClient,
      startTime: 2000,
    });

    await handleTimelineEvent(
      makeBotTriggerEvent('@alice:localhost', 1000),
      makeRoom('join'),
      false,
    );

    assert.strictEqual(
      publishedJobs.length,
      0,
      'does not handle events that are older than startTime',
    );
  });

  async function runLintFailingSubmission(lintMessage: {
    ruleId: string;
    severity: number;
    message: string;
  }) {
    senderRegistrations = [];
    submissionBotRegistrations = [
      {
        id: 'bot-registration-lint',
        created_at: new Date(0) as unknown as PgPrimitive,
        username: '@submissionbot:localhost',
      },
    ];
    commandsByRegistrationId = new Map([
      [
        'bot-registration-lint',
        [
          {
            command_filter: {
              type: 'matrix-event',
              event_type: 'app.boxel.bot-trigger',
              content_type: 'pr-listing-create',
            },
            command:
              '@cardstack/catalog/commands/collect-submission-files/default',
          },
        ],
      ],
    ]);
    let lintQueuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        let done: unknown = { status: 'ready', cardResultString: null };
        if (job.jobType === 'lint-source') {
          done = {
            output: job.args.source,
            fixed: false,
            messages: [{ line: 1, column: 1, ...lintMessage }],
          };
        } else if (
          String(job.args?.command ?? '').endsWith(
            '/collect-submission-files/default',
          )
        ) {
          done = {
            status: 'ready',
            cardResultString: JSON.stringify({
              data: {
                type: 'card',
                attributes: {
                  allFileContents: [
                    {
                      filename: 'experiments/MyListing/my-card.gts',
                      contents: 'export const x = 1;',
                    },
                  ],
                },
              },
            }),
          };
        }
        return { id: 1, done: Promise.resolve(done) } as any;
      },
      destroy: async () => {},
    };
    createdBranches = [];
    let captured: unknown[] = [];
    let handleTimelineEvent = onTimelineEvent({
      authUserId: '@submissionbot:localhost',
      dbAdapter,
      queuePublisher: lintQueuePublisher,
      githubClient,
      startTime: 0,
      captureException: (error) => captured.push(error),
    });

    await handleTimelineEvent(
      {
        event: {
          origin_server_ts: 1000,
          type: 'app.boxel.bot-trigger',
          content: {
            type: 'pr-listing-create',
            input: {
              roomId: '!abc123:localhost',
              listingId: 'http://localhost:4201/test/Listing/1',
              listingName: 'My Listing',
              workflowCardUrl:
                'http://localhost:4201/test/SubmissionWorkflowCard/1',
            },
            realm: 'http://localhost:4201/test/',
            userId: '@alice:localhost',
          },
        },
        getSender: () => '@alice:localhost',
      } as unknown as MatrixEvent,
      makeRoom('join'),
      false,
    );
    return captured;
  }

  test('does not report a submission that fails lint to Sentry', async (assert) => {
    let captured = await runLintFailingSubmission({
      ruleId: 'no-undef',
      severity: 2,
      message: "'y' is not defined.",
    });

    assert.strictEqual(createdBranches.length, 0, 'opens no pull request');
    assert.strictEqual(captured.length, 0, 'reports nothing to Sentry');
  });

  test('reports a lint thread that ran out of memory to Sentry', async (assert) => {
    let captured = await runLintFailingSubmission({
      ruleId: 'lint-source/out-of-memory',
      severity: 1,
      message: 'Lint ran out of memory.',
    });

    assert.strictEqual(createdBranches.length, 0, 'opens no pull request');
    assert.strictEqual(captured.length, 1, 'reports the failure to Sentry');
    assert.true(
      captured[0] instanceof Error &&
        /Lint failed with 1 unfixable error/.test(captured[0].message),
      'reports the lint failure',
    );
  });
});
