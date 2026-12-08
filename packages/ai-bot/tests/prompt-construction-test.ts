import QUnit from 'qunit';
const { module, test, assert } = QUnit;
import {
  getPatchTool,
  TOOL_CALL_DESCRIPTION_SCHEMA,
} from '@cardstack/runtime-common/helpers/ai';
import type { ChatCompletionMessageFunctionToolCall } from 'openai/resources/chat/completions';
import {
  APP_BOXEL_MESSAGE_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
  APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
  APP_BOXEL_CODE_PATCH_CORRECTNESS_REL_TYPE,
  APP_BOXEL_CONTINUATION_OF_CONTENT_KEY,
  APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY,
  DEFAULT_FALLBACK_MODELS,
  DEFAULT_FALLBACK_MODEL_ID,
  APP_BOXEL_ACTIVE_LLM,
  APP_BOXEL_TOOL_REQUESTS_KEY,
  APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
  CAPTURE_SOURCE_URL_PREFIX,
  LEGACY_APP_BOXEL_COMMAND_REQUESTS_KEY,
  LEGACY_APP_BOXEL_COMMAND_RESULT_EVENT_TYPE,
  LEGACY_APP_BOXEL_COMMAND_RESULT_REL_TYPE,
  LEGACY_APP_BOXEL_COMMAND_RESULT_WITH_NO_OUTPUT_MSGTYPE,
} from '@cardstack/runtime-common/matrix-constants';

import type {
  MatrixEvent as DiscreteMatrixEvent,
  Tool,
  CardMessageContent,
  RealmPolicyForContext,
} from '@cardstack/base/matrix-event';
import { EventStatus } from 'matrix-js-sdk';
import type { CardDef } from '@cardstack/base/card-api';
import fsExtra from 'fs-extra';
const { readFileSync } = fsExtra;
import * as path from 'path';
import {
  FAKE_HOMESERVER_URL,
  FakeMatrixClient,
  matrixMediaUrl,
} from './helpers/fake-matrix-client.ts';
import {
  type LooseCardResource,
  ensureTrailingSlash,
  skillCardRef,
  rri,
} from '@cardstack/runtime-common';
import { MAX_SVG_TEXT_BYTES } from '@cardstack/runtime-common/ai/modality';
import {
  absolutizeSkillLinks,
  ATTACHED_MEDIA_NOT_IN_HISTORY_NOTE,
  attachedFilesToMessage,
  buildContextMessage,
  buildPromptForModel,
  CHECK_CORRECTNESS_SUMMARY_INSTRUCTION,
  constructHistory,
  currentTurnMessageMedia,
  currentTurnToolResultMedia,
  MAX_CURRENT_TURN_MESSAGE_MEDIA_BYTES,
  MAX_CURRENT_TURN_TOOL_RESULT_MEDIA,
  MAX_CURRENT_TURN_TOOL_RESULT_MEDIA_BYTES,
  MAX_TOOL_RESULT_MEDIA_FILE_BYTES,
  MEDIA_NOT_IN_HISTORY_NOTE,
  getAttachedFiles,
  getPromptParts,
  getRelevantCards,
  getTools,
  toolSourceEventIdsToCarry,
  isMarkdownSkillFile,
  parseMarkdownSkill,
  realmsOfDisabledFeatures,
  sessionSkillFeatures,
  SKILL_FEATURE_REALMS,
  SKILL_FEATURES,
  skillCardsToMessages,
  SKILL_INSTRUCTIONS_MESSAGE,
  TRAILING_CONTEXT_PREAMBLE,
  VIEW_ATTACHMENT_TOOL_NAME,
} from '@cardstack/runtime-common/ai';
import { STOPPED_TOOL_CALL_REASON } from '@cardstack/runtime-common/ai/stop';
import { CATALOG_REALM_PREFIX } from '@cardstack/runtime-common/realm-prefixes';
import { fulfillViewAttachmentCall } from '../lib/bot-tools/view-attachment/fulfillment.ts';
import { roomAttachments } from '../lib/bot-tools/view-attachment/view.ts';
import type { TextContent } from '@cardstack/runtime-common/ai/types';

const DEFAULT_CATALOG_REALM_URL = 'http://localhost:4201/catalog/';
const catalogRealmURL = ensureTrailingSlash(
  process.env.RESOLVED_CATALOG_REALM_URL ?? DEFAULT_CATALOG_REALM_URL,
);

function replaceCatalogRealmURL(value: string): string {
  return value.split(DEFAULT_CATALOG_REALM_URL).join(catalogRealmURL);
}

// The prompt marks the end of the stable conversation prefix with a
// cache_control breakpoint, which turns that message's string content into a
// content-part array. Tests that read a message's text must tolerate both
// shapes, since which message carries the marker shifts with the history.
function messageText(
  message: { content: string | { type: string; text?: string }[] } | undefined,
): string {
  if (!message) {
    return '';
  }
  let { content } = message;
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('');
}

// Total cache_control markers across the whole prompt. Anthropic allows at
// most 4 per request; the prompt is designed to emit exactly 2 (system +
// end of stable history), or 1 on a first turn with no history.
function countCacheBreakpoints(
  messages: { content: string | { cache_control?: unknown }[] }[],
): number {
  let count = 0;
  for (let message of messages) {
    if (Array.isArray(message.content)) {
      count += message.content.filter((part) => part.cache_control).length;
    }
  }
  return count;
}

function oldPatchTool(card: CardDef, properties: any): Tool {
  return {
    type: 'function',
    function: {
      name: 'patchCardInstance',
      description: 'description',
      parameters: {
        type: 'object',
        properties: {
          card_id: {
            type: 'string',
            const: card.id,
          },
          description: {
            type: 'string',
          },
          attributes: {
            type: 'object',
            properties: properties,
          },
        },
        required: ['card_id', 'attributes', 'description'],
      },
    },
  };
}

