import QUnit from 'qunit';
const { module, test } = QUnit;
import type {
  DBAdapter,
  ExecuteOptions,
  PgPrimitive,
  QueuePublisher,
  RunCommandResponse,
} from '@cardstack/runtime-common';
import type { TaskArgs } from '@cardstack/runtime-common/tasks';
import {
  runCommand as runCommandTask,
  type RunCommandArgs,
} from '@cardstack/runtime-common/tasks/run-command';
import type { GitHubClient } from '../lib/github.ts';
import type { LintOutcome } from '../lib/pr-listing/lint-submission-files.ts';
import { CommandRunner, makeEnqueueRunCommand } from '../lib/command-runner.ts';
import {
  PrListingWorkflowHandler,
  type LintSubmissionFilesFn,
} from '../lib/pr-listing/pr-listing-workflow-handler.ts';
import { isSubmissionRejection } from '../lib/submission-rejected-error.ts';

const passThroughLint: LintSubmissionFilesFn = async (files) => ({
  passed: true,
  fixedFiles: files.map((f) => ({
    filename: f.filename,
    contents: f.contents ?? '',
  })),
  lintErrors: [],
  lintWarnings: [],
  lintWarningCount: 0,
  fixedFileCount: 0,
  lintRanOutOfMemory: false,
});

const SUBMISSION_REALM_URL = 'http://localhost:4201/submissions/';
const SUBMISSION_BOT_USER_ID = '@submissionbot:localhost';

function makeRunner(
  dbAdapter: DBAdapter,
  queuePublisher: QueuePublisher,
  githubClient: GitHubClient,
  lintSubmissionFiles: LintSubmissionFilesFn = passThroughLint,
): CommandRunner {
  let workflowHandler = new PrListingWorkflowHandler({
    submissionBotUserId: SUBMISSION_BOT_USER_ID,
    enqueueRunCommand: makeEnqueueRunCommand(queuePublisher, dbAdapter),
    githubClient,
    lintSubmissionFiles,
    linkCheckDelayMs: 0,
  });
  return new CommandRunner(dbAdapter, queuePublisher, [workflowHandler]);
}

// A fetch-card-json result: the card's document, with its prCard link when
// one is given.
function fetchedCardResult(
  cardId: string,
  prCardLink?: string | null,
): RunCommandResponse {
  return {
    status: 'ready',
    cardResultString: JSON.stringify({
      data: {
        attributes: {
          document: {
            data: {
              id: cardId,
              ...(prCardLink !== undefined
                ? { relationships: { prCard: { links: { self: prCardLink } } } }
                : {}),
            },
          },
        },
      },
    }),
  };
}