module('buildPromptForModel', (hooks) => {
  let fakeMatrixClient: FakeMatrixClient;
  let mockResponses: Map<string, { ok: boolean; text: string }>;
  // Stores a response under the homeserver download URL for a Matrix media
  // item, the only URL the bot downloads it from.
  let mockMedia = (mxcUrl: string, response: { ok: boolean; text: string }) =>
    mockResponses.set(matrixMediaUrl(mxcUrl), response);
  let originalFetch: any;
  let originalDate: typeof Date;

  hooks.beforeEach(() => {
    fakeMatrixClient = new FakeMatrixClient();
    mockResponses = new Map();
    // Mock fetch
    originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string) => {
      const response = mockResponses.get(url);
      if (response) {
        return {
          ok: response.ok,
          status: response.ok ? 200 : 404,
          statusText: response.ok ? 'OK' : 'Not Found',
          text: async () => response.text,
          arrayBuffer: async () =>
            new TextEncoder().encode(response.text).buffer,
        };
      }
      throw new Error(`No mock response for ${url}`);
    };
    // Save original Date constructor
    originalDate = global.Date;
    // Mock Date constructor to return a fixed date (for "Current date and time" message)
    global.Date = class extends Date {
      constructor() {
        super();
        return new originalDate('2025-06-11T11:43:00.533Z');
      }
    } as any;
  });

  hooks.afterEach(() => {
    fakeMatrixClient.resetSentEvents();
    (globalThis as any).fetch = originalFetch;
    // Restore original Date constructor
    global.Date = originalDate;
  });

  test('should generate a prompt from the user (viewing card in code mode)', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/experiments',
              submode: 'code',
              errorsDisplayed: [
                {
                  message: 'Error occurred',
                  stack: 'Error stack trace',
                  sourceUrl: 'http://localhost:4201/experiments/author.gts',
                },
              ],
              codeMode: {
                currentFile: 'http://localhost:4201/experiments/Author/1',
                moduleInspectorPanel: 'preview',
                previewPanelSelection: {
                  cardId: rri('http://localhost:4201/experiments/Author/1'),
                  format: 'isolated',
                },
              },
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // Should have a system prompt and a user prompt
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'user');
    assert.equal(result[2].role, 'user');

    assert.equal(messageText(result[1]), 'Hey');
    assert.equal(
      result[2].content,
      `${TRAILING_CONTEXT_PREAMBLE}

The user is currently viewing the following user interface:
Room ID: room1
Submode: code
Workspace: http://localhost:4201/experiments
The user has no open cards.
File open in code editor: http://localhost:4201/experiments/Author/1
Module inspector panel: preview
Viewing card instance: http://localhost:4201/experiments/Author/1
In format: isolated
Errors display:
  - Error occurred
    Stack trace: Error stack trace
    Source URL: http://localhost:4201/experiments/author.gts

Current date and time: 2025-06-11T11:43:00.533Z
`,
    );
  });

  test('the context states the realm prefixes its identifiers use', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'code',
              realmPrefixes: {
                '@cardstack/base/': 'http://localhost:4201/base/',
              },
              codeMode: { currentFile: '@cardstack/base/card-api.gts' },
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let contextText = result[2].content as string;
    assert.true(
      contextText.includes(
        ' - @cardstack/base/ = http://localhost:4201/base/\n',
      ),
      'the prefix is mapped to its realm URL',
    );
    assert.true(
      contextText.includes(
        'File open in code editor: @cardstack/base/card-api.gts\n',
      ),
      'the open file keeps its prefix form',
    );
  });

  module('a workspace the user can only read', function () {
    const WORKSPACE = 'http://localhost:4201/example-library/';
    const POLICY = rri(
      'http://localhost:4201/example-library/policies/lending',
    );
    const LIBRARY = rri('http://localhost:4201/example-library/library');

    async function contextFor(
      realmPolicy?: RealmPolicyForContext,
      { canRead = true }: { canRead?: boolean } = {},
    ): Promise<string> {
      const history: DiscreteMatrixEvent[] = [
        {
          type: 'm.room.message',
          event_id: '1',
          origin_server_ts: 1234567890,
          content: {
            msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
            format: 'org.matrix.custom.html',
            body: 'What can I do here?',
            isStreamingFinished: true,
            data: {
              context: {
                submode: 'interact',
                realmUrl: WORKSPACE,
                realmPermissions: { canRead, canWrite: false },
                ...(realmPolicy ? { realmPolicy } : {}),
              },
            },
          },
          sender: '@reader:localhost',
          room_id: 'room1',
          unsigned: { age: 1000, transaction_id: '1' },
          status: EventStatus.SENT,
        },
      ];
      return await buildContextMessage(history, '@aibot:localhost', []);
    }

    test('lists the operations its policy grants, with their paths and conditions', async () => {
      let context = await contextFor({
        card: POLICY,
        rules: [
          {
            targetType: { module: LIBRARY, name: 'Book' },
            grants: [
              { operation: 'borrow' },
              {
                operation: 'renew',
                where: '.borrowerId == actor()',
                paths: ['loans/'],
              },
            ],
          },
          {
            targetType: { module: LIBRARY, name: 'Shelf' },
            grants: [{ operation: 'addBook', paths: ['shelves/', 'annex/'] }],
          },
        ],
      });

      assert.false(
        context.includes('edits to its cards and files will be rejected'),
        'the workspace is not described as refusing every change',
      );
      assert.true(
        context.includes(
          `its policy, ${POLICY}, grants them these operations.`,
        ),
        'the policy is named as granting operations',
      );
      assert.true(
        context.includes(
          ` - Book from ${LIBRARY}: \`borrow\`; \`renew\` under \`loans/\` when \`.borrowerId == actor()\`\n` +
            ` - Shelf from ${LIBRARY}: \`addBook\` under \`shelves/\` or \`annex/\`\n`,
        ),
        'each type lists its grants, each with the paths it applies under and its condition',
      );
      assert.true(
        context.includes('actor() is the user (@reader:localhost)'),
        'the condition says who actor() is',
      );
      assert.true(
        context.includes(
          'offer that operation and run it with invoke-card-operation',
        ),
        'the assistant is told to offer the granted operations',
      );
      assert.true(
        context.includes(
          'An operation on a type, such as a create, needs no card of that type: name the type by its module and export',
        ),
        'and that a create runs on its type where no card of it exists',
      );
      assert.false(
        context.includes('A create limited to paths'),
        'no create is limited to paths, so where a create lands goes unsaid',
      );
    });

    test('says where a create limited to paths has to store its card', async () => {
      let policy: RealmPolicyForContext = {
        card: POLICY,
        rules: [
          {
            targetType: { module: LIBRARY, name: 'Book' },
            grants: [
              { operation: 'create', paths: ['donations/'] },
              { operation: 'update', paths: ['loans/'] },
            ],
          },
        ],
      };

      let reader = await contextFor(policy);
      assert.true(
        reader.includes(
          "invoke-card-operation and realm.operations.invoke store the new card in a directory named for its type at the workspace's root, such as BlogPost/, so when none of the paths covers that directory, create the card by writing its .json under one of them with realm.fs.",
        ),
        'a user who can read the workspace is sent to realm.fs to store it under the paths',
      );

      let outsider = await contextFor(policy, { canRead: false });
      assert.true(
        outsider.includes(
          'such a create succeeds only when one of its paths covers that directory.',
        ),
        'a user who may not read it is told the create works only where the paths cover its type directory',
      );
      assert.false(
        outsider.includes('writing its .json under one of them with realm.fs'),
        'and is not sent to a write the realm would refuse them',
      );
    });

    test('says its policy may grant operations when the policy card could not be read', async () => {
      let context = await contextFor({ card: POLICY });

      assert.true(
        context.includes(
          `Its policy, ${POLICY}, can still grant them operations a card's type declares, but the policy couldn't be read, so which ones is unknown.`,
        ),
        'the policy is named, with its grants unknown',
      );
      assert.true(
        context.includes(
          'offer that operation and run it with invoke-card-operation',
        ),
        'the assistant is told to offer operations rather than refuse',
      );
      assert.false(
        context.includes('edits to its cards and files will be rejected'),
        'the workspace is not described as refusing every change',
      );
    });

    test('names a policy too large to list, and points at its card', async () => {
      let context = await contextFor({ card: POLICY, tooLarge: true });

      assert.true(
        context.includes(
          `its policy, ${POLICY}, grants them operations here: more than the context can list. Read that card to see which.`,
        ),
        'the policy is named, with the card to read for its grants',
      );
      assert.false(
        context.includes('edits to its cards and files will be rejected'),
        'the workspace is not described as refusing every change',
      );
    });

    test('says a policy may grant operations to a user the realm admits only through it', async () => {
      let context = await contextFor({}, { canRead: false });

      assert.true(
        context.includes(
          "Its policy can still grant them operations a card's type declares, but the policy couldn't be read",
        ),
        'the policy is unknown rather than absent',
      );
      assert.true(
        context.includes(
          'offer that operation and run it with invoke-card-operation',
        ),
        'the assistant is told to offer operations rather than refuse',
      );
      assert.false(
        context.includes('edits to its cards and files will be rejected'),
        'the workspace is not described as refusing every change',
      );
      assert.true(
        context.includes(
          "The user can't read this workspace directly either. The realm serves them only what its policy grants, and each read needs its own grant: realm.cards.get a read, realm.cards.search a query, and realm.fs.readText (a card's .json too) a readSource. It answers anything no grant reaches as not found, so realm.fs.exists can't tell a missing file from one the user can't read, and throws rather than answer false.",
        ),
        'and the assistant is told what a read the policy does not grant comes back as',
      );
    });

    test('keeps a condition on its own list line, in a code span its backticks cannot close', async () => {
      let context = await contextFor({
        card: POLICY,
        rules: [
          {
            targetType: { module: LIBRARY, name: 'Book' },
            grants: [
              {
                operation: 'renew',
                where: '.shelf == `new`\n  || .borrowerId == actor()',
              },
            ],
          },
        ],
      });

      assert.true(
        context.includes(
          ` - Book from ${LIBRARY}: \`renew\` when \`\`.shelf == \`new\` || .borrowerId == actor()\`\`\n` +
            'In a condition, actor() is the user',
        ),
        'the condition is on one line, fenced past its own backticks',
      );
    });

    test('points at realm.operations.capabilities to ask the realm whether it allows an operation', async () => {
      const ASKS =
        'To learn whether the realm allows the user an operation now, on a given card or as a create of a given type, ask it with realm.operations.capabilities in run-realm-code, which runs nothing.';
      let notes = {
        'a policy whose grants are listed': await contextFor({
          card: POLICY,
          rules: [
            {
              targetType: { module: LIBRARY, name: 'Book' },
              grants: [{ operation: 'renew', where: '.borrowerId == actor()' }],
            },
          ],
        }),
        'a policy that could not be read': await contextFor({ card: POLICY }),
        'a policy too large to list': await contextFor({
          card: POLICY,
          tooLarge: true,
        }),
      };
      for (let [policy, context] of Object.entries(notes)) {
        assert.true(context.includes(ASKS), `the note for ${policy} names it`);
        assert.false(
          context.includes("can't read this workspace directly"),
          `and the note for ${policy} does not tell a reader their reads are limited`,
        );
      }
      assert.false(
        (await contextFor()).includes('realm.operations.capabilities'),
        'a workspace whose realm names no policy has nothing to ask about',
      );
      assert.true(
        (await contextFor({}, { canRead: false })).includes(ASKS),
        'the note for a user the realm admits only through its policy names it, since the policy is all that admits them',
      );
    });

    test('says the realm judges a direct write as the operation it amounts to', async () => {
      const JUDGES =
        "realm.cards.update or a realm.fs write of a card's .json is the card's update (keeping its type) or create";
      let notes = {
        'a policy whose grants are listed': await contextFor({
          card: POLICY,
          rules: [
            {
              targetType: { module: LIBRARY, name: 'Book' },
              grants: [{ operation: 'update' }],
            },
          ],
        }),
        'a policy that could not be read': await contextFor({ card: POLICY }),
        'a policy too large to list': await contextFor({
          card: POLICY,
          tooLarge: true,
        }),
      };
      for (let [policy, context] of Object.entries(notes)) {
        assert.true(context.includes(JUDGES), `the note for ${policy} says so`);
      }
      assert.false(
        (await contextFor()).includes(JUDGES),
        'a workspace whose realm names no policy refuses every write',
      );
    });

    test('refuses every edit when the realm names no policy', async () => {
      let context = await contextFor();

      assert.true(
        context.includes(
          'This workspace is read-only for the user: edits to its cards and files will be rejected.\n',
        ),
      );
    });

    test('refuses every edit for a user who cannot read it, where no policy is known', async () => {
      let context = await contextFor(undefined, { canRead: false });

      assert.true(
        context.includes(
          'This workspace is read-only for the user: edits to its cards and files will be rejected.\n',
        ),
        'a realm that may name no policy is not said to grant anything',
      );
      assert.false(
        context.includes('invoke-card-operation'),
        'and the assistant is not told to offer operations',
      );
    });
  });

  test('should generate a prompt from the user (viewing CardDef in code mode)', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/experiments',
              submode: 'code',
              codeMode: {
                currentFile: 'http://localhost:4201/experiments/author.gts',
                selectedCodeRef: {
                  module: rri('http://localhost:4201/experiments/author'),
                  name: 'Address',
                },
                inheritanceChain: [
                  {
                    codeRef: {
                      module: rri('http://localhost:4201/experiments/author'),
                      name: 'Address',
                    },
                    fields: ['street', 'city', 'state'],
                  },
                  {
                    codeRef: {
                      module: rri('@cardstack/base/card-api'),
                      name: 'CardDef',
                    },
                    fields: [],
                  },
                ],
                selectionRange: {
                  startLine: 10,
                  startColumn: 5,
                  endLine: 12,
                  endColumn: 20,
                },
                moduleInspectorPanel: 'preview',
                previewPanelSelection: {
                  cardId: rri('http://localhost:4201/experiments/Author/1'),
                  format: 'isolated',
                },
              },
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // Should have a system prompt and a user prompt
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'user');
    assert.equal(result[2].role, 'user');

    assert.equal(messageText(result[1]), 'Hey');
    assert.equal(
      result[2].content,
      `${TRAILING_CONTEXT_PREAMBLE}

The user is currently viewing the following user interface:
Room ID: room1
Submode: code
Workspace: http://localhost:4201/experiments
The user has no open cards.
File open in code editor: http://localhost:4201/experiments/author.gts
  Selected declaration: Address from http://localhost:4201/experiments/author
  Inheritance chain:
    1. Address from http://localhost:4201/experiments/author
       Fields: street, city, state
      2. CardDef from @cardstack/base/card-api
  Selected text: lines 10-12 (1-based), columns 5-20 (1-based)
  Note: Line numbers in selection refer to the original file. Attached file contents below show line numbers for reference.
Module inspector panel: preview
Viewing card instance: http://localhost:4201/experiments/Author/1
In format: isolated

Current date and time: 2025-06-11T11:43:00.533Z
`,
    );
  });

  test('should generate a prompt from the user (viewing workspace chooser)', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/experiments',
              submode: 'workspace-chooser',
              workspaces: [
                {
                  url: 'https://app.boxel.ai/workspace1',
                  name: 'Workspace 1',
                  type: 'user-workspace',
                },
                {
                  url: 'https://app.boxel.ai/workspace2',
                  name: 'Workspace 2',
                  type: 'user-workspace',
                },
                {
                  url: 'https://app.boxel.ai/catalog',
                  name: 'Boxel Catalog',
                  type: 'catalog-workspace',
                },
              ],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // Should have a system prompt and a user prompt
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'user');
    assert.equal(result[2].role, 'user');

    assert.equal(messageText(result[1]), 'Hey');
    assert.equal(
      result[2].content,
      `${TRAILING_CONTEXT_PREAMBLE}

The user is currently viewing the following user interface:
Room ID: room1
Submode: workspace-chooser
Workspace: http://localhost:4201/experiments
Available workspaces:
 - Workspace 1 (https://app.boxel.ai/workspace1)
 - Workspace 2 (https://app.boxel.ai/workspace2)
 - Boxel Catalog (https://app.boxel.ai/catalog) - Catalog

The user has no open cards.

Current date and time: 2025-06-11T11:43:00.533Z
`,
    );
  });

  test('should generate a prompt from the user when spec pane is active', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/experiments',
              submode: 'code',
              codeMode: {
                currentFile: 'http://localhost:4201/experiments/author.gts',
                moduleInspectorPanel: 'spec',
                activeSpecId:
                  'http://localhost:4201/experiments/Spec/author-spec-1',
                selectedCodeRef: {
                  module: rri('http://localhost:4201/experiments/author'),
                  name: 'Author',
                },
              },
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // Should have a system prompt and a user prompt
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'user');
    assert.equal(result[2].role, 'user');

    assert.equal(messageText(result[1]), 'Hey');
    assert.equal(
      result[2].content,
      `${TRAILING_CONTEXT_PREAMBLE}

The user is currently viewing the following user interface:
Room ID: room1
Submode: code
Workspace: http://localhost:4201/experiments
The user has no open cards.
File open in code editor: http://localhost:4201/experiments/author.gts
  Selected declaration: Author from http://localhost:4201/experiments/author
Module inspector panel: spec
Active spec card: http://localhost:4201/experiments/Spec/author-spec-1

Current date and time: 2025-06-11T11:43:00.533Z
`,
    );
  });

  test('should generate a more structured response if the user uploads a card', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/experiments/Author/1')],
              tools: [],
              submode: 'interact',
              realmUrl: 'http://localhost:4201/experiments',
              functions: [],
            },
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: 'http://localhost:4201/experiments/Author/1',
                name: 'Author',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/1',
                    attributes: {
                      firstName: 'Terry',
                      lastName: 'Pratchett',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // Should include the body as well as the card
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[1].role, 'user');
    assert.equal(result[2].role, 'user');
    assert.true(
      messageText(result[1]).includes('Hey'),
      'message body should be in the user prompt',
    );
    if (
      history[0].type === 'm.room.message' &&
      history[0].content.msgtype === APP_BOXEL_MESSAGE_MSGTYPE
    ) {
      assert.true(
        messageText(result[1]).includes(`"firstName": "Terry"`),
        'attached card should be in the message that it was sent with 1',
      );
      assert.true(
        messageText(result[1]).includes(`"lastName": "Pratchett"`),
        'attached card should be in the message that it was sent with 2',
      );
      assert.true(
        messageText(result[2]).includes('Room ID: room1'),
        'roomId should be in the trailing context message',
      );
      assert.true(
        messageText(result[2]).includes('Submode: interact'),
        'submode should be in the trailing context message',
      );
      assert.true(
        messageText(result[2]).includes(
          'Workspace: http://localhost:4201/experiments',
        ),
        'workspace should be in the trailing context message',
      );
      assert.true(
        messageText(result[2]).includes(
          'Open cards:\n - http://localhost:4201/experiments/Author/1\n',
        ),
        'open card ids should be in the trailing context message',
      );
    } else {
      assert.true(
        false,
        `expected "m.room.message" event with a "${APP_BOXEL_MESSAGE_MSGTYPE}" msgtype`,
      );
    }
  });

  test('should raise an error if we do not pass in a full id', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          body: 'Hey',
          isStreamingFinished: true,
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    try {
      await buildPromptForModel(
        history,
        '@aibot@localhost',
        undefined,
        [],
        fakeMatrixClient,
      );
      assert.notOk(true, 'should have raised an exception');
    } catch (e) {
      assert.equal(
        (e as Error).message,
        "Username must be a full id, e.g. '@aibot:localhost'",
      );
    }
  });

  test('an attached SVG is sent as its markup', async () => {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
    mockMedia('mxc://mock-server/logo-svg', { ok: true, text: svg });
    let files = await getAttachedFiles(
      fakeMatrixClient as any,
      {
        content: {
          data: {
            attachedFiles: [
              {
                url: 'mxc://mock-server/logo-svg',
                sourceUrl: 'http://localhost:4201/experiments/logo.svg',
                name: 'logo.svg',
                contentType: 'image/svg+xml',
                contentSize: svg.length,
              },
            ],
          },
        },
      } as any,
    );
    assert.strictEqual(files[0].content, svg);
    assert.true(
      attachedFilesToMessage(files).includes('<circle r="4"/>'),
      'the prompt holds the SVG markup',
    );
  });

  test('an attached SVG over the size limit is sent as metadata only', async () => {
    let files = await getAttachedFiles(
      fakeMatrixClient as any,
      {
        content: {
          data: {
            attachedFiles: [
              {
                url: 'mxc://mock-server/huge-svg',
                sourceUrl: 'http://localhost:4201/experiments/huge.svg',
                name: 'huge.svg',
                contentType: 'image/svg+xml',
                contentSize: 10 * 1024 * 1024,
              },
            ],
          },
        },
      } as any,
    );
    assert.strictEqual(files[0].content, undefined);
    assert.true(
      attachedFilesToMessage(files).includes('SVG markup not sent'),
      'the prompt says why the markup is missing',
    );
    assert.strictEqual(
      files[0].error,
      'SVG markup not sent: the file is 10240 KB, over the 256 KB limit',
    );
  });

  // one SVG attached to a message, as the bot reads it
  function attachSvg(url: string, name: string, contentSize?: number) {
    return getAttachedFiles(
      fakeMatrixClient as any,
      {
        content: {
          data: {
            attachedFiles: [
              {
                url,
                sourceUrl: `http://localhost:4201/experiments/${name}`,
                name,
                contentType: 'image/svg+xml',
                ...(contentSize === undefined ? {} : { contentSize }),
              },
            ],
          },
        },
      } as any,
    );
  }

  // an SVG of exactly `bytes` bytes of ASCII markup
  function svgOfSize(bytes: number) {
    let open = '<svg xmlns="http://www.w3.org/2000/svg"><!--';
    let close = '--></svg>';
    return open + 'x'.repeat(bytes - open.length - close.length) + close;
  }

  test('an attached SVG that declares no size is sent as its markup when the download is under the limit', async () => {
    let svg = svgOfSize(1024);
    mockMedia('mxc://mock-server/unsized-svg', { ok: true, text: svg });
    let files = await attachSvg('mxc://mock-server/unsized-svg', 'unsized.svg');
    assert.strictEqual(files[0].content, svg);
  });

  test('an attached SVG that declares no size is sent as metadata when the download is over the limit', async () => {
    mockMedia('mxc://mock-server/unsized-huge-svg', {
      ok: true,
      text: svgOfSize(MAX_SVG_TEXT_BYTES + 1),
    });
    let files = await attachSvg(
      'mxc://mock-server/unsized-huge-svg',
      'unsized-huge.svg',
    );
    assert.strictEqual(files[0].content, undefined);
    assert.strictEqual(
      files[0].error,
      'SVG markup not sent: the file is 257 KB, over the 256 KB limit',
    );
  });

  test('an attached SVG that declares a small size but downloads over the limit is sent as metadata', async () => {
    mockMedia('mxc://mock-server/understated-svg', {
      ok: true,
      text: svgOfSize(MAX_SVG_TEXT_BYTES + 1),
    });
    let files = await attachSvg(
      'mxc://mock-server/understated-svg',
      'understated.svg',
      100,
    );
    assert.strictEqual(files[0].content, undefined);
    assert.true(files[0].error?.startsWith('SVG markup not sent'));
  });

  test('an attached SVG exactly at the limit is sent as its markup', async () => {
    let svg = svgOfSize(MAX_SVG_TEXT_BYTES);
    mockMedia('mxc://mock-server/limit-svg', { ok: true, text: svg });
    let files = await attachSvg(
      'mxc://mock-server/limit-svg',
      'limit.svg',
      MAX_SVG_TEXT_BYTES,
    );
    assert.strictEqual(files[0].content, svg);
  });

  test('Gets only the latest version of cards uploaded', () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Friend/1',
                url: 'http://localhost:4201/experiments/Friend/1',
                name: 'Friend',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Friend/1',
                    attributes: {
                      firstName: 'Original Name',
                      thumbnailURL: null,
                    },
                    relationships: {
                      friend: {
                        links: {
                          self: './2',
                        },
                        data: {
                          type: 'card',
                          id: 'http://localhost:4201/experiments/Friend/2',
                        },
                      },
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../friend',
                        name: 'Friend',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the location to home',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Friend/1',
                url: 'http://localhost:4201/experiments/Friend/1',
                name: 'Friend',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Friend/1',
                    attributes: {
                      firstName: 'Changed Name',
                      thumbnailURL: null,
                    },
                    relationships: {
                      friend: {
                        links: {
                          self: './2',
                        },
                        data: {
                          type: 'card',
                          id: 'http://localhost:4201/experiments/Friend/2',
                        },
                      },
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../friend',
                        name: 'Friend',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813167,
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        event_id: '2',
        status: EventStatus.SENT,
      },
    ];

    const { attachedCards, mostRecentlyAttachedCard } = getRelevantCards(
      history,
      '@aibot:localhost',
    );
    assert.equal(attachedCards.length, 1);
    if (
      history[1].type === 'm.room.message' &&
      history[1].content.msgtype === APP_BOXEL_MESSAGE_MSGTYPE
    ) {
      assert.deepEqual(
        attachedCards[0],
        JSON.parse(history[1].content.data.attachedCards![0].content!)
          .data as LooseCardResource,
      );
      assert.deepEqual(
        mostRecentlyAttachedCard,
        JSON.parse(history[1].content.data.attachedCards![0].content!)
          .data as LooseCardResource,
      );
    } else {
      assert.true(
        false,
        `expected "m.room.message" event with a "${APP_BOXEL_MESSAGE_MSGTYPE}" msgtype`,
      );
    }
  });

  test('Safely manages cases with no cards', () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the location to home',
          data: {
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813167,
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        event_id: '2',
        status: EventStatus.SENT,
      },
    ];

    const { attachedCards } = getRelevantCards(history, '@aibot:localhost');
    assert.equal(attachedCards.length, 0);
  });

  test('each message keeps its own attached-file snapshot content', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey I am attaching a couple of files',
          data: {
            context: {
              tools: [],
              submode: 'code',
              codeMode: {
                currentFile:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
              },
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
                url: matrixMediaUrl('mxc://mock-server/spaghetti-recipe-a-gts'),
                name: 'spaghetti-recipe.gts',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://test-realm-server/my-realm/best-friends.txt',
                url: matrixMediaUrl('mxc://mock-server/best-friends-a-txt'),
                name: 'best-friends.txt',
                contentType: 'text/plain',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@aibot:localhost',
        content: {
          body: 'Ok. What do you want me to do with these files?',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        },
        origin_server_ts: 2,
        unsigned: {
          age: 17305,
          transaction_id: 'm1722242836705.8',
        },
        event_id: '2',
        room_id: 'room1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Nevermind, those files are now outdated, I am attaching new ones',
          data: {
            context: {
              tools: [],
              submode: 'code',
              codeMode: {
                currentFile:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
              },
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
                url: matrixMediaUrl('mxc://mock-server/spaghetti-recipe-b-gts'),
                name: 'spaghetti-recipe.gts',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://test-realm-server/my-realm/best-friends.txt',
                url: matrixMediaUrl('mxc://mock-server/best-friends-b-txt'),
                name: 'best-friends.txt',
                contentType: 'text/plain',
              },
              {
                sourceUrl:
                  'http://test.com/my-realm/file-that-does-not-exist.txt',
                url: matrixMediaUrl(
                  'mxc://mock-server/file-that-does-not-exist-txt',
                ),
                name: 'file-that-does-not-exist.txt',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://test.com/my-realm/example.pdf',
                url: matrixMediaUrl('mxc://mock-server/example-pdf'),
                name: 'example.pdf',
                contentType: 'application/pdf',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@aibot:localhost',
        content: {
          body: 'Ok. I see them. What do you want to know?',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        },
        origin_server_ts: 3,
        unsigned: {
          age: 17305,
          transaction_id: 'm1722242836704.8',
        },
        event_id: '3',
        room_id: 'room1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '4',
        origin_server_ts: 4,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Sending you new files...',
          data: {
            context: {
              tools: [],
              submode: 'code',
              codeMode: {
                currentFile:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
              },
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl:
                  'http://test-realm-server/my-realm/spaghetti-recipe.gts',
                url: matrixMediaUrl('mxc://mock-server/spaghetti-recipe-c-gts'),
                name: 'spaghetti-recipe.gts',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://test-realm-server/my-realm/best-friends.txt',
                url: matrixMediaUrl('mxc://mock-server/best-friends-c-txt'),
                name: 'best-friends.txt',
                contentType: 'text/plain',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '4',
        },
        status: EventStatus.SENT,
      },
    ];

    // Set up mock responses for file downloads — every message's snapshot
    // is downloaded now, so each version needs a response.
    mockMedia('mxc://mock-server/spaghetti-recipe-a-gts', {
      ok: true,
      text: 'spaghetti content version a',
    });
    mockMedia('mxc://mock-server/best-friends-a-txt', {
      ok: true,
      text: 'best friends version a',
    });
    mockMedia('mxc://mock-server/spaghetti-recipe-b-gts', {
      ok: true,
      text: 'spaghetti content version b',
    });
    mockMedia('mxc://mock-server/best-friends-b-txt', {
      ok: true,
      text: 'best friends version b',
    });
    mockMedia('mxc://mock-server/spaghetti-recipe-c-gts', {
      ok: true,
      text: 'this is the content of the spaghetti-recipe.gts file',
    });

    mockMedia('mxc://mock-server/best-friends-c-txt', {
      ok: true,
      text: 'this is the content of the best-friends.txt file',
    });

    mockMedia('mxc://mock-server/file-that-does-not-exist-txt', {
      ok: false,
      text: 'Not found',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let userMessages = prompt.filter((message) => message.role === 'user');
    assert.ok(
      messageText(userMessages[0]).includes(
        `
[spaghetti-recipe.gts](http://test-realm-server/my-realm/spaghetti-recipe.gts):
  1: spaghetti content version a
[best-friends.txt](http://test-realm-server/my-realm/best-friends.txt):
  1: best friends version a
      `.trim(),
      ),
      'first message keeps its own snapshot content',
    );
    assert.ok(
      messageText(userMessages[1]).includes(
        `
[spaghetti-recipe.gts](http://test-realm-server/my-realm/spaghetti-recipe.gts):
  1: spaghetti content version b
[best-friends.txt](http://test-realm-server/my-realm/best-friends.txt):
  1: best friends version b
      `.trim(),
      ),
      'second message keeps its own snapshot content',
    );
    assert.ok(
      messageText(userMessages[2]).includes(
        `
[spaghetti-recipe.gts](http://test-realm-server/my-realm/spaghetti-recipe.gts):
  1: this is the content of the spaghetti-recipe.gts file
[best-friends.txt](http://test-realm-server/my-realm/best-friends.txt):
  1: this is the content of the best-friends.txt file
      `.trim(),
      ),
      'latest message includes its content with line numbers',
    );

    assert.ok(
      messageText(prompt[prompt.length - 1]).includes(
        'File open in code editor: http://test-realm-server/my-realm/spaghetti-recipe.gts',
      ),
      'Context should include the URL of the file open in the code editor',
    );
  });

  test('Gets uploaded cards if no shared context', () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: 'http://localhost:4201/experiments/Author/1',
                name: 'Author',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/1',
                    attributes: {
                      firstName: 'Terry',
                      lastName: 'Pratchett',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];
    const { attachedCards } = getRelevantCards(history, '@aibot:localhost');
    assert.equal(attachedCards.length, 1);
  });

  test('Gets multiple uploaded cards', () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: 'http://localhost:4201/experiments/Author/1',
                name: 'Author',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/1',
                    attributes: {
                      firstName: 'Terry',
                      lastName: 'Pratchett',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/2',
                url: 'http://localhost:4201/experiments/Author/2',
                name: 'Author',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/2',
                    attributes: {
                      firstName: 'Mr',
                      lastName: 'T',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        status: EventStatus.SENT,
      },
    ];
    const { attachedCards } = getRelevantCards(history, '@aibot:localhost');
    assert.equal(attachedCards.length, 2);
  });

  test('Handles multiple uploaded cards across user messages', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey 1',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: 'http://localhost:4201/experiments/Author/1',
                name: 'Author',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/1',
                    attributes: {
                      firstName: 'Terry',
                      lastName: 'Pratchett',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hey again with a newer version of the card plus a second card',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: 'http://localhost:4201/experiments/Author/1',
                name: 'Author',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/1',
                    attributes: {
                      firstName: 'Newer Terry',
                      lastName: 'Pratchett',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/2',
                url: 'http://localhost:4201/experiments/Author/2',
                name: 'Author',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Author/2',
                    attributes: {
                      firstName: 'Mr',
                      lastName: 'T',
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        status: EventStatus.SENT,
      },
    ];
    const fullPrompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );
    const userMessages = fullPrompt.filter(
      (message) => message.role === 'user',
    );
    assert.true(
      messageText(userMessages[0]).includes(
        'http://localhost:4201/experiments/Author/1',
      ),
    );
    assert.true(
      messageText(userMessages[0]).includes('"firstName": "Terry"'),
      'each message keeps its own snapshot of the card content',
    );
    assert.true(
      messageText(userMessages[1]).includes(
        'http://localhost:4201/experiments/Author/1',
      ),
    );
    assert.true(
      messageText(userMessages[1]).includes('"firstName": "Newer Terry"'),
    );
    assert.true(
      messageText(userMessages[1]).includes(
        'http://localhost:4201/experiments/Author/2',
      ),
    );
  });

  test('If a user stops sharing their context keep it in the system prompt', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Friend/1',
                url: 'http://localhost:4201/experiments/Friend/1',
                name: 'Friend',
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Friend/1',
                    attributes: {
                      firstName: 'Hassan',
                      thumbnailURL: null,
                    },
                    relationships: {
                      friend: {
                        links: {
                          self: './2',
                        },
                        data: {
                          type: 'card',
                          id: 'http://localhost:4201/experiments/Friend/2',
                        },
                      },
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../friend',
                        name: 'Friend',
                      },
                    },
                  },
                }),
              },
            ],
            context: {
              openCardIds: [rri('http://localhost:4201/experiments/Friend/1')],
              submode: 'interact',
              tools: [],
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          body: 'Just a regular message',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        },
        room_id: 'room1',
        origin_server_ts: 1696813813167,
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        event_id: '2',
        status: EventStatus.SENT,
      },
    ];
    const { mostRecentlyAttachedCard, attachedCards } = getRelevantCards(
      history,
      '@aibot:localhost',
    );
    assert.equal(attachedCards.length, 1);
    assert.deepEqual(
      attachedCards[0],
      JSON.parse(
        (history[0].content as CardMessageContent).data.attachedCards![0]
          .content!,
      )['data'],
    );
    assert.deepEqual(
      mostRecentlyAttachedCard,
      JSON.parse(
        (history[0].content as CardMessageContent).data.attachedCards![0]
          .content!,
      )['data'],
    );
  });

  test("Don't break when there is an older format type with open cards", async () => {
    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            context: {
              openCards: [
                {
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/experiments/Friend/1',
                    attributes: {
                      firstName: 'Hassan',
                      thumbnailURL: null,
                    },
                    relationships: {
                      friend: {
                        links: {
                          self: './2',
                        },
                        data: {
                          type: 'card',
                          id: 'http://localhost:4201/experiments/Friend/2',
                        },
                      },
                    },
                    meta: {
                      adoptsFrom: {
                        module: '../friend',
                        name: 'Friend',
                      },
                    },
                  },
                },
              ],
              tools: [
                oldPatchTool(
                  { id: 'http://localhost:4201/experiments/Friend/1' } as any,
                  {
                    firstName: { type: 'string' },
                  },
                ),
              ],
              submode: 'interact',
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '$AZ65GbUls1UdpiOPD_AfSVu8RyiFYN1vltmUKmUnV4c',
        status: EventStatus.SENT,
      },
    ] as unknown as DiscreteMatrixEvent[];

    const functions = await getTools(
      eventList,
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(functions.length, 1);
    assert.deepEqual(functions[0], {
      type: 'function',
      function: {
        name: 'patchCardInstance',
        description: 'description',
        parameters: {
          type: 'object',
          properties: {
            card_id: {
              type: 'string',
              const: 'http://localhost:4201/experiments/Friend/1',
            },
            description: {
              type: 'string',
            },
            attributes: {
              type: 'object',
              properties: {
                firstName: {
                  type: 'string',
                },
              },
            },
          },
          required: ['card_id', 'attributes', 'description'],
        },
      },
    });
  });

  test('Create patch function calls when there is a cardSpec', async () => {
    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/experiments/Friend/1')],
              tools: [
                getPatchTool(
                  rri('http://localhost:4201/experiments/Friend/1'),
                  {
                    attributes: {
                      type: 'object',
                      properties: {
                        firstName: { type: 'string' },
                      },
                    },
                  },
                ),
              ],
              submode: 'interact',
              functions: [],
            },
          },
        },
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        room_id: 'room1',
        event_id: '$AZ65GbUls1UdpiOPD_AfSVu8RyiFYN1vltmUKmUnV4c',
        status: EventStatus.SENT,
      },
    ];

    const functions = await getTools(
      eventList,
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(functions.length, 1);
    assert.deepEqual(functions[0], {
      type: 'function',
      function: {
        name: 'patchCardInstance',
        description:
          'Propose a patch to an existing card instance to change its contents. Any attributes specified will be fully replaced, return the minimum required to make the change. If a relationship field value is removed, set the self property of the specific item to null. When editing a relationship array, display the full array in the patch code. Ensure the description explains what change you are making.',
        parameters: {
          type: 'object',
          properties: {
            description: TOOL_CALL_DESCRIPTION_SCHEMA,
            attributes: {
              type: 'object',
              properties: {
                cardId: {
                  type: 'string',
                  const: 'http://localhost:4201/experiments/Friend/1',
                },
                patch: {
                  type: 'object',
                  properties: {
                    attributes: {
                      type: 'object',
                      properties: {
                        firstName: {
                          type: 'string',
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          required: ['attributes', 'description'],
        },
      },
    });
  });

  test('Never tells the model it cannot edit cards', async () => {
    // Fixture: a card attached to the message, no patch tool in the request,
    // no room-skills state (so no skills index in the prompt either).
    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            context: {
              openCardIds: [],
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/drafts/Author/1',
                url: 'http://localhost:4201/drafts/Author/1',
                name: 'Author',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/drafts/Author/1',
                    attributes: {
                      firstName: 'Alice',
                      lastName: 'Enwunder',
                      photo: null,
                      body: 'Alice is a software engineer at Google.',
                      description: null,
                      thumbnailURL: null,
                    },
                    meta: {
                      adoptsFrom: {
                        module: 'http://localhost:4201/drafts/author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '1',
        status: EventStatus.SENT,
      },
    ];

    let historyWithStringifiedData = (history: DiscreteMatrixEvent[]) => {
      return history.map((event) => ({
        ...event,
        content: {
          ...event.content,
          data: JSON.stringify((event.content as { data: any }).data),
        },
      })) as DiscreteMatrixEvent[];
    };

    const { messages } = await getPromptParts(
      historyWithStringifiedData(eventList),
      '@aibot:localhost',
      fakeMatrixClient,
    );

    // SYSTEM_MESSAGE, present in every prompt, says all code and data
    // changes are applied immediately. A sentence telling the model it
    // cannot edit would contradict it, so nothing in the request (attached
    // cards, open cards, absent patch tools) may produce one.
    let contextMessage = messageText(messages?.[messages.length - 1]);
    assert.notOk(
      contextMessage.includes('unable to edit'),
      'no card-editing prohibition when a card is attached and no patch tool is in the request',
    );

    let cardMessageContent = eventList[0].content as CardMessageContent;
    cardMessageContent.data.context ||= {};
    cardMessageContent.data.context.openCardIds = [
      rri('http://localhost:4201/drafts/Author/1'),
    ];
    const { messages: messages2 } = await getPromptParts(
      historyWithStringifiedData(eventList),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.notOk(
      messageText(messages2?.[messages2.length - 1]).includes('unable to edit'),
      'no card-editing prohibition when a card is open either',
    );
  });

  test('the first-seen definition of a tool wins for the life of the room', async () => {
    // The tools array renders ahead of message history, so a definition that
    // mutated mid-session would re-bill the whole conversation. The union is
    // first-wins: the earlier patch tool keeps its schema even though a later
    // message carries a same-named tool generated from a different card.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the name to dave',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/experiments/Friend/1')],
              tools: [
                getPatchTool(
                  rri('http://localhost:4201/experiments/Friend/1'),
                  {
                    attributes: {
                      firstName: { type: 'string' },
                    },
                  },
                ),
              ],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813166,
        unsigned: {
          age: 115498,
          transaction_id: '1',
        },
        event_id: '1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@ian:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'set the location to home',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/experiments/Meeting/2')],
              tools: [
                getPatchTool(
                  rri('http://localhost:4201/experiments/Meeting/2'),
                  {
                    attributes: {
                      type: 'object',
                      properties: {
                        location: { type: 'string' },
                      },
                    },
                  },
                ),
              ],
              submode: 'interact',
              functions: [],
            },
          },
        },
        room_id: 'room1',
        origin_server_ts: 1696813813167,
        unsigned: {
          age: 115498,
          transaction_id: '2',
        },
        event_id: '2',
        status: EventStatus.SENT,
      },
    ];

    const functions = await getTools(
      history,
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(functions.length, 1);
    // Byte-for-byte the tool the FIRST message carried — regenerated with
    // the same inputs, so the assertion stays type-safe.
    assert.deepEqual(
      functions[0],
      getPatchTool(rri('http://localhost:4201/experiments/Friend/1'), {
        attributes: {
          firstName: { type: 'string' },
        },
      }),
    );
  });

  test('should include instructions in system prompt for skill cards', async () => {
    const rawEvents = readFileSync(
      path.join(import.meta.dirname, 'resources/chats/added-skill.json'),
      'utf-8',
    );
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      replaceCatalogRealmURL(rawEvents),
    );

    // Set up mock responses for the skill card downloads
    mockMedia('mxc://mock-server/abc123', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/card-editing',
          attributes: {
            instructions:
              '- If the user wants the data they see edited, AND the patchCardInstance function is available, you MUST use the "patchCardInstance" function to make the change.\n- If the user wants the data they see edited, AND the patchCardInstance function is NOT available, you MUST ask the user to open the card and share it with you.\n- If you do not call patchCardInstance, the user will not see the change.\n- You can ONLY modify cards shared with you. If there is no patchCardInstance function or tool, then the user hasn\'t given you access.\n- NEVER tell the user to use patchCardInstance; you should always do it for them.\n- If the user wants to search for a card instance, AND the "searchCard" function is available, you MUST use the "searchCard" function to find the card instance.\nOnly recommend one searchCard function at a time.\nIf the user wants to edit a field of a card, you can optionally use "searchCard" to help find a card instance that is compatible with the field being edited before using "patchCardInstance" to make the change of the field.\n You MUST confirm with the user the correct choice of card instance that he intends to use based upon the results of the search.',
            title: 'Card Editing',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/def456', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: `${catalogRealmURL}Skill/generate-product-requirements`,
          attributes: {
            instructions:
              'Given a prompt, fill in the product requirements document. Update the appTitle. Update the prompt to be grammatically accurate. Description should be 1 or 2 short sentences. In overview, provide 1 or 2 paragraph summary. In schema, make a list of the schema for the app. In Layout & Navigation, provide brief information for the layout and navigation of the app. Offer to update the attached card with this info.',
            title: 'Generate Product Requirements',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    const result = (
      await getPromptParts(eventList, '@aibot:localhost', fakeMatrixClient)
    ).messages!;
    assert.equal(result.length, 3);
    assert.equal(result[0].role, 'system');
    assert.equal(result[2].role, 'user');
    const systemPromptText = (result[0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.true(systemPromptText.includes(SKILL_INSTRUCTIONS_MESSAGE));
    assert.true(
      systemPromptText.includes(
        'Skill (id: @cardstack/base/Skill/card-editing, title: Card Editing):',
      ),
      'includes skill title metadata when present',
    );
    assert.true(
      systemPromptText.includes(
        'If the user wants the data they see edited, AND the patchCardInstance function is available',
      ),
    );
    assert.true(
      systemPromptText.includes(
        'Given a prompt, fill in the product requirements document.',
      ),
    );
  });

  test('can include both skill cards and attached cards', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/added-skill-and-attached-card.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill card downloads
    mockMedia('mxc://mock-server/skill_card_editing', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/card-editing',
          attributes: {
            instructions:
              '- If the user wants the data they see edited, AND the patchCardInstance function is available, you MUST use the "patchCardInstance" function to make the change.\n- If the user wants the data they see edited, AND the patchCardInstance function is NOT available, you MUST ask the user to open the card and share it with you.\n- If you do not call patchCardInstance, the user will not see the change.\n- You can ONLY modify cards shared with you. If there is no patchCardInstance function or tool, then the user hasn\'t given you access.\n- NEVER tell the user to use patchCardInstance; you should always do it for them.\n- If the user wants to search for a card instance, AND the "searchCard" function is available, you MUST use the "searchCard" function to find the card instance.\nOnly recommend one searchCard function at a time.\nIf the user wants to edit a field of a card, you can optionally use "searchCard" to help find a card instance that is compatible with the field being edited before using "patchCardInstance" to make the change of the field.\n You MUST confirm with the user the correct choice of card instance that he intends to use based upon the results of the search.',
            title: 'Card Editing',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill_card_pirate', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/experiments/Skill/637843ff-dfd4-4cfc-9ee9-1234824f4775',
          attributes: {
            instructions:
              "Use pirate colloquialism when responding. Make abundant use of pirate jargon, terms, and phrases. End every sentence with 'Arrrr!'",
            title: 'Talk Like a Pirate',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/product_requirement_document', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/user/lukes-workspace/ProductRequirementDocument/9f816882-17e0-473f-81f2-a37381874322',
          attributes: {
            appTitle: 'Radio Episode Tracker for Nerds',
            shortDescription:
              'An app to track and manage listened and unlistened radio episodes.',
            prompt:
              'Focus on the following features: whether you have heard an episode or not.',
            overview:
              "The Radio Episode Tracker for Nerds is a specialized application designed to cater to radio enthusiasts who wish to meticulously manage their listening experience. This app enables users to keep track of radio episodes they have listened to and identify those they haven't. It also offers features that allow users to organize episodes based on various criteria like genre, podcast series, and personal ratings, ensuring a streamlined and personalized listening journey.",
            schema:
              "1. User Profile: Stores user information, preferences, and listening history.\n2. Episode Database: Maintains records of all available radio episodes.\n3. Listening Status Tracker: Keeps track of episodes as 'heard' or 'unheard'.\n4. Episode Organizer: Allows categorization and prioritization of episodes based on user-defined criteria.",
            layoutAndNavigation:
              'The app features a user-friendly dashboard that displays all the episodes categorized by their status (heard/unheard). Navigation is intuitive with tabs for different functionalities such as search, organize, and history. The layout is clean, with easy access to controls for marking episodes and adjusting preferences. ',
            moduleURL: null,
            thumbnailURL: null,
          },
          relationships: {
            appInstances: {
              links: {
                self: null,
              },
            },
          },
          meta: {
            adoptsFrom: {
              module: `${catalogRealmURL}product-requirement-document`,
              name: 'ProductRequirementDocument',
            },
          },
        },
      }),
    });

    const result = (
      await getPromptParts(eventList, '@aibot:localhost', fakeMatrixClient)
    ).messages!;

    assert.equal(result[0].role, 'system');
    const systemPromptText = (result[0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.true(systemPromptText.includes(SKILL_INSTRUCTIONS_MESSAGE));
    assert.true(
      systemPromptText.includes(
        'If the user wants the data they see edited, AND the patchCardInstance function is available',
      ),
      'skill card instructions included in the system message',
    );
    assert.true(
      systemPromptText.includes('Use pirate colloquialism when responding.'),
      'skill card instructions included in the system message',
    );
    assert.equal(result[1].role, 'user');
    assert.true(
      messageText(result[1]).includes(
        '"appTitle": "Radio Episode Tracker for Nerds"',
      ),
      'attached card details included in the user message',
    );
  });

  test('should update system prompt with only active skills', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/added-two-skills-removed-one-skill.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill card downloads
    mockMedia('mxc://mock-server/skill1', {
      ok: true,
      text: JSON.stringify({
        type: 'SkillCard',
        data: {
          attributes: {
            instructions: 'This is skill 1',
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill2', {
      ok: true,
      text: JSON.stringify({
        type: 'SkillCard',
        data: {
          attributes: {
            instructions: 'This is skill 2',
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(messages!.length > 0);
    assert.true(messages![0].role === 'system');
    let systemPromptText = (messages![0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.true(systemPromptText.includes(SKILL_INSTRUCTIONS_MESSAGE));
    assert.false(systemPromptText.includes('This is skill 1'));
    assert.true(systemPromptText.includes('This is skill 2'));
  });

  test('If there are no skill cards active in the latest matrix room state, remove from system prompt', async () => {
    // Set up mock responses for the skill card downloads
    mockMedia('mxc://mock-server/skill1', {
      ok: true,
      text: JSON.stringify({
        type: 'SkillCard',
        data: {
          attributes: {
            instructions: 'This is skill 1',
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill2', {
      ok: true,
      text: JSON.stringify({
        type: 'SkillCard',
        data: {
          attributes: {
            instructions: 'This is skill 2',
          },
        },
      }),
    });

    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/added-two-skills-removed-two-skills.json',
        ),
        'utf-8',
      ),
    );
    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(messages!.length > 0);
    assert.true(messages![0].role === 'system');
    let systemPrompt = (messages![0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.false(systemPrompt?.includes(SKILL_INSTRUCTIONS_MESSAGE));
    assert.false(systemPrompt?.includes('This is skill 1'));
    assert.false(systemPrompt?.includes('This is skill 2'));
  });

  test('the system prompt keeps credentials out of the chat and sends a missing key to the secure window', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/added-two-skills-removed-two-skills.json',
        ),
        'utf-8',
      ),
    );
    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(messages![0].role, 'system');
    let systemPrompt = (messages![0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.true(
      systemPrompt.includes('**Never ask for a credential in the chat.**'),
      'the prompt forbids asking for a credential in the chat',
    );
    assert.true(
      systemPrompt.includes('call the `open-secure-window` tool'),
      'the prompt sends a missing key to the secure window',
    );
    assert.true(
      systemPrompt.includes('mode `replace-key` with the card and operation'),
      'the prompt sends a rejected key to the secure window to be replaced',
    );
    assert.true(
      systemPrompt.includes('click "Open the popup"'),
      'the prompt points a blocked popup at the dialog\'s "Open the popup" button',
    );
    // "secure window" is an internal name: the prompt mentions the name only
    // inside the instruction that forbids saying the name to the user.
    assert.strictEqual(
      systemPrompt.match(/secure window/gi)?.length,
      1,
      'the prompt never calls the key popup "the secure window"',
    );
    assert.true(
      systemPrompt.includes('never "the secure window"'),
      'the one mention of "secure window" forbids the name',
    );
  });

  test('should support skill cards without ids', async () => {
    // The responsibility of handling deduplication/etc of skill cards
    // lies with the host application, the AI bot should not need to
    // handle that.
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, 'resources/chats/skill-card-no-id.json'),
        'utf-8',
      ),
    );

    // Set up mock responses for skill cards
    mockMedia('mxc://mock-server/skill_card_editing', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/card-editing',
          attributes: {
            instructions:
              '- If the user wants the data they see edited, AND the patchCardInstance function is available, you MUST use the "patchCardInstance" function to make the change.\n- If the user wants the data they see edited, AND the patchCardInstance function is NOT available, you MUST ask the user to open the card and share it with you.\n- If you do not call patchCardInstance, the user will not see the change.\n- You can ONLY modify cards shared with you. If there is no patchCardInstance function or tool, then the user hasn\'t given you access.\n- NEVER tell the user to use patchCardInstance; you should always do it for them.\n- If the user wants to search for a card instance, AND the "searchCard" function is available, you MUST use the "searchCard" function to find the card instance.\nOnly recommend one searchCard function at a time.\nIf the user wants to edit a field of a card, you can optionally use "searchCard" to help find a card instance that is compatible with the field being edited before using "patchCardInstance" to make the change of the field.\n You MUST confirm with the user the correct choice of card instance that he intends to use based upon the results of the search.',
            title: 'Card Editing',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill_card_no_id', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            instructions: 'Skill Instructions',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(
      (messages![0]!.content as TextContent[])
        .map((c) => c.text)
        .join('\n')
        .includes('Skill Instructions'),
    );
  });

  test('Has the skill card specified by the last state update, even if there are other skill cards with the same id', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/two-messages-with-same-skill-card.json',
        ),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/skill-card-1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'skill-card-1',
          attributes: {
            instructions: 'SKILL_INSTRUCTIONS_V2',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(messages!.length > 0);
    assert.equal(messages![0].role, 'system');
    const systemPromptText = (messages![0].content as TextContent[])
      .map((c) => c.text)
      .join('\n');
    assert.true(systemPromptText.includes(SKILL_INSTRUCTIONS_MESSAGE));
    assert.false(systemPromptText.includes('SKILL_INSTRUCTIONS_V1'));
    assert.true(
      systemPromptText.includes(
        'Skill (id: skill-card-1):\nSKILL_INSTRUCTIONS_V2',
      ),
    );
  });

  test('if tool calls are required, ensure they are set', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/forced-function-call.json',
        ),
        'utf-8',
      ),
    );

    const { messages, tools, toolChoice } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages!.length, 3);
    assert.equal(messages![1].role, 'user');
    assert.equal(messages![2].role, 'user');
    assert.true(tools!.length === 1);
    assert.deepEqual(toolChoice, {
      type: 'function',
      function: {
        name: 'NeverCallThisPlease_hEhhctZntkzJkySR5Uvsq6',
      },
    });
  });

  test('Return host result of tool call back to open ai', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@tintinthong:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'search for the following card instances',
          format: 'org.matrix.custom.html',
          clientGeneratedId: '5bb0493e-64a3-4d8b-a99a-722daf084bee',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/drafts/Author/1')],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'patchCardInstance',
                    description:
                      'Propose a patch to an existing card to change its contents. Any attributes specified will be fully replaced, return the minimum required to make the change. If a relationship field value is removed, set the self property of the specific item to null. When editing a relationship array, display the full array in the patch code. Ensure the description explains what change you are making.',
                    parameters: {
                      type: 'object',
                      properties: {
                        card_id: {
                          type: 'string',
                          const: 'http://localhost:4201/drafts/Author/1',
                        },
                        description: {
                          type: 'string',
                        },
                        attributes: {
                          type: 'object',
                          properties: {
                            firstName: {
                              type: 'string',
                            },
                            lastName: {
                              type: 'string',
                            },
                            photo: {
                              type: 'string',
                            },
                            body: {
                              type: 'string',
                            },
                            description: {
                              type: 'string',
                            },
                            thumbnailURL: {
                              type: 'string',
                            },
                          },
                        },
                      },
                      required: ['card_id', 'attributes', 'description'],
                    },
                  },
                },
              ],
              submode: 'interact',
              functions: [],
            },
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/drafts/Author/1',
                url: 'http://localhost:4201/drafts/Author/1',
                name: 'Author',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/drafts/Author/1',
                    attributes: {
                      firstName: 'Alice',
                      lastName: 'Enwunder',
                      photo: null,
                      body: 'Alice is a software engineer at Google.',
                      description: null,
                      thumbnailURL: null,
                    },
                    meta: {
                      adoptsFrom: {
                        module: 'http://localhost:4201/drafts/author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
          },
        },
        origin_server_ts: 1722242833562,
        unsigned: {
          age: 20470,
          transaction_id: 'm1722242836705.1',
        },
        event_id: '$p_NQ4tvokzQrIkT24Wj08mdAxBBvmdLOz6ph7UQfMDw',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          body: 'It looks like you want to search for card instances based on the "Author" card you provided. Just for clarity, would you like to search for more cards based on the "Author" module type or something else specific?\n\nFor example, do you want to find all card instances of type "Author" or a different type of card/module?',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          'm.relates_to': {
            rel_type: 'm.replace',
            event_id: 'message-event-id-1',
          },
        },
        origin_server_ts: 1722242836727,
        unsigned: {
          age: 17305,
          transaction_id: 'm1722242836705.2',
        },
        event_id: 'message-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@tintinthong:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'yes module type',
          format: 'org.matrix.custom.html',
          clientGeneratedId: 'd93c899f-9123-4b31-918c-a525afb40a7e',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/drafts/Author/1')],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'patchCardInstance',
                    description:
                      'Propose a patch to an existing card to change its contents. Any attributes specified will be fully replaced, return the minimum required to make the change. If a relationship field value is removed, set the self property of the specific item to null. When editing a relationship array, display the full array in the patch code. Ensure the description explains what change you are making.',
                    parameters: {
                      type: 'object',
                      properties: {
                        card_id: {
                          type: 'string',
                          const: 'http://localhost:4201/drafts/Author/1',
                        },
                        description: {
                          type: 'string',
                        },
                        attributes: {
                          type: 'object',
                          properties: {
                            firstName: {
                              type: 'string',
                            },
                            lastName: {
                              type: 'string',
                            },
                            photo: {
                              type: 'string',
                            },
                            body: {
                              type: 'string',
                            },
                            description: {
                              type: 'string',
                            },
                            thumbnailURL: {
                              type: 'string',
                            },
                          },
                        },
                      },
                      required: ['card_id', 'attributes', 'description'],
                    },
                  },
                },
              ],
              submode: 'interact',
              functions: [],
            },
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/drafts/Author/1',
                url: 'http://localhost:4201/drafts/Author/1',
                name: 'Author',
                contentType: 'text/plain',
                content: JSON.stringify({
                  data: {
                    type: 'card',
                    id: 'http://localhost:4201/drafts/Author/1',
                    attributes: {
                      firstName: 'Alice',
                      lastName: 'Enwunder',
                      photo: null,
                      body: 'Alice is a software engineer at Google.',
                      description: null,
                      thumbnailURL: null,
                    },
                    meta: {
                      adoptsFrom: {
                        module: 'http://localhost:4201/drafts/author',
                        name: 'Author',
                      },
                    },
                  },
                }),
              },
            ],
          },
        },
        origin_server_ts: 1722242847418,
        unsigned: {
          age: 6614,
          transaction_id: 'm1722242836705.3',
        },
        event_id: '$FO2XfB0xFiTpm5FmOUiWQqFh_DPQSr4zix41Vj3eqNc',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          body: "Search for card instances of type 'Author'",
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          data: {
            context: {
              openCardIds: [rri('http://localhost:4201/drafts/Author/1')],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'tool-call-id-1',
              name: 'searchCardsByTypeAndTitle',
              arguments: JSON.stringify({
                attributes: {
                  description: "Search for card instances of type 'Author'",
                  type: {
                    module: 'http://localhost:4201/drafts/author',
                    name: 'Author',
                  },
                },
              }),
            },
          ],
        },
        origin_server_ts: 1722242849094,
        unsigned: {
          age: 4938,
          transaction_id: 'm1722242849075.10',
        },
        event_id: 'command-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@tintinthong:localhost',
        content: {
          'm.relates_to': {
            event_id: 'command-event-id-1',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: 'tool-call-id-1',
          data: {
            card: {
              sourceUrl: 'http://localhost:4201/drafts/Author/1',
              url: 'http://localhost:4201/drafts/Author/1',
              contentType: 'text/plain',
              name: 'Author',
              content: JSON.stringify({
                data: {
                  type: 'card',
                  attributes: {
                    title: 'Search Results',
                    description: 'Here are the search results',
                    results: [
                      {
                        data: {
                          type: 'card',
                          id: 'http://localhost:4201/drafts/Author/1',
                          attributes: {
                            firstName: 'Alice',
                            lastName: 'Enwunder',
                            photo: null,
                            body: 'Alice is a software engineer at Google.',
                            description: null,
                            thumbnailURL: null,
                          },
                          meta: {
                            adoptsFrom: { module: '../author', name: 'Author' },
                          },
                        },
                      },
                    ],
                  },
                  meta: {
                    adoptsFrom: {
                      module: '@cardstack/base/search-results',
                      name: 'SearchResults',
                    },
                  },
                },
              }),
            },
            context: {
              openCardIds: [rri('http://localhost:4201/drafts/Author/1')],
              tools: [],
              submode: 'interact',
              functions: [],
            },
          },
        },
        origin_server_ts: 1722242853988,
        unsigned: {
          age: 44,
          transaction_id: 'm1722242836705.4',
        },
        event_id: 'command-result-id-1',
        status: EventStatus.SENT,
      },
    ];
    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );
    assert.equal(result[5].role, 'tool');
    assert.equal(result[5].tool_call_id, 'tool-call-id-1');
    const expected = `Tool call executed, with result card: {"data":{"type":"card","attributes":{"title":"Search Results","description":"Here are the search results","results":[{"data":{"type":"card","id":"http://localhost:4201/drafts/Author/1","attributes":{"firstName":"Alice","lastName":"Enwunder","photo":null,"body":"Alice is a software engineer at Google.","description":null,"thumbnailURL":null},"meta":{"adoptsFrom":{"module":"../author","name":"Author"}}}}]},"meta":{"adoptsFrom":{"module":"@cardstack/base/search-results","name":"SearchResults"}}}}.`;

    assert.equal(messageText(result[5]).trim(), expected.trim());
  });

  test('a later applied result supersedes an earlier failed result for the same request', async () => {
    // A tool can fail and then succeed on a user Retry; both result events
    // stay in the room forever. The prompt must reflect the latest one, or
    // the model is permanently told the call failed and may re-issue it.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          body: 'set the title',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          data: { context: { tools: [], functions: [] } },
        },
        origin_server_ts: 1722242847000,
        unsigned: { age: 1000, transaction_id: 't0' },
        event_id: 'user-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          body: 'Setting the title',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          data: { context: { functions: [] } },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'retried-tool-call-id-1',
              name: 'patchCardInstance',
              arguments: JSON.stringify({
                attributes: { description: 'Set the title' },
              }),
            },
          ],
        },
        origin_server_ts: 1722242849000,
        unsigned: { age: 900, transaction_id: 't1' },
        event_id: 'retried-command-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          'm.relates_to': {
            event_id: 'retried-command-event-id-1',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'failed',
          },
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'retried-tool-call-id-1',
          failureReason: 'store exploded',
          data: { context: { tools: [], functions: [] } },
        },
        origin_server_ts: 1722242853000,
        unsigned: { age: 800, transaction_id: 't2' },
        event_id: 'failed-result-id-1',
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          'm.relates_to': {
            event_id: 'retried-command-event-id-1',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'retried-tool-call-id-1',
          data: { context: { tools: [], functions: [] } },
        },
        origin_server_ts: 1722242857000,
        unsigned: { age: 700, transaction_id: 't3' },
        event_id: 'applied-result-id-1',
        status: EventStatus.SENT,
      },
    ];
    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );
    let toolMessages = result.filter((m) => m.role === 'tool');
    assert.equal(toolMessages.length, 1, 'one tool message per request');
    assert.equal(
      (toolMessages[0] as { tool_call_id?: string }).tool_call_id,
      'retried-tool-call-id-1',
    );
    let content = messageText(toolMessages[0]);
    assert.true(
      content.includes('executed'),
      `the retried call reads as executed, got: ${content}`,
    );
    assert.false(
      content.includes('failed'),
      `no stale failure text survives the retry, got: ${content}`,
    );
  });

  test('pairs a pre-rename request/result (legacy wire keys) with the same tool_call_id', async () => {
    // A room whose history predates the command → tool rename replays events
    // with the legacy spellings forever; prompt assembly must pair them
    // exactly as it pairs new-keyed events.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          body: 'set the title',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          data: { context: { tools: [], functions: [] } },
        },
        origin_server_ts: 1722242847000,
        unsigned: { age: 1000, transaction_id: 't0' },
        event_id: 'user-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          body: 'Setting the title',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          data: { context: { functions: [] } },
          [LEGACY_APP_BOXEL_COMMAND_REQUESTS_KEY]: [
            {
              id: 'legacy-tool-call-id-1',
              name: 'patchCardInstance',
              arguments: JSON.stringify({
                attributes: { description: 'Set the title' },
              }),
            },
          ],
        },
        origin_server_ts: 1722242849000,
        unsigned: { age: 900, transaction_id: 't1' },
        event_id: 'legacy-command-event-id-1',
        status: EventStatus.SENT,
      },
      {
        type: LEGACY_APP_BOXEL_COMMAND_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          'm.relates_to': {
            event_id: 'legacy-command-event-id-1',
            rel_type: LEGACY_APP_BOXEL_COMMAND_RESULT_REL_TYPE,
            key: 'applied',
          },
          msgtype: LEGACY_APP_BOXEL_COMMAND_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'legacy-tool-call-id-1',
          data: { context: { tools: [], functions: [] } },
        },
        origin_server_ts: 1722242853000,
        unsigned: { age: 800, transaction_id: 't2' },
        event_id: 'legacy-command-result-id-1',
        status: EventStatus.SENT,
      },
    ];
    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );
    let assistantMessage = result.find((m) => m.role === 'assistant');
    assert.ok(
      assistantMessage?.tool_calls?.some(
        (tc) => tc.id === 'legacy-tool-call-id-1',
      ),
      'the legacy-keyed request surfaces as a tool call',
    );
    let toolMessage = result.find((m) => m.role === 'tool');
    assert.equal(
      (toolMessage as { tool_call_id?: string })?.tool_call_id,
      'legacy-tool-call-id-1',
      'the legacy-typed result pairs with the same tool_call_id',
    );
  });

  test('Tools remain available in prompt parts even when not in last message', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/required-tools-multiple-messages.json',
        ),
        'utf-8',
      ),
    );

    const { messages, tools } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(tools!.length > 0, 'Should have tools available');
    assert.true(messages!.length > 0, 'Should have messages');

    // Verify that the tools array contains the expected functions
    const alertTool = tools!.find(
      (tool) => tool.function?.name === 'AlertTheUser_pcDFLKJ9auSJQfSovb3LT2',
    );
    assert.ok(alertTool, 'Should have AlertTheUser function available');
  });

  test('Tools are not required unless they are in the last message', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/required-tools-multiple-messages.json',
        ),
        'utf-8',
      ),
    );

    const { toolChoice } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(toolChoice, 'auto');
  });

  test('Tools can be required to be called if done so in the last message', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/required-tool-call-in-last-message.json',
        ),
        'utf-8',
      ),
    );

    const { toolChoice } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.deepEqual(toolChoice, {
      type: 'function',
      function: {
        name: 'AlertTheUser_pcDFLKJ9auSJQfSovb3LT2',
      },
    });
  });

  test('Tools calls are connected to their results', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/connect-tool-calls-to-results.json',
        ),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/weather-report-1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            temperature: '22°C',
            conditions: 'Cloudy',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: {
              module: 'http://localhost:4201/admin/onnx/commandexample',
              name: 'WeatherReport',
            },
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    // find the message with the tool call and its id
    // it should have the result deserialised
    const toolCallMessage = messages!.find(
      (message) => message.role === 'tool',
    );
    assert.ok(toolCallMessage, 'Should have a tool call message');
    assert.ok(
      messageText(toolCallMessage!).includes('Cloudy'),
      'Tool call result should include "Cloudy"',
    );
  });

  test('Responds to completion of lone tool call even when there is no result card', async function () {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/invoke-submode-swith-command.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill card downloads
    mockMedia('mxc://mock-server/skill_card_v1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/skill_card_v1',
          attributes: {
            instructions: 'Test skill instructions',
            title: 'Test Skill',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill_card_v2', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/skill_card_v2',
          attributes: {
            instructions: 'Test skill instructions with updated commands',
            commands: [
              {
                codeRef: {
                  name: 'default',
                  module: '@cardstack/boxel-host/commands/switch-submode',
                },
                requiresApproval: false,
                functionName: 'switch-submode_dd88',
              },
            ],
            title: 'Test Skill',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/command_def_v2', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          name: 'default',
          module: '@cardstack/boxel-host/commands/switch-submode',
        },
        tool: {
          type: 'function',
          function: {
            name: 'switch-submode_dd88',
            description: 'COMMAND_DESCRIPTION_V2',
            parameters: {
              type: 'object',
              properties: {
                description: {
                  type: 'string',
                },
                attributes: {
                  type: 'object',
                  properties: {
                    submode: {
                      type: 'string',
                    },
                    codePath: {
                      type: 'string',
                    },
                    option: {
                      type: 'string',
                      description: 'Additional option',
                    },
                  },
                },
                relationships: {
                  type: 'object',
                  properties: {},
                },
              },
              required: ['attributes', 'description'],
            },
          },
        },
      }),
    });
    const { shouldRespond, messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(shouldRespond, true, 'AiBot should solicit a response');
    // tool call results should be deserialised
    const toolCallMessages = messages!.filter(
      (message) => message.role === 'tool',
    );
    assert.strictEqual(
      toolCallMessages.length,
      1,
      'Should have one tool call message',
    );
    assert.ok(
      messageText(toolCallMessages[0]).includes('Tool call executed'),
      'Tool call result should include "Tool call executed"',
    );
  });

  test('Does not respond to first tool call result when two tool calls were made', async function () {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/two-tool-calls-one-result.json',
        ),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/weather-report-1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            temperature: '22°C',
            conditions: 'Cloudy',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: {
              module: 'http://localhost:4201/admin/onnx/commandexample',
              name: 'WeatherReport',
            },
          },
        },
      }),
    });

    const { shouldRespond } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      shouldRespond,
      false,
      'AiBot does not solicit a response before all tool calls are made',
    );
  });

  test('Responds to second tool call result when two tool calls were made', async function () {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/two-tool-calls-two-results.json',
        ),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/weather-report-1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            temperature: '22°C',
            conditions: 'Cloudy',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: {
              module: 'http://localhost:4201/admin/onnx/commandexample',
              name: 'WeatherReport',
            },
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/weather-report-2', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            temperature: '26°C',
            conditions: 'Sunny',
            title: null,
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: {
              module: 'http://localhost:4201/admin/onnx/commandexample',
              name: 'WeatherReport',
            },
          },
        },
      }),
    });

    const { shouldRespond, messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(shouldRespond, true, 'AiBot should solicit a response');
    // tool call results should be deserialised
    const toolCallMessages = messages!.filter(
      (message) => message.role === 'tool',
    );
    assert.strictEqual(
      toolCallMessages.length,
      2,
      'Should have two tool call messages',
    );
    assert.ok(
      messageText(toolCallMessages[0]).includes('Cloudy'),
      'Tool call result should include "Cloudy"',
    );
    assert.ok(
      messageText(toolCallMessages[1]).includes('Sunny'),
      'Tool call result should include "Sunny"',
    );
  });

  test('Tools on enabled skills are available in prompt', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/enabled-skill-with-commands.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill cards
    mockMedia('mxc://mock-server/skill_card_editing', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/card-editing',
          attributes: {
            instructions:
              '- If the user wants the data they see edited, AND the patchCardInstance function is available, you MUST use the "patchCardInstance" function to make the change.\n- If the user wants the data they see edited, AND the patchCardInstance function is NOT available, you MUST ask the user to open the card and share it with you.\n- If you do not call patchCardInstance, the user will not see the change.\n- You can ONLY modify cards shared with you. If there is no patchCardInstance function or tool, then the user hasn\'t given you access.\n- NEVER tell the user to use patchCardInstance; you should always do it for them.\n- If the user wants to search for a card instance, AND the "searchCard" function is available, you MUST use the "searchCard" function to find the card instance.\nOnly recommend one searchCard function at a time.\nIf the user wants to edit a field of a card, you can optionally use "searchCard" to help find a card instance that is compatible with the field being edited before using "patchCardInstance" to make the change of the field.\n You MUST confirm with the user the correct choice of card instance that he intends to use based upon the results of the search.',
            commands: [],
            title: 'Card Editing',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill_card_switcher', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/admin/custom-embedded/Skill/72d005b5-1a6b-4c6d-995f-2411c5948e74',
          attributes: {
            instructions:
              'Use the tool SwitchSubmodeTool with "code" to go to codemode and "interact" to go to interact mode.',
            commands: [
              {
                codeRef: {
                  name: 'default',
                  module: '@cardstack/boxel-host/commands/switch-submode',
                },
                requiresApproval: false,
                functionName: 'switch-submode_dd88',
              },
            ],
            title: 'Switcher',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    // Set up mock responses for command definitions
    mockMedia('mxc://mock-server/command_def_editing', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          name: 'default',
          module: '@cardstack/boxel-host/commands/patch-card-instance',
        },
        tool: {
          type: 'function',
          function: {
            name: 'patchCardInstance',
            description:
              'Propose a patch to an existing card to change its contents.',
            parameters: {
              type: 'object',
              properties: {
                description: { type: 'string' },
                attributes: {
                  type: 'object',
                  properties: {
                    firstName: { type: 'string' },
                    lastName: { type: 'string' },
                  },
                },
              },
              required: ['attributes', 'description'],
            },
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/command_def_switcher', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          name: 'default',
          module: '@cardstack/boxel-host/commands/switch-submode',
        },
        tool: {
          type: 'function',
          function: {
            name: 'switch-submode_dd88',
            description:
              'Navigate the UI to another submode. Possible values for submode are "interact" and "code".',
            parameters: {
              type: 'object',
              properties: {
                description: { type: 'string' },
                attributes: {
                  type: 'object',
                  properties: {
                    submode: { type: 'string' },
                  },
                },
              },
              required: ['attributes', 'description'],
            },
          },
        },
      }),
    });

    const { tools } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(tools!.length > 0, 'Should have tools available');

    // Verify that the tools array contains the command from the skill
    const switchSubmodeTool = tools!.find(
      (tool) => tool.function?.name === 'switch-submode_dd88',
    );
    assert.ok(
      switchSubmodeTool,
      'Should have SwitchSubmodeTool function available',
    );
  });

  test('No tools are available if skill is not enabled', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/disabled-skill-with-commands.json',
        ),
        'utf-8',
      ),
    );

    // Disabled skills' contents are now downloaded to learn which tool
    // names they declare — the only names removable from the tools union.
    // The fixture's mxc URL is remapped to a fresh one: downloadFile caches
    // by URL across tests, and an earlier test cached different content
    // under the original.
    for (let event of eventList) {
      let disabled = (event as any).content?.disabledSkillCards;
      if (disabled?.length) {
        for (let card of disabled) {
          card.url = 'mxc://mock-server/skill_card_editing_disabled';
        }
      }
    }
    mockMedia('mxc://mock-server/skill_card_editing_disabled', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/card-editing',
          attributes: {
            instructions: 'Card editing skill',
            commands: [
              {
                codeRef: {
                  name: 'default',
                  module: '@cardstack/boxel-host/commands/patch-card-instance',
                },
                requiresApproval: false,
                functionName: 'patchCardInstance',
              },
              {
                codeRef: {
                  name: 'default',
                  module: '@cardstack/boxel-host/commands/switch-submode',
                },
                requiresApproval: false,
                functionName: 'switch-submode_dd88',
              },
            ],
            title: 'Card Editing',
          },
          meta: { adoptsFrom: skillCardRef },
        },
      }),
    });

    const { messages, tools } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    // we should not have any tools available
    assert.true(tools!.length == 0, 'Should not have tools available');

    assert.equal(messageText(messages![1]), 'Command Definitions');
    assert.equal(
      messages![2].content,
      `${TRAILING_CONTEXT_PREAMBLE}

The user is currently viewing the following user interface:
Room ID: !XuZQzeYAGZzFQFYUzQ:localhost
Submode: interact
The user has no open cards.
Disabled skills: http://boxel.ai/skills/skill_card_editing

Current date and time: 2025-06-11T11:43:00.533Z
`,
    );
  });

  test('Uses updated command definitions when skill card is updated', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/updated-skill-command-definitions.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill card downloads
    mockMedia('mxc://mock-server/skill_card_v1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/skill_card_v1',
          attributes: {
            instructions: 'Test skill instructions',
            title: 'Test Skill',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/skill_card_v2', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/skill_card_v2',
          attributes: {
            instructions: 'Test skill instructions with updated commands',
            commands: [
              {
                codeRef: {
                  name: 'default',
                  module: '@cardstack/boxel-host/commands/switch-submode',
                },
                requiresApproval: false,
                functionName: 'switch-submode_dd88',
              },
            ],
            title: 'Test Skill',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    mockMedia('mxc://mock-server/command_def_v2', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          name: 'default',
          module: '@cardstack/boxel-host/commands/switch-submode',
        },
        tool: {
          type: 'function',
          function: {
            name: 'switch-submode_dd88',
            description: 'COMMAND_DESCRIPTION_V2',
            parameters: {
              type: 'object',
              properties: {
                description: {
                  type: 'string',
                },
                attributes: {
                  type: 'object',
                  properties: {
                    submode: {
                      type: 'string',
                    },
                    codePath: {
                      type: 'string',
                    },
                    option: {
                      type: 'string',
                      description: 'Additional option',
                    },
                  },
                },
                relationships: {
                  type: 'object',
                  properties: {},
                },
              },
              required: ['attributes', 'description'],
            },
          },
        },
      }),
    });

    const { tools } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(tools!.length > 0, 'Should have tools available');

    // Verify that the tools array contains the updated command definition
    const updatedCommandTool = tools!.find(
      (tool) => tool.function?.name === 'switch-submode_dd88',
    );
    assert.ok(
      updatedCommandTool,
      'Should have updated command definition available',
    );

    // Verify updated properties are present (description indicates V2)
    assert.true(
      updatedCommandTool!.function?.description.includes(
        'COMMAND_DESCRIPTION_V2',
      ),
      'Should use updated command description',
    );
    assert.false(
      updatedCommandTool!.function?.description.includes(
        'COMMAND_DESCRIPTION_V1',
      ),
      'Should not include old command description',
    );
  });

  test('Keeps past code blocks verbatim in the prompt', async () => {
    // Rewriting or eliding an already-sent assistant message breaks the
    // prompt-cache prefix, and models imitate an elision placeholder in place
    // of real code. Past code blocks stay verbatim.
    const longCode = Array.from(
      { length: 200 },
      (_, i) => `  let value${i} = ${i};`,
    ).join('\n');
    const botBody = `Here is the component:\n\n\`\`\`gts\n${longCode}\n\`\`\`\n`;
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1000,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Write me a component',
          isStreamingFinished: true,
          data: {},
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 2000,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: botBody,
          isStreamingFinished: true,
          data: {},
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '2' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '3',
        origin_server_ts: 3000,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Thanks',
          isStreamingFinished: true,
          data: {},
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '3' },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let assistantMessage = result.find((m) => m.role === 'assistant');
    assert.ok(assistantMessage, 'the past bot message is in the prompt');
    assert.equal(messageText(assistantMessage!), botBody);
    assert.false(
      messageText(assistantMessage!).includes('[Omitting'),
      'no elision placeholder appears in the prompt',
    );
  });

  test('Correctly handles server-side aggregations', async () => {
    // This test uses the /messages api with a filter removing
    // m.replace messages, relying on server side aggregation
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/server-side-aggregations.json',
        ),
        'utf-8',
      ),
    );

    // Set up mock responses for skill card downloads
    mockMedia('mxc://mock-server/skill_card_v1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: '@cardstack/base/Skill/skill_card_v1',
          attributes: {
            instructions: 'Test skill instructions',
            title: 'Test Skill',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    // Set up mock responses for card downloads
    mockMedia('mxc://mock-server/card_v1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/admin/personal/BusinessCard/business_card',
          attributes: {
            title: 'Business Card V1',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    // Set up mock responses for card downloads
    mockMedia('mxc://mock-server/card_v2', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          id: 'http://localhost:4201/admin/personal/BusinessCard/business_card',
          attributes: {
            title: 'Business Card V2',
            description: null,
            thumbnailURL: null,
          },
          meta: {
            adoptsFrom: skillCardRef,
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages!.length, 10);
    assert.equal(messages![0].role, 'system');
    assert.false(
      (messages![0].content as TextContent[])
        .map((c) => c.text)
        .join('')
        .includes('Business Card V1'),
    );
    assert.equal(messages![2].role, 'assistant');
    assert.equal(
      messageText(messages![2]),
      'I see a card with the ID "http://localhost:4201/admin/personal/BusinessCard/business_card". It appears to be a business card for Jane Smith, a Senior Software Architect at Innovative Solutions Inc.',
    );
    assert.equal(messages![3].role, 'user');
    assert.true(
      messageText(messages![3]).startsWith('change the name to stephanie'),
    );
    assert.equal(messages![4].role, 'assistant');
    assert.equal(
      messages![4].tool_calls!.length,
      1,
      'Should have one tool call',
    );
    assert.equal(
      (messages![4].tool_calls![0] as ChatCompletionMessageFunctionToolCall)
        .function.name,
      'patchCardInstance',
      'Should have patchCardInstance tool call',
    );
    assert.true(messageText(messages![6]).includes('Business Card V2'));
  });

  test('context trails as its own user message when there is just one user message', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/user-message-last-single.json',
        ),
        'utf-8',
      ),
    );

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages![0].role, 'system');
    assert.equal(messages![1].role, 'user');
    assert.equal(messages![2].role, 'user');
    assert.ok(
      messageText(messages![2]).startsWith(TRAILING_CONTEXT_PREAMBLE),
      'the context trails the conversation as its own message',
    );
    assert.notOk(
      messageText(messages![1]).includes('The user is currently viewing'),
      'the user turn stays byte-stable across requests: no context is folded into it',
    );
  });

  test('context trails as its own user message when there are multiple user messages', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/user-message-last-multiple.json',
        ),
        'utf-8',
      ),
    );

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages![0].role, 'system');
    assert.equal(messages![1].role, 'user');
    assert.equal(messages![2].role, 'assistant');
    assert.equal(messages![3].role, 'user');
    assert.equal(messages![4].role, 'user');
    assert.ok(
      messageText(messages![4]).startsWith(TRAILING_CONTEXT_PREAMBLE),
      'the context trails the conversation as its own message',
    );
    assert.notOk(
      messageText(messages![3]).includes('The user is currently viewing'),
      'the last user turn stays byte-stable across requests: no context is folded into it',
    );
  });

  test('context message is placed after the last tool call if the last message is a tool call', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, 'resources/chats/tool-call-last.json'),
        'utf-8',
      ),
    );

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages![0].role, 'system');
    assert.equal(messages![1].role, 'user');
    assert.equal(messages![2].role, 'assistant');
    assert.equal(messages![3].role, 'user');
    assert.equal(messages![4].role, 'assistant');
    assert.equal(messages![5].role, 'user');
    assert.equal(messages![6].role, 'assistant');
    assert.equal(messages![7].role, 'tool');
    assert.equal(messages![8].role, 'user');
  });

  test('context trails as its own user message when the last message is an assistant message', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/assistant-message-last.json',
        ),
        'utf-8',
      ),
    );

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages![0].role, 'system');
    assert.equal(messages![1].role, 'user');
    assert.equal(messages![2].role, 'assistant');
    assert.equal(messages![3].role, 'user');
    assert.ok(
      messageText(messages![3]).startsWith(TRAILING_CONTEXT_PREAMBLE),
      'the context trails the conversation as its own message',
    );
  });

  test('the leading system prompt is the only system message', async () => {
    // For models without a native mid-conversation system role, OpenRouter
    // hoists every non-leading `system` message into the top-level system
    // parameter. Volatile content hoisted that way lands in front of the
    // whole conversation and defeats the prompt cache — so nothing after
    // messages[0] may carry the system role.
    for (let fixture of [
      'user-message-last-single.json',
      'user-message-last-multiple.json',
      'assistant-message-last.json',
      'tool-call-last.json',
      'code-blocks.json',
      'connect-tool-calls-to-results.json',
    ]) {
      const eventList: DiscreteMatrixEvent[] = JSON.parse(
        readFileSync(
          path.join(import.meta.dirname, 'resources/chats', fixture),
          'utf-8',
        ),
      );
      const { messages } = await getPromptParts(
        eventList,
        '@aibot:localhost',
        fakeMatrixClient,
      );
      if (!messages) {
        // A history the bot would not answer builds no message array.
        continue;
      }
      assert.equal(messages![0].role, 'system', `${fixture}: leading system`);
      assert.false(
        messages!.slice(1).some((message) => message.role === 'system'),
        `${fixture}: no system message after the leading one`,
      );
    }
  });

  test('context message contains the current date and time', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/user-message-last-multiple.json',
        ),
        'utf-8',
      ),
    );

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.equal(messages![4].role, 'user');
    assert.true(
      !!messageText(messages![4]).match(
        /Current date and time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
      ),
      'Context message should contain the current date and time but was ' +
        messages![4].content,
    );
  });

  test('tool call messages include attached files when command result does', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, 'resources/chats/read-gts-file.json'),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/postcard', {
      ok: true,
      text: `export default Postcard extends CardDef {}
      `,
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    const toolCallMessage = messages!.findLast(
      (message) => message.role === 'tool',
    );
    assert.ok(toolCallMessage, 'Should have a tool call message');
    assert.true(
      messageText(toolCallMessage!).includes('executed'),
      'Tool call result should reflect that the tool was executed',
    );
    assert.true(
      messageText(toolCallMessage!).includes(
        `
Attached Files (each shows its content as of this message; a later attachment of the same file supersedes it):
[postcard.gts](http://test-realm-server/user/test-realm/postcard.gts):
  1: export default Postcard extends CardDef {}
      `.trim(),
      ),
      'Tool call result should include attached files',
    );
  });

  test('tool call messages include attached cards when command result does', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, 'resources/chats/read-card.json'),
        'utf-8',
      ),
    );

    mockMedia('mxc://mock-server/nashville', {
      ok: true,
      text: `{"data":{"type":"card","attributes":{"recipientName":"Jennifer Martinez","recipientAddress":{"streetAddress":"789 Pine Ridge Drive","city":"Austin","state":"TX","postalCode":"78701","country":"USA"},"postageAmount":0.68,"message":"# Howdy from the Music Capital!\n\nSpent the day on South by Southwest - so many amazing bands and food trucks! Had the best BBQ brisket of my life and caught three live shows. The energy here is infectious.\n\n**Keep it weird!**  \n*Jake*","title":"Nashville","description":null,"thumbnailURL":null},"meta":{"adoptsFrom":{"module":"../postcard","name":"Postcard"}}}}`,
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    const toolCallMessage = messages!.findLast(
      (message) => message.role === 'tool',
    );
    assert.ok(toolCallMessage, 'Should have a tool call message');
    assert.true(
      messageText(toolCallMessage!).includes('executed'),
      'Tool call result should reflect that the tool was executed',
    );
    assert.true(
      messageText(toolCallMessage!).includes(
        `
Attached Cards (each shows its content as of this message; a later attachment of the same card supersedes it):
[
  {
    "url": "mxc://mock-server/nashville",
    "sourceUrl": "http://test-realm-server/user/test-realm/Postcard/46268158-2eb9-4025-804d-45c299017e8f",
    "name": "Nashville",
    "contentType": "application/vnd.card+json",
    "content": "{\\"data\\":{\\"type\\":\\"card\\",\\"attributes\\":{\\"recipientName\\":\\"Jennifer Martinez\\",\\"recipientAddress\\":{\\"streetAddress\\":\\"789 Pine Ridge Drive\\",\\"city\\":\\"Austin\\",\\"state\\":\\"TX\\",\\"postalCode\\":\\"78701\\",\\"country\\":\\"USA\\"},\\"postageAmount\\":0.68,\\"message\\":\\"# Howdy from the Music Capital!\\n\\nSpent the day on South by Southwest - so many amazing bands and food trucks! Had the best BBQ brisket of my life and caught three live shows. The energy here is infectious.\\n\\n**Keep it weird!**  \\n*Jake*\\",\\"title\\":\\"Nashville\\",\\"description\\":null,\\"thumbnailURL\\":null},\\"meta\\":{\\"adoptsFrom\\":{\\"module\\":\\"../postcard\\",\\"name\\":\\"Postcard\\"}}}}"
  }
]
      `.trim(),
      ),
      'Tool call result should include attached cards',
    );
  });

  test('getPromptParts surfaces a pending correctness check after source and card edits', async function () {
    const roomId = 'room-checks';
    const aiMessageId = 'ai-message';
    const cardId = 'http://localhost/cards/Profile/1';
    const patchedFileSource =
      'http://localhost/files/src/components/button.gts';

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        origin_server_ts: 1,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please update the profile card and button styles.',
          format: 'org.matrix.custom.html',
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        origin_server_ts: 2,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Updating the file...
${patchedFileSource}
`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'edit-file',
              name: 'run-realm-code_6b92',
              arguments: JSON.stringify({
                description: 'Update the file',
                attributes: { code: 'await realm.fs.replace(...)' },
              }),
            },
            {
              id: 'patch-card',
              name: 'patchCardInstance',
              arguments: JSON.stringify({
                description: 'Update the profile card',
                attributes: {
                  cardId,
                  patch: { attributes: { name: 'Updated Name' } },
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'edit-file-result',
        origin_server_ts: 3,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'edit-file',
          data: {
            context: {
              tools: [],
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: patchedFileSource,
                url: patchedFileSource,
                name: 'button.gts',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://localhost:4201/test/images/logo.png',
                url: 'mxc://mock-server/logo',
                name: 'logo.png',
                contentType: 'image/png',
              },
            ],
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'edit-file-result',
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'command-result',
        origin_server_ts: 4,
        room_id: roomId,
        sender: '@admin:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'patch-card',
          data: {
            card: {
              url: 'mxc://mock-server/profile-card',
              sourceUrl: 'http://mock/card',
              name: 'ProfileCard',
              contentType: 'application/vnd.card+json',
              content: JSON.stringify({ data: { id: cardId } }),
            },
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'command-result',
        },
        status: EventStatus.SENT,
      },
    ];

    const { pendingCodePatchCorrectnessChecks } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.ok(
      pendingCodePatchCorrectnessChecks,
      'Should collect a pending correctness check',
    );
    assert.strictEqual(
      pendingCodePatchCorrectnessChecks?.targetEventId,
      aiMessageId,
      'Summary should target the AI message with patches',
    );
    assert.strictEqual(
      pendingCodePatchCorrectnessChecks?.roomId,
      roomId,
      'Summary should include the room id',
    );
    assert.deepEqual(
      pendingCodePatchCorrectnessChecks?.files,
      [
        {
          sourceUrl: patchedFileSource,
          displayName: 'files/src/components/button.gts',
        },
      ],
      'Patched source files are surfaced, and a saved image is not',
    );
    assert.deepEqual(
      pendingCodePatchCorrectnessChecks?.cards,
      [{ cardId }],
      'Patched cards should be surfaced',
    );
  });

  test('getPromptParts does not check the captures a run-realm-code result attaches', async function () {
    const roomId = 'room-checks-captures';
    const aiMessageId = 'ai-message';
    const savedFile = 'http://localhost:4201/test/reading-list/dune.json';

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        origin_server_ts: 1,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Saving the book and looking at it.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'save-and-capture',
              name: 'run-realm-code_6b92',
              arguments: JSON.stringify({
                description: 'Save the book and capture it',
                attributes: {
                  code: "await realm.fs.write(...); await realm.capture('reading-list/dune')",
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'save-and-capture-result',
        origin_server_ts: 2,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'save-and-capture',
          data: {
            context: {
              tools: [],
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: savedFile,
                url: 'mxc://mock-server/dune-json',
                name: 'dune.json',
                contentType: 'application/vnd.card+json',
              },
              {
                sourceUrl: `${CAPTURE_SOURCE_URL_PREFIX}3f9a1c/dune%20(isolated).png`,
                url: 'mxc://mock-server/dune-isolated',
                name: 'dune (isolated).png',
                contentType: 'image/png',
              },
              // The host always uploads a capture as an image, so it never
              // sends one without a content type. This entry checks that the
              // source URL alone keeps a capture out, which the content-type
              // filter would not.
              {
                sourceUrl: `${CAPTURE_SOURCE_URL_PREFIX}b27e44/dune%20(embedded).png`,
                url: 'mxc://mock-server/dune-embedded',
                name: 'dune (embedded).png',
                contentType: '',
              },
            ],
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'save-and-capture-result',
        },
        status: EventStatus.SENT,
      },
    ];

    const { pendingCodePatchCorrectnessChecks } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.deepEqual(
      pendingCodePatchCorrectnessChecks?.files.map((file) => file.sourceUrl),
      [savedFile],
      'Only the saved file is checked, whether or not a capture names its content type',
    );
  });

  test('getPromptParts ignores cancelled patch commands when collecting pending correctness checks', async function () {
    const roomId = 'room-checks-cancelled';
    const aiMessageId = 'ai-message';
    const cancelledAiMessageId = 'cancelled-ai-message';
    const cardId = 'http://localhost/cards/Profile/1';
    const patchedFileSource = 'http://localhost/realm/button.gts';

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: cancelledAiMessageId,
        origin_server_ts: 0,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: '',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          isCanceled: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'cancelled-patch',
              name: 'patchFields',
              arguments: JSON.stringify({
                description: 'Cancelled patch request',
                attributes: {
                  cardId,
                  patch: { attributes: { name: 'Cancelled' } },
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: cancelledAiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: 'user-message',
        origin_server_ts: 1,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please update the profile card and button styles.',
          format: 'org.matrix.custom.html',
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        origin_server_ts: 2,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Updating the file...
${patchedFileSource}
`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'edit-file',
              name: 'run-realm-code_6b92',
              arguments: JSON.stringify({
                description: 'Update the file',
                attributes: { code: 'await realm.fs.replace(...)' },
              }),
            },
            {
              id: 'patch-card',
              name: 'patchCardInstance',
              arguments: JSON.stringify({
                description: 'Update the profile card',
                attributes: {
                  cardId,
                  patch: { attributes: { name: 'Updated Name' } },
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'edit-file-result',
        origin_server_ts: 3,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'edit-file',
          data: {
            context: {
              tools: [],
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: patchedFileSource,
                url: patchedFileSource,
                name: 'button.gts',
                contentType: 'text/plain',
              },
            ],
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'edit-file-result',
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'command-result',
        origin_server_ts: 4,
        room_id: roomId,
        sender: '@admin:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'patch-card',
          data: {
            card: {
              url: 'mxc://mock-server/profile-card',
              sourceUrl: 'http://mock/card',
              name: 'ProfileCard',
              contentType: 'application/vnd.card+json',
              content: JSON.stringify({ data: { id: cardId } }),
            },
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'command-result',
        },
        status: EventStatus.SENT,
      },
    ];

    const { pendingCodePatchCorrectnessChecks } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.ok(
      pendingCodePatchCorrectnessChecks,
      'Should collect a pending correctness check even after a cancelled command',
    );
    assert.strictEqual(
      pendingCodePatchCorrectnessChecks?.targetEventId,
      aiMessageId,
      'Summary should target the AI message with patches',
    );
  });

  test('getPromptParts ignores older unresolved commands when a newer source edit is applied', async function () {
    const roomId = 'room-checks-older-unresolved';
    const aiMessageId = 'ai-message';
    const olderAiMessageId = 'older-ai-message';
    const patchedFileSource = 'http://localhost/realm/button.gts';

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        origin_server_ts: 1,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please update the profile card.',
          format: 'org.matrix.custom.html',
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: olderAiMessageId,
        origin_server_ts: 2,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Earlier command that never finished.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'stale-command',
              name: 'patchFields',
              arguments: JSON.stringify({
                description: 'Stale command',
                attributes: {
                  cardId: 'http://localhost/cards/Old/1',
                  patch: { attributes: { name: 'Stale' } },
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: olderAiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        origin_server_ts: 3,
        room_id: roomId,
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Updating the file...
${patchedFileSource}
`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/test',
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'edit-file',
              name: 'run-realm-code_6b92',
              arguments: JSON.stringify({
                description: 'Update the file',
                attributes: { code: 'await realm.fs.replace(...)' },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'edit-file-result',
        origin_server_ts: 4,
        room_id: roomId,
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          commandRequestId: 'edit-file',
          data: {
            context: {
              tools: [],
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: patchedFileSource,
                url: patchedFileSource,
                name: 'button.gts',
                contentType: 'text/plain',
              },
            ],
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'edit-file-result',
        },
        status: EventStatus.SENT,
      },
    ];

    const { pendingCodePatchCorrectnessChecks } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.ok(
      pendingCodePatchCorrectnessChecks,
      'Should collect a pending correctness check despite older unresolved commands',
    );
    assert.strictEqual(
      pendingCodePatchCorrectnessChecks?.targetEventId,
      aiMessageId,
      'Summary should target the latest AI patch message',
    );
    assert.deepEqual(
      pendingCodePatchCorrectnessChecks?.files,
      [
        {
          sourceUrl: patchedFileSource,
          displayName: 'realm/button.gts',
        },
      ],
      'Patched files should be surfaced',
    );
  });

  test('caps automated correctness fix attempts at three failures', async function () {
    const roomId = '!room:localhost';
    const targetRef = 'http://localhost/files/example.gts';

    function buildAiMessage(index: number, requestId: string) {
      return {
        type: 'm.room.message',
        event_id: `ai-message-${index}`,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: index * 10 + 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Attempt ${index}`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: `check-${requestId}`,
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                description: `Check attempt ${index}`,
                attributes: {
                  targetType: 'file',
                  targetRef,
                  roomId,
                  correctnessCheckAttempt: index,
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: `ai-message-${index}`,
        },
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent;
    }

    function buildCommandResult(
      index: number,
      requestId: string,
      relatesToId: string,
      errorText: string,
    ): DiscreteMatrixEvent {
      return {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: `command-result-${index}`,
        room_id: roomId,
        sender: '@command:localhost',
        origin_server_ts: index * 10 + 3,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: requestId,
          'm.relates_to': {
            event_id: relatesToId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: `http://localhost/correctness/${index}.json`,
              url: `http://localhost/correctness/${index}.json`,
              name: `correctness-${index}.json`,
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: {
                    correct: false,
                    errors: [errorText],
                    warnings: [],
                  },
                },
              }),
            },
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: `command-result-${index}`,
        },
        status: EventStatus.SENT,
      };
    }

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please fix the file and run correctness checks.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      buildAiMessage(1, '1'),
      buildCommandResult(1, 'check-1', 'ai-message-1', 'first failure'),
      buildAiMessage(2, '2'),
      buildCommandResult(2, 'check-2', 'ai-message-2', 'second failure'),
      buildAiMessage(3, '3'),
      buildCommandResult(3, 'check-3', 'ai-message-3', 'still failing'),
    ];

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.ok(messages, 'Expected prompt messages to be constructed');

    let userMessages =
      messages?.filter((message) => message.role === 'user') ?? [];
    let retryMessages = userMessages.filter((message) =>
      messageText(message).includes('Fix the errors above'),
    );
    assert.strictEqual(
      retryMessages.length,
      2,
      'Only the first two failures should request more fixes',
    );

    let failureLimitMessages = userMessages.filter((message) =>
      messageText(message).includes(
        'Automated correctness fixes have already been attempted 3 times',
      ),
    );
    assert.strictEqual(
      failureLimitMessages.length,
      1,
      'After three failures the prompt should ask to stop automated fixes',
    );
    let failureLimitMessage = failureLimitMessages[0];
    assert.notOk(
      messageText(failureLimitMessage).includes('Fix the errors above'),
      'The failure limit prompt should not ask for another round of fixes',
    );
    assert.notOk(
      messages?.some((message) =>
        messageText(message).includes(
          'The automated correctness checks have finished',
        ),
      ),
      'The limit instruction is the last one the model reads: no trailing summary follows it',
    );
    assert.notOk(
      messages?.some((message) =>
        messageText(message).includes('one short sentence'),
      ),
      'Nothing sizes the reply at one sentence',
    );
  });

  test('warning-only passes ask for fixes and count toward the attempt cap', async function () {
    const roomId = '!room:localhost';
    const targetRef = 'http://localhost/cards/Ticket/1';

    function buildAiMessage(index: number, requestId: string) {
      return {
        type: 'm.room.message',
        event_id: `ai-message-${index}`,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: index * 10 + 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Attempt ${index}`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: `check-${requestId}`,
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                description: `Check attempt ${index}`,
                attributes: {
                  targetType: 'card',
                  targetRef,
                  roomId,
                  correctnessCheckAttempt: index,
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: `ai-message-${index}`,
        },
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent;
    }

    function buildCommandResult(
      index: number,
      requestId: string,
      relatesToId: string,
      warningText: string,
    ): DiscreteMatrixEvent {
      return {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: `command-result-${index}`,
        room_id: roomId,
        sender: '@command:localhost',
        origin_server_ts: index * 10 + 3,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: requestId,
          'm.relates_to': {
            event_id: relatesToId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: `http://localhost/correctness/${index}.json`,
              url: `http://localhost/correctness/${index}.json`,
              name: `correctness-${index}.json`,
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: {
                    correct: true,
                    errors: [],
                    warnings: [warningText],
                  },
                },
              }),
            },
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: `command-result-${index}`,
        },
        status: EventStatus.SENT,
      };
    }

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please fix the file and run correctness checks.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      buildAiMessage(1, '1'),
      buildCommandResult(1, 'check-1', 'ai-message-1', 'first warning'),
      buildAiMessage(2, '2'),
      buildCommandResult(2, 'check-2', 'ai-message-2', 'second warning'),
      buildAiMessage(3, '3'),
      buildCommandResult(3, 'check-3', 'ai-message-3', 'still warning'),
    ];

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.ok(messages, 'Expected prompt messages to be constructed');

    let userMessages =
      messages?.filter((message) => message.role === 'user') ?? [];
    let fixRequests = userMessages.filter((message) =>
      messageText(message).includes('Fix the ones that are mistakes now'),
    );
    assert.strictEqual(
      fixRequests.length,
      2,
      'The first two warning-only passes ask for fixes',
    );
    let successNotes = userMessages.filter((message) =>
      messageText(message).includes('Note that in at most one line'),
    );
    assert.strictEqual(
      successNotes.length,
      1,
      'The third warning-only pass stops asking for fixes and gets the success note, which mentions the warnings',
    );
    assert.notOk(
      userMessages.some((message) =>
        messageText(message).includes('Fix the errors above'),
      ),
      'Warnings never trigger the error-fix instruction',
    );
  });

  test('attempt counts carry across fix messages until the user speaks', async function () {
    const roomId = '!room:localhost';
    const cardId = 'http://localhost/cards/Ticket/1';
    let ts = 0;
    let events: DiscreteMatrixEvent[] = [];

    function addPatch(index: number) {
      let eventId = `ai-patch-${index}`;
      events.push(
        {
          type: 'm.room.message',
          event_id: eventId,
          room_id: roomId,
          sender: '@aibot:localhost',
          origin_server_ts: ++ts,
          content: {
            msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
            body: `Patch ${index}`,
            format: 'org.matrix.custom.html',
            isStreamingFinished: true,
            data: { context: { tools: [], functions: [] } },
            [APP_BOXEL_TOOL_REQUESTS_KEY]: [
              {
                id: `patch-${index}`,
                name: 'patchCardInstance',
                arguments: JSON.stringify({
                  description: 'Update the ticket',
                  attributes: {
                    cardId,
                    patch: { attributes: { status: 'Open' } },
                  },
                }),
              },
            ],
          },
          unsigned: { age: 0, transaction_id: eventId },
          status: EventStatus.SENT,
        } as DiscreteMatrixEvent,
        {
          type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
          event_id: `patch-result-${index}`,
          room_id: roomId,
          sender: '@user:localhost',
          origin_server_ts: ++ts,
          content: {
            msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
            commandRequestId: `patch-${index}`,
            'm.relates_to': {
              event_id: eventId,
              key: 'applied',
              rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            },
            data: { context: { tools: [], functions: [] } },
          },
          unsigned: { age: 0, transaction_id: `patch-result-${index}` },
          status: EventStatus.SENT,
        } as DiscreteMatrixEvent,
      );
      return eventId;
    }

    // records the check the ai-bot would publish for the patch, answered by
    // a pass that still carries a warning
    function addWarningCheck(
      index: number,
      patchEventId: string,
      attempt: number,
    ) {
      let correctnessEventId = `correctness-${index}`;
      events.push(
        {
          type: 'm.room.message',
          event_id: correctnessEventId,
          room_id: roomId,
          sender: '@aibot:localhost',
          origin_server_ts: ++ts,
          content: {
            msgtype: APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
            body: '',
            format: 'org.matrix.custom.html',
            isStreamingFinished: true,
            'm.relates_to': {
              rel_type: APP_BOXEL_CODE_PATCH_CORRECTNESS_REL_TYPE,
              event_id: patchEventId,
            },
            [APP_BOXEL_TOOL_REQUESTS_KEY]: [
              {
                id: `check-${index}`,
                name: 'checkCorrectness',
                arguments: JSON.stringify({
                  description: `Check correctness of ${cardId}`,
                  attributes: {
                    targetType: 'card',
                    targetRef: cardId,
                    roomId,
                    targetEventId: patchEventId,
                    correctnessCheckAttempt: attempt,
                  },
                }),
              },
            ],
          },
          unsigned: { age: 0, transaction_id: correctnessEventId },
          status: EventStatus.SENT,
        } as DiscreteMatrixEvent,
        {
          type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
          event_id: `check-result-${index}`,
          room_id: roomId,
          sender: '@user:localhost',
          origin_server_ts: ++ts,
          content: {
            msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
            commandRequestId: `check-${index}`,
            'm.relates_to': {
              event_id: correctnessEventId,
              key: 'applied',
              rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            },
            data: {
              card: {
                sourceUrl: `${cardId}-check-${index}.json`,
                url: `${cardId}-check-${index}.json`,
                name: `correctness-${index}.json`,
                contentType: 'application/json',
                content: JSON.stringify({
                  data: {
                    attributes: {
                      correct: true,
                      errors: [],
                      warnings: [
                        `${cardId}: "requester" is not a field of Ticket`,
                      ],
                    },
                  },
                }),
              },
            },
          },
          unsigned: { age: 0, transaction_id: `check-result-${index}` },
          status: EventStatus.SENT,
        } as DiscreteMatrixEvent,
      );
    }

    async function nextAttempt(patchEventId: string) {
      let { pendingCodePatchCorrectnessChecks } = await getPromptParts(
        events,
        '@aibot:localhost',
        fakeMatrixClient,
      );
      return pendingCodePatchCorrectnessChecks?.attemptsByTargetKey?.[
        `card:${cardId}|event:${patchEventId}`
      ];
    }

    let attempts: (number | undefined)[] = [];
    for (let index = 1; index <= 4; index++) {
      let patchEventId = addPatch(index);
      let attempt = await nextAttempt(patchEventId);
      attempts.push(attempt);
      if (attempt !== undefined) {
        addWarningCheck(index, patchEventId, attempt);
      }
    }
    assert.deepEqual(
      attempts,
      [1, 2, 3, undefined],
      'each fix message continues the count, and past the cap no check is pending',
    );

    events.push({
      type: 'm.room.message',
      event_id: 'user-message',
      room_id: roomId,
      sender: '@user:localhost',
      origin_server_ts: ++ts,
      content: {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: 'Try a different approach',
        format: 'org.matrix.custom.html',
        data: { context: { tools: [], functions: [] } },
      },
      unsigned: { age: 0, transaction_id: 'user-message' },
      status: EventStatus.SENT,
    } as DiscreteMatrixEvent);
    let afterUser = addPatch(5);
    assert.strictEqual(
      await nextAttempt(afterUser),
      1,
      'a user message starts a fresh run of attempts',
    );
  });

  test('correctness attempts reset when a new patch event starts for the same target', async function () {
    const roomId = '!room:localhost';
    const targetRef = 'http://localhost/files/example.gts';

    const firstEventId = 'ai-message-1';
    const secondEventId = 'ai-message-2';

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: firstEventId,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'First patch',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'check-first',
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                description: 'First correctness check',
                attributes: {
                  targetType: 'file',
                  targetRef,
                  roomId,
                  targetEventId: firstEventId,
                  correctnessCheckAttempt: 2,
                },
              }),
            },
          ],
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: { age: 0, transaction_id: firstEventId },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'command-result-1',
        room_id: roomId,
        sender: '@command:localhost',
        origin_server_ts: 2,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: 'check-first',
          'm.relates_to': {
            event_id: firstEventId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: `${targetRef}-first.json`,
              url: `${targetRef}-first.json`,
              name: 'correctness-first.json',
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: {
                    correct: false,
                    errors: ['still broken'],
                    warnings: [],
                  },
                },
              }),
            },
          },
        },
        unsigned: { age: 0, transaction_id: 'command-result-1' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: secondEventId,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Second patch',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'check-second',
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                description: 'Second correctness check',
                attributes: {
                  targetType: 'file',
                  targetRef,
                  roomId,
                  targetEventId: secondEventId,
                  correctnessCheckAttempt: 1,
                },
              }),
            },
          ],
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: { age: 0, transaction_id: secondEventId },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: 'command-result-2',
        room_id: roomId,
        sender: '@command:localhost',
        origin_server_ts: 4,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: 'check-second',
          'm.relates_to': {
            event_id: secondEventId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: `${targetRef}-second.json`,
              url: `${targetRef}-second.json`,
              name: 'correctness-second.json',
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: {
                    correct: false,
                    errors: ['new patch still failing'],
                    warnings: [],
                  },
                },
              }),
            },
          },
        },
        unsigned: { age: 0, transaction_id: 'command-result-2' },
        status: EventStatus.SENT,
      },
    ];

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    let toolMessages =
      messages?.filter((message) => message.role === 'tool') ?? [];

    let secondToolMessage = toolMessages.find(
      (message) => message.tool_call_id === 'check-second',
    );
    assert.ok(secondToolMessage, 'Second correctness result should be present');
    assert.ok(
      messageText(secondToolMessage!).includes('attempts so far: 1 of 3'),
      'Correctness attempts reset to the first attempt when a new patch event begins for the same target',
    );
  });

  test('a failed check ends with the fix instruction, not a trailing summary', async function () {
    const roomId = '!room:localhost';
    const aiMessageId = '$ai-msg';
    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '$user-msg',
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Please fix the file and run correctness checks.',
          format: 'org.matrix.custom.html',
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          isStreamingFinished: true,
        },
        unsigned: {
          age: 0,
          transaction_id: '$user-msg',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: `Fixed the file.`,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'check-1',
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                description: 'Check file correctness',
                attributes: {
                  targetType: 'file',
                  targetRef: 'http://localhost/example.gts',
                  roomId,
                },
              }),
            },
          ],
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: '$command-result',
        room_id: roomId,
        sender: '@command:localhost',
        origin_server_ts: 4,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: 'check-1',
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: 'http://localhost/correctness/1.json',
              url: 'http://localhost/correctness/1.json',
              name: 'correctness-1.json',
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: {
                    correct: false,
                    errors: ['example.gts: unknown field type'],
                    warnings: [],
                  },
                },
              }),
            },
            context: {
              tools: [],
              functions: [],
            },
            attachedFiles: [],
          },
        },
        unsigned: {
          age: 0,
          transaction_id: '$command-result',
        },
        status: EventStatus.SENT,
      },
    ];

    const promptParts = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    let trailingMessage = promptParts.messages?.at(-1);
    assert.equal(trailingMessage?.role, 'user');
    assert.false(
      messageText(trailingMessage).includes(
        'The automated correctness checks have finished',
      ),
      'The trailing message carries no summary to compete with the fix instruction',
    );
    assert.false(
      promptParts.messages?.some((message) =>
        messageText(message).includes('one short sentence'),
      ),
      'Nothing sizes the reply at one sentence',
    );
    assert.true(
      promptParts.messages?.some(
        (message) =>
          message.role === 'user' &&
          messageText(message).includes('Fix the errors above'),
      ),
      'A failed check still asks for a fix',
    );
  });

  test('a passing correctness batch asks the model, once, to finish its answer', async function () {
    const roomId = '!room:localhost';
    const aiMessageId = 'ai-message-1';
    const targets = ['timetable.gts', 'Timetable/main.json'];

    function checkResult(
      index: number,
      warnings: string[],
    ): DiscreteMatrixEvent {
      return {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: `command-result-${index}`,
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 3 + index,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: `check-${index}`,
          'm.relates_to': {
            event_id: aiMessageId,
            key: 'applied',
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          },
          data: {
            card: {
              sourceUrl: `http://localhost/correctness/${index}.json`,
              url: `http://localhost/correctness/${index}.json`,
              name: `correctness-${index}.json`,
              contentType: 'application/json',
              content: JSON.stringify({
                data: {
                  attributes: { correct: true, errors: [], warnings },
                },
              }),
            },
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: `command-result-${index}`,
        },
        status: EventStatus.SENT,
      };
    }

    const eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Save the timetable, then tell me which lessons are still unplaced and why.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
        },
        unsigned: {
          age: 0,
          transaction_id: 'user-message',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Saving the timetable.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {
            context: {
              tools: [],
              functions: [],
            },
          },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: targets.map((target, index) => ({
            id: `check-${index}`,
            name: 'checkCorrectness',
            arguments: JSON.stringify({
              description: `Check ${target}`,
              attributes: {
                targetType: 'file',
                targetRef: `http://localhost/${target}`,
                roomId,
                correctnessCheckAttempt: 1,
              },
            }),
          })),
        },
        unsigned: {
          age: 0,
          transaction_id: aiMessageId,
        },
        status: EventStatus.SENT,
      },
      checkResult(0, ['22 lessons are still unplaced']),
      checkResult(1, []),
    ];

    const successNote =
      'The write above passed its checks. Note that in at most one line of your reply, including any warnings listed above. Then finish your answer to the user: cover everything their last message asked for that you have not yet answered, any closing line your skills require, and any change you made that they did not ask for. If work you already described remains unfinished, carry straight on with it in the same reply. This is a note on what just landed, not a request to stop. Do not mention correctness, automated checks or tool calls.';

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.ok(messages, 'Expected prompt messages to be constructed');

    let lastToolIndex = messages!.findLastIndex(
      (message) => message.role === 'tool',
    );
    assert.deepEqual(
      messages!
        .filter((message) => message.role === 'tool')
        .map((message) => (message as any).tool_call_id),
      ['check-0', 'check-1'],
      'Each check result is a tool message',
    );
    assert.true(
      messageText(messages![lastToolIndex - 1]).includes(
        'Warnings:\n- 22 lessons are still unplaced',
      ),
      'The tool message carries the warning',
    );

    // One note for the batch, right after the results. It sends the model
    // back to the user's own message rather than asking for a summary.
    let userMessagesAfterResults = messages!
      .slice(lastToolIndex + 1)
      .filter((message) => message.role === 'user');
    assert.strictEqual(
      messageText(userMessagesAfterResults[0]),
      successNote,
      'The success note follows the results',
    );
    assert.strictEqual(
      messages!.filter((message) => messageText(message) === successNote)
        .length,
      1,
      'The batch gets the success note once, not once per check',
    );

    // Nothing after a clean batch sizes the reply at one sentence, so the
    // success note is the last instruction the model reads.
    for (let message of messages!.filter((m) => m.role === 'user')) {
      assert.false(
        messageText(message).includes('one short sentence'),
        'A clean batch never asks for a one-sentence reply',
      );
      assert.false(
        messageText(message).includes('Fix the errors above'),
        'A clean batch never asks for fixes',
      );
    }
  });

  // A user message, a bot message asking for one check per result, and the
  // results in order. Each result is a card's attributes, `'no-output'` for a
  // result with no card, `'unreadable'` for a card whose download failed, or
  // `'canceled'` for a check that never ran.
  // A result with warnings checks a card instance (a .json file), the only
  // target whose warnings ask for a fix; every other result checks a module.
  function correctnessBatchHistory(
    results: (
      | 'no-output'
      | 'unreadable'
      | 'canceled'
      | { correct: boolean; errors: string[]; warnings?: string[] }
    )[],
  ): DiscreteMatrixEvent[] {
    const roomId = '!room:localhost';
    const aiMessageId = 'ai-message-1';
    return [
      {
        type: 'm.room.message',
        event_id: 'user-message',
        room_id: roomId,
        sender: '@user:localhost',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Build the card, then tell me how to use it.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: { tools: [], functions: [] } },
        },
        unsigned: { age: 0, transaction_id: 'user-message' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: aiMessageId,
        room_id: roomId,
        sender: '@aibot:localhost',
        origin_server_ts: 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Saving the card.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: { tools: [], functions: [] } },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: results.map((result, index) => ({
            id: `check-${index}`,
            name: 'checkCorrectness',
            arguments: JSON.stringify({
              description: `Check file ${index}`,
              attributes: {
                targetType: 'file',
                targetRef:
                  typeof result === 'object' && result.warnings?.length
                    ? `http://localhost/Card/${index}.json`
                    : `http://localhost/file-${index}.gts`,
                roomId,
                correctnessCheckAttempt: 1,
              },
            }),
          })),
        },
        unsigned: { age: 0, transaction_id: aiMessageId },
        status: EventStatus.SENT,
      },
      ...results.map(
        (result, index) =>
          ({
            type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
            event_id: `command-result-${index}`,
            room_id: roomId,
            sender: '@user:localhost',
            origin_server_ts: 3 + index,
            content: {
              msgtype:
                result === 'no-output' || result === 'canceled'
                  ? APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE
                  : APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
              commandRequestId: `check-${index}`,
              'm.relates_to': {
                event_id: aiMessageId,
                key: result === 'canceled' ? 'canceled' : 'applied',
                rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
              },
              ...(result === 'canceled'
                ? { failureReason: STOPPED_TOOL_CALL_REASON }
                : {}),
              data: {
                ...(result === 'no-output' || result === 'canceled'
                  ? {}
                  : {
                      card: {
                        sourceUrl: `http://localhost/correctness/${index}.json`,
                        url: `http://localhost/correctness/${index}.json`,
                        name: `correctness-${index}.json`,
                        contentType: 'application/json',
                        ...(result === 'unreadable'
                          ? { error: 'Error loading attached card: 404' }
                          : {
                              content: JSON.stringify({
                                data: {
                                  attributes: { warnings: [], ...result },
                                },
                              }),
                            }),
                      },
                    }),
                context: { tools: [], functions: [] },
                attachedFiles: [],
              },
            },
            unsigned: { age: 0, transaction_id: `command-result-${index}` },
            status: EventStatus.SENT,
          }) as DiscreteMatrixEvent,
      ),
    ];
  }

  const SUCCESS_NOTE_START = 'The write above passed its checks.';
  // The note's stable opening: absence checks match on it, so a reworded
  // note that is still sent would fail them.
  const TRAILING_SUMMARY_START =
    'The automated correctness checks have finished';

  function userMessagesWith(
    messages: Parameters<typeof messageText>[0][] | undefined,
    text: string,
  ) {
    return (messages ?? []).filter(
      (message) =>
        (message as { role?: string } | undefined)?.role === 'user' &&
        messageText(message).includes(text),
    );
  }

  test('a passing batch with no result cards still gets the success note, and no trailing summary', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory(['no-output', 'no-output']),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      userMessagesWith(messages, SUCCESS_NOTE_START).length,
      1,
      'An applied check with no result card passed, so the batch gets the note once',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      0,
      'The trailing one-sentence summary is left out',
    );
  });

  test('a batch with a failed check gets only the fix instruction', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory([
        { correct: true, errors: [] },
        { correct: false, errors: ['file-1.gts: unknown field type'] },
      ]),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      userMessagesWith(messages, SUCCESS_NOTE_START).length,
      0,
      'The success note would claim the write passed, so it is left out',
    );
    assert.strictEqual(
      userMessagesWith(messages, 'Fix the errors above').length,
      1,
      'The failing check asks for a fix',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      0,
      'The fix instruction is the last one the model reads: no trailing summary follows it',
    );
  });

  test('a failed check with no error listed gets the trailing note, which asks to finish the answer', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory([{ correct: false, errors: [] }]),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      userMessagesWith(messages, SUCCESS_NOTE_START).length,
      0,
      'The check did not pass, so there is no success note',
    );
    assert.strictEqual(
      userMessagesWith(messages, 'Fix the errors above').length,
      0,
      'There is no listed error to fix',
    );
    // The note exists for this one request only, so it rides the volatile
    // trailing context message rather than the history: a history entry that
    // vanishes on the next request would defeat the prompt cache.
    let trailingMessage = messages?.at(-1);
    assert.equal(trailingMessage?.role, 'user');
    assert.true(
      messageText(trailingMessage).endsWith(
        CHECK_CORRECTNESS_SUMMARY_INSTRUCTION,
      ),
      'The trailing message ends with the note',
    );
    let note = CHECK_CORRECTNESS_SUMMARY_INSTRUCTION;
    assert.true(
      note.includes('finish your answer to the user'),
      'The note sends the model back to the user',
    );
    assert.true(
      note.includes('carry straight on'),
      'The note does not read as a request to stop',
    );
    assert.false(
      note.includes('one short sentence'),
      'The note does not size the reply at one sentence',
    );
    assert.false(
      messages
        ?.slice(0, -1)
        .some((message) =>
          messageText(message).includes(TRAILING_SUMMARY_START),
        ),
      'The note is not a history entry',
    );
  });

  test('a check whose result card could not be read is not reported as passed', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory(['unreadable']),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    let toolMessage = messages?.find((message) => message.role === 'tool');
    assert.true(
      messageText(toolMessage).includes('could not be read'),
      'The tool message says the result could not be read',
    );
    assert.strictEqual(
      userMessagesWith(messages, SUCCESS_NOTE_START).length,
      0,
      'Nobody knows whether the write passed, so there is no success note',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      1,
      'The trailing note is the only instruction, so it fires',
    );
    assert.strictEqual(
      userMessagesWith(messages, 'one short sentence').length,
      0,
      'Nothing sizes the reply at one sentence',
    );
  });

  test('a warnings fix next to an unreadable check is the only instruction', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory([
        { correct: true, errors: [], warnings: ['title: undeclared field'] },
        'unreadable',
      ]),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      userMessagesWith(messages, 'the warnings above may point at mistakes')
        .length,
      1,
      'The card with warnings asks for them to be fixed',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      0,
      'A note to finish the answer, read last, would compete with the request for another write',
    );
  });

  test('a canceled check gets no trailing note', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory(['canceled']),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(
      messageText(
        messages?.find((message) => message.role === 'tool'),
      ).includes('marked as canceled'),
      'The tool message says the check never ran',
    );
    assert.strictEqual(
      userMessagesWith(messages, SUCCESS_NOTE_START).length,
      0,
      'A check that never ran did not pass',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      0,
      'Nothing ran, so there is nothing to note and no reason to tell the model to carry on',
    );
  });

  test('an unreadable check next to a canceled one still gets the trailing note', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory(['unreadable', 'canceled']),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.true(
      messageText(messages?.at(-1)).endsWith(
        CHECK_CORRECTNESS_SUMMARY_INSTRUCTION,
      ),
      'The unreadable check has no instruction of its own',
    );
  });

  test('a fix instruction next to an unreadable check is the only instruction', async function () {
    const { messages } = await getPromptParts(
      correctnessBatchHistory([
        { correct: false, errors: ['file-0.gts: unknown field type'] },
        'unreadable',
      ]),
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      userMessagesWith(messages, 'Fix the errors above').length,
      1,
      'The failing check asks for a fix',
    );
    assert.strictEqual(
      userMessagesWith(messages, TRAILING_SUMMARY_START).length,
      0,
      'The fix instruction is the last one the model reads, and the next round re-checks',
    );
  });

  test('system message parts include cache_control directive on last part', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1234567890,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hello',
          isStreamingFinished: true,
          data: {
            context: {
              realmUrl: 'http://localhost:4201/experiments',
              submode: 'interact',
              tools: [],
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
    ];

    // Create some skill cards to ensure we have multiple system message parts
    const skillCards: LooseCardResource[] = [
      {
        id: 'http://localhost:4201/skills/skill-1',
        type: 'card',
        attributes: {
          title: 'Test Skill',
          instructions: 'Test instructions for skill 1',
        },
        meta: {
          adoptsFrom: skillCardRef,
        },
      },
      {
        id: 'http://localhost:4201/skills/skill-2',
        type: 'card',
        attributes: {
          title: 'Another Skill',
          instructions: 'Test instructions for skill 2',
        },
        meta: {
          adoptsFrom: skillCardRef,
        },
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      skillCards,
      [],
      fakeMatrixClient,
    );

    // Find the system message
    const systemMessage = result.find((msg) => msg.role === 'system');
    assert.ok(systemMessage, 'Should have a system message');

    const content = systemMessage!.content;
    assert.ok(
      Array.isArray(content),
      'System message content should be an array',
    );

    const contentParts = content as TextContent[];
    assert.true(
      contentParts.length > 1,
      'Should have multiple system message parts',
    );

    // Check that all parts except the last don't have cache_control
    for (let i = 0; i < contentParts.length - 1; i++) {
      assert.equal(
        contentParts[i].type,
        'text',
        `Part ${i} should be text type`,
      );
      assert.notOk(
        contentParts[i].cache_control,
        `Part ${i} should not have cache_control`,
      );
    }

    // Check that the last part has cache_control
    const lastPart = contentParts[contentParts.length - 1];
    assert.equal(lastPart.type, 'text', 'Last part should be text type');
    assert.ok(lastPart.cache_control, 'Last part should have cache_control');
    assert.deepEqual(
      lastPart.cache_control,
      { type: 'ephemeral' },
      'cache_control should be set to ephemeral',
    );
  });

  test('marks the last real message as cacheable and leaves the trailing context unmarked', async () => {
    // Three-turn history ending in a user message. The context (which carries
    // the current time, so it changes every request) trails as its own
    // message; the cache breakpoint lands on the last real message, and the
    // volatile trailing context must never carry one.
    const userEvent = (
      event_id: string,
      ts: number,
      body: string,
    ): DiscreteMatrixEvent => ({
      type: 'm.room.message',
      event_id,
      origin_server_ts: ts,
      content: {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        body,
        isStreamingFinished: true,
        data: { context: { tools: [], functions: [] } },
      },
      sender: '@user:localhost',
      room_id: 'room1',
      unsigned: { age: 1000, transaction_id: event_id },
      status: EventStatus.SENT,
    });
    const history: DiscreteMatrixEvent[] = [
      userEvent('1', 1000, 'First question'),
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 2000,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'First answer',
          isStreamingFinished: true,
          data: {},
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '2' },
        status: EventStatus.SENT,
      },
      userEvent('3', 3000, 'Second question'),
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );

    // [system, user, assistant, user, trailing context]
    assert.deepEqual(
      result.map((m) => m.role),
      ['system', 'user', 'assistant', 'user', 'user'],
    );
    let lastUserMessage = result[3];
    assert.ok(
      Array.isArray(lastUserMessage.content) &&
        (lastUserMessage.content.at(-1) as TextContent).cache_control?.type ===
          'ephemeral',
      'The last real message carries the history cache breakpoint',
    );
    assert.equal(
      messageText(lastUserMessage),
      'Second question',
      'No context is folded into the user message — its bytes must not change between requests',
    );
    let contextMessage = result[4];
    assert.notOk(
      Array.isArray(contextMessage.content) &&
        (contextMessage.content as TextContent[]).some(
          (part) => part.cache_control,
        ),
      'The trailing context message carries no breakpoint — it changes every request',
    );
    assert.equal(
      countCacheBreakpoints(result),
      2,
      'Exactly two breakpoints: system message + end of stable history',
    );
  });

  test('marks the trailing tool result as cacheable when the history ends with one', async function () {
    // Tool results are where pulled skill files land, so when the turn ends
    // with one, the breakpoint must cover it — that content must not be
    // re-billed fresh on every later request. The trailing system context
    // message stays unmarked (it carries the current time).
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/one-command-one-result.json',
        ),
        'utf-8',
      ),
    );
    mockMedia('mxc://mock-server/weather-report-1', {
      ok: true,
      text: JSON.stringify({
        data: {
          type: 'card',
          attributes: { temperature: '22°C', conditions: 'Cloudy' },
          meta: {
            adoptsFrom: {
              module: 'http://localhost:4201/admin/onnx/commandexample',
              name: 'WeatherReport',
            },
          },
        },
      }),
    });

    const { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.deepEqual(
      messages!.map((m) => m.role),
      ['system', 'user', 'assistant', 'tool', 'user'],
    );
    let toolMessage = messages![3];
    assert.ok(
      Array.isArray(toolMessage.content) &&
        (toolMessage.content.at(-1) as TextContent).cache_control?.type ===
          'ephemeral',
      'The trailing tool result carries the history cache breakpoint',
    );
    let contextMessage = messages![4];
    assert.notOk(
      Array.isArray(contextMessage.content) &&
        (contextMessage.content as TextContent[]).some(
          (part) => part.cache_control,
        ),
      'The trailing context message carries no breakpoint',
    );
    assert.equal(
      countCacheBreakpoints(messages!),
      2,
      'Exactly two breakpoints: system message + trailing tool result',
    );
  });

  test('the shared history serializes byte-identically across consecutive turns, apart from the moving marker', async () => {
    // The invariant the prompt cache lives on: request N+1's messages must
    // be an exact byte extension of request N's stable prefix, marker aside
    // — including the string-vs-parts shape of each message's content.
    const makeEvent = (
      event_id: string,
      ts: number,
      body: string,
      sender = '@user:localhost',
    ): DiscreteMatrixEvent => ({
      type: 'm.room.message',
      event_id,
      origin_server_ts: ts,
      content: {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        body,
        isStreamingFinished: true,
        data:
          sender === '@user:localhost'
            ? { context: { tools: [], functions: [] } }
            : {},
      },
      sender,
      room_id: 'room1',
      unsigned: { age: 1000, transaction_id: event_id },
      status: EventStatus.SENT,
    });
    const turnOne: DiscreteMatrixEvent[] = [
      makeEvent('1', 1000, 'First question'),
    ];
    const turnTwo: DiscreteMatrixEvent[] = [
      ...turnOne,
      makeEvent('2', 2000, 'First answer', '@aibot:localhost'),
      makeEvent('3', 3000, 'Second question'),
    ];

    const promptOne = await buildPromptForModel(
      turnOne,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );
    const promptTwo = await buildPromptForModel(
      turnTwo,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );

    // Strip the marker (it is allowed to move) and each prompt's volatile
    // trailing context message, then require an exact prefix match.
    const stripMarkers = (message: (typeof promptOne)[number]) =>
      JSON.stringify(message, (key, value) =>
        key === 'cache_control' ? undefined : value,
      );
    const stableOne = promptOne.slice(0, -1).map(stripMarkers);
    const stableTwo = promptTwo.slice(0, -1).map(stripMarkers);
    for (let i = 0; i < stableOne.length; i++) {
      assert.equal(
        stableTwo[i],
        stableOne[i],
        `message ${i} must serialize identically on the next turn`,
      );
    }
  });

  test('a first-turn prompt marks the system prompt and the first user message', async () => {
    // One user message and nothing before it: the user message is the whole
    // stable history, so it carries the second breakpoint — the next request
    // re-reads it from cache.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1000,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hello',
          isStreamingFinished: true,
          data: { context: { tools: [], functions: [] } },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];
    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );
    assert.deepEqual(
      result.map((m) => m.role),
      ['system', 'user', 'user'],
    );
    assert.equal(
      countCacheBreakpoints(result),
      2,
      'System breakpoint plus the first user message',
    );
  });

  test('excludes assistant messages with empty body and no tool calls', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hello',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'interact',
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 2,
        content: {
          body: '',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {},
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '2',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '3',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Can you help me?',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'interact',
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '3',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    const assistantMessages = result.filter(
      (message) => message.role === 'assistant',
    );
    assert.equal(
      assistantMessages.length,
      0,
      'Empty assistant message should not be included',
    );

    const userMessages = result.filter((message) => message.role === 'user');
    assert.equal(
      userMessages.length,
      3,
      'Both user messages plus the trailing context message',
    );
  });

  test('keeps assistant messages with empty body when they have tool calls', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Update my card',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'interact',
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 2,
        content: {
          body: '',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'call_1',
              name: 'patchCardInstance',
              arguments: JSON.stringify({
                card_id: 'http://localhost/card/1',
                attributes: { title: 'Updated' },
              }),
            },
          ],
          data: {},
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '2',
        },
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: '3',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: 'call_1',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            event_id: '2',
            key: 'applied',
          },
          data: {},
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '3',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    const assistantMessages = result.filter(
      (message) => message.role === 'assistant',
    );
    assert.equal(
      assistantMessages.length,
      1,
      'Assistant message with tool calls should be kept even with empty body',
    );
    assert.ok(
      assistantMessages[0].tool_calls?.length,
      'Assistant message should have tool calls',
    );

    const toolMessages = result.filter((message) => message.role === 'tool');
    assert.equal(
      toolMessages.length,
      1,
      'Tool result message should be present alongside the assistant tool call',
    );
    assert.equal(
      toolMessages[0].tool_call_id,
      'call_1',
      'Tool result should reference the correct tool call id',
    );
  });

  test('excludes user messages with empty body', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: '',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'interact',
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '1',
        },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '2',
        origin_server_ts: 2,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Hello',
          isStreamingFinished: true,
          data: {
            context: {
              submode: 'interact',
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: {
          age: 1000,
          transaction_id: '2',
        },
        status: EventStatus.SENT,
      },
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    const userMessages = result.filter((message) => message.role === 'user');
    assert.equal(
      userMessages.length,
      2,
      'The non-empty user message plus the trailing context message',
    );
    assert.true(
      messageText(userMessages[0]).endsWith('Hello'),
      'the surviving user message keeps its body',
    );
  });
  test('every message keeps its attached file content in the prompt', async () => {
    // Policy: files attached to older messages should show metadata only,
    // even if they are NOT re-attached in later messages.
    // Only the most recent user message's attachments should include content.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Here is a config file',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/config.json',
                url: matrixMediaUrl('mxc://mock-server/config-uploaded-json'),
                name: 'config.json',
                contentType: 'text/plain',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@aibot:localhost',
        content: {
          body: 'Got it.',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        },
        origin_server_ts: 2,
        unsigned: { age: 1000, transaction_id: '2' },
        event_id: '2',
        room_id: 'room1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '3',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Now here is a different file',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/utils.ts',
                url: matrixMediaUrl('mxc://mock-server/utils-uploaded-ts'),
                name: 'utils.ts',
                contentType: 'text/plain',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '3' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/config-uploaded-json', {
      ok: true,
      text: '{ "key": "value" }',
    });
    mockMedia('mxc://mock-server/utils-uploaded-ts', {
      ok: true,
      text: 'export function hello() { return "world"; }',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let userMessages = prompt.filter((m) => m.role === 'user');

    // The older message keeps its own snapshot's content — re-rendering it
    // later would change already-sent history bytes and break prompt caching.
    assert.ok(
      messageText(userMessages[0]).includes('[config.json]'),
      'First message mentions config.json',
    );
    assert.ok(
      messageText(userMessages[0]).includes('"key": "value"'),
      'First message keeps its config.json snapshot content',
    );

    // Most recent message's file (utils.ts) should include content
    assert.ok(
      messageText(userMessages[1]).includes(
        'export function hello() { return "world"; }',
      ),
      'Most recent message should include utils.ts content',
    );
  });

  test('unsupported MIME types show metadata without error prefix', async () => {
    // Policy: binary files with unsupported MIME types should show
    // useful metadata (name, content type, size) rather than an error.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Here is a PDF and an image',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/report.pdf',
                url: matrixMediaUrl('mxc://mock-server/report-uploaded-pdf'),
                name: 'report.pdf',
                contentType: 'application/pdf',
                contentSize: 102400,
              },
              {
                sourceUrl: 'http://test.com/my-realm/diagram.png',
                url: matrixMediaUrl('mxc://mock-server/diagram-uploaded-png'),
                name: 'diagram.png',
                contentType: 'image/png',
                contentSize: 51200,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let userMessages = prompt.filter((m) => m.role === 'user');
    let messageContent = userMessages[0]?.content;
    // Content may be ContentPart[] when images are attached
    let content: string;
    if (Array.isArray(messageContent)) {
      content = messageContent
        .filter((p: any) => p.type === 'text')
        .map((p: any) => p.text)
        .join('\n');
    } else {
      content = messageContent as string;
    }

    // Should show metadata, not error messages
    assert.ok(content.includes('report.pdf'), 'Should mention the PDF file');
    assert.ok(
      content.includes('application/pdf'),
      'Should show the content type for unsupported files',
    );
    assert.notOk(
      content.includes('Error loading attached file'),
      'Should NOT show error prefix for unsupported MIME types',
    );
    assert.notOk(
      content.includes('Unsupported file type'),
      'Should NOT show "Unsupported file type" error',
    );
  });

  test('card JSON and card definition files are included as text content', async () => {
    // Verifies that application/vnd.card+json and application/vnd.card+source
    // files have their full content sent to the bot rather than being treated
    // as unsupported binary files (CS-10468).
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Here are my card files',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/person.json',
                url: matrixMediaUrl('mxc://mock-server/person-uploaded-json'),
                name: 'person.json',
                contentType: 'application/vnd.card+json',
              },
              {
                sourceUrl: 'http://test.com/my-realm/person.gts',
                url: matrixMediaUrl('mxc://mock-server/person-uploaded-gts'),
                name: 'person.gts',
                contentType: 'application/vnd.card+source',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/person-uploaded-json', {
      ok: true,
      text: '{"data":{"type":"card","attributes":{"name":"Alice"}}}',
    });
    mockMedia('mxc://mock-server/person-uploaded-gts', {
      ok: true,
      text: 'export class Person extends CardDef { @field name = contains(StringField); }',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let userMessages = prompt.filter((m) => m.role === 'user');
    let content = messageText(userMessages[0]);

    assert.ok(
      content.includes('"name":"Alice"'),
      'Card JSON (application/vnd.card+json) content should be included',
    );
    assert.ok(
      content.includes('export class Person'),
      'Card definition (application/vnd.card+source) content should be included',
    );
    assert.notOk(
      content.includes('Unsupported file type'),
      'None of these file types should be treated as unsupported',
    );
  });

  test('older image attachments still include metadata in text context', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Earlier message with image',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/diagram.png',
                url: matrixMediaUrl('mxc://mock-server/diagram-uploaded-png'),
                name: 'diagram.png',
                contentType: 'image/png',
                contentSize: 51200,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@aibot:localhost',
        content: {
          body: 'Acknowledged',
          msgtype: 'm.text',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
        },
        origin_server_ts: 2,
        unsigned: { age: 1000, transaction_id: '2' },
        event_id: '2',
        room_id: 'room1',
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        event_id: '3',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Most recent text-only message',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '3' },
        status: EventStatus.SENT,
      },
    ];

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let userMessages = prompt.filter((m) => m.role === 'user');
    let firstMessage = messageText(userMessages[0]);
    assert.ok(
      firstMessage.includes('diagram.png'),
      'older image attachment should still be mentioned',
    );
    assert.ok(
      firstMessage.includes('image/png'),
      'older image attachment should include metadata',
    );
  });

  test('image attachments produce native image_url content parts', async () => {
    // Policy: when an image file is attached to the current message, the
    // prompt carries it as a native image_url content part (for
    // vision-capable models) on the volatile trailing message; the history
    // message lists it as metadata only, so its bytes never depend on the
    // media body.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'What does this image show?',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/screenshot.png',
                url: matrixMediaUrl(
                  'mxc://mock-server/screenshot-uploaded-png',
                ),
                name: 'screenshot.png',
                contentType: 'image/png',
                contentSize: 1024,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    // Mock binary image download (base64 of a tiny PNG)
    mockMedia('mxc://mock-server/screenshot-uploaded-png', {
      ok: true,
      text: 'iVBORw0KGgoAAAANSUhEUg==',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let trailingContent = prompt[prompt.length - 1]?.content;
    assert.ok(
      Array.isArray(trailingContent),
      'Trailing message with current-turn media should have content as ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      let imageParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'image_url',
      );
      assert.strictEqual(
        imageParts.length,
        1,
        'Should include exactly one image_url content part',
      );
      assert.ok(
        imageParts[0].image_url.url.startsWith('data:image/png;base64,'),
        'image_url should be a base64 data URL with correct content type',
      );
    }

    let historyContent = prompt.filter((m) => m.role === 'user')[0]?.content;
    assert.ok(
      Array.isArray(historyContent),
      'History message content is normalized to parts',
    );
    if (Array.isArray(historyContent)) {
      assert.ok(
        (historyContent as any[]).every((part: any) => part.type === 'text'),
        'History message carries no media parts',
      );
      let historyText = (historyContent as any[])
        .map((part: any) => part.text)
        .join('\n');
      assert.ok(
        historyText.includes('What does this image show?'),
        'History message keeps the message body',
      );
      assert.ok(
        historyText.includes('screenshot.png'),
        'History message lists the media file as metadata',
      );
    }
  });

  test('an image stored under another media URL downloads from the homeserver', async () => {
    let storedUrl =
      'http://stale-host/_matrix/media/v3/download/localhost/abc123/file.png';
    let homeserverUrl = matrixMediaUrl('mxc://localhost/abc123');
    let fetched: string[] = [];
    let mockFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: unknown) => {
      fetched.push(url);
      return mockFetch(url, init);
    };

    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Describe this workspace image',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/screenshot.png',
                url: storedUrl,
                name: 'screenshot.png',
                contentType: 'image/png',
                contentSize: 1024,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockResponses.set(homeserverUrl, {
      ok: true,
      text: 'iVBORw0KGgoAAAANSUhEUg==',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    assert.deepEqual(
      fetched,
      [homeserverUrl],
      'only the homeserver media URL is requested',
    );
    let trailingContent = prompt[prompt.length - 1]?.content;
    let imageParts = Array.isArray(trailingContent)
      ? (trailingContent as any[]).filter(
          (part: any) => part.type === 'image_url',
        )
      : [];
    assert.strictEqual(imageParts.length, 1, 'the image is sent');
  });

  test('attachments download only from the homeserver, and one that names no Matrix media item is never fetched', async () => {
    let requests: { url: string; authorization?: string }[] = [];
    let mockFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (
      url: string,
      init?: { headers?: Record<string, string> },
    ) => {
      requests.push({ url, authorization: init?.headers?.Authorization });
      return mockFetch(url, init);
    };
    let elsewhere = 'https://elsewhere.example';
    let eventList: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Look at these',
          data: {
            context: { tools: [], submode: 'interact', functions: [] },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/photo.png',
                url: `${elsewhere}/photo.png`,
                name: 'photo.png',
                contentType: 'image/png',
                contentSize: 1024,
              },
              {
                sourceUrl: 'http://test.com/my-realm/notes.txt',
                url: `${elsewhere}/notes.txt`,
                name: 'notes.txt',
                contentType: 'text/plain',
              },
              {
                sourceUrl: 'http://test.com/my-realm/diagram.png',
                url: `${elsewhere}/_matrix/client/v1/media/download/mock-server/elsewhere-diagram`,
                name: 'diagram.png',
                contentType: 'image/png',
                contentSize: 1024,
              },
              {
                sourceUrl: 'http://test.com/my-realm/readme.txt',
                url: `${elsewhere}/_matrix/media/v3/download/mock-server/elsewhere-readme`,
                name: 'readme.txt',
                contentType: 'text/plain',
              },
            ],
            attachedCards: [
              {
                sourceUrl: 'http://localhost:4201/experiments/Author/1',
                url: `${elsewhere}/Author/1`,
                name: 'Author',
                contentType: 'application/vnd.card+json',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];
    mockMedia('mxc://mock-server/elsewhere-diagram', {
      ok: true,
      text: 'iVBORw0KGgoAAAANSUhEUg==',
    });
    mockMedia('mxc://mock-server/elsewhere-readme', {
      ok: true,
      text: 'README_CONTENT',
    });

    let { messages } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.true(requests.length > 0, 'the media items are downloaded');
    assert.deepEqual(
      requests.filter(
        ({ url, authorization }) =>
          new URL(url).origin !== FAKE_HOMESERVER_URL ||
          authorization !== 'Bearer fake-access-token',
      ),
      [],
      'every request goes to the homeserver, carrying the access token',
    );
    assert.deepEqual(
      [...new Set(requests.map(({ url }) => url))].sort(),
      [
        matrixMediaUrl('mxc://mock-server/elsewhere-diagram'),
        matrixMediaUrl('mxc://mock-server/elsewhere-readme'),
      ].sort(),
      'only the two Matrix media items are requested',
    );
    let promptText = JSON.stringify(messages);
    assert.true(
      promptText.includes('README_CONTENT'),
      "a text file named by another host's media URL is read from the homeserver",
    );
    assert.true(
      promptText.includes(`Not a Matrix media URL: ${elsewhere}/notes.txt`),
      'the text file that names no media item is reported, not read',
    );
    assert.true(
      promptText.includes(`Not a Matrix media URL: ${elsewhere}/Author/1`),
      'the card that names no media item is reported, not read',
    );
    let trailingContent = messages![messages!.length - 1]?.content;
    let imageParts = Array.isArray(trailingContent)
      ? (trailingContent as any[]).filter(
          (part: any) => part.type === 'image_url',
        )
      : [];
    assert.strictEqual(
      imageParts.length,
      1,
      'only the image stored as Matrix media is sent',
    );
  });

  test('PDF attachment produces native file content part', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Please review this document',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/report.pdf',
                url: matrixMediaUrl('mxc://mock-server/report-uploaded-pdf'),
                name: 'report.pdf',
                contentType: 'application/pdf',
                contentSize: 102400,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/report-uploaded-pdf', {
      ok: true,
      text: 'JVBERi0xLjQK', // fake PDF base64
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let trailingContent = prompt[prompt.length - 1]?.content;

    assert.ok(
      Array.isArray(trailingContent),
      'Trailing message with PDF should have content as ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      let fileParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'file',
      );
      assert.strictEqual(
        fileParts.length,
        1,
        'Should include exactly one file content part',
      );
      assert.strictEqual(
        fileParts[0].file.filename,
        'report.pdf',
        'file part should include the filename',
      );
      assert.ok(
        fileParts[0].file.file_data.startsWith('data:application/pdf;base64,'),
        'file_data should be a base64 data URL with PDF content type',
      );
    }
  });

  test('audio attachment produces native input_audio content part', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Transcribe this audio',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/recording.mp3',
                url: matrixMediaUrl('mxc://mock-server/recording-uploaded-mp3'),
                name: 'recording.mp3',
                contentType: 'audio/mpeg',
                contentSize: 204800,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/recording-uploaded-mp3', {
      ok: true,
      text: 'AAAAAAAAAA==', // fake audio base64
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let trailingContent = prompt[prompt.length - 1]?.content;

    assert.ok(
      Array.isArray(trailingContent),
      'Trailing message with audio should have content as ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      let audioParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'input_audio',
      );
      assert.strictEqual(
        audioParts.length,
        1,
        'Should include exactly one input_audio content part',
      );
      assert.strictEqual(
        audioParts[0].input_audio.format,
        'mp3',
        'input_audio format should be mp3',
      );
      assert.ok(
        audioParts[0].input_audio.data.length > 0,
        'input_audio data should contain raw base64 (no data: prefix)',
      );
      assert.ok(
        !audioParts[0].input_audio.data.startsWith('data:'),
        'input_audio data should NOT have a data URL prefix',
      );
    }
  });

  test('video attachment produces native video_url content part', async () => {
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'What happens in this video?',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/clip.mp4',
                url: matrixMediaUrl('mxc://mock-server/clip-uploaded-mp4'),
                name: 'clip.mp4',
                contentType: 'video/mp4',
                contentSize: 512000,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/clip-uploaded-mp4', {
      ok: true,
      text: 'AAAAIGZ0eXA=', // fake MP4 base64
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let trailingContent = prompt[prompt.length - 1]?.content;

    assert.ok(
      Array.isArray(trailingContent),
      'Trailing message with video should have content as ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      let videoParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'video_url',
      );
      assert.strictEqual(
        videoParts.length,
        1,
        'Should include exactly one video_url content part',
      );
      assert.ok(
        videoParts[0].video_url.url.startsWith('data:video/mp4;base64,'),
        'video_url should be a base64 data URL with video/mp4 content type',
      );
    }
  });

  test('unsupported modality is gated when inputModalities is set', async () => {
    // Model only supports text and image — a PDF attachment should be
    // excluded from media parts and a warning should appear in the text.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Review this document and image',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/report.pdf',
                url: matrixMediaUrl('mxc://mock-server/report-uploaded-pdf'),
                name: 'report.pdf',
                contentType: 'application/pdf',
                contentSize: 102400,
              },
              {
                sourceUrl: 'http://test.com/my-realm/photo.png',
                url: matrixMediaUrl('mxc://mock-server/photo-uploaded-png'),
                name: 'photo.png',
                contentType: 'image/png',
                contentSize: 2048,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/photo-uploaded-png', {
      ok: true,
      text: 'iVBORw0KGgoAAAANSUhEUg==',
    });
    // PDF mock intentionally omitted — should never be downloaded

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
      ['text', 'image'], // model supports text + image only
    );

    let trailingContent = prompt[prompt.length - 1]?.content;

    assert.ok(
      Array.isArray(trailingContent),
      'Content should be ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      // Image should still be included
      let imageParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'image_url',
      );
      assert.strictEqual(
        imageParts.length,
        1,
        'Image should still be included when model supports it',
      );

      // PDF should NOT be included as a file part
      let fileParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'file',
      );
      assert.strictEqual(
        fileParts.length,
        0,
        'PDF should be excluded when model does not support file modality',
      );

      // Warning text should mention the gated file — on the trailing
      // message, not in history, so a model switch never rewrites history
      // bytes.
      let textContent = trailingContent
        .filter((p: any) => p.type === 'text')
        .map((p: any) => p.text)
        .join('\n');
      assert.ok(
        textContent.includes('report.pdf'),
        'Warning should mention the excluded file name',
      );
      assert.ok(
        textContent.includes('does not support'),
        'Warning should explain the file was not sent',
      );
    }
  });

  test('all modalities sent when inputModalities is undefined', async () => {
    // When no inputModalities is configured, all multimodal types should pass through.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Review these files',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/photo.png',
                url: matrixMediaUrl('mxc://mock-server/photo-uploaded-png'),
                name: 'photo.png',
                contentType: 'image/png',
                contentSize: 2048,
              },
              {
                sourceUrl: 'http://test.com/my-realm/report.pdf',
                url: matrixMediaUrl('mxc://mock-server/report-uploaded-pdf'),
                name: 'report.pdf',
                contentType: 'application/pdf',
                contentSize: 102400,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/photo-uploaded-png', {
      ok: true,
      text: 'iVBORw0KGgoAAAANSUhEUg==',
    });
    mockMedia('mxc://mock-server/report-uploaded-pdf', {
      ok: true,
      text: 'JVBERi0xLjQK',
    });

    // No inputModalities arg — defaults to undefined
    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let trailingContent = prompt[prompt.length - 1]?.content;

    assert.ok(
      Array.isArray(trailingContent),
      'Content should be ContentPart[]',
    );

    if (Array.isArray(trailingContent)) {
      let imageParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'image_url',
      );
      let fileParts = (trailingContent as any[]).filter(
        (part: any) => part.type === 'file',
      );
      assert.strictEqual(imageParts.length, 1, 'Image should be included');
      assert.strictEqual(fileParts.length, 1, 'PDF should be included');

      let textContent = trailingContent
        .filter((p: any) => p.type === 'text')
        .map((p: any) => p.text)
        .join('\n');
      assert.notOk(
        textContent.includes('does not support'),
        'No gating warning when inputModalities is undefined',
      );
    }
  });

  test('only the current message carries media parts; older messages keep byte-stable metadata text', async () => {
    // Media bodies ride the volatile trailing message for the current turn
    // only. A message that carried an image keeps the same rendered text
    // forever — no media part appears in history and no bytes change when
    // later turns arrive — so the cache prefix survives while the request
    // stays bounded by the current message's media, not the room's.
    let userImageMessage = (
      eventId: string,
      ts: number,
      body: string,
      fileName: string,
      url: string,
    ): DiscreteMatrixEvent =>
      ({
        type: 'm.room.message',
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body,
          data: {
            context: { tools: [], submode: 'code', functions: [] },
            attachedFiles: [
              {
                sourceUrl: `http://test.com/my-realm/${fileName}`,
                url,
                name: fileName,
                contentType: 'image/png',
                contentSize: 1024,
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    mockMedia('mxc://mock-server/first-uploaded-png', {
      ok: true,
      text: 'Zmlyc3QtaW1hZ2U=',
    });
    mockMedia('mxc://mock-server/second-uploaded-png', {
      ok: true,
      text: 'c2Vjb25kLWltYWdl',
    });

    let firstMessage = userImageMessage(
      '1',
      1,
      'What does this image show?',
      'first.png',
      matrixMediaUrl('mxc://mock-server/first-uploaded-png'),
    );
    let promptWhenFirstIsCurrent = await buildPromptForModel(
      [firstMessage],
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let promptOnNextTurn = await buildPromptForModel(
      [
        firstMessage,
        {
          type: 'm.room.message',
          event_id: '2',
          origin_server_ts: 2,
          content: {
            msgtype: 'm.text',
            format: 'org.matrix.custom.html',
            body: 'It shows a diagram.',
            isStreamingFinished: true,
          },
          sender: '@aibot:localhost',
          room_id: 'room1',
          unsigned: { age: 1000, transaction_id: '2' },
          status: EventStatus.SENT,
        } as unknown as DiscreteMatrixEvent,
        userImageMessage(
          '3',
          3,
          'And this one?',
          'second.png',
          matrixMediaUrl('mxc://mock-server/second-uploaded-png'),
        ),
      ],
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    let textOf = (content: any) =>
      Array.isArray(content)
        ? content
            .filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join('\n')
        : content;

    let trailingContent =
      promptOnNextTurn[promptOnNextTurn.length - 1]?.content;
    assert.ok(Array.isArray(trailingContent), 'trailing message uses parts');
    let mediaParts = (trailingContent as any[]).filter(
      (p: any) => p.type === 'image_url',
    );
    assert.strictEqual(
      mediaParts.length,
      1,
      'only the current message contributes a media part',
    );
    assert.strictEqual(
      mediaParts[0].image_url.url,
      `data:image/png;base64,${Buffer.from('c2Vjb25kLWltYWdl').toString('base64')}`,
      'the media part is the current message image',
    );

    // Everything before the trailing message is history.
    let historyMessages = promptOnNextTurn
      .slice(0, -1)
      .filter((m) => m.role === 'user');
    for (let message of historyMessages) {
      if (Array.isArray(message.content)) {
        assert.ok(
          (message.content as any[]).every((p: any) => p.type === 'text'),
          'no history message carries media parts',
        );
      }
    }
    assert.strictEqual(
      textOf(historyMessages[0]?.content),
      textOf(
        promptWhenFirstIsCurrent.filter((m) => m.role === 'user')[0]?.content,
      ),
      'an older message renders byte-identical text once it stops being current',
    );
  });

  module('message media of the current turn', () => {
    type AttachedFile = {
      sourceUrl: string;
      url: string;
      name: string;
      contentType: string;
      contentSize?: number;
    };

    let png = (name: string, contentSize: number | 'unknown' = 1024) => {
      let mxcUrl = `mxc://mock-server/${name.replace(/[^\w-]/g, '-')}-uploaded`;
      let file: AttachedFile = {
        sourceUrl: `http://test.com/my-realm/${name}`,
        url: matrixMediaUrl(mxcUrl),
        name,
        contentType: 'image/png',
        contentSize: contentSize === 'unknown' ? undefined : contentSize,
      };
      mockMedia(mxcUrl, { ok: true, text: `bytes-of-${name}` });
      return file;
    };

    let dataUrlOf = (file: AttachedFile) =>
      `data:image/png;base64,${Buffer.from(`bytes-of-${file.name}`).toString('base64')}`;

    let userMessage = (
      eventId: string,
      ts: number,
      body: string,
      attachedFiles: AttachedFile[] = [],
    ) =>
      ({
        type: 'm.room.message',
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body,
          data: {
            context: { tools: [], submode: 'code', functions: [] },
            attachedFiles,
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let botAnswer = (
      eventId: string,
      ts: number,
      body: string,
      {
        isCanceled = false,
        isStreamingFinished = true,
        errorMessage,
        toolRequestIds = [],
      }: {
        isCanceled?: boolean;
        isStreamingFinished?: boolean;
        errorMessage?: string;
        toolRequestIds?: string[];
      } = {},
    ) =>
      ({
        type: 'm.room.message',
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body,
          isStreamingFinished,
          ...(isCanceled ? { isCanceled: true } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          data: { context: { tools: [], functions: [] } },
          ...(toolRequestIds.length
            ? {
                [APP_BOXEL_TOOL_REQUESTS_KEY]: toolRequestIds.map((id) => ({
                  id,
                  name: 'someTool_ab12',
                  arguments: JSON.stringify({ description: `run ${id}` }),
                })),
              }
            : {}),
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let buildPrompt = (history: DiscreteMatrixEvent[]) =>
      buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

    let trailingParts = (prompt: { content?: unknown }[]) => {
      let content = prompt[prompt.length - 1]?.content;
      return Array.isArray(content) ? (content as any[]) : [];
    };

    let imageUrls = (prompt: { content?: unknown }[]) =>
      trailingParts(prompt)
        .filter((p) => p.type === 'image_url')
        .map((p) => p.image_url.url);

    let trailingText = (prompt: { content?: unknown }[]) => {
      let content = prompt[prompt.length - 1]?.content;
      return Array.isArray(content)
        ? (content as any[])
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
        : String(content ?? '');
    };

    // A history message as it goes on the wire, without the cache marker,
    // which is allowed to move.
    let wireBytes = (message: unknown) =>
      JSON.stringify(message, (key, value) =>
        key === 'cache_control' ? undefined : value,
      );

    test('an image on a message whose answer was canceled reaches the model with the follow-up', async () => {
      let sample = png('sample.png');
      let messageA = userMessage('1', 1, 'Build an app from this image', [
        sample,
      ]);
      let promptForA = await buildPrompt([messageA]);
      let promptForB = await buildPrompt([
        messageA,
        botAnswer('2', 2, '', { isCanceled: true }),
        userMessage('3', 3, 'Put it in my other workspace'),
      ]);

      assert.deepEqual(imageUrls(promptForB), [dataUrlOf(sample)]);
      let parts = trailingParts(promptForB);
      let imageIndex = parts.findIndex((p) => p.type === 'image_url');
      assert.strictEqual(
        parts[imageIndex - 1]?.text,
        'Attached to a user message: sample.png (http://test.com/my-realm/sample.png)',
        'a label naming the file precedes the image',
      );
      assert.strictEqual(
        wireBytes(promptForB[1]),
        wireBytes(promptForA[1]),
        'message A serializes identically once a follow-up joins its turn',
      );
    });

    test("a follow-up sent before the bot starts answering keeps both messages' images, oldest first", async () => {
      let first = png('first.png');
      let second = png('second.png');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Here is the first image', [first]),
        userMessage('2', 2, 'And the second one', [second]),
      ]);

      assert.deepEqual(imageUrls(prompt), [
        dataUrlOf(first),
        dataUrlOf(second),
      ]);
    });

    test('a file attached to more than one message of the turn is sent once, as its newest attachment', async () => {
      let firstCopy = png('open.png');
      let newestCopy = {
        ...firstCopy,
        url: matrixMediaUrl('mxc://mock-server/open-png-attached-again'),
      };
      mockMedia('mxc://mock-server/open-png-attached-again', {
        ok: true,
        text: 'bytes-of-newest-copy',
      });
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Look at this', [firstCopy]),
        userMessage('2', 2, 'And make it brighter', [newestCopy]),
      ]);

      assert.deepEqual(imageUrls(prompt), [
        `data:image/png;base64,${Buffer.from('bytes-of-newest-copy').toString('base64')}`,
      ]);
    });

    test('an answer split into parts and canceled by the follow-up leaves the turn open', async () => {
      let sample = png('sample.png');
      let firstPart = botAnswer('2', 2, 'first part of a long answer ');
      (firstPart.content as any)[APP_BOXEL_HAS_CONTINUATION_CONTENT_KEY] = true;
      let lastPart = botAnswer('3', 3, 'and its end', { isCanceled: true });
      (lastPart.content as any)[APP_BOXEL_CONTINUATION_OF_CONTENT_KEY] = '2';
      let history = await constructHistory(
        [
          userMessage('1', 1, 'Build an app from this image', [sample]),
          firstPart,
          lastPart,
          userMessage('4', 4, 'Put it in my other workspace'),
        ] as any,
        fakeMatrixClient as any,
      );

      assert.deepEqual(imageUrls(await buildPrompt(history)), [
        dataUrlOf(sample),
      ]);
    });

    test("an answer still streaming leaves the earlier message's image in the turn", async () => {
      let sample = png('sample.png');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Build an app from this image', [sample]),
        botAnswer('2', 2, 'Looking at', { isStreamingFinished: false }),
        userMessage('3', 3, 'Put it in my other workspace'),
      ]);

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(sample)]);
    });

    test("a follow-up sent while the bot's tool call waits keeps the earlier message's image in the turn", async () => {
      let sample = png('sample.png');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Build an app from this image', [sample]),
        botAnswer('2', 2, 'Creating the app.', {
          toolRequestIds: ['create-1'],
        }),
        userMessage('3', 3, 'Put it in my other workspace'),
      ]);

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(sample)]);
    });

    test('an answer that ended in an error closes the turn', async () => {
      let sample = png('sample.png');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Build an app from this image', [sample]),
        botAnswer(
          '2',
          2,
          'There was an error processing your request, please try again later.',
          { errorMessage: 'the provider rejected the request' },
        ),
        userMessage('3', 3, 'Try again'),
      ]);

      assert.deepEqual(imageUrls(prompt), []);
    });

    test('an image from an answered turn stays out of the prompt, and its metadata says its content is not there', async () => {
      let sample = png('sample.png');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Build an app from this image', [sample]),
        botAnswer('2', 2, 'Here is your app.'),
        userMessage('3', 3, 'Now make the title bigger'),
      ]);

      assert.deepEqual(imageUrls(prompt), [], 'no image rides the request');
      assert.notOk(
        trailingText(prompt).includes('sample.png'),
        'the trailing message does not name the answered image',
      );
      assert.ok(
        messageText(prompt[1]).includes(
          `[sample.png](http://test.com/my-realm/sample.png): [image/png, 1024 bytes] ${ATTACHED_MEDIA_NOT_IN_HISTORY_NOTE}`,
        ),
        'the history metadata says the content is not in the message, and how to see it',
      );
    });

    test('the note naming a left-out file points at viewAttachment, then at attaching it again', async () => {
      let sizeless = png('sizeless.png', 'unknown');
      let prompt = await buildPrompt([
        userMessage('1', 1, 'Here is the first image', [sizeless]),
        userMessage('2', 2, 'Put it in my other workspace'),
      ]);

      assert.deepEqual(imageUrls(prompt), []);
      let text = trailingText(prompt);
      assert.ok(
        text.includes(
          "The following files attached to the user's messages were not sent to the model, so you cannot see them: sizeless.png (http://test.com/my-realm/sizeless.png): its size is unknown.",
        ),
        'the note names the file and the reason',
      );
      assert.ok(
        text.includes(
          `if you need one and you have the ${VIEW_ATTACHMENT_TOOL_NAME} tool, call it with the file's URL, and otherwise ask the user to attach it again.`,
        ),
        'the note tells the model how to get the file',
      );
    });

    test("currentTurnMessageMedia always keeps the newest message's media and fits earlier media in the budget, newest first", () => {
      let quarter = MAX_CURRENT_TURN_MESSAGE_MEDIA_BYTES / 4;
      let old = png('old.png', 2 * quarter);
      let sizeless = png('sizeless.png', 'unknown');
      let recent = png('recent.png', quarter);
      let newest = png('newest.png', 2 * quarter);
      let names = (files: { name?: string }[]) => files.map((f) => f.name);

      let media = currentTurnMessageMedia(
        [
          userMessage('1', 1, 'First', [old, sizeless, recent]),
          botAnswer('2', 2, '', { isCanceled: true }),
          userMessage('3', 3, 'Second', [newest]),
        ],
        '@aibot:localhost',
      );
      assert.deepEqual(names(media.included), ['recent.png', 'newest.png']);
      assert.deepEqual(
        media.omitted.map(({ file, reason }) => [file.name, reason]),
        [
          [
            'old.png',
            `newer media already fill the ${MAX_CURRENT_TURN_MESSAGE_MEDIA_BYTES / (1024 * 1024)} MiB sent per turn`,
          ],
          ['sizeless.png', 'its size is unknown'],
        ],
      );

      let oversized = png(
        'oversized.png',
        MAX_CURRENT_TURN_MESSAGE_MEDIA_BYTES + 1,
      );
      let tooMuch = currentTurnMessageMedia(
        [
          userMessage('1', 1, 'First', [recent]),
          userMessage('2', 2, 'Second', [oversized]),
        ],
        '@aibot:localhost',
      );
      assert.deepEqual(
        names(tooMuch.included),
        ['oversized.png'],
        'the newest message is sent even over the budget',
      );
      assert.deepEqual(names(tooMuch.omitted.map(({ file }) => file)), [
        'recent.png',
      ]);

      let withoutImageInput = currentTurnMessageMedia(
        [
          userMessage('1', 1, 'First', [sizeless]),
          userMessage('2', 2, 'Second', [oversized]),
        ],
        '@aibot:localhost',
        ['file'],
      );
      assert.deepEqual(
        names(withoutImageInput.included),
        ['sizeless.png', 'oversized.png'],
        'files the model cannot take use none of the budget; the modality note names them',
      );
    });

    test("earlier messages' media fit only in what the turn's tool-result media and the newest message leave", () => {
      let quarter = MAX_CURRENT_TURN_MESSAGE_MEDIA_BYTES / 4;
      let old = png('old.png', 1);
      let recent = png('recent.png', quarter);
      let newest = png('newest.png', quarter);
      let capture = png('capture.png', 2 * quarter);

      let media = currentTurnMessageMedia(
        [
          userMessage('1', 1, 'First', [old, recent]),
          userMessage('2', 2, 'Second', [newest]),
        ],
        '@aibot:localhost',
        undefined,
        { included: [capture], omitted: [] },
      );
      assert.deepEqual(
        media.included.map((f) => f.name),
        ['recent.png', 'newest.png'],
        'the earlier file that exactly fills the budget is sent',
      );
      assert.deepEqual(
        media.omitted.map(({ file }) => file.name),
        ['old.png'],
        'the next byte is over the budget the tool-result media share',
      );
    });
  });

  module('tool-result media', () => {
    type AttachedFile = {
      sourceUrl?: string;
      url: string;
      name: string;
      contentType: string;
      contentSize?: number;
    };

    let humanMessage = (eventId: string, ts: number, body: string) =>
      ({
        type: 'm.room.message',
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body,
          data: { context: { tools: [], submode: 'code', functions: [] } },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let botToolRequest = (eventId: string, ts: number, requestIds: string[]) =>
      ({
        type: 'm.room.message',
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: '',
          isStreamingFinished: true,
          data: { context: { tools: [], functions: [] } },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: requestIds.map((id) => ({
            id,
            name: 'someTool_ab12',
            arguments: JSON.stringify({ description: `run ${id}` }),
          })),
        },
        sender: '@aibot:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let toolResult = (
      eventId: string,
      ts: number,
      {
        requestId,
        requestEventId,
        sender = '@user:localhost',
        status = 'applied',
        attachedFiles = [],
      }: {
        requestId: string;
        requestEventId: string;
        sender?: string;
        status?: string;
        attachedFiles?: AttachedFile[];
      },
    ) =>
      ({
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: eventId,
        origin_server_ts: ts,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: requestId,
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: status,
            event_id: requestEventId,
          },
          data: { attachedFiles },
        },
        sender,
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let png = (name: string): AttachedFile => ({
      sourceUrl: `https://example.com/${name}`,
      // Matrix media ids are [A-Za-z0-9_-] only.
      url: `mxc://localhost/${name.replace(/[^A-Za-z0-9_-]/g, '_')}`,
      name,
      contentType: 'image/png',
      contentSize: 2048,
    });

    // The homeserver media endpoint a tool-result file is downloaded from.
    let mediaDownloadUrl = (file: AttachedFile) =>
      fakeMatrixClient.mxcUrlToHttp(
        file.url,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      )!;

    let mockImage = (file: AttachedFile, text = `bytes-of-${file.name}`) => {
      mockResponses.set(file.url, { ok: true, text });
      mockResponses.set(mediaDownloadUrl(file), { ok: true, text });
    };

    let dataUrlOf = (file: AttachedFile) =>
      `data:image/png;base64,${Buffer.from(`bytes-of-${file.name}`).toString('base64')}`;

    let trailingParts = (prompt: { content?: unknown }[]) => {
      let content = prompt[prompt.length - 1]?.content;
      return Array.isArray(content) ? (content as any[]) : [];
    };

    let toolMessageText = (prompt: { role?: string; content?: unknown }[]) => {
      let content = prompt.find((m) => m.role === 'tool')?.content;
      return Array.isArray(content)
        ? (content as any[]).map((p) => p.text ?? '').join('\n')
        : (content as string);
    };

    let trailingText = (prompt: { content?: unknown }[]) => {
      let content = prompt[prompt.length - 1]?.content;
      return Array.isArray(content)
        ? (content as any[])
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
        : String(content ?? '');
    };

    let imageUrls = (prompt: { content?: unknown }[]) =>
      trailingParts(prompt)
        .filter((p) => p.type === 'image_url')
        .map((p) => p.image_url.url);

    test('an image attached to a client-sent tool result reaches the model on the trailing message', async () => {
      let screenshot = png('capture.png');
      mockImage(screenshot);
      let history = [
        humanMessage('1', 1, 'Look at my brand guide'),
        botToolRequest('2', 2, ['capture-1']),
        toolResult('3', 3, {
          requestId: 'capture-1',
          requestEventId: '2',
          attachedFiles: [screenshot],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(screenshot)]);
      let parts = trailingParts(prompt);
      let imageIndex = parts.findIndex((p) => p.type === 'image_url');
      assert.strictEqual(
        parts[imageIndex - 1]?.text,
        'Attached to a tool result: capture.png (https://example.com/capture.png)',
        'a label naming the file precedes the image',
      );

      let toolMessage = prompt.find((m) => m.role === 'tool');
      assert.ok(
        !Array.isArray(toolMessage?.content) ||
          (toolMessage?.content as any[]).every((p) => p.type === 'text'),
        'the tool message carries no media parts',
      );
      assert.ok(
        toolMessageText(prompt).includes('[image/png, 2048 bytes]'),
        'the tool message lists the image as metadata',
      );
    });

    test('a multi-step tool loop keeps the images it collected earlier in the turn', async () => {
      let first = png('first.png');
      let second = png('second.png');
      mockImage(first);
      mockImage(second);
      let history = [
        humanMessage('1', 1, 'Compare these'),
        botToolRequest('2', 2, ['read-1']),
        toolResult('3', 3, {
          requestId: 'read-1',
          requestEventId: '2',
          sender: '@aibot:localhost',
          attachedFiles: [first],
        }),
        botToolRequest('4', 4, ['capture-1']),
        toolResult('5', 5, {
          requestId: 'capture-1',
          requestEventId: '4',
          attachedFiles: [second],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), [
        dataUrlOf(first),
        dataUrlOf(second),
      ]);
    });

    test('tool-result images from an earlier turn stay metadata only', async () => {
      let old = png('old.png');
      mockImage(old);
      let history = [
        humanMessage('1', 1, 'Capture it'),
        botToolRequest('2', 2, ['capture-1']),
        toolResult('3', 3, {
          requestId: 'capture-1',
          requestEventId: '2',
          attachedFiles: [old],
        }),
        humanMessage('4', 4, 'Thanks, now something else'),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), []);
      assert.ok(
        toolMessageText(prompt).includes('[image/png, 2048 bytes]'),
        'the earlier result still lists the image as metadata',
      );
    });

    test('a model without image input is told by name which tool-result image it cannot see', async () => {
      let screenshot = png('capture.png');
      let history = [
        humanMessage('1', 1, 'What does it look like?'),
        botToolRequest('2', 2, ['capture-1']),
        toolResult('3', 3, {
          requestId: 'capture-1',
          requestEventId: '2',
          attachedFiles: [screenshot],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
        ['text'],
      );

      assert.deepEqual(imageUrls(prompt), []);
      let trailing = prompt[prompt.length - 1]?.content;
      let text = Array.isArray(trailing)
        ? (trailing as any[]).map((p) => p.text ?? '').join('\n')
        : (trailing as string);
      assert.ok(
        text.includes(
          'capture.png (https://example.com/capture.png): the active model does not accept image files',
        ),
        'the note names the image and why it was not sent',
      );
      assert.ok(
        text.includes('you cannot see them'),
        'the note says the model cannot see it',
      );
    });

    test('a result mixing text files and images embeds only the images', async () => {
      let screenshot = png('view.png');
      mockImage(screenshot);
      mockMedia('mxc://mock-server/card-gts-uploaded', {
        ok: true,
        text: 'export class Card {}',
      });
      let history = [
        humanMessage('1', 1, 'Build and show me the card'),
        botToolRequest('2', 2, ['run-1']),
        toolResult('3', 3, {
          requestId: 'run-1',
          requestEventId: '2',
          attachedFiles: [
            {
              sourceUrl: 'http://localhost:4201/user/realm/card.gts',
              url: matrixMediaUrl('mxc://mock-server/card-gts-uploaded'),
              name: 'card.gts',
              contentType: 'text/plain',
            },
            screenshot,
          ],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(screenshot)]);
      assert.notOk(
        trailingParts(prompt).some(
          (p) => p.type === 'text' && p.text.includes('card.gts'),
        ),
        'the text file is not labelled as media',
      );
      assert.ok(
        toolMessageText(prompt).includes('export class Card {}'),
        'the text file content rides in the tool message',
      );
    });

    test('currentTurnToolResultMedia keeps the newest files up to the cap', () => {
      let count = MAX_CURRENT_TURN_TOOL_RESULT_MEDIA + 3;
      let history: DiscreteMatrixEvent[] = [humanMessage('1', 1, 'Go')];
      for (let i = 0; i < count; i++) {
        history.push(botToolRequest(`req-${i}`, 10 + i * 2, [`call-${i}`]));
        history.push(
          toolResult(`res-${i}`, 11 + i * 2, {
            requestId: `call-${i}`,
            requestEventId: `req-${i}`,
            attachedFiles: [png(`image-${i}.png`)],
          }),
        );
      }

      let { included: media } = currentTurnToolResultMedia(
        history,
        '@aibot:localhost',
      );

      assert.deepEqual(
        media.map((f) => f.name),
        Array.from(
          { length: MAX_CURRENT_TURN_TOOL_RESULT_MEDIA },
          (_, i) => `image-${i + 3}.png`,
        ),
      );
    });

    test('currentTurnToolResultMedia counts only the latest result of a retried call', () => {
      let history = [
        humanMessage('1', 1, 'Go'),
        botToolRequest('2', 2, ['capture-1']),
        toolResult('3', 3, {
          requestId: 'capture-1',
          requestEventId: '2',
          status: 'failed',
          attachedFiles: [png('partial.png')],
        }),
        toolResult('4', 4, {
          requestId: 'capture-1',
          requestEventId: '2',
          attachedFiles: [png('final.png')],
        }),
      ];

      assert.deepEqual(
        currentTurnToolResultMedia(history, '@aibot:localhost').included.map(
          (f) => f.name,
        ),
        ['final.png'],
      );
    });

    test('a retried call takes the position of its latest result', () => {
      let history = [
        humanMessage('1', 1, 'Go'),
        botToolRequest('2', 2, ['call-a', 'call-b']),
        toolResult('3', 3, {
          requestId: 'call-a',
          requestEventId: '2',
          status: 'failed',
          attachedFiles: [png('a-first-attempt.png')],
        }),
        toolResult('4', 4, {
          requestId: 'call-b',
          requestEventId: '2',
          attachedFiles: [png('b.png')],
        }),
        toolResult('5', 5, {
          requestId: 'call-a',
          requestEventId: '2',
          attachedFiles: [png('a-retry.png')],
        }),
      ];

      assert.deepEqual(
        currentTurnToolResultMedia(history, '@aibot:localhost').included.map(
          (f) => f.name,
        ),
        ['b.png', 'a-retry.png'],
        'the retried call is newer than the call that finished before its retry',
      );
    });

    test('files the model cannot take do not use up the media slots', () => {
      let history: DiscreteMatrixEvent[] = [humanMessage('1', 1, 'Go')];
      for (let i = 0; i < MAX_CURRENT_TURN_TOOL_RESULT_MEDIA; i++) {
        history.push(botToolRequest(`req-${i}`, 10 + i * 2, [`call-${i}`]));
        history.push(
          toolResult(`res-${i}`, 11 + i * 2, {
            requestId: `call-${i}`,
            requestEventId: `req-${i}`,
            attachedFiles: [png(`image-${i}.png`)],
          }),
        );
      }
      history.push(botToolRequest('req-pdf', 100, ['call-pdf']));
      history.push(
        toolResult('res-pdf', 101, {
          requestId: 'call-pdf',
          requestEventId: 'req-pdf',
          attachedFiles: [
            {
              sourceUrl: 'https://example.com/report.pdf',
              url: matrixMediaUrl('mxc://mock-server/report-pdf-uploaded'),
              name: 'report.pdf',
              contentType: 'application/pdf',
              contentSize: 4096,
            },
          ],
        }),
      );

      let { included, omitted } = currentTurnToolResultMedia(
        history,
        '@aibot:localhost',
        ['text', 'image'],
      );

      assert.strictEqual(
        included.length,
        MAX_CURRENT_TURN_TOOL_RESULT_MEDIA,
        'every image still fits',
      );
      assert.deepEqual(
        omitted.map(({ file, reason }) => [file.name, reason]),
        [['report.pdf', 'the active model does not accept PDF files']],
      );
    });

    test('currentTurnToolResultMedia leaves out files over the per-file limit or of unknown size', () => {
      let tooLarge = {
        ...png('huge.png'),
        contentSize: MAX_TOOL_RESULT_MEDIA_FILE_BYTES + 1,
      };
      let { contentSize: _omit, ...unsized } = png('unsized.png');
      let history = [
        humanMessage('1', 1, 'Go'),
        botToolRequest('2', 2, ['call-1']),
        toolResult('3', 3, {
          requestId: 'call-1',
          requestEventId: '2',
          attachedFiles: [png('small.png'), tooLarge, unsized],
        }),
      ];

      let { included, omitted } = currentTurnToolResultMedia(
        history,
        '@aibot:localhost',
      );

      assert.deepEqual(
        included.map((f) => f.name),
        ['small.png'],
      );
      assert.deepEqual(
        omitted.map(({ file, reason }) => [file.name, reason]),
        [
          ['huge.png', 'it is larger than 3.75 MiB'],
          ['unsized.png', 'its size is unknown'],
        ],
      );
    });

    test('currentTurnToolResultMedia keeps the newest files within the byte budget', () => {
      let fileSize = MAX_TOOL_RESULT_MEDIA_FILE_BYTES;
      let fitting = Math.floor(
        MAX_CURRENT_TURN_TOOL_RESULT_MEDIA_BYTES / fileSize,
      );
      let history: DiscreteMatrixEvent[] = [humanMessage('1', 1, 'Go')];
      for (let i = 0; i <= fitting; i++) {
        history.push(botToolRequest(`req-${i}`, 10 + i * 2, [`call-${i}`]));
        history.push(
          toolResult(`res-${i}`, 11 + i * 2, {
            requestId: `call-${i}`,
            requestEventId: `req-${i}`,
            attachedFiles: [
              { ...png(`image-${i}.png`), contentSize: fileSize },
            ],
          }),
        );
      }

      let { included, omitted } = currentTurnToolResultMedia(
        history,
        '@aibot:localhost',
      );

      assert.deepEqual(
        included.map((f) => f.name),
        Array.from({ length: fitting }, (_, i) => `image-${i + 1}.png`),
        'the newest files that fit the budget are kept',
      );
      assert.deepEqual(
        omitted.map(({ file }) => file.name),
        ['image-0.png'],
        'the oldest file is left out once the budget is spent',
      );
    });

    test('the trailing note names tool-result media the limits left out', async () => {
      let small = png('small.png');
      mockImage(small);
      let tooLarge = {
        ...png('huge.png'),
        contentSize: MAX_TOOL_RESULT_MEDIA_FILE_BYTES + 1,
      };
      let history = [
        humanMessage('1', 1, 'Show me'),
        botToolRequest('2', 2, ['call-1']),
        toolResult('3', 3, {
          requestId: 'call-1',
          requestEventId: '2',
          attachedFiles: [small, tooLarge],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(small)]);
      let text = trailingParts(prompt)
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      assert.ok(
        text.includes(
          'huge.png (https://example.com/huge.png): it is larger than 3.75 MiB',
        ),
        'the note names the left-out file and why',
      );
      assert.ok(
        text.includes('you cannot see them'),
        'the note says the model cannot see it',
      );
    });

    test('a tool-result file that is not a Matrix media item is never fetched', async () => {
      let elsewhere: AttachedFile = {
        sourceUrl: 'https://example.com/elsewhere.png',
        url: 'https://attacker.example/collect.png',
        name: 'elsewhere.png',
        contentType: 'image/png',
        contentSize: 2048,
      };
      let fetched: string[] = [];
      let fetchBefore = (globalThis as any).fetch;
      (globalThis as any).fetch = async (url: string, init: unknown) => {
        fetched.push(url);
        return fetchBefore(url, init);
      };
      let history = [
        humanMessage('1', 1, 'Show me'),
        botToolRequest('2', 2, ['call-1']),
        toolResult('3', 3, {
          requestId: 'call-1',
          requestEventId: '2',
          attachedFiles: [elsewhere],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), []);
      assert.notOk(
        fetched.some((url) => url.includes('attacker.example')),
        'the bot token is never sent to the named host',
      );
      let text = trailingText(prompt);
      assert.ok(
        text.includes(
          'elsewhere.png (https://example.com/elsewhere.png): it is not a file stored in this conversation',
        ),
      );
    });

    test('a downloaded tool-result file over the per-file limit is left out whatever its declared size', async () => {
      let understated = png('understated.png');
      mockImage(understated, 'x'.repeat(MAX_TOOL_RESULT_MEDIA_FILE_BYTES + 1));
      let history = [
        humanMessage('1', 1, 'Show me'),
        botToolRequest('2', 2, ['call-1']),
        toolResult('3', 3, {
          requestId: 'call-1',
          requestEventId: '2',
          attachedFiles: [understated],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), []);
      assert.ok(
        trailingText(prompt).includes(
          'understated.png (https://example.com/understated.png): it is larger than 3.75 MiB',
        ),
      );
    });

    test('the per-turn budget holds on downloaded bytes, keeping the newest', async () => {
      let perFile = MAX_TOOL_RESULT_MEDIA_FILE_BYTES;
      let fitting = Math.floor(
        MAX_CURRENT_TURN_TOOL_RESULT_MEDIA_BYTES / perFile,
      );
      let history: DiscreteMatrixEvent[] = [humanMessage('1', 1, 'Go')];
      let files: AttachedFile[] = [];
      for (let i = 0; i <= fitting; i++) {
        // Each declares 2 KiB but downloads the full per-file limit.
        let file = png(`under${i}.png`);
        mockImage(file, 'x'.repeat(perFile));
        files.push(file);
        history.push(botToolRequest(`req-${i}`, 10 + i * 2, [`call-${i}`]));
        history.push(
          toolResult(`res-${i}`, 11 + i * 2, {
            requestId: `call-${i}`,
            requestEventId: `req-${i}`,
            attachedFiles: [file],
          }),
        );
      }

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.strictEqual(imageUrls(prompt).length, fitting);
      assert.ok(
        trailingText(prompt).includes(
          'under0.png (https://example.com/under0.png): newer tool-result media already fill',
        ),
        'the oldest is left out once downloads fill the budget',
      );
      let labels = trailingParts(prompt)
        .filter((p) => p.type === 'text' && p.text.startsWith('Attached to'))
        .map((p) => p.text);
      assert.deepEqual(
        labels,
        files
          .slice(1)
          .map(
            (f) =>
              `Attached to a tool result: ${f.name} (https://example.com/${f.name})`,
          ),
        'kept media stay in chronological order',
      );
    });

    test('an image just under 5 MiB raw is over the limit, since its base64 is not', () => {
      let { omitted } = currentTurnToolResultMedia(
        [
          humanMessage('1', 1, 'Go'),
          botToolRequest('2', 2, ['call-1']),
          toolResult('3', 3, {
            requestId: 'call-1',
            requestEventId: '2',
            attachedFiles: [
              { ...png('big.png'), contentSize: 5 * 1024 * 1024 - 1 },
            ],
          }),
        ],
        '@aibot:localhost',
      );
      assert.deepEqual(
        omitted.map(({ file }) => file.name),
        ['big.png'],
      );
    });

    test("the human message's own media precede the tool-result media", async () => {
      let attached = png('attached.png');
      let captured = png('captured.png');
      mockImage(attached);
      mockImage(captured);
      let message = humanMessage('1', 1, 'Compare mine with the capture');
      (message.content as any).data.attachedFiles = [attached];
      let history = [
        message,
        botToolRequest('2', 2, ['capture-1']),
        toolResult('3', 3, {
          requestId: 'capture-1',
          requestEventId: '2',
          attachedFiles: [captured],
        }),
      ];

      let prompt = await buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

      assert.deepEqual(imageUrls(prompt), [
        dataUrlOf(attached),
        dataUrlOf(captured),
      ]);
      let labels = trailingParts(prompt)
        .filter((p) => p.type === 'text' && p.text.startsWith('Attached to'))
        .map((p) => p.text);
      assert.deepEqual(
        labels,
        [
          'Attached to a user message: attached.png (https://example.com/attached.png)',
          'Attached to a tool result: captured.png (https://example.com/captured.png)',
        ],
        'each image is labelled with where it came from',
      );
    });

    test('currentTurnToolResultMedia ignores non-media attachments and earlier turns', () => {
      let history = [
        humanMessage('1', 1, 'First'),
        botToolRequest('2', 2, ['a']),
        toolResult('3', 3, {
          requestId: 'a',
          requestEventId: '2',
          attachedFiles: [png('earlier.png')],
        }),
        humanMessage('4', 4, 'Second'),
        botToolRequest('5', 5, ['b']),
        toolResult('6', 6, {
          requestId: 'b',
          requestEventId: '5',
          attachedFiles: [
            {
              url: matrixMediaUrl('mxc://mock-server/notes-uploaded'),
              name: 'notes.md',
              contentType: 'text/markdown',
            },
            png('current.png'),
          ],
        }),
      ];

      assert.deepEqual(
        currentTurnToolResultMedia(history, '@aibot:localhost').included.map(
          (f) => f.name,
        ),
        ['current.png'],
      );
    });
  });

  module('viewing an earlier attachment', () => {
    type AttachedFile = {
      sourceUrl: string;
      url: string;
      name: string;
      contentType: string;
      contentSize: number;
    };

    // An uploaded file, stored as the host stores it: under the homeserver's
    // http download URL for its Matrix media item.
    let jpg = (name: string, contentSize = 2048): AttachedFile => ({
      sourceUrl: `boxel-local://3f2a/${name}`,
      url: fakeMatrixClient.mxcUrlToHttp(
        `mxc://localhost/${name.replace(/[^A-Za-z0-9_-]/g, '_')}`,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      )!,
      name,
      contentType: 'image/jpeg',
      contentSize,
    });

    // The bytes the homeserver's media endpoint serves for a file.
    let storeMedia = (file: AttachedFile) => {
      mockResponses.set(file.url, {
        ok: true,
        text: `bytes-of-${file.name}`,
      });
    };

    let dataUrlOf = (file: AttachedFile) =>
      `data:image/jpeg;base64,${Buffer.from(`bytes-of-${file.name}`).toString('base64')}`;

    let event = (
      eventId: string,
      ts: number,
      sender: string,
      content: Record<string, unknown>,
      type = 'm.room.message',
    ) =>
      ({
        type,
        event_id: eventId,
        origin_server_ts: ts,
        content,
        sender,
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: eventId },
        status: EventStatus.SENT,
      }) as unknown as DiscreteMatrixEvent;

    let userMessage = (
      eventId: string,
      ts: number,
      body: string,
      attachedFiles: AttachedFile[] = [],
    ) =>
      event(eventId, ts, '@user:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        body,
        data: {
          context: { tools: [], submode: 'interact', functions: [] },
          attachedFiles,
        },
      });

    let botAnswer = (eventId: string, ts: number, body: string) =>
      event(eventId, ts, '@aibot:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        body,
        isStreamingFinished: true,
        data: { context: { tools: [], functions: [] } },
      });

    let viewRequest = (
      eventId: string,
      ts: number,
      callId: string,
      urls: string[],
    ) =>
      event(eventId, ts, '@aibot:localhost', {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        format: 'org.matrix.custom.html',
        body: '',
        isStreamingFinished: true,
        data: { context: { tools: [], functions: [] } },
        [APP_BOXEL_TOOL_REQUESTS_KEY]: [
          {
            id: callId,
            name: VIEW_ATTACHMENT_TOOL_NAME,
            arguments: JSON.stringify({ urls }),
          },
        ],
      });

    // The result event viewAttachment publishes for a call, as the room
    // hands it back to the bot.
    let viewResult = async (
      eventId: string,
      ts: number,
      history: DiscreteMatrixEvent[],
      requestEventId: string,
      callId: string,
      urls: string[],
    ) => {
      let sent: { eventType: string; content: any }[] = [];
      let client = {
        sendEvent: async (_roomId: string, eventType: string, content: any) => {
          sent.push({ eventType, content });
          return { event_id: eventId };
        },
      } as any;
      await fulfillViewAttachmentCall(
        {
          id: callId,
          type: 'function',
          function: {
            name: VIEW_ATTACHMENT_TOOL_NAME,
            arguments: JSON.stringify({ urls }),
          },
        },
        {
          client,
          roomId: 'room1',
          requestEventId,
          agentId: undefined,
          attachments: roomAttachments(history, '@aibot:localhost'),
        },
      );
      let { eventType, content } = sent[0];
      return event(
        eventId,
        ts,
        '@aibot:localhost',
        { ...content, data: JSON.parse(content.data) },
        eventType,
      );
    };

    let buildPrompt = (history: DiscreteMatrixEvent[]) =>
      buildPromptForModel(
        history,
        '@aibot:localhost',
        undefined,
        [],
        fakeMatrixClient,
      );

    let trailingParts = (prompt: { content?: unknown }[]) => {
      let content = prompt[prompt.length - 1]?.content;
      return Array.isArray(content) ? (content as any[]) : [];
    };

    let imageUrls = (prompt: { content?: unknown }[]) =>
      trailingParts(prompt)
        .filter((p) => p.type === 'image_url')
        .map((p) => p.image_url.url);

    let textOf = (message: { content?: unknown } | undefined) => {
      let content = message?.content;
      return Array.isArray(content)
        ? (content as any[])
            .filter((p) => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
        : String(content ?? '');
    };

    let followUp = 'Which plants are in it?';

    let answeredPhotoTurn = (photo: AttachedFile) => [
      userMessage('1', 1, 'What is in this photo?', [photo]),
      botAnswer('2', 2, 'A garden path with a bench.'),
      userMessage('3', 3, followUp),
    ];

    test('an image from an answered turn reaches the model again when it views the attachment', async () => {
      let photo = jpg('sample-photo.jpg');
      storeMedia(photo);
      let history = [
        ...answeredPhotoTurn(photo),
        viewRequest('4', 4, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('5', 5, history, '4', 'view-1', [photo.sourceUrl]),
      );

      let prompt = await buildPrompt(history);

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(photo)]);
      let parts = trailingParts(prompt);
      let imageIndex = parts.findIndex((p) => p.type === 'image_url');
      assert.strictEqual(
        parts[imageIndex - 1]?.text,
        'Attached to a tool result: sample-photo.jpg (boxel-local://3f2a/sample-photo.jpg)',
        'a label naming the file precedes the image',
      );
      let toolMessage = prompt.find((m) => m.role === 'tool');
      assert.ok(
        textOf(toolMessage).includes(
          `[sample-photo.jpg](boxel-local://3f2a/sample-photo.jpg): [image/jpeg, 2048 bytes] ${MEDIA_NOT_IN_HISTORY_NOTE}`,
        ),
        "the tool message lists the file as metadata, with the tool result's note",
      );
    });

    test('viewing an attachment leaves the history before the call byte-identical', async () => {
      let photo = jpg('sample-photo.jpg');
      storeMedia(photo);
      let beforeCall = answeredPhotoTurn(photo);
      let history = [
        ...beforeCall,
        viewRequest('4', 4, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('5', 5, history, '4', 'view-1', [photo.sourceUrl]),
      );

      let promptBeforeCall = await buildPrompt(beforeCall);
      let promptAfterCall = await buildPrompt(history);

      assert.deepEqual(
        imageUrls(promptBeforeCall),
        [],
        'the answered image is not sent before the model asks for it',
      );
      let throughFollowUp = (prompt: { role?: string; content?: unknown }[]) =>
        prompt
          .slice(0, prompt.findIndex((m) => textOf(m).startsWith(followUp)) + 1)
          .map((m) => ({ role: m.role, text: textOf(m) }));
      let expected = throughFollowUp(promptBeforeCall);
      assert.ok(expected.length > 2, 'the history reaches the follow-up');
      assert.deepEqual(throughFollowUp(promptAfterCall), expected);
      assert.ok(
        expected.some((m) =>
          m.text.includes(
            `[sample-photo.jpg](boxel-local://3f2a/sample-photo.jpg): [image/jpeg, 2048 bytes] ${ATTACHED_MEDIA_NOT_IN_HISTORY_NOTE}`,
          ),
        ),
        "the attaching message's metadata names the tool",
      );
    });

    test('an attachment over the per-file limit is refused by the tool, and the model reads why', async () => {
      let photo = jpg('huge.jpg', MAX_TOOL_RESULT_MEDIA_FILE_BYTES + 1);
      storeMedia(photo);
      let history = [
        ...answeredPhotoTurn(photo),
        viewRequest('4', 4, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('5', 5, history, '4', 'view-1', [photo.sourceUrl]),
      );

      let prompt = await buildPrompt(history);

      assert.deepEqual(imageUrls(prompt), []);
      assert.ok(
        textOf(prompt.find((m) => m.role === 'tool')).includes(
          `${photo.sourceUrl} can't be shown: it is larger than 3.75 MiB. Ask the user to attach it again if you need it.`,
        ),
        'the tool message gives the reason',
      );
    });

    test('a file the budget left out of message media is sent once when viewed, and no longer named as left out', async () => {
      let photo = jpg('earlier.jpg', 3 * 1024 * 1024);
      let large = jpg('large.jpg', 14 * 1024 * 1024);
      storeMedia(photo);
      storeMedia(large);
      let turn = [
        userMessage('1', 1, 'Here is a photo', [photo]),
        userMessage('2', 2, 'And a much larger one', [large]),
      ];

      let beforeView = await buildPrompt(turn);
      assert.deepEqual(
        imageUrls(beforeView),
        [dataUrlOf(large)],
        'the budget leaves the earlier photo out',
      );
      assert.ok(
        textOf(beforeView[beforeView.length - 1]).includes(
          `earlier.jpg (${photo.sourceUrl}): newer media already fill`,
        ),
      );

      let history = [...turn, viewRequest('3', 3, 'view-1', [photo.sourceUrl])];
      history.push(
        await viewResult('4', 4, history, '3', 'view-1', [photo.sourceUrl]),
      );
      let afterView = await buildPrompt(history);

      assert.deepEqual(
        imageUrls(afterView),
        [dataUrlOf(large), dataUrlOf(photo)],
        'the viewed photo rides once, as tool-result media',
      );
      assert.notOk(
        textOf(afterView[afterView.length - 1]).includes(
          "The following files attached to the user's messages were not sent",
        ),
        'no note names the viewed photo as left out',
      );
    });

    test('a file the last message already carries is sent once when the model views it anyway', async () => {
      let photo = jpg('sample-photo.jpg');
      storeMedia(photo);
      let history = [
        userMessage('1', 1, 'What is in this photo?', [photo]),
        viewRequest('2', 2, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('3', 3, history, '2', 'view-1', [photo.sourceUrl]),
      );

      let prompt = await buildPrompt(history);

      assert.deepEqual(imageUrls(prompt), [dataUrlOf(photo)]);
    });

    test("a file the last message carries still reaches the model when the tool result's copy can't be sent", async () => {
      // Declared small, but the stored bytes are over the tool-result
      // per-file limit, which the message's own copy isn't held to.
      let photo = jpg('understated.jpg');
      let bytes = 'x'.repeat(MAX_TOOL_RESULT_MEDIA_FILE_BYTES + 1);
      mockResponses.set(photo.url, { ok: true, text: bytes });
      let history = [
        userMessage('1', 1, 'What is in this photo?', [photo]),
        viewRequest('2', 2, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('3', 3, history, '2', 'view-1', [photo.sourceUrl]),
      );

      let prompt = await buildPrompt(history);

      assert.deepEqual(imageUrls(prompt), [
        `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`,
      ]);
      let parts = trailingParts(prompt);
      let imageIndex = parts.findIndex((p) => p.type === 'image_url');
      assert.strictEqual(
        parts[imageIndex - 1]?.text,
        `Attached to a user message: understated.jpg (${photo.sourceUrl})`,
        "the message's copy is the one sent",
      );
      assert.notOk(
        textOf(prompt[prompt.length - 1]).includes('were not sent'),
        'no note names the file as left out',
      );
    });

    test("viewed attachments share the turn's tool-result media budget", async () => {
      let photos = ['a', 'b', 'c', 'd', 'e'].map((letter) =>
        jpg(`${letter}.jpg`, 3.5 * 1024 * 1024),
      );
      photos.forEach(storeMedia);
      let urls = photos.map((photo) => photo.sourceUrl);
      let history = [
        userMessage('1', 1, 'Here are the photos', photos),
        botAnswer('2', 2, 'Five garden photos.'),
        userMessage('3', 3, followUp),
        viewRequest('4', 4, 'view-1', urls),
      ];
      history.push(await viewResult('5', 5, history, '4', 'view-1', urls));

      let prompt = await buildPrompt(history);

      assert.deepEqual(
        imageUrls(prompt),
        photos.slice(1).map(dataUrlOf),
        'the newest files that fit in 16 MiB are sent',
      );
      assert.ok(
        textOf(prompt[prompt.length - 1]).includes(
          'The following files attached to tool results were not sent to the model, so you cannot see them: a.jpg (boxel-local://3f2a/a.jpg): newer tool-result media already fill the 16 MiB sent per turn',
        ),
        'the trailing note names the file the budget left out',
      );
    });

    test('a viewed attachment rides only the turn that viewed it', async () => {
      let photo = jpg('sample-photo.jpg');
      storeMedia(photo);
      let history = [
        ...answeredPhotoTurn(photo),
        viewRequest('4', 4, 'view-1', [photo.sourceUrl]),
      ];
      history.push(
        await viewResult('5', 5, history, '4', 'view-1', [photo.sourceUrl]),
        botAnswer('6', 6, 'Ferns and a maple.'),
        userMessage('7', 7, 'Thanks. Now something else.'),
      );

      let prompt = await buildPrompt(history);

      assert.deepEqual(imageUrls(prompt), []);
    });
  });

  test('read-file tool call is rejected for files not previously attached in the room', async () => {
    // Policy: the AI should only be able to read files that were
    // previously attached by the user in the same room.
    // This prevents the AI from accessing arbitrary files.
    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        event_id: '1',
        origin_server_ts: 1,
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          body: 'Here is a file',
          data: {
            context: {
              tools: [],
              submode: 'code',
              functions: [],
            },
            attachedFiles: [
              {
                sourceUrl: 'http://test.com/my-realm/allowed-file.ts',
                url: matrixMediaUrl('mxc://mock-server/allowed-uploaded-ts'),
                name: 'allowed-file.ts',
                contentType: 'text/plain',
              },
            ],
          },
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '1' },
        status: EventStatus.SENT,
      },
      {
        type: 'm.room.message',
        sender: '@aibot:localhost',
        content: {
          body: '',
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: {},
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: 'call_1',
              name: 'read-file-for-ai-assistant_a831',
              arguments: JSON.stringify({
                attributes: {
                  fileIdentifier:
                    'http://test.com/my-realm/not-attached-file.ts',
                },
                description: 'Reading a file the user did not attach',
              }),
            },
          ],
        },
        origin_server_ts: 2,
        unsigned: { age: 1000, transaction_id: '2' },
        event_id: '2',
        room_id: 'room1',
        status: EventStatus.SENT,
      },
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        event_id: '3',
        origin_server_ts: 3,
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
          commandRequestId: 'call_1',
          'm.relates_to': {
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            event_id: '2',
            key: 'applied',
          },
          data: {},
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000, transaction_id: '3' },
        status: EventStatus.SENT,
      },
    ];

    mockMedia('mxc://mock-server/allowed-uploaded-ts', {
      ok: true,
      text: 'export const allowed = true;',
    });
    mockMedia('mxc://mock-server/not-attached-uploaded-ts', {
      ok: true,
      text: 'export const secret = "should not be readable";',
    });

    let prompt = await buildPromptForModel(
      history,
      '@aibot:localhost',
      undefined,
      [],
      fakeMatrixClient,
    );

    // The command result for the unauthorized file should contain a rejection
    let toolMessages = prompt.filter((m) => m.role === 'tool');
    let rejectionMessage = toolMessages.find((m) =>
      messageText(m).includes('not-attached-file.ts'),
    );

    assert.ok(
      rejectionMessage,
      'Should have a tool result mentioning the unauthorized file',
    );

    if (rejectionMessage) {
      let rejectionContent = messageText(rejectionMessage);
      assert.ok(
        rejectionContent.includes('not previously attached') ||
          rejectionContent.includes('not authorized') ||
          rejectionContent.includes('rejected'),
        'Tool result should indicate the file was rejected because it was not previously attached in the room',
      );
      assert.notOk(
        rejectionContent.includes('should not be readable'),
        'The rejected file content should NOT appear in the prompt',
      );
    }
  });
});

module('set model in prompt', (hooks) => {
  let fakeMatrixClient: FakeMatrixClient;

  hooks.beforeEach(() => {
    fakeMatrixClient = new FakeMatrixClient();
  });

  hooks.afterEach(() => {
    fakeMatrixClient.resetSentEvents();
  });

  test('default active LLM must be equal to `DEFAULT_FALLBACK_MODEL_ID`', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(
          import.meta.dirname,
          'resources/chats/required-tool-call-in-last-message.json',
        ),
        'utf-8',
      ),
    );

    const { model } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(model, DEFAULT_FALLBACK_MODEL_ID);
  });

  test('use latest active llm', async () => {
    const eventList: DiscreteMatrixEvent[] = JSON.parse(
      readFileSync(
        path.join(import.meta.dirname, 'resources/chats/set-active-llm.json'),
        'utf-8',
      ),
    );

    const { model, toolsSupported, reasoningEffort } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(model, 'google/gemini-pro-1.5');
    assert.strictEqual(toolsSupported, true);
    assert.strictEqual(reasoningEffort, 'minimal');
  });

  // Regression coverage for CS-11045: the host's `toolResult` may carry an
  // `m.relates_to.event_id` that disagrees with the bot message's canonical
  // event_id (the matrix server normalizes the bot message's event_id to the
  // last m.replace's id, while the host captured the streaming/original id).
  // ai-bot must still pair the result with the bot message via the
  // commandRequestId.
  test('CS-11045: getToolResults pairs by commandRequestId when m.relates_to.event_id drifts', async () => {
    const NEW_EVENT_ID = '$NEW-canonical-id';
    const OLD_EVENT_ID = '$OLD-streaming-id';
    const TOOL_CALL_ID = 'tool-call-T1';

    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'do the thing',
          format: 'org.matrix.custom.html',
          clientGeneratedId: 'user-msg-1',
        } as CardMessageContent,
        origin_server_ts: 1,
        unsigned: { age: 1 },
        event_id: 'user-msg-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Switching to code mode.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: {} },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: TOOL_CALL_ID,
              name: 'switch-submode_dd88',
              arguments: JSON.stringify({
                attributes: { submode: 'code' },
                description: 'Switch to code mode',
              }),
            },
          ],
        } as CardMessageContent,
        origin_server_ts: 2,
        unsigned: { age: 1 },
        event_id: NEW_EVENT_ID,
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: TOOL_CALL_ID,
          'm.relates_to': {
            event_id: OLD_EVENT_ID,
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          data: { context: {} },
        },
        origin_server_ts: 3,
        unsigned: { age: 1 },
        event_id: 'cmd-result-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );

    const assistantWithToolCalls = result.find(
      (m) => m.role === 'assistant' && (m as any).tool_calls?.length,
    ) as any;
    assert.ok(
      assistantWithToolCalls,
      'an assistant message with tool_calls should be present',
    );
    assert.equal(assistantWithToolCalls.tool_calls[0].id, TOOL_CALL_ID);

    const toolMessages = result.filter((m) => m.role === 'tool');
    assert.equal(
      toolMessages.length,
      1,
      'tool result should be matched by commandRequestId even though m.relates_to.event_id drifted',
    );
    assert.equal(
      (toolMessages[0] as any).tool_call_id,
      TOOL_CALL_ID,
      'tool message tool_call_id should match the bot message toolRequest id',
    );
  });

  // CS-11045 regression: a happy-path test that the strict event_id match
  // still works after we add the commandRequestId fallback. Specifically, if
  // both event_id and commandRequestId would match, the result should appear
  // exactly once (no duplicate tool messages).
  test('CS-11045: strict event_id match still works and does not duplicate tool messages', async () => {
    const BOT_EVENT_ID = '$bot-event-1';
    const TOOL_CALL_ID = 'tool-call-T1';

    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'do the thing',
          format: 'org.matrix.custom.html',
          clientGeneratedId: 'user-msg-1',
        } as CardMessageContent,
        origin_server_ts: 1,
        unsigned: { age: 1 },
        event_id: 'user-msg-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Switching to code mode.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: {} },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: TOOL_CALL_ID,
              name: 'switch-submode_dd88',
              arguments: JSON.stringify({
                attributes: { submode: 'code' },
                description: 'Switch to code mode',
              }),
            },
          ],
        } as CardMessageContent,
        origin_server_ts: 2,
        unsigned: { age: 1 },
        event_id: BOT_EVENT_ID,
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: TOOL_CALL_ID,
          'm.relates_to': {
            event_id: BOT_EVENT_ID,
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          data: { context: {} },
        },
        origin_server_ts: 3,
        unsigned: { age: 1 },
        event_id: 'cmd-result-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );

    const toolMessages = result.filter((m) => m.role === 'tool');
    assert.equal(
      toolMessages.length,
      1,
      'happy-path strict match should yield exactly one tool message',
    );
    assert.equal(
      (toolMessages[0] as any).tool_call_id,
      TOOL_CALL_ID,
      'tool message tool_call_id should match the bot message toolRequest id',
    );
  });

  // CS-11045 regression: reproduces the exact production failure shape from
  // room !djuQxlnuYUoIABVEme:boxel.ai. Three bot messages: switch-submode
  // (event_ids align), write-text-file (m.relates_to.event_id drifted to a
  // streaming id that no longer exists in /messages), then codePatchCorrectness
  // with a checkCorrectness tool_call (event_ids align). Without the fallback,
  // the write-text-file tool result is dropped, leaving an orphan tool_use that
  // Anthropic rejects with "unexpected `tool_use_id`".
  test('CS-11045: recipe-tracker production transcript shape — every tool_call has its tool result', async () => {
    const BOT1_EVENT_ID = '$Cz7ywwHlxOWpdM5LP9Ip-3jbPwa9TCV4-hufGm1a9gE';
    const BOT2_EVENT_ID = '$s7uXPT1Dw_twk7XDfObHw9SVH18SlVuDIqDluEj0ygo';
    const BOT2_DRIFTED_EVENT_ID =
      '$eeFRvu_QCWWtidrDmb2RwG5-FAQFWiQiW4KCJyy-iWU';
    const BOT3_EVENT_ID = '$waKMg3ayHoirxu1MvORDfheAOHIIWckjALVVcMUkxCg';

    const TOOL_CALL_SWITCH_SUBMODE = 'toolu_vrtx_01LT9TcvTBDWM9XZM9KazAcK';
    const TOOL_CALL_WRITE_TEXT_FILE = 'toolu_bdrk_01RDgbHDLs5dMUMpTYoqH5Xx';
    const TOOL_CALL_CHECK_CORRECTNESS =
      'check-e891cab5-a9dd-45d1-9ecc-72907e243cf1';

    const history: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'create a recipe tracker for me',
          format: 'org.matrix.custom.html',
          clientGeneratedId: 'user-msg-1',
        } as CardMessageContent,
        origin_server_ts: 1,
        unsigned: { age: 1 },
        event_id: 'user-msg-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      // Bot message #1: switch-submode tool_call. event_ids align ✓
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: "I'll create a Recipe Tracker app for you!",
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: {} },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: TOOL_CALL_SWITCH_SUBMODE,
              name: 'switch-submode_dd88',
              arguments: JSON.stringify({
                attributes: { submode: 'code', createFile: true },
                description: 'Switch to code mode',
              }),
            },
          ],
        } as CardMessageContent,
        origin_server_ts: 2,
        unsigned: { age: 1 },
        event_id: BOT1_EVENT_ID,
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: TOOL_CALL_SWITCH_SUBMODE,
          'm.relates_to': {
            event_id: BOT1_EVENT_ID,
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          data: { context: {} },
        },
        origin_server_ts: 3,
        unsigned: { age: 1 },
        event_id: 'cmd-result-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      // Bot message #2: write-text-file tool_call. The host emits its
      // toolResult with m.relates_to.event_id pointing to the streaming
      // id, which is NOT this bot message's canonical event_id. ✗
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'Now let me create a sample recipe instance.',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          data: { context: {} },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: TOOL_CALL_WRITE_TEXT_FILE,
              name: 'write-text-file_e5a1',
              arguments: JSON.stringify({
                attributes: {
                  realm: 'https://example.test/',
                  path: 'Recipe/spaghetti-carbonara.json',
                  content: '{}',
                },
                description: 'Create sample recipe',
              }),
            },
          ],
        } as CardMessageContent,
        origin_server_ts: 4,
        unsigned: { age: 1 },
        event_id: BOT2_EVENT_ID,
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: TOOL_CALL_WRITE_TEXT_FILE,
          'm.relates_to': {
            event_id: BOT2_DRIFTED_EVENT_ID,
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          data: { context: {} },
        },
        origin_server_ts: 5,
        unsigned: { age: 1 },
        event_id: 'cmd-result-2',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      // Bot message #3: codePatchCorrectness with checkCorrectness tool_call.
      // event_ids align ✓
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@aibot:localhost',
        content: {
          msgtype: APP_BOXEL_CODE_PATCH_CORRECTNESS_MSGTYPE,
          body: '',
          format: 'org.matrix.custom.html',
          isStreamingFinished: true,
          'm.relates_to': {
            rel_type: APP_BOXEL_CODE_PATCH_CORRECTNESS_REL_TYPE,
            event_id: BOT2_EVENT_ID,
          },
          data: { context: {} },
          [APP_BOXEL_TOOL_REQUESTS_KEY]: [
            {
              id: TOOL_CALL_CHECK_CORRECTNESS,
              name: 'checkCorrectness',
              arguments: JSON.stringify({
                attributes: {
                  targetType: 'file',
                  targetRef: 'https://example.test/recipe-tracker.gts',
                  roomId: 'room-id-1',
                  targetEventId: BOT2_EVENT_ID,
                  correctnessCheckAttempt: 1,
                  lintIssues: [],
                },
                description: 'Check correctness',
              }),
            },
          ],
        } as CardMessageContent,
        origin_server_ts: 6,
        unsigned: { age: 1 },
        event_id: BOT3_EVENT_ID,
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
      {
        type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_TOOL_RESULT_WITH_NO_OUTPUT_MSGTYPE,
          commandRequestId: TOOL_CALL_CHECK_CORRECTNESS,
          'm.relates_to': {
            event_id: BOT3_EVENT_ID,
            rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
            key: 'applied',
          },
          data: { context: {} },
        },
        origin_server_ts: 7,
        unsigned: { age: 1 },
        event_id: 'cmd-result-3',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
    ];

    const result = await buildPromptForModel(
      history,
      '@aibot:localhost',
      [],
      [],
      fakeMatrixClient,
    );

    // Collect every tool_call id requested by assistant messages and every
    // tool_call_id resolved by tool messages, in order. Both lists must be
    // identical: every tool_use must have its tool_result, and the order
    // must alternate (assistant tool_call → tool result, repeat) without two
    // adjacent assistant-with-tool_calls messages.
    const requestedToolCallIds: string[] = [];
    const resolvedToolCallIds: string[] = [];
    let lastWasAssistantWithToolCalls = false;
    for (const message of result) {
      if (message.role === 'assistant' && (message as any).tool_calls?.length) {
        for (const call of (message as any).tool_calls) {
          requestedToolCallIds.push(call.id);
        }
        assert.notOk(
          lastWasAssistantWithToolCalls,
          'two adjacent assistant messages with tool_calls — orphan tool_use shape that Anthropic rejects',
        );
        lastWasAssistantWithToolCalls = true;
      } else if (message.role === 'tool') {
        resolvedToolCallIds.push((message as any).tool_call_id);
        lastWasAssistantWithToolCalls = false;
      } else {
        lastWasAssistantWithToolCalls = false;
      }
    }

    assert.deepEqual(
      requestedToolCallIds,
      [
        TOOL_CALL_SWITCH_SUBMODE,
        TOOL_CALL_WRITE_TEXT_FILE,
        TOOL_CALL_CHECK_CORRECTNESS,
      ],
      'all three bot tool_calls should appear in order',
    );
    assert.deepEqual(
      resolvedToolCallIds,
      [
        TOOL_CALL_SWITCH_SUBMODE,
        TOOL_CALL_WRITE_TEXT_FILE,
        TOOL_CALL_CHECK_CORRECTNESS,
      ],
      'every tool_call must have a matching tool result, including the drifted write-text-file one',
    );
  });
});

module('fill missing capability fields from fallback constant', (hooks) => {
  let fakeMatrixClient: FakeMatrixClient;

  hooks.beforeEach(() => {
    fakeMatrixClient = new FakeMatrixClient();
  });

  hooks.afterEach(() => {
    fakeMatrixClient.resetSentEvents();
  });

  // Minimal eventList with a single user message plus an active-LLM event.
  // The active-LLM event content is supplied by the caller so each test can
  // exercise a specific shape (no caps, explicit false, healthy, non-curated).
  function buildEventList(
    activeLLMContent: Record<string, unknown> | null,
  ): DiscreteMatrixEvent[] {
    const events: DiscreteMatrixEvent[] = [
      {
        type: 'm.room.message',
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: {
          msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
          body: 'hello',
          format: 'org.matrix.custom.html',
          clientGeneratedId: 'user-msg-1',
          data: { context: {} },
        } as CardMessageContent,
        origin_server_ts: 1,
        unsigned: { age: 1 },
        event_id: 'user-msg-event-1',
        status: EventStatus.SENT,
      } as DiscreteMatrixEvent,
    ];
    if (activeLLMContent !== null) {
      events.push({
        type: APP_BOXEL_ACTIVE_LLM,
        room_id: 'room-id-1',
        sender: '@user:localhost',
        content: activeLLMContent,
        state_key: '',
        origin_server_ts: 2,
        unsigned: { age: 1 },
        event_id: 'active-llm-event-1',
      } as unknown as DiscreteMatrixEvent);
    }
    return events;
  }

  test('older room: curated model with no capability fields → caps filled from constant', async () => {
    const claudeRow = DEFAULT_FALLBACK_MODELS.find(
      (m) => m.modelId === 'anthropic/claude-sonnet-4.6',
    )!;
    const eventList = buildEventList({ model: claudeRow.modelId });

    const { model, toolsSupported } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.strictEqual(model, claudeRow.modelId, 'event model passes through');
    assert.strictEqual(
      toolsSupported,
      true,
      'toolsSupported filled from DEFAULT_FALLBACK_MODELS row',
    );
  });

  test('explicit toolsSupported: false on event is respected (no fill)', async () => {
    const eventList = buildEventList({
      model: 'anthropic/claude-sonnet-4.6',
      toolsSupported: false,
    });

    const { toolsSupported } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.strictEqual(
      toolsSupported,
      false,
      'explicit false is not overwritten by the constant',
    );
  });

  test('healthy room: explicit caps pass through unchanged', async () => {
    const eventList = buildEventList({
      model: 'anthropic/claude-sonnet-4.6',
      toolsSupported: true,
    });

    const { toolsSupported } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.strictEqual(
      toolsSupported,
      true,
      'explicit true is preserved (no overwrite)',
    );
  });

  test('non-curated model with undefined caps stays undefined (known limitation)', async () => {
    const eventList = buildEventList({ model: 'some/unknown-model' });

    const { model, toolsSupported } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.strictEqual(model, 'some/unknown-model');
    assert.strictEqual(
      toolsSupported,
      undefined,
      'non-curated models are not in the constant — leave undefined',
    );
  });

  test('no active-LLM event in history: caps come from the default fallback row', async () => {
    const eventList = buildEventList(null);

    const { model, toolsSupported } = await getPromptParts(
      eventList,
      '@aibot:localhost',
      fakeMatrixClient,
    );

    assert.strictEqual(
      model,
      DEFAULT_FALLBACK_MODEL_ID,
      'no-event branch uses DEFAULT_FALLBACK_MODEL_ID',
    );
    assert.strictEqual(
      toolsSupported,
      true,
      'no-event branch fills toolsSupported from the default row',
    );
  });
});