module('command runner', () => {
  test('enqueues run-command job for matching trigger', async (assert) => {
    let publishedJobs: unknown[] = [];
    let queueJobDoneResult: RunCommandResponse = {
      status: 'ready',
      cardResultString: '{"ok":true}',
    };
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job);
        return { id: 1, done: Promise.resolve(queueJobDoneResult) } as any;
      },
      destroy: async () => {},
    };
    let githubClient: GitHubClient = {
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
    };
    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);
    let result = await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'show-card',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: { cardId: 'http://localhost:4201/test/Person/1' },
      },
      'bot-registration-1',
    );

    assert.strictEqual(
      publishedJobs.length,
      1,
      'published one run-command job',
    );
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
          commandInput: { cardId: 'http://localhost:4201/test/Person/1' },
        },
      },
      'publishes expected run-command payload',
    );
    assert.deepEqual(result, queueJobDoneResult, 'returns queue job result');
  });

  test('runs a bot command with the realms its registration names, holding a session for a named private realm', async (assert) => {
    let publishedJobs: { args: RunCommandArgs }[] = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job as { args: RunCommandArgs });
        return {
          id: 1,
          done: Promise.resolve({ status: 'ready', cardResultString: '{}' }),
        } as any;
      },
      destroy: async () => {},
    };
    // Alice can write the realm the trigger names and read her private
    // notes realm, which the registration names.
    let permissionRows = [
      {
        username: '@alice:localhost',
        realm_url: 'http://localhost:4201/test/',
        read: true,
        write: true,
        realm_owner: true,
      },
      {
        username: '@alice:localhost',
        realm_url: 'http://localhost:4201/alice-notes/',
        read: true,
        write: false,
        realm_owner: false,
      },
    ];
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
        if (sql.includes('FROM bot_commands WHERE bot_id =')) {
          return [
            {
              command_filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'summarize-notes',
              },
              command: '@cardstack/catalog/commands/summarize-notes/default',
              realms: ['http://localhost:4201/alice-notes/'],
            },
          ];
        }
        if (sql.includes('FROM bot_registrations WHERE id =')) {
          return [{ username: '@alice:localhost' }];
        }
        if (/SELECT EXISTS \(SELECT 1 FROM users/i.test(sql)) {
          return [{ user_exists: false }];
        }
        let realmURL = opts?.bind?.[0];
        if (/WHERE realm_url =/i.test(sql) && typeof realmURL === 'string') {
          return permissionRows.filter((row) => row.realm_url === realmURL);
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

    let commandRunner = new CommandRunner(dbAdapter, queuePublisher);
    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'summarize-notes',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: { noteId: 'http://localhost:4201/alice-notes/Note/1' },
      },
      'bot-registration-1',
    );

    assert.strictEqual(publishedJobs.length, 1, 'published one job');
    assert.deepEqual(
      publishedJobs[0].args.realms,
      ['http://localhost:4201/alice-notes/'],
      'the job names the realms the registration names',
    );

    // The worker runs the job: its tab holds a session for the private realm
    // the registration names.
    let mintedPermissions: Record<string, unknown> | undefined;
    let ranCommand: { commandInput?: Record<string, any> | null } | undefined;
    let task = runCommandTask({
      dbAdapter,
      queuePublisher,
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
      virtualNetwork: {} as any,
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
    let result = await task({
      ...publishedJobs[0].args,
      jobInfo: { id: 1 } as any,
    });

    assert.strictEqual(result.status, 'ready', 'the command ran');
    assert.deepEqual(mintedPermissions, {
      'http://localhost:4201/test/': ['read', 'write', 'realm-owner'],
      'http://localhost:4201/alice-notes/': ['read'],
    });
    assert.deepEqual(ranCommand?.commandInput?.accessibleRealms, [
      'http://localhost:4201/test/',
      'http://localhost:4201/alice-notes/',
    ]);
  });

  test("a trigger another user sends runs without the realms the registration's owner names", async (assert) => {
    let publishedJobs: { args: RunCommandArgs }[] = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job as { args: RunCommandArgs });
        return {
          id: 1,
          done: Promise.resolve({ status: 'ready', cardResultString: '{}' }),
        } as any;
      },
      destroy: async () => {},
    };
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string) => {
        if (sql.includes('FROM bot_commands WHERE bot_id =')) {
          return [
            {
              command_filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'summarize-notes',
              },
              command: '@cardstack/catalog/commands/summarize-notes/default',
              realms: ['http://localhost:4201/alice-notes/'],
            },
          ];
        }
        if (sql.includes('FROM bot_registrations WHERE id =')) {
          return [{ username: '@alice:localhost' }];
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

    let commandRunner = new CommandRunner(dbAdapter, queuePublisher);
    await commandRunner.maybeEnqueueCommand(
      '@bob:localhost',
      {
        type: 'summarize-notes',
        realm: 'http://localhost:4201/bob-work/',
        userId: '@bob:localhost',
        input: { noteId: 'http://localhost:4201/bob-work/Note/1' },
      },
      'bot-registration-1',
    );

    assert.strictEqual(publishedJobs.length, 1, 'published one job');
    assert.strictEqual(
      publishedJobs[0].args.realms,
      null,
      "the job names none of the owner's realms",
    );
  });

  test('handles pr-listing-create with branch, commit, and PR', async (assert) => {
    let publishedJobs: unknown[] = [];
    let submissionCardUrl =
      'http://localhost:4201/submissions/SubmissionWorkflowCard/abc-123';
    let prCardUrl = 'http://localhost:4201/test/PrCard/pr-1';
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job);
        let { command, commandInput } = (
          job as {
            args: {
              command: string;
              commandInput: { cardIdentifier?: string };
            };
          }
        ).args;
        if (command.endsWith('/fetch-card-json/default')) {
          let cardId = commandInput.cardIdentifier!;
          return {
            id: publishedJobs.length,
            done: Promise.resolve(
              cardId === submissionCardUrl
                ? fetchedCardResult(cardId, prCardUrl)
                : fetchedCardResult(cardId),
            ),
          } as any;
        }
        if (command.endsWith('/patch-card-instance/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({ status: 'ready', cardResultString: null }),
          } as any;
        }
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: 1,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  id: submissionCardUrl,
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/listing.json',
                        contents: '{"data":{"type":"card"}}',
                      },
                    ],
                  },
                },
              }),
            }),
          } as any;
        }
        return {
          id: 2,
          done: Promise.resolve({
            status: 'ready',
            cardResultString: JSON.stringify({
              data: {
                id: prCardUrl,
                attributes: {
                  prNumber: 1,
                  allFileContents: [
                    {
                      filename: 'catalog/MyListing/listing.json',
                      contents: '{"data":{"type":"card"}}',
                    },
                  ],
                },
              },
            }),
          }),
        } as any;
      },
      destroy: async () => {},
    };

    let createdBranches: unknown[] = [];
    let branchWrites: unknown[] = [];
    let openedPRs: { params: unknown }[] = [];
    let githubClient: GitHubClient = {
      createBranch: async (params) => {
        createdBranches.push(params);
        return { ref: 'refs/heads/test', sha: 'abc123' };
      },
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async (params) => {
        branchWrites.push(params);
        return { commitSha: 'def456' };
      },
      openPullRequest: async (params) => {
        openedPRs.push({ params });
        return { number: 1, html_url: 'https://example/pr/1' };
      },
    };
    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);
    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'pr-listing-create',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: {
          roomId: '!abc123:localhost',
          listingId: 'http://localhost:4201/test/Listing/1',
          listingName: 'My Listing Name',
          listingSummary: 'My listing Summary',
          workflowCardUrl: submissionCardUrl,
          branchName: 'a1b2c3-my-listing-name',
        },
      },
      'bot-registration-2',
    );

    assert.strictEqual(
      publishedJobs.length,
      8,
      'enqueues collect-files, two lintStatus patches, create-pr-card, the PrCard read, prCard-link patch, the link check, and clear-error patch',
    );
    assert.strictEqual(createdBranches.length, 1, 'creates branch');
    assert.strictEqual(branchWrites.length, 1, 'writes files to branch');
    assert.strictEqual(openedPRs.length, 1, 'opens pull request');

    // Job 1: collect-files — user realm
    assert.strictEqual(
      (publishedJobs[0] as { concurrencyGroup: string }).concurrencyGroup,
      'command:http://localhost:4201/test/',
      'Job 1 (collect-files) uses default realm concurrency group',
    );
    // Job 2: patch lintStatus=in-progress — user realm
    assert.strictEqual(
      (publishedJobs[1] as { concurrencyGroup: string }).concurrencyGroup,
      'command:http://localhost:4201/test/',
      'Job 2 (lintStatus in-progress) uses default realm concurrency group',
    );
    // Job 3: patch lintStatus=passed — user realm
    assert.strictEqual(
      (publishedJobs[2] as { concurrencyGroup: string }).concurrencyGroup,
      'command:http://localhost:4201/test/',
      'Job 3 (lintStatus passed) uses default realm concurrency group',
    );
    // Job 4: create-pr-card — submissions realm
    assert.strictEqual(
      (publishedJobs[3] as { concurrencyGroup: string }).concurrencyGroup,
      `command:${SUBMISSION_REALM_URL}`,
      'Job 4 (create-pr-card) uses submissions realm concurrency group',
    );
    // Job 6: prCard link patch — user realm. Persisted immediately after
    // create-pr-card so retry on a later GitHub failure can find it.
    assert.strictEqual(
      (publishedJobs[5] as { concurrencyGroup: string }).concurrencyGroup,
      'command:http://localhost:4201/test/',
      'Job 6 (prCard link patch) uses default realm concurrency group',
    );
    // Job 8: clear-error patch — user realm
    assert.strictEqual(
      (publishedJobs[7] as { concurrencyGroup: string }).concurrencyGroup,
      'command:http://localhost:4201/test/',
      'Job 8 (clear-error patch) uses default realm concurrency group',
    );

    assert.deepEqual(
      (publishedJobs[1] as { args: Record<string, unknown> }).args,
      {
        realmURL: 'http://localhost:4201/test/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/patch-card-instance/default',
        commandInput: {
          cardId: submissionCardUrl,
          patch: {
            attributes: {
              lintStatus: 'in-progress',
              lintErrors: [],
              lintWarnings: [],
              lintWarningCount: null,
            },
          },
        },
      },
      'marks lint in-progress on the workflow card before linting',
    );
    assert.deepEqual(
      (publishedJobs[2] as { args: Record<string, unknown> }).args,
      {
        realmURL: 'http://localhost:4201/test/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/patch-card-instance/default',
        commandInput: {
          cardId: submissionCardUrl,
          patch: {
            attributes: {
              lintStatus: 'passed',
              lintErrors: [],
              lintWarnings: [],
              lintWarningCount: 0,
              lintFixedCount: 0,
            },
          },
        },
      },
      'marks lint passed on the workflow card',
    );
    assert.deepEqual(
      (publishedJobs[3] as { args: Record<string, unknown> }).args,
      {
        realmURL: SUBMISSION_REALM_URL,
        realmUsername: SUBMISSION_BOT_USER_ID,
        runAs: SUBMISSION_BOT_USER_ID,
        dedupeKey: null,
        realms: null,
        command: '@cardstack/catalog/commands/create-pr-card/default',
        commandInput: {
          realm: SUBMISSION_REALM_URL,
          branchName: 'a1b2c3-my-listing-name',
          submittedBy: '@alice:localhost',
          prSummary: `## Summary\nMy listing Summary\n\n---\n- Listing Name: My Listing Name\n- Room ID: \`!abc123:localhost\`\n- User ID: \`@alice:localhost\`\n- Number of Files: 1\n- Workflow Card: [${submissionCardUrl}](${submissionCardUrl})`,
          fileManifest: [
            {
              filename: 'catalog/MyListing/listing.json',
              size: Buffer.byteLength('{"data":{"type":"card"}}', 'utf8'),
              kind: 'text',
            },
          ],
        },
      },
      'enqueues PR card creation in submissions realm with a manifest instead of file contents',
    );
    assert.deepEqual(
      (publishedJobs[4] as { args: Record<string, unknown> }).args,
      {
        realmURL: SUBMISSION_REALM_URL,
        realmUsername: SUBMISSION_BOT_USER_ID,
        runAs: SUBMISSION_BOT_USER_ID,
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/fetch-card-json/default',
        commandInput: { cardIdentifier: prCardUrl },
      },
      'reads the new PrCard back as its writer before linking it',
    );
    assert.deepEqual(
      (publishedJobs[6] as { args: Record<string, unknown> }).args,
      {
        realmURL: 'http://localhost:4201/test/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/fetch-card-json/default',
        commandInput: { cardIdentifier: submissionCardUrl },
      },
      'reads the workflow card back to check the link saved',
    );
    assert.deepEqual(
      (publishedJobs[5] as { args: Record<string, unknown> }).args,
      {
        realmURL: 'http://localhost:4201/test/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/patch-card-instance/default',
        commandInput: {
          cardId: submissionCardUrl,
          patch: {
            relationships: {
              prCard: {
                links: {
                  self: prCardUrl,
                },
              },
            },
          },
        },
      },
      'persists prCard link on the workflow card immediately after create-pr-card succeeds (so retry on later failure can reuse the existing PrCard)',
    );
    assert.deepEqual(
      (publishedJobs[7] as { args: Record<string, unknown> }).args,
      {
        realmURL: 'http://localhost:4201/test/',
        realmUsername: '@alice:localhost',
        runAs: '@alice:localhost',
        dedupeKey: null,
        realms: null,
        command: '@cardstack/boxel-host/commands/patch-card-instance/default',
        commandInput: {
          cardId: submissionCardUrl,
          patch: {
            attributes: {
              prCreationError: null,
              failedStep: null,
            },
            relationships: {
              prCard: {
                links: {
                  self: prCardUrl,
                },
              },
            },
          },
        },
      },
      'clears prior error attributes on the workflow card after the GitHub PR succeeds, re-asserting the prCard link to survive any stale-fetch race',
    );
    let prBody =
      (
        openedPRs[0] as { params: Record<string, unknown> }
      ).params.body?.toString() ?? '';
    assert.true(
      prBody.includes(`[${submissionCardUrl}](${submissionCardUrl})`),
      'PR body includes workflow card URL as markdown link',
    );
  });

  test('does not enqueue patch job when PR already exists', async (assert) => {
    let publishedJobs: unknown[] = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job);
        return {
          id: 1,
          done: Promise.resolve({
            status: 'ready',
            cardResultString: JSON.stringify({
              data: {
                id: 'http://localhost:4201/submissions/SubmissionWorkflowCard/abc-123',
                attributes: {
                  allFileContents: [
                    {
                      filename: 'catalog/MyListing/listing.json',
                      contents: '{"data":{"type":"card"}}',
                    },
                  ],
                },
              },
            }),
          }),
        } as any;
      },
      destroy: async () => {},
    };

    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async () => {
        throw new Error('A pull request already exists for this branch');
      },
    };
    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-4',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);
    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'pr-listing-create',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: {
          roomId: '!abc123:localhost',
          listingId: 'http://localhost:4201/test/Listing/1',
          listingName: 'My Listing',
        },
      },
      'bot-registration-4',
    );

    assert.strictEqual(
      publishedJobs.length,
      2,
      'collect-files and create-pr-card are enqueued, but no patch job since PR was not opened',
    );
  });

  test('propagates run-command error for pr-listing-create and skips github writes', async (assert) => {
    let publishedJobs: unknown[] = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job);
        return {
          id: 1,
          done: Promise.resolve({
            status: 'error',
            error: 'permission denied',
          }),
        } as any;
      },
      destroy: async () => {},
    };

    let createdBranches: unknown[] = [];
    let branchWrites: unknown[] = [];
    let openedPRs: { params: unknown }[] = [];
    let githubClient: GitHubClient = {
      createBranch: async (params) => {
        createdBranches.push(params);
        return { ref: 'refs/heads/test', sha: 'abc123' };
      },
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async (params) => {
        branchWrites.push(params);
        return { commitSha: 'def456' };
      },
      openPullRequest: async (params) => {
        openedPRs.push({ params });
        return { number: 1, html_url: 'https://example/pr/1' };
      },
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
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
    ]);
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
          },
        },
        'bot-registration-3',
      ),
      /permission denied/,
      'bubbles run-command error',
    );

    assert.strictEqual(publishedJobs.length, 1, 'enqueues run-command job');
    assert.strictEqual(createdBranches.length, 0, 'does not create branch');
    assert.strictEqual(
      branchWrites.length,
      0,
      'does not write files to branch',
    );
    assert.strictEqual(openedPRs.length, 0, 'does not open pull request');
  });

  test('refuses a pr-listing-create trigger whose branch name no submission could have, before any step', async (assert) => {
    let publishedJobs: unknown[] = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        publishedJobs.push(job);
        return {
          id: 1,
          done: Promise.resolve({
            status: 'error',
            error: 'permission denied',
          }),
        } as any;
      },
      destroy: async () => {},
    };

    let createdBranches: unknown[] = [];
    let branchWrites: unknown[] = [];
    let openedPRs: { params: unknown }[] = [];
    let githubClient: GitHubClient = {
      createBranch: async (params) => {
        createdBranches.push(params);
        return { ref: 'refs/heads/test', sha: 'abc123' };
      },
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async (params) => {
        branchWrites.push(params);
        return { commitSha: 'def456' };
      },
      openPullRequest: async (params) => {
        openedPRs.push({ params });
        return { number: 1, html_url: 'https://example/pr/1' };
      },
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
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
    ]);
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
            branchName: 'scripts',
          },
        },
        'bot-registration-3',
      ),
      /'scripts' is not a submission branch name/,
      'names the refused branch',
    );

    assert.strictEqual(publishedJobs.length, 0, 'runs no command');
    assert.strictEqual(createdBranches.length, 0, 'does not create branch');
    assert.strictEqual(
      branchWrites.length,
      0,
      'does not write files to branch',
    );
    assert.strictEqual(openedPRs.length, 0, 'does not open pull request');
  });

  test('patches prCreationError when create-pr-card fails after lint passes', async (assert) => {
    let submissionCardUrl =
      'http://localhost:4201/submissions/SubmissionWorkflowCard/abc-123';
    let publishedJobs: Array<{
      args: Record<string, unknown>;
      concurrencyGroup: string;
    }> = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: unknown) => {
        let typedJob = job as {
          args: Record<string, unknown>;
          concurrencyGroup: string;
        };
        publishedJobs.push(typedJob);
        // Job 1 (collect-files) → returns one file
        // Jobs 2-3 (lintStatus patches: in-progress, passed) → ready
        // Job 4 (create-pr-card in submissions realm) → error
        // Job 5 (compensating prCreationError patch) → ready
        let command =
          (typedJob.args.command as string | undefined)?.toString() ?? '';
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: 1,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  id: submissionCardUrl,
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/listing.json',
                        contents: '{"data":{"type":"card"}}',
                      },
                    ],
                  },
                },
              }),
            }),
          } as any;
        }
        if (command.endsWith('/create-pr-card/default')) {
          return {
            id: 2,
            done: Promise.resolve({
              status: 'error',
              error: 'boom: submissions realm worker exploded',
            }),
          } as any;
        }
        // patch-card-instance calls — always ready
        return {
          id: 3,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };

    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-5',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
            workflowCardUrl: submissionCardUrl,
          },
        },
        'bot-registration-5',
      ),
      (err: unknown) =>
        err instanceof Error &&
        /boom: submissions realm worker exploded/.test(err.message) &&
        !isSubmissionRejection(err),
      'original create-pr-card error bubbles up as a bot-runner fault',
    );

    // Expect 5 jobs: collect-files, lintStatus=in-progress, lintStatus=passed,
    // create-pr-card (failed), and the compensating prCreationError patch.
    assert.strictEqual(
      publishedJobs.length,
      5,
      'enqueues collect, two lint patches, create-pr-card, and compensating prCreationError patch',
    );

    let lastJob = publishedJobs[publishedJobs.length - 1];
    let lastArgs = lastJob.args as {
      command: string;
      commandInput: {
        cardId: string;
        patch: { attributes: Record<string, unknown> };
      };
    };
    assert.strictEqual(
      lastArgs.command,
      '@cardstack/boxel-host/commands/patch-card-instance/default',
      'compensating patch uses patch-card-instance',
    );
    assert.strictEqual(
      lastArgs.commandInput.cardId,
      submissionCardUrl,
      'compensating patch targets the workflow card',
    );
    assert.strictEqual(
      typeof lastArgs.commandInput.patch.attributes.prCreationError,
      'string',
      'compensating patch writes prCreationError',
    );
    assert.ok(
      (
        lastArgs.commandInput.patch.attributes.prCreationError as string
      ).startsWith('PR creation failed:'),
      `prCreationError message is prefixed: ${lastArgs.commandInput.patch.attributes.prCreationError}`,
    );
    assert.notOk(
      'lintStatus' in lastArgs.commandInput.patch.attributes,
      'compensating patch does NOT touch lintStatus',
    );
    assert.notOk(
      'lintErrors' in lastArgs.commandInput.patch.attributes,
      'compensating patch does NOT touch lintErrors',
    );
  });

  for (let { form, workflowCardUrl, listingId } of [
    {
      form: 'URL-form',
      workflowCardUrl:
        'http://localhost:4201/test/SubmissionWorkflowCard/abc-123',
      listingId: 'http://localhost:4201/test/Listing/1',
    },
    {
      form: 'prefix-form',
      workflowCardUrl: '@cardstack/catalog/SubmissionWorkflowCard/abc-123',
      listingId: '@cardstack/catalog/Listing/1',
    },
  ]) {
    test(`pr-listing-retry with existing PrCard re-collects but skips create-pr-card (${form} workflow card id)`, async (assert) => {
      let prCardUrl = 'http://localhost:4201/submissions/PrCard/pr-1';
      let publishedJobs: Array<{
        args: Record<string, any>;
        concurrencyGroup: string;
      }> = [];

      let queuePublisher: QueuePublisher = {
        publish: async (job: any) => {
          publishedJobs.push(job);
          let command = (job.args.command as string | undefined) ?? '';
          let url = (job.args.commandInput as any)?.cardIdentifier;

          if (command.endsWith('/fetch-card-json/default')) {
            if (url === workflowCardUrl) {
              return {
                id: publishedJobs.length,
                done: Promise.resolve({
                  status: 'ready',
                  cardResultString: JSON.stringify({
                    data: {
                      attributes: {
                        document: {
                          data: {
                            id: workflowCardUrl,
                            attributes: {
                              roomId: '!abc123:localhost',
                              // title is the display-formatted "Submit <X>";
                              // retry must NOT derive branchName from it.
                              title: 'Submit My Listing',
                              branchName: 'a1b2c3-my-listing',
                            },
                            relationships: {
                              // The realm-server serializes same-realm links
                              // relative to the card.
                              listing: {
                                links: { self: '../Listing/1' },
                              },
                              prCard: { links: { self: prCardUrl } },
                            },
                          },
                        },
                      },
                    },
                  }),
                }),
              } as any;
            }
          }
          if (command.endsWith('/collect-submission-files/default')) {
            return {
              id: publishedJobs.length,
              done: Promise.resolve({
                status: 'ready',
                cardResultString: JSON.stringify({
                  data: {
                    attributes: {
                      allFileContents: [
                        {
                          filename: 'catalog/MyListing/listing.json',
                          contents: '{"data":{"type":"card"}}',
                        },
                      ],
                    },
                  },
                }),
              }),
            } as any;
          }
          // patch-card-instance — lint status, link, and clear patches
          return {
            id: publishedJobs.length,
            done: Promise.resolve({ status: 'ready', cardResultString: null }),
          } as any;
        },
        destroy: async () => {},
      };

      let createdBranches: unknown[] = [];
      let branchWrites: unknown[] = [];
      let openedPRs: unknown[] = [];
      let githubClient: GitHubClient = {
        createBranch: async (params) => {
          createdBranches.push(params);
          return { ref: 'refs/heads/test', sha: 'abc123' };
        },
        findPullRequest: async () => ({ number: 1, open: true }),
        writeFileToBranch: async () => ({ commitSha: 'def456' }),
        writeFilesToBranch: async (params) => {
          branchWrites.push(params);
          return { commitSha: 'def456' };
        },
        openPullRequest: async (params) => {
          openedPRs.push(params);
          return { number: 1, html_url: 'https://example/pr/1' };
        },
      };

      let commandsByRegistrationId = new Map<
        string,
        Record<string, PgPrimitive>[]
      >([
        [
          'bot-registration-retry',
          [
            {
              command_filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'pr-listing-retry',
              },
              command:
                '@cardstack/catalog/commands/collect-submission-files/default',
            },
          ],
        ],
      ]);
      let dbAdapter = {
        kind: 'pg',
        notify: async () => {},
        isClosed: false,
        execute: async (sql: string, opts?: ExecuteOptions) => {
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

      let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

      await commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-retry',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: { workflowCardUrl },
        },
        'bot-registration-retry',
      );

      let commands = publishedJobs.map((j) => j.args.command);
      assert.ok(
        commands.some((c: string) =>
          c.endsWith('/collect-submission-files/default'),
        ),
        'retry re-collects submission files from the source realm',
      );
      assert.strictEqual(
        publishedJobs.find((j) =>
          (j.args.command as string).endsWith(
            '/collect-submission-files/default',
          ),
        )?.args.commandInput.listingId,
        listingId,
        'retry resolves the relative listing link against the workflow card id',
      );
      assert.notOk(
        commands.some((c: string) => c.endsWith('/create-pr-card/default')),
        'retry skips create-pr-card and reuses the linked PrCard',
      );
      assert.strictEqual(
        commands.filter((c: string) => c.endsWith('/fetch-card-json/default'))
          .length,
        1,
        'retry fetches only the workflow card, never the PrCard contents',
      );
      let patchAttrs = publishedJobs
        .filter((j) =>
          (j.args.command as string).endsWith('/patch-card-instance/default'),
        )
        .map(
          (j) =>
            j.args.commandInput.patch.attributes as Record<string, unknown>,
        );
      assert.deepEqual(
        patchAttrs[0],
        {
          prCreationError: null,
          failedStep: null,
          lintStatus: 'pending',
          lintErrors: [],
          lintWarnings: [],
          lintWarningCount: null,
        },
        'retry clears the stale error and lint findings before running the steps',
      );
      assert.strictEqual(createdBranches.length, 1, 'creates GitHub branch');
      assert.strictEqual(branchWrites.length, 1, 'writes files to branch');
      assert.deepEqual(
        (
          branchWrites[0] as { files: { path: string; content: string }[] }
        ).files.map((f) => ({ path: f.path, content: f.content })),
        [
          {
            path: 'a1b2c3-my-listing/catalog/MyListing/listing.json',
            content: '{"data":{"type":"card"}}',
          },
        ],
        'pushed files come from the fresh collection, not the PrCard',
      );
      assert.strictEqual(openedPRs.length, 1, 'opens pull request');
      // Regression: retry must reuse the *persisted* branchName, not recompute
      // from the workflow card's display-formatted title. Without this guard,
      // retry creates a different branch than the original attempt and orphans
      // any previous commits/PR.
      assert.strictEqual(
        (createdBranches[0] as { branch: string }).branch,
        'a1b2c3-my-listing',
        'retry uses the persisted branchName from the workflow card',
      );
    });
  }

  test('pr-listing-retry of a submission whose pull request is settled moves it to a new branch and PrCard', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let oldPrCardUrl = 'http://localhost:4201/submissions/PrCard/pr-1';
    let newPrCardUrl = 'http://localhost:4201/submissions/PrCard/pr-2';
    let linkedPrCard: string | null = oldPrCardUrl;
    let publishedJobs: Array<{ args: Record<string, any> }> = [];

    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        let command = (job.args.command as string | undefined) ?? '';
        let input = job.args.commandInput as any;
        let done: RunCommandResponse = {
          status: 'ready',
          cardResultString: null,
        };
        if (command.endsWith('/fetch-card-json/default')) {
          done =
            input.cardIdentifier === workflowCardUrl
              ? {
                  status: 'ready',
                  cardResultString: JSON.stringify({
                    data: {
                      attributes: {
                        document: {
                          data: {
                            id: workflowCardUrl,
                            attributes: {
                              roomId: '!abc123:localhost',
                              title: 'Submit My Listing',
                              branchName: 'a1b2c3-my-listing',
                            },
                            relationships: {
                              listing: { links: { self: '../Listing/1' } },
                              prCard: { links: { self: linkedPrCard } },
                            },
                          },
                        },
                      },
                    },
                  }),
                }
              : fetchedCardResult(input.cardIdentifier);
        } else if (command.endsWith('/patch-card-instance/default')) {
          let self = input.patch.relationships?.prCard?.links?.self;
          if (self !== undefined) {
            linkedPrCard = self;
          }
        } else if (command.endsWith('/collect-submission-files/default')) {
          done = {
            status: 'ready',
            cardResultString: JSON.stringify({
              data: {
                attributes: {
                  allFileContents: [
                    {
                      filename: 'catalog/MyListing/listing.json',
                      contents: '{"data":{"type":"card"}}',
                    },
                  ],
                },
              },
            }),
          };
        } else if (command.endsWith('/create-pr-card/default')) {
          done = {
            status: 'ready',
            cardResultString: JSON.stringify({ data: { id: newPrCardUrl } }),
          };
        }
        return { id: publishedJobs.length, done: Promise.resolve(done) } as any;
      },
      destroy: async () => {},
    };

    let lookedUpHeads: string[] = [];
    let createdBranches: { branch: string }[] = [];
    let openedPRs: { head: string }[] = [];
    let githubClient: GitHubClient = {
      findPullRequest: async ({ head }) => {
        lookedUpHeads.push(head);
        return head === 'a1b2c3-my-listing' ? { number: 1, open: false } : null;
      },
      createBranch: async (params) => {
        createdBranches.push(params);
        return { ref: 'refs/heads/test', sha: 'abc123' };
      },
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async (params) => {
        openedPRs.push(params);
        return { number: 2, html_url: 'https://example/pr/2' };
      },
    };

    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string) =>
        sql.includes('FROM bot_commands WHERE bot_id =')
          ? [
              {
                command_filter: {
                  type: 'matrix-event',
                  event_type: 'app.boxel.bot-trigger',
                  content_type: 'pr-listing-retry',
                },
                command:
                  '@cardstack/catalog/commands/collect-submission-files/default',
              },
            ]
          : [],
      close: async () => {},
      getColumnNames: async () => [],
      withWriteLock: async (_url, fn) => fn(undefined),
      withFileWriteLocks: async (_url, _paths, fn) => fn(() => {}),
      withUserCostLock: async (_userId, fn) => fn(),
      withTransaction: async (fn) => fn(async () => []),
    } as DBAdapter;

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);
    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'pr-listing-retry',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: { workflowCardUrl },
      },
      'bot-registration-retry',
    );

    assert.deepEqual(lookedUpHeads, ['a1b2c3-my-listing']);
    let newBranch = createdBranches[0]?.branch;
    assert.ok(
      newBranch && /^[0-9a-f]{6}-my-listing$/.test(newBranch),
      `pushes to a new submission branch (${newBranch})`,
    );
    assert.notStrictEqual(newBranch, 'a1b2c3-my-listing');
    assert.deepEqual(
      openedPRs.map((pr) => pr.head),
      [newBranch],
      'opens a pull request from the new branch',
    );
    let patches = publishedJobs
      .filter((j) =>
        (j.args.command as string).endsWith('/patch-card-instance/default'),
      )
      .map((j) => j.args.commandInput.patch);
    assert.deepEqual(
      patches[1],
      {
        attributes: { branchName: newBranch },
        relationships: { prCard: { links: { self: null } } },
      },
      'records the new branch on the workflow card and unlinks the old PrCard',
    );
    let createPrCardJob = publishedJobs.find((j) =>
      (j.args.command as string).endsWith('/create-pr-card/default'),
    );
    assert.strictEqual(
      createPrCardJob?.args.commandInput.branchName,
      newBranch,
      'creates a PrCard for the new branch',
    );
    assert.strictEqual(linkedPrCard, newPrCardUrl, 'links the new PrCard');
  });

  test('pr-listing-retry with a relative workflow card id fails before running any step', async (assert) => {
    let publishedJobs: Array<{ args: Record<string, any> }> = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        return {
          id: publishedJobs.length,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };
    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
    };
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string) => {
        if (sql.includes('FROM bot_commands WHERE bot_id =')) {
          return [
            {
              command_filter: {
                type: 'matrix-event',
                event_type: 'app.boxel.bot-trigger',
                content_type: 'pr-listing-retry',
              },
              command:
                '@cardstack/catalog/commands/collect-submission-files/default',
            },
          ];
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-retry',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: { workflowCardUrl: '../SubmissionWorkflowCard/abc-123' },
        },
        'bot-registration-retry',
      ),
      /workflowCardUrl is not an absolute card id/,
    );
    let commands = publishedJobs.map((j) => j.args.command as string);
    assert.notOk(
      commands.some(
        (c) =>
          c.endsWith('/fetch-card-json/default') ||
          c.endsWith('/collect-submission-files/default'),
      ),
      'no workflow step runs',
    );
  });

  test('pr-listing-create failure tags workflow card with failedStep', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let publishedJobs: Array<{
      args: Record<string, any>;
      concurrencyGroup: string;
    }> = [];

    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        let command = (job.args.command as string | undefined) ?? '';
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'error',
              error: 'collect crashed',
            }),
          } as any;
        }
        return {
          id: publishedJobs.length,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };

    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-fail',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
            workflowCardUrl,
          },
        },
        'bot-registration-fail',
      ),
      /collect crashed/,
      'collect-files error bubbles up',
    );

    let lastJob = publishedJobs[publishedJobs.length - 1];
    let attrs = lastJob.args.commandInput.patch.attributes as Record<
      string,
      unknown
    >;
    assert.strictEqual(
      lastJob.args.command,
      '@cardstack/boxel-host/commands/patch-card-instance/default',
      'last job is the failure-recording patch',
    );
    assert.strictEqual(
      attrs.failedStep,
      'collect-files',
      'failedStep tagged as collect-files',
    );
    assert.ok(
      typeof attrs.prCreationError === 'string' &&
        (attrs.prCreationError as string).includes('collect crashed'),
      'prCreationError carries the underlying message',
    );
  });

  for (let { scenario, savesOnRead } of [
    { scenario: 'never saves', savesOnRead: undefined },
    { scenario: 'appears on the third read', savesOnRead: 3 },
  ]) {
    test(`a prCard link that ${scenario}`, async (assert) => {
      let workflowCardUrl =
        'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
      let prCardUrl = 'http://localhost:4201/submissions/PrCard/pr-1';
      let publishedJobs: Array<{ args: Record<string, any> }> = [];
      let workflowCardReads = 0;
      let queuePublisher: QueuePublisher = {
        publish: async (job: any) => {
          publishedJobs.push(job);
          let command = (job.args.command as string | undefined) ?? '';
          let result: RunCommandResponse = {
            status: 'ready',
            cardResultString: null,
          };
          if (command.endsWith('/collect-submission-files/default')) {
            result = {
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/listing.json',
                        contents: '{"data":{"type":"card"}}',
                      },
                    ],
                  },
                },
              }),
            };
          } else if (command.endsWith('/create-pr-card/default')) {
            result = {
              status: 'ready',
              cardResultString: JSON.stringify({ data: { id: prCardUrl } }),
            };
          } else if (command.endsWith('/fetch-card-json/default')) {
            let cardId = job.args.commandInput.cardIdentifier as string;
            // The patch reported ready, but the saved card has no link until
            // (if ever) the read named by savesOnRead.
            let linked =
              cardId === workflowCardUrl &&
              savesOnRead !== undefined &&
              ++workflowCardReads >= savesOnRead;
            if (cardId !== workflowCardUrl) {
              result = fetchedCardResult(cardId);
            } else {
              result = fetchedCardResult(cardId, linked ? prCardUrl : null);
            }
          }
          return {
            id: publishedJobs.length,
            done: Promise.resolve(result),
          } as any;
        },
        destroy: async () => {},
      };
      let openedPRs: unknown[] = [];
      let githubClient: GitHubClient = {
        createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
        findPullRequest: async () => null,
        writeFileToBranch: async () => ({ commitSha: 'def456' }),
        writeFilesToBranch: async () => ({ commitSha: 'def456' }),
        openPullRequest: async (params) => {
          openedPRs.push(params);
          return { number: 1, html_url: 'https://example/pr/1' };
        },
      };
      let dbAdapter = {
        kind: 'pg',
        notify: async () => {},
        isClosed: false,
        execute: async (sql: string) => {
          if (sql.includes('FROM bot_commands WHERE bot_id =')) {
            return [
              {
                command_filter: {
                  type: 'matrix-event',
                  event_type: 'app.boxel.bot-trigger',
                  content_type: 'pr-listing-create',
                },
                command:
                  '@cardstack/catalog/commands/collect-submission-files/default',
              },
            ];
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

      let commandRunner = makeRunner(dbAdapter, queuePublisher, githubClient);
      let run = commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
            workflowCardUrl,
          },
        },
        'bot-registration-link',
      );

      if (savesOnRead === undefined) {
        await assert.rejects(run, /PR card link did not save/);
        assert.strictEqual(
          openedPRs.length,
          0,
          'does not open the pull request',
        );
        let lastAttrs = publishedJobs[publishedJobs.length - 1].args
          .commandInput.patch.attributes as Record<string, unknown>;
        assert.strictEqual(
          lastAttrs.failedStep,
          'create-pr-card',
          'records the failure against create-pr-card, so the card offers Retry',
        );
      } else {
        await run;
        assert.strictEqual(
          workflowCardReads,
          savesOnRead,
          'keeps reading the workflow card until the link is there',
        );
        assert.strictEqual(openedPRs.length, 1, 'opens the pull request');
      }
    });
  }

  test('lint failure blocks PR creation and records lint errors', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let lintError =
      'catalog/MyListing/component.gts:3:7 [no-literal-realm-urls] Do not hardcode realm URLs';
    let failingLint: LintSubmissionFilesFn = async (files) => ({
      passed: false,
      fixedFiles: files.map((f) => ({
        filename: f.filename,
        contents: f.contents ?? '',
      })),
      lintErrors: [lintError],
      lintWarnings: [],
      lintWarningCount: 0,
      fixedFileCount: 0,
      lintRanOutOfMemory: false,
    });

    let publishedJobs: Array<{
      args: Record<string, any>;
      concurrencyGroup: string;
    }> = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        let command = (job.args.command as string | undefined) ?? '';
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  id: workflowCardUrl,
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/component.gts',
                        contents: 'export const x = 1',
                      },
                    ],
                  },
                },
              }),
            }),
          } as any;
        }
        return {
          id: publishedJobs.length,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };

    let createdBranches: unknown[] = [];
    let openedPRs: unknown[] = [];
    let githubClient: GitHubClient = {
      createBranch: async (params) => {
        createdBranches.push(params);
        return { ref: 'refs/heads/test', sha: 'abc123' };
      },
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async () => ({ commitSha: 'def456' }),
      openPullRequest: async (params) => {
        openedPRs.push(params);
        return { number: 1, html_url: 'https://example/pr/1' };
      },
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-lint-fail',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(
      dbAdapter,
      queuePublisher,
      githubClient,
      failingLint,
    );

    await assert.rejects(
      commandRunner.maybeEnqueueCommand(
        '@alice:localhost',
        {
          type: 'pr-listing-create',
          realm: 'http://localhost:4201/test/',
          userId: '@alice:localhost',
          input: {
            roomId: '!abc123:localhost',
            listingId: 'http://localhost:4201/test/Listing/1',
            listingName: 'My Listing',
            workflowCardUrl,
          },
        },
        'bot-registration-lint-fail',
      ),
      (err: unknown) =>
        err instanceof Error &&
        /Lint failed with 1 unfixable error/.test(err.message) &&
        isSubmissionRejection(err),
      'lint failure bubbles up as a rejection of the submission',
    );

    let commands = publishedJobs.map((j) => j.args.command as string);
    assert.notOk(
      commands.some((c) => c.endsWith('/create-pr-card/default')),
      'no PrCard is created after lint failure',
    );
    assert.strictEqual(createdBranches.length, 0, 'no GitHub branch created');
    assert.strictEqual(openedPRs.length, 0, 'no pull request opened');

    let patchAttrs = publishedJobs
      .filter((j) =>
        (j.args.command as string).endsWith('/patch-card-instance/default'),
      )
      .map(
        (j) => j.args.commandInput.patch.attributes as Record<string, unknown>,
      );
    assert.deepEqual(
      patchAttrs[0],
      {
        lintStatus: 'in-progress',
        lintErrors: [],
        lintWarnings: [],
        lintWarningCount: null,
      },
      'lint marked in-progress before running',
    );
    assert.deepEqual(
      patchAttrs[1],
      {
        lintStatus: 'failed',
        lintErrors: [lintError],
        lintWarnings: [],
        lintWarningCount: 0,
      },
      'lint failure and errors recorded on the workflow card',
    );
    let failurePatch = patchAttrs[patchAttrs.length - 1];
    assert.strictEqual(
      failurePatch.failedStep,
      'lint',
      'failedStep tagged as lint',
    );
  });

  test('each lint run replaces the definition warnings on the workflow card', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let prCardUrl = 'http://localhost:4201/submissions/PrCard/pr-1';
    let warning = (line: number) => ({
      file: 'component.gts',
      line,
      message: 'Write this as a BXL formula.',
      referenceUrl: 'https://example.com/reference#js-compute',
    });
    let outcome = (overrides: Partial<LintOutcome>): LintOutcome => ({
      passed: true,
      fixedFiles: [],
      lintErrors: [],
      lintWarnings: [],
      lintWarningCount: 0,
      fixedFileCount: 0,
      lintRanOutOfMemory: false,
      ...overrides,
    });

    // The workflow card as the patches leave it.
    let card: Record<string, unknown> = {
      roomId: '!abc123:localhost',
      branchName: 'a1b2c3-my-listing',
    };
    let lintFields = () => ({
      lintStatus: card.lintStatus,
      lintErrors: card.lintErrors,
      lintWarnings: card.lintWarnings,
      lintWarningCount: card.lintWarningCount,
    });

    let patches: Record<string, unknown>[] = [];
    let collects = true;
    let lint: () => LintOutcome;
    let duringLint: unknown;
    let handler = new PrListingWorkflowHandler({
      submissionBotUserId: SUBMISSION_BOT_USER_ID,
      enqueueRunCommand: async ({ command, commandInput }) => {
        let ready = (attributes: object): RunCommandResponse => ({
          status: 'ready',
          cardResultString: JSON.stringify({ data: { attributes } }),
        });
        if (command.endsWith('/collect-submission-files/default')) {
          if (!collects) {
            return {
              status: 'error',
              error: 'could not collect',
              cardResultString: null,
            };
          }
          return ready({
            allFileContents: [{ filename: 'component.gts', contents: '' }],
          });
        }
        if (command.endsWith('/fetch-card-json/default')) {
          return ready({
            document: {
              data: {
                attributes: card,
                relationships: {
                  listing: { links: { self: '../Listing/1' } },
                  prCard: { links: { self: prCardUrl } },
                },
              },
            },
          });
        }
        if (command.endsWith('/patch-card-instance/default')) {
          let { patch } = commandInput as {
            patch: { attributes?: Record<string, unknown> };
          };
          Object.assign(card, patch.attributes);
          patches.push(patch.attributes ?? {});
        }
        return { status: 'ready', cardResultString: null };
      },
      githubClient: {
        createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
        writeFileToBranch: async () => ({ commitSha: 'def456' }),
        writeFilesToBranch: async () => ({ commitSha: 'def456' }),
        openPullRequest: async () => ({
          number: 1,
          html_url: 'https://example/pr/1',
        }),
      },
      lintSubmissionFiles: async () => {
        duringLint = lintFields();
        return lint();
      },
      linkCheckDelayMs: 0,
    });
    let retry = () =>
      handler.handle('@alice:localhost', {
        type: 'pr-listing-retry',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: { workflowCardUrl },
      });

    lint = () =>
      outcome({
        passed: false,
        lintErrors: ['component.gts:3:7 [some-rule] Fix this'],
        lintWarnings: [warning(5), warning(9)],
        lintWarningCount: 2,
      });
    await assert.rejects(retry(), /Lint failed with 1 unfixable error/);
    assert.deepEqual(
      lintFields(),
      {
        lintStatus: 'failed',
        lintErrors: ['component.gts:3:7 [some-rule] Fix this'],
        lintWarnings: [warning(5), warning(9)],
        lintWarningCount: 2,
      },
      'a failure records its errors and its warnings',
    );

    collects = false;
    await assert.rejects(retry(), /could not collect/);
    assert.deepEqual(
      { ...lintFields(), failedStep: card.failedStep },
      {
        lintStatus: 'pending',
        lintErrors: [],
        lintWarnings: [],
        lintWarningCount: null,
        failedStep: 'collect-files',
      },
      'a retry that fails before it lints shows no earlier findings',
    );
    collects = true;

    lint = () => {
      throw new Error('lint job timed out');
    };
    await assert.rejects(retry(), /lint job timed out/);
    assert.deepEqual(
      duringLint,
      {
        lintStatus: 'in-progress',
        lintErrors: [],
        lintWarnings: [],
        lintWarningCount: null,
      },
      'a retry clears the last run’s warnings before it lints',
    );
    // The patch itself, because the card was already cleared.
    assert.deepEqual(
      patches.findLast((patch) => patch.lintStatus === 'failed'),
      {
        lintStatus: 'failed',
        lintErrors: ['lint job timed out'],
        lintWarnings: [],
        lintWarningCount: null,
      },
      'a lint that crashes records no warnings',
    );

    lint = () => outcome({ lintWarnings: [warning(5)], lintWarningCount: 73 });
    await retry();
    assert.deepEqual(
      lintFields(),
      {
        lintStatus: 'passed',
        lintErrors: [],
        lintWarnings: [warning(5)],
        lintWarningCount: 73,
      },
      'a pass records its warnings, and how many there were',
    );
    assert.strictEqual(
      card.prCreationError,
      null,
      'warnings don’t stop the submission',
    );
  });

  test('a binary-flagged text-extension file skips lint and commits as binary', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let base64Js = Buffer.from('export const model = 1;').toString('base64');
    let lintedFilenames: string[] = [];
    let capturingLint: LintSubmissionFilesFn = async (files) => {
      lintedFilenames.push(...files.map((f) => f.filename));
      return {
        passed: true,
        fixedFiles: files.map((f) => ({
          filename: f.filename,
          contents: f.contents ?? '',
        })),
        lintErrors: [],
        lintWarnings: [],
        lintWarningCount: 0,
        fixedFileCount: 0,
        lintRanOutOfMemory: false,
      };
    };

    let publishedJobs: Array<{
      args: Record<string, any>;
      concurrencyGroup: string;
    }> = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        let command = (job.args.command as string | undefined) ?? '';
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/listing.json',
                        contents: '{"data":{"type":"card"}}',
                        isBinary: false,
                      },
                      {
                        filename: 'catalog/MyListing/exports/model.js',
                        contents: base64Js,
                        isBinary: true,
                      },
                    ],
                  },
                },
              }),
            }),
          } as any;
        }
        if (command.endsWith('/create-pr-card/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  id: 'http://localhost:4201/submissions/PrCard/pr-1',
                  attributes: {},
                },
              }),
            }),
          } as any;
        }
        if (command.endsWith('/fetch-card-json/default')) {
          let cardId = job.args.commandInput.cardIdentifier as string;
          return {
            id: publishedJobs.length,
            done: Promise.resolve(
              fetchedCardResult(
                cardId,
                cardId === workflowCardUrl
                  ? 'http://localhost:4201/submissions/PrCard/pr-1'
                  : undefined,
              ),
            ),
          } as any;
        }
        return {
          id: publishedJobs.length,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };

    let branchWrites: {
      files: { path: string; content: string; isBinary?: boolean }[];
    }[] = [];
    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async (params) => {
        branchWrites.push({ files: params.files });
        return { commitSha: 'def456' };
      },
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-binary-flag',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(
      dbAdapter,
      queuePublisher,
      githubClient,
      capturingLint,
    );

    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'pr-listing-create',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: {
          roomId: '!abc123:localhost',
          listingId: 'http://localhost:4201/test/Listing/1',
          listingName: 'My Listing',
          branchName: 'a1b2c3-my-listing',
          workflowCardUrl,
        },
      },
      'bot-registration-binary-flag',
    );

    assert.deepEqual(
      lintedFilenames,
      ['catalog/MyListing/listing.json'],
      'the binary-flagged .js never reaches lint',
    );

    let createPrCardJob = publishedJobs.find((j) =>
      (j.args.command as string).endsWith('/create-pr-card/default'),
    );
    assert.deepEqual(
      createPrCardJob!.args.commandInput.fileManifest,
      [
        {
          filename: 'catalog/MyListing/listing.json',
          size: Buffer.byteLength('{"data":{"type":"card"}}', 'utf8'),
          kind: 'text',
        },
        {
          filename: 'catalog/MyListing/exports/model.js',
          size: Buffer.byteLength('export const model = 1;', 'utf8'),
          kind: 'binary',
        },
      ],
      'manifest records the .js as binary with its decoded byte size',
    );

    let written = branchWrites[0].files.find((f) =>
      f.path.endsWith('exports/model.js'),
    );
    assert.strictEqual(
      written?.isBinary,
      true,
      'the .js is committed through the binary path (base64 blob), not as text',
    );
    assert.strictEqual(
      written?.content,
      base64Js,
      'the committed payload is the untouched base64',
    );
  });

  test('lint auto-fixes are forwarded to the GitHub commit and the PrCard manifest', async (assert) => {
    let workflowCardUrl =
      'http://localhost:4201/test/SubmissionWorkflowCard/abc-123';
    let prCardUrl = 'http://localhost:4201/submissions/PrCard/pr-1';
    let fixingLint: LintSubmissionFilesFn = async (files) => ({
      passed: true,
      fixedFiles: files.map((f) => ({
        filename: f.filename,
        contents: 'export const x = 1; // fixed',
      })),
      lintErrors: [],
      lintWarnings: [],
      lintWarningCount: 0,
      fixedFileCount: 1,
      lintRanOutOfMemory: false,
    });

    let publishedJobs: Array<{
      args: Record<string, any>;
      concurrencyGroup: string;
    }> = [];
    let queuePublisher: QueuePublisher = {
      publish: async (job: any) => {
        publishedJobs.push(job);
        let command = (job.args.command as string | undefined) ?? '';
        if (command.endsWith('/collect-submission-files/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: {
                  id: workflowCardUrl,
                  attributes: {
                    allFileContents: [
                      {
                        filename: 'catalog/MyListing/component.gts',
                        contents: 'export const x=1',
                      },
                    ],
                  },
                },
              }),
            }),
          } as any;
        }
        if (command.endsWith('/create-pr-card/default')) {
          return {
            id: publishedJobs.length,
            done: Promise.resolve({
              status: 'ready',
              cardResultString: JSON.stringify({
                data: { id: prCardUrl, attributes: {} },
              }),
            }),
          } as any;
        }
        if (command.endsWith('/fetch-card-json/default')) {
          let cardId = job.args.commandInput.cardIdentifier as string;
          return {
            id: publishedJobs.length,
            done: Promise.resolve(
              fetchedCardResult(
                cardId,
                cardId === workflowCardUrl ? prCardUrl : undefined,
              ),
            ),
          } as any;
        }
        return {
          id: publishedJobs.length,
          done: Promise.resolve({ status: 'ready', cardResultString: null }),
        } as any;
      },
      destroy: async () => {},
    };

    let branchWrites: unknown[] = [];
    let githubClient: GitHubClient = {
      createBranch: async () => ({ ref: 'refs/heads/test', sha: 'abc123' }),
      findPullRequest: async () => null,
      writeFileToBranch: async () => ({ commitSha: 'def456' }),
      writeFilesToBranch: async (params) => {
        branchWrites.push(params);
        return { commitSha: 'def456' };
      },
      openPullRequest: async () => ({
        number: 1,
        html_url: 'https://example/pr/1',
      }),
    };

    let commandsByRegistrationId = new Map<
      string,
      Record<string, PgPrimitive>[]
    >([
      [
        'bot-registration-lint-fix',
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
    let dbAdapter = {
      kind: 'pg',
      notify: async () => {},
      isClosed: false,
      execute: async (sql: string, opts?: ExecuteOptions) => {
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

    let commandRunner = makeRunner(
      dbAdapter,
      queuePublisher,
      githubClient,
      fixingLint,
    );

    await commandRunner.maybeEnqueueCommand(
      '@alice:localhost',
      {
        type: 'pr-listing-create',
        realm: 'http://localhost:4201/test/',
        userId: '@alice:localhost',
        input: {
          roomId: '!abc123:localhost',
          listingId: 'http://localhost:4201/test/Listing/1',
          listingName: 'My Listing',
          workflowCardUrl,
        },
      },
      'bot-registration-lint-fix',
    );

    let createPrCardJob = publishedJobs.find((j) =>
      (j.args.command as string).endsWith('/create-pr-card/default'),
    );
    assert.ok(createPrCardJob, 'create-pr-card job is enqueued');
    assert.deepEqual(
      createPrCardJob!.args.commandInput.fileManifest,
      [
        {
          filename: 'catalog/MyListing/component.gts',
          size: Buffer.byteLength('export const x = 1; // fixed', 'utf8'),
          kind: 'text',
        },
      ],
      'manifest reflects the auto-fixed contents, not the originals',
    );
    assert.deepEqual(
      (
        branchWrites[0] as { files: { path: string; content: string }[] }
      ).files.map((f) => f.content),
      ['export const x = 1; // fixed'],
      'auto-fixed contents (not originals) are committed to GitHub',
    );

    let passedPatch = publishedJobs
      .filter((j) =>
        (j.args.command as string).endsWith('/patch-card-instance/default'),
      )
      .map(
        (j) => j.args.commandInput.patch.attributes as Record<string, unknown>,
      )
      .find((attrs) => attrs?.lintStatus === 'passed');
    assert.deepEqual(
      passedPatch,
      {
        lintStatus: 'passed',
        lintErrors: [],
        lintWarnings: [],
        lintWarningCount: 0,
        lintFixedCount: 1,
      },
      'lintFixedCount recorded and a prior run’s errors cleared, so a passing card never carries stale findings',
    );
  });
});