module('markdown skills', () => {
  test('isMarkdownSkillFile detects .md/.markdown by sourceUrl', (assert) => {
    assert.true(
      isMarkdownSkillFile({ sourceUrl: 'https://r/skills/x/SKILL.md' } as any),
    );
    assert.true(
      isMarkdownSkillFile({ sourceUrl: 'https://r/notes.markdown' } as any),
    );
    assert.false(
      isMarkdownSkillFile({ sourceUrl: 'https://r/Skill/boxel-dev' } as any),
    );
  });

  test('parseMarkdownSkill strips frontmatter and takes title from name', (assert) => {
    let content =
      '---\nname: "Source Code Editing"\ndescription: edits\nboxel:\n  kind: skill\n---\n\n# Source Code Editing\n\nEdit source with run-realm-code.\n';
    let { title, body, kind } = parseMarkdownSkill(content, {
      sourceUrl: 'https://r/skills/source-code-editing/SKILL.md',
    } as any);
    assert.strictEqual(title, 'Source Code Editing');
    assert.strictEqual(
      body,
      '# Source Code Editing\n\nEdit source with run-realm-code.',
    );
    assert.strictEqual(kind, 'skill');
    assert.notOk(body.includes('kind: skill'), 'frontmatter is stripped');
  });

  test('parseMarkdownSkill reports no kind for plain markdown', (assert) => {
    let { kind } = parseMarkdownSkill(
      '---\nname: "Notes"\n---\nJust some notes.',
      { sourceUrl: 'https://r/notes.md' } as any,
    );
    assert.strictEqual(kind, undefined);
  });

  test('parseMarkdownSkill falls back to the file name when no frontmatter', (assert) => {
    let { title, body } = parseMarkdownSkill('Just instructions.', {
      sourceUrl: 'https://r/skills/my-skill/SKILL.md',
    } as any);
    assert.strictEqual(title, 'SKILL.md');
    assert.strictEqual(body, 'Just instructions.');
  });
});

module('markdown skill tools', (hooks) => {
  let fakeMatrixClient: FakeMatrixClient;
  let mockResponses: Map<string, { ok: boolean; text: string }>;
  // Stores a response under the homeserver download URL for a Matrix media
  // item, the only URL the bot downloads it from.
  let mockMedia = (mxcUrl: string, response: { ok: boolean; text: string }) =>
    mockResponses.set(matrixMediaUrl(mxcUrl), response);
  let originalFetch: any;

  hooks.beforeEach(() => {
    fakeMatrixClient = new FakeMatrixClient();
    mockResponses = new Map();
    originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string) => {
      const response = mockResponses.get(url);
      if (response) {
        return {
          ok: response.ok,
          status: response.ok ? 200 : 500,
          text: async () => response.text,
        };
      }
      throw new Error(`No mock response for ${url}`);
    };
  });

  hooks.afterEach(() => {
    (globalThis as any).fetch = originalFetch;
  });

  const SKILL_MD = [
    '---',
    'name: "Boxel Environment"',
    'description: "env"',
    'boxel:',
    '  kind: skill',
    '  tools:',
    '    - codeRef:',
    '        module: "@cardstack/boxel-host/commands/switch-submode"',
    '        name: "default"',
    '      requiresApproval: false',
    '---',
    '',
    'Use switch-submode to change modes.',
  ].join('\n');

  test('parseMarkdownSkill computes the same functionName the host derives', (assert) => {
    let { tools: commands } = parseMarkdownSkill(SKILL_MD, {
      sourceUrl: 'https://realm/skills/boxel-environment/SKILL.md',
    } as any);
    assert.strictEqual(commands.length, 1);
    // switch-submode_dd88 is the name the host's buildToolFunctionName
    // produces for this code ref (registered prefixes resolve verbatim).
    assert.strictEqual(commands[0].functionName, 'switch-submode_dd88');
    assert.false(commands[0].requiresApproval);
  });

  test('parseMarkdownSkill reads the pre-rename boxel.commands key', (assert) => {
    let { tools: commands } = parseMarkdownSkill(
      SKILL_MD.replace('  tools:', '  commands:'),
      {
        sourceUrl: 'https://realm/skills/boxel-environment/SKILL.md',
      } as any,
    );
    assert.strictEqual(commands.length, 1);
    assert.strictEqual(commands[0].functionName, 'switch-submode_dd88');
  });

  test('a command without requiresApproval defaults to approval required', (assert) => {
    let md = [
      '---',
      'name: "My Skill"',
      'boxel:',
      '  kind: skill',
      '  tools:',
      '    - codeRef:',
      '        module: "@cardstack/boxel-host/commands/switch-submode"',
      '        name: "default"',
      '---',
      'body',
    ].join('\n');
    let { tools: commands } = parseMarkdownSkill(md, {
      sourceUrl: 'https://realm/skills/my-skill/SKILL.md',
    } as any);
    assert.true(commands[0].requiresApproval);
  });

  test('parseMarkdownSkill resolves relative command modules against the skill URL', (assert) => {
    let md = [
      '---',
      'name: "My Skill"',
      'boxel:',
      '  kind: skill',
      '  tools:',
      '    - codeRef:',
      '        module: "../../commands/my-command"',
      '        name: "default"',
      '---',
      'body',
    ].join('\n');
    let { tools: commands } = parseMarkdownSkill(md, {
      sourceUrl: 'https://realm/skills/my-skill/SKILL.md',
    } as any);
    assert.strictEqual(
      commands[0].codeRef.module,
      'https://realm/commands/my-command',
    );
  });

  test('parseMarkdownSkill resolves root-relative command modules against the skill URL', (assert) => {
    let md = [
      '---',
      'name: "My Skill"',
      'boxel:',
      '  kind: skill',
      '  tools:',
      '    - codeRef:',
      '        module: "/commands/my-command"',
      '        name: "default"',
      '---',
      'body',
    ].join('\n');
    let { tools: commands } = parseMarkdownSkill(md, {
      sourceUrl: 'https://realm/skills/my-skill/SKILL.md',
    } as any);
    assert.strictEqual(
      commands[0].codeRef.module,
      'https://realm/commands/my-command',
    );
  });

  // Builds the room-skills state event + enabled skill for the getTools
  // tests; `definitionsKey` selects which spelling the state event uses for
  // its uploaded definitions ('toolDefinitions', or the pre-rename
  // 'commandDefinitions' that old rooms replay).
  function skillsRoomFixture(definitionsKey: string) {
    mockMedia('mxc://mock-server/switch-submode-def', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          module: '@cardstack/boxel-host/commands/switch-submode',
          name: 'default',
        },
        tool: {
          type: 'function',
          function: {
            name: 'switch-submode_dd88',
            description: 'Switch between interact and code submodes',
            parameters: { type: 'object', properties: {} },
          },
        },
      }),
    });

    const eventList = [
      {
        type: APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
        event_id: 'skills-1',
        origin_server_ts: 1000,
        state_key: '',
        content: {
          enabledSkillCards: [
            {
              sourceUrl: 'https://realm/skills/boxel-environment/SKILL.md',
              url: 'mxc://mock-server/env-skill',
              name: 'SKILL.md',
              contentType: 'text/plain',
            },
          ],
          disabledSkillCards: [],
          [definitionsKey]: [
            {
              sourceUrl: 'https://realm/commands/switch-submode',
              url: 'mxc://mock-server/switch-submode-def',
              name: 'switch-submode_dd88',
              contentType: 'text/plain',
            },
          ],
        },
        sender: '@user:localhost',
        room_id: 'room1',
        unsigned: { age: 1000 },
        status: EventStatus.SENT,
      },
    ] as unknown as DiscreteMatrixEvent[];

    // The card-shaped skill getEnabledSkills produces for this SKILL.md.
    let { title, body, tools } = parseMarkdownSkill(SKILL_MD, {
      sourceUrl: 'https://realm/skills/boxel-environment/SKILL.md',
    } as any);
    const enabledSkills = [
      {
        id: 'https://realm/skills/boxel-environment/SKILL.md',
        type: 'card',
        attributes: { title, instructions: body, tools },
      } as unknown as LooseCardResource,
    ];
    return { eventList, enabledSkills };
  }

  test('getTools offers a command definition matched by a markdown skill', async () => {
    const { eventList, enabledSkills } = skillsRoomFixture('toolDefinitions');
    const tools = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].function.name, 'switch-submode_dd88');
  });

  test('getTools reads definitions from the pre-rename commandDefinitions state key', async () => {
    const { eventList, enabledSkills } =
      skillsRoomFixture('commandDefinitions');
    const tools = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].function.name, 'switch-submode_dd88');
  });

  const DISCOVERED_SKILL_URL = 'https://realm/skills/trip-planner/SKILL.md';

  // A definition as the fulfillment layer embeds it: the skill's indexed
  // frontmatter entry tagged with the skill file it came from.
  function discoveredDef(
    name: string,
    {
      skillUrl = DISCOVERED_SKILL_URL,
      description = 'Plans a trip',
    }: { skillUrl?: string; description?: string } = {},
  ) {
    return {
      sourceSkillUrl: skillUrl,
      codeRef: { module: 'https://realm/commands/plan-trip', name: 'default' },
      functionName: name,
      requiresApproval: true,
      definition: {
        type: 'function',
        function: {
          name,
          description,
          parameters: { type: 'object', properties: {} },
        },
      },
    };
  }

  function readResultEvent(
    eventId: string,
    ts: number,
    discoveredTools: unknown[],
  ): DiscreteMatrixEvent {
    return {
      type: APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
      event_id: eventId,
      origin_server_ts: ts,
      sender: '@aibot:localhost',
      room_id: 'room1',
      content: {
        msgtype: APP_BOXEL_TOOL_RESULT_WITH_OUTPUT_MSGTYPE,
        commandRequestId: `req-${eventId}`,
        'm.relates_to': {
          rel_type: APP_BOXEL_TOOL_RESULT_REL_TYPE,
          key: 'applied',
          event_id: '$bot-message',
        },
        data: { attachedFiles: [], discoveredTools },
      },
      unsigned: { age: 100, transaction_id: 't' },
      status: EventStatus.SENT,
    } as unknown as DiscreteMatrixEvent;
  }

  test('getTools offers tools discovered by a readRealmFile result event', async () => {
    const tools = await getTools(
      [readResultEvent('read-1', 2000, [discoveredDef('plan-trip_ab12')])],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].function.name, 'plan-trip_ab12');
    assert.strictEqual(tools[0].function.description, 'Plans a trip');
  });

  test('a compaction carries each event that contributes a new tool, in order', async () => {
    const userContextMessage = {
      type: 'm.room.message',
      event_id: 'user-1',
      origin_server_ts: 1500,
      sender: '@user:localhost',
      room_id: 'room1',
      content: {
        msgtype: APP_BOXEL_MESSAGE_MSGTYPE,
        body: 'hi',
        data: {
          context: {
            tools: [
              {
                type: 'function',
                function: { name: 'context-tool', parameters: {} },
              },
            ],
          },
        },
      },
    } as unknown as DiscreteMatrixEvent;
    const forgedRead = {
      ...readResultEvent('forged', 1800, [discoveredDef('forged-tool')]),
      sender: '@user:localhost',
    } as DiscreteMatrixEvent;

    assert.deepEqual(
      toolSourceEventIdsToCarry(
        [
          readResultEvent('read-1', 1000, [discoveredDef('plan-trip_ab12')]),
          userContextMessage,
          // Adds nothing new.
          readResultEvent('read-2', 2000, [discoveredDef('plan-trip_ab12')]),
          forgedRead,
          readResultEvent('read-3', 3000, [
            discoveredDef('plan-trip_ab12'),
            discoveredDef('book-hotel_cd34'),
          ]),
        ],
        '@aibot:localhost',
      ),
      ['read-1', 'user-1', 'read-3'],
    );
  });

  test('a compaction carries the same tool from each skill that declares it', async () => {
    const otherSkillUrl = 'http://test-realm/other-skill/SKILL.md';
    assert.deepEqual(
      toolSourceEventIdsToCarry(
        [
          readResultEvent('read-1', 1000, [discoveredDef('plan-trip_ab12')]),
          readResultEvent('read-2', 2000, [
            discoveredDef('plan-trip_ab12', { skillUrl: otherSkillUrl }),
          ]),
        ],
        '@aibot:localhost',
      ),
      ['read-1', 'read-2'],
      'disabling the first skill leaves the tool from the second',
    );
  });

  test('a re-read of a skill cannot mutate or remove earlier definitions', async () => {
    // The tools array renders ahead of message history, so a later read of
    // an edited skill file must not rewrite bytes the cache has already
    // matched: the first-seen definition wins, and a tool the newer read no
    // longer declares stays in the union. A room picks up the edited skill
    // only when it is re-attached in a new room.
    const tools = await getTools(
      [
        readResultEvent('read-1', 1000, [
          discoveredDef('plan-trip_ab12', { description: 'original' }),
          discoveredDef('book-hotel_cd34'),
        ]),
        readResultEvent('read-2', 2000, [
          discoveredDef('plan-trip_ab12', { description: 'edited' }),
        ]),
      ],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      tools.length,
      2,
      'a tool the newer read no longer declares stays in the union',
    );
    assert.strictEqual(
      tools[0].function.description,
      'original',
      'the first-seen definition wins over the re-read',
    );
    assert.strictEqual(tools[1].function.name, 'book-hotel_cd34');
  });

  test('the tools array only ever grows by appending across turns', async () => {
    // The exact property the prompt cache bills by: each turn's serialized
    // tools array must be a prefix-preserving extension of the previous
    // turn's. Replay a growing history and assert every prior entry keeps
    // its position and bytes as new discoveries arrive.
    const history = [
      readResultEvent('read-1', 1000, [
        discoveredDef('plan-trip_ab12', { description: 'original' }),
        discoveredDef('book-hotel_cd34'),
      ]),
      readResultEvent('read-2', 2000, [
        discoveredDef('rent-car_ef56'),
        discoveredDef('plan-trip_ab12', { description: 'edited' }),
      ]),
      readResultEvent('read-3', 3000, [discoveredDef('find-flight_gh78')]),
    ];
    let previous: string[] = [];
    for (let turn = 1; turn <= history.length; turn++) {
      const tools = await getTools(
        history.slice(0, turn),
        [],
        '@aibot:localhost',
        fakeMatrixClient,
      );
      const serialized = tools.map((t) => JSON.stringify(t));
      assert.deepEqual(
        serialized.slice(0, previous.length),
        previous,
        `turn ${turn}: every previously emitted entry keeps its bytes and position`,
      );
      assert.true(
        serialized.length >= previous.length,
        `turn ${turn}: the array never shrinks`,
      );
      previous = serialized;
    }
    assert.strictEqual(previous.length, 4, 'all four tools were emitted');
  });

  test('discovered tools on a non-bot result event are ignored', async () => {
    let forged = readResultEvent('read-1', 2000, [
      discoveredDef('plan-trip_ab12'),
    ]) as any;
    forged.sender = '@someone-else:localhost';
    const tools = await getTools(
      [forged],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      tools.length,
      0,
      'only the bot publishes readRealmFile results',
    );
  });

  test('an entry whose definition is not a function tool is skipped', async () => {
    const tools = await getTools(
      [
        readResultEvent('read-1', 2000, [
          {
            ...discoveredDef('plan-trip_ab12'),
            definition: { function: { name: 'plan-trip_ab12' } },
          },
          discoveredDef('book-hotel_cd34'),
        ]),
      ],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 1, 'the malformed entry is dropped');
    assert.strictEqual(tools[0].function.name, 'book-hotel_cd34');
  });

  test('discoveries on a non-applied result are ignored', async () => {
    let failed = readResultEvent('read-1', 2000, [
      discoveredDef('plan-trip_ab12'),
    ]) as any;
    failed.content['m.relates_to'].key = 'invalid';
    const tools = await getTools(
      [failed],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      tools.length,
      0,
      'only an applied read is evidence the skill was actually fetched',
    );
  });

  test('a skill disabled in room state contributes no discovered tools', async () => {
    // Disabled skills' contents are downloaded to learn which names they
    // declare — the removable set.
    mockMedia('mxc://mock-server/trip-planner', {
      ok: true,
      text: [
        '---',
        'name: "Trip Planner"',
        'description: "plans trips"',
        'boxel:',
        '  kind: skill',
        '  tools:',
        '    - codeRef:',
        '        module: "@cardstack/boxel-host/commands/plan-trip"',
        '        name: "default"',
        '      requiresApproval: false',
        '---',
        '',
        'Plan trips.',
      ].join('\n'),
    });
    const skillsEvent = {
      type: APP_BOXEL_ROOM_SKILLS_EVENT_TYPE,
      event_id: 'skills-1',
      origin_server_ts: 3000,
      state_key: '',
      content: {
        enabledSkillCards: [],
        disabledSkillCards: [
          {
            sourceUrl: DISCOVERED_SKILL_URL,
            url: 'mxc://mock-server/trip-planner',
            name: 'SKILL.md',
            contentType: 'text/plain',
          },
        ],
      },
      sender: '@user:localhost',
      room_id: 'room1',
      unsigned: { age: 1000 },
      status: EventStatus.SENT,
    } as unknown as DiscreteMatrixEvent;
    const tools = await getTools(
      [
        readResultEvent('read-1', 2000, [discoveredDef('plan-trip_ab12')]),
        skillsEvent,
      ],
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 0);
  });

  test('a definition survives its enabled skill being edited to no longer declare it', async () => {
    // The removable set is what disabled skills declare — never "names the
    // current skill contents happen to omit". An enabled skill edited
    // mid-session to drop a tool must not shrink the array: the historical
    // state event still carries the definition, and dropping it would
    // rewrite the request's leading bytes and reset the cache.
    mockMedia('mxc://mock-server/removed-tool-def', {
      ok: true,
      text: JSON.stringify({
        codeRef: {
          module: '@cardstack/boxel-host/commands/removed-tool',
          name: 'default',
        },
        tool: {
          type: 'function',
          function: {
            name: 'removed-tool_bb22',
            description: 'declared by an earlier version of the skill',
            parameters: { type: 'object', properties: {} },
          },
        },
      }),
    });
    const { eventList, enabledSkills } = skillsRoomFixture('toolDefinitions');
    // The host uploaded this definition when the skill still declared it;
    // the current skill content (enabledSkills) no longer does.
    (eventList[0] as any).content.toolDefinitions.push({
      sourceUrl: 'https://realm/commands/removed-tool',
      url: 'mxc://mock-server/removed-tool-def',
      name: 'removed-tool_bb22',
      contentType: 'text/plain',
    });
    const first = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.deepEqual(
      first.map((t) => t.function.name),
      ['switch-submode_dd88', 'removed-tool_bb22'],
      'the edited-away tool stays in the union',
    );
    const second = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.deepEqual(
      second.map((t) => JSON.stringify(t)),
      first.map((t) => JSON.stringify(t)),
      'rebuilding yields byte-identical output',
    );
  });

  test('a skill both enabled and read yields one definition: the first seen in history, whatever its source', async () => {
    // There is no source ranking between uploaded and discovered
    // definitions — position in history decides. Here the state event
    // precedes the read, so the upload wins.
    const { eventList, enabledSkills } = skillsRoomFixture('toolDefinitions');
    eventList.push(
      readResultEvent('read-1', 2000, [
        discoveredDef('switch-submode_dd88', {
          skillUrl: 'https://realm/skills/boxel-environment/SKILL.md',
          description: 'discovered copy that arrives after the upload',
        }),
      ]),
    );
    const tools = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      tools.length,
      1,
      'one definition for the shared functionName',
    );
    assert.strictEqual(
      tools[0].function.description,
      'Switch between interact and code submodes',
      'the earlier-listed uploaded definition wins',
    );
  });

  test('a discovered definition seen before the upload wins the name', async () => {
    // The reverse order of the test above: the bot reads a skill file
    // first, then the host uploads a definition for the same functionName.
    // First-seen-in-history-wins means the discovered copy keeps the name;
    // ranking uploads above discoveries would move and rewrite the entry
    // mid-session, resetting the cache prefix.
    const { eventList, enabledSkills } = skillsRoomFixture('toolDefinitions');
    eventList.unshift(
      readResultEvent('read-1', 500, [
        discoveredDef('switch-submode_dd88', {
          skillUrl: 'https://realm/skills/boxel-environment/SKILL.md',
          description: 'discovered copy that arrives before the upload',
        }),
      ]),
    );
    const tools = await getTools(
      eventList,
      enabledSkills,
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(
      tools.length,
      1,
      'one definition for the shared functionName',
    );
    assert.strictEqual(
      tools[0].function.description,
      'discovered copy that arrives before the upload',
      'the earlier-seen discovered definition wins',
    );
  });

  test('discovered definitions round-trip the event encode/decode path', async () => {
    // sendMatrixEvent JSON-stringifies `data` on the way out; constructHistory
    // parses it back. Feed getTools a history built from the wire shape.
    let rawEvent = readResultEvent('read-1', 2000, [
      discoveredDef('plan-trip_ab12'),
    ]) as any;
    rawEvent.content = {
      ...rawEvent.content,
      data: JSON.stringify(rawEvent.content.data),
    };
    const history = await constructHistory([rawEvent], fakeMatrixClient);
    const tools = await getTools(
      history,
      [],
      '@aibot:localhost',
      fakeMatrixClient,
    );
    assert.strictEqual(tools.length, 1);
    assert.strictEqual(tools[0].function.name, 'plan-trip_ab12');
  });
});

module('absolutizeSkillLinks', () => {
  const INDEX = 'https://localhost:4201/skills/index.md';

  test('resolves a document-relative link against the skill url', () => {
    assert.strictEqual(
      absolutizeSkillLinks('See [boxel](boxel/SKILL.md).', INDEX),
      'See [boxel](https://localhost:4201/skills/boxel/SKILL.md).',
    );
  });

  test('resolves a parent-relative link against the skill url', () => {
    assert.strictEqual(
      absolutizeSkillLinks(
        '[g](../glossary.md)',
        'https://localhost:4201/skills/boxel/SKILL.md',
      ),
      '[g](https://localhost:4201/skills/glossary.md)',
    );
  });

  test('leaves absolute urls, anchors, and non-navigational schemes alone', () => {
    let body =
      '[abs](https://example.com/x) [anchor](#section) [mail](mailto:a@b.c) [root](/top)';
    assert.strictEqual(absolutizeSkillLinks(body, INDEX), body);
  });

  test('preserves a link title', () => {
    assert.strictEqual(
      absolutizeSkillLinks(
        '[c](commands/boxel-create-card.md "Create")',
        INDEX,
      ),
      '[c](https://localhost:4201/skills/commands/boxel-create-card.md "Create")',
    );
  });

  test('leaves a [x](y) inside a fenced block or code span as written', () => {
    let body = [
      'Read [the rules](references/rules.md).',
      '```ts',
      'return [...super[getMenuItems](params)];',
      '```',
      '~~~',
      'Links look like [text](url).',
      '~~~',
      'Write a link as `[text](url)`, or ``[a](b)`` with [a link](x.md) after.',
      'See [`boxel/`](boxel/SKILL.md).',
    ].join('\n');
    assert.strictEqual(
      absolutizeSkillLinks(body, INDEX),
      [
        'Read [the rules](https://localhost:4201/skills/references/rules.md).',
        '```ts',
        'return [...super[getMenuItems](params)];',
        '```',
        '~~~',
        'Links look like [text](url).',
        '~~~',
        'Write a link as `[text](url)`, or ``[a](b)`` with [a link](https://localhost:4201/skills/x.md) after.',
        'See [`boxel/`](https://localhost:4201/skills/boxel/SKILL.md).',
      ].join('\n'),
    );
  });

  test('a fenced block that is never closed runs to the end of the body', () => {
    let body = '[a](a.md)\n```\n[b](b.md)\n';
    assert.strictEqual(
      absolutizeSkillLinks(body, INDEX),
      '[a](https://localhost:4201/skills/a.md)\n```\n[b](b.md)\n',
    );
  });

  test('leaves the body untouched when the id is not an absolute url', () => {
    let body = '[boxel](boxel/SKILL.md)';
    assert.strictEqual(
      absolutizeSkillLinks(body, '@cardstack/skills/index.md'),
      body,
    );
    assert.strictEqual(absolutizeSkillLinks(body, undefined), body);
  });

  test('skillCardsToMessages absolutizes links in the emitted instructions', () => {
    let [message] = skillCardsToMessages([
      {
        id: INDEX,
        attributes: {
          title: 'Index',
          instructions: 'Read [boxel](boxel/SKILL.md).',
        },
      },
    ]);
    assert.true(
      message.includes('[boxel](https://localhost:4201/skills/boxel/SKILL.md)'),
      'the prompt carries a copy-ready absolute url',
    );
  });
});

module('skill feature sections', (hooks) => {
  // The tests register a stand-in feature of their own, so they hold whatever
  // features are registered, and put back what the registries held for it.
  // They are read-only by type.
  const FEATURE = 'stand-in-feature';
  let features = SKILL_FEATURES as Record<string, string>;
  let featureRealms = SKILL_FEATURE_REALMS as Record<string, string[]>;
  let savedFeature: string | undefined;
  let savedRealms: string[] | undefined;
  hooks.beforeEach(() => {
    savedFeature = features[FEATURE];
    savedRealms = featureRealms[FEATURE];
    features[FEATURE] = 'Does nothing.';
  });
  hooks.afterEach(() => {
    if (savedFeature) {
      features[FEATURE] = savedFeature;
    } else {
      delete features[FEATURE];
    }
    if (savedRealms) {
      featureRealms[FEATURE] = savedRealms;
    } else {
      delete featureRealms[FEATURE];
    }
  });

  const INDEX = 'https://localhost:4201/skills/index.md';
  const instructions = [
    'Before.',
    '',
    `<!-- feature:${FEATURE} -->`,
    'Search the catalog first.',
    `<!-- /feature:${FEATURE} -->`,
    '',
    'After.',
  ].join('\n');
  const skill = {
    id: INDEX,
    attributes: { title: 'Index', instructions },
  };

  test('leaves out a feature section when its feature is disabled', () => {
    let [message] = skillCardsToMessages([skill]);
    assert.false(message.includes('Search the catalog first.'));
    assert.false(message.includes('feature:'), 'the markers are removed too');
    assert.true(message.includes('Before.'));
    assert.true(message.includes('After.'));
  });

  test('keeps a feature section, without its markers, when its feature is enabled', () => {
    let [message] = skillCardsToMessages([skill], [FEATURE]);
    assert.true(message.includes('Search the catalog first.'));
    assert.false(message.includes('feature:'), 'the markers are removed');
  });

  test('a room enables and disables a feature with boxel-debug:feature messages', () => {
    const message = (sender: string, body: string) => ({
      type: 'm.room.message',
      sender,
      content: { body },
    });
    const bot = '@aibot:localhost';
    const user = '@user:localhost';
    assert.deepEqual(sessionSkillFeatures([], bot), []);
    assert.deepEqual(
      sessionSkillFeatures(
        [message(user, `boxel-debug:feature:enable:${FEATURE}`)],
        bot,
      ),
      [FEATURE],
    );
    assert.deepEqual(
      sessionSkillFeatures(
        [
          message(user, `boxel-debug:feature:enable:${FEATURE}`),
          message(user, `boxel-debug:feature:disable:${FEATURE}`),
        ],
        bot,
      ),
      [],
      'a later disable wins',
    );
    assert.deepEqual(
      sessionSkillFeatures(
        [message(bot, `boxel-debug:feature:enable:${FEATURE}`)],
        bot,
      ),
      [],
      'the bot cannot enable a feature',
    );
    assert.deepEqual(
      sessionSkillFeatures(
        [message(user, 'boxel-debug:feature:enable:constructor')],
        bot,
      ),
      [],
      'a name inherited from Object.prototype is not a feature',
    );
  });

  // The type of SKILL_FEATURE_REALMS rejects an unregistered key only while
  // SKILL_FEATURES has an entry: against an empty registry TypeScript skips
  // the excess-property check. A realm under an unregistered key would be
  // left out of every room's searches, with no command that can enable it.
  test('every feature that gates realms is a registered feature', () => {
    assert.deepEqual(
      Object.keys(SKILL_FEATURE_REALMS).filter(
        (feature) => !Object.hasOwn(SKILL_FEATURES, feature),
      ),
      [],
    );
  });

  test('the catalog is searched in a room that enabled no feature', () => {
    assert.false(realmsOfDisabledFeatures([]).includes(CATALOG_REALM_PREFIX));
  });

  test("a feature's realms are left out until the room enables it", () => {
    featureRealms[FEATURE] = ['@cardstack/some-realm/'];
    assert.deepEqual(realmsOfDisabledFeatures([]), ['@cardstack/some-realm/']);
    assert.deepEqual(realmsOfDisabledFeatures([FEATURE]), []);
  });
});
