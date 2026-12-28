import { getOwner } from '@ember/owner';
import { waitUntil, type RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import RealmService from '@cardstack/host/services/realm';
import SummarizeSessionTool from '@cardstack/host/tools/summarize-session';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRealmInfo,
  setupRealmServerEndpoints,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

module('Integration | tools | summarize-session', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  let { createAndJoinRoom, simulateRemoteMessage } = mockMatrixUtils;

  // Setup realm server endpoints for all tests
  setupRealmServerEndpoints(hooks, [
    {
      route: '_request-forward',
      getResponse: async (req: Request) => {
        const body = await req.json();

        // Message content arrives as a plain string or as a parts array (the
        // prompt serializes history messages in the parts form); read the
        // text out of either shape, the way the real endpoint would.
        const contentText = (content: any): string => {
          if (typeof content === 'string') {
            return content;
          }
          if (Array.isArray(content)) {
            return content
              .filter((part: any) => part.type === 'text')
              .map((part: any) => part.text ?? '')
              .join('');
          }
          return '';
        };

        // Handle summarization requests
        if (body.url.includes('openrouter.ai/api/v1/chat/completions')) {
          const requestBody = JSON.parse(body.requestBody);

          // Check if this is a summarization request
          if (
            requestBody.messages &&
            requestBody.messages.some((msg: any) =>
              contentText(msg.content).includes(
                'Please provide a concise summary',
              ),
            )
          ) {
            // Return a mock summary based on the conversation content
            const conversationText = requestBody.messages
              .filter(
                (msg: any) =>
                  msg.role === 'user' &&
                  !contentText(msg.content).includes(
                    'Please provide a concise summary',
                  ),
              )
              .map((msg: any) => contentText(msg.content))
              .join(' ');

            let summary = 'This conversation focused on general discussion.';

            if (conversationText.includes('project')) {
              summary =
                'This conversation focused on project help, specifically creating a new card for a person with name and age fields. The user requested assistance with card creation and field definition.';
            } else if (
              conversationText.includes('card') &&
              conversationText.includes('file')
            ) {
              summary =
                'This conversation involved discussing a person card (Hassan) and a pet definition file. The user shared both a Person card and a pet.gts file, then asked for help understanding the structure.';
            } else if (conversationText.includes('error')) {
              throw new Error('OpenRouter API error');
            }

            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: summary,
                    },
                  },
                ],
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
        }

        // Default response for other requests
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: 123, name: 'test' },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          },
        );
      },
    },
  ]);

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
  });

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
      }),
    );
  });

  // Helper function to create mock summarize session input
  function createMockSummarizeSessionInput(roomId: string) {
    return {
      roomId,
    };
  }

  // Helper function to create room with conversation history
  async function createRoomWithHistory(roomName: string, messages: string[]) {
    const roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: roomName,
    });

    // Add messages to the room
    for (const message of messages) {
      simulateRemoteMessage(roomId, '@testuser:localhost', {
        body: message,
        msgtype: 'm.text',
        format: 'org.matrix.custom.html',
      });
    }

    await waitForRoomEvents(roomId, { messageCount: messages.length });
    return roomId;
  }

  // Matrix service holds a room as soon as the room's state arrives, which can
  // be before any of its timeline events do, and summarizing a room with no
  // events is an error. So this waits for the events, not for the room.
  async function waitForRoomEvents(
    roomId: string,
    { messageCount }: { messageCount: number },
  ) {
    let matrixService = getService('matrix-service');
    await waitUntil(
      () => {
        let events = matrixService.roomResources.get(roomId)?.events ?? [];
        return (
          events.length > 0 &&
          events.filter((event) => event.type === 'm.room.message').length ===
            messageCount
        );
      },
      {
        timeout: 10_000,
        timeoutMessage: `room ${roomId} did not load its events, with ${messageCount} message(s) among them`,
      },
    );
  }

  test('successfully summarizes a conversation with project help content', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    // Create a room with project-related conversation
    const roomId = await createRoomWithHistory('Project Help Room', [
      'Hello, I need help with my project',
      'I want to create a new card for a person',
      'The person should have a name and age field',
    ]);

    const input = createMockSummarizeSessionInput(roomId);
    const result = await summarizeCommand.execute(input);

    assert.ok(result, 'Command should return a result');
    assert.ok(result.summary, 'Result should have a summary');
    assert.true(
      result.summary.includes('project help'),
      'Summary should mention project help',
    );
    assert.true(
      result.summary.includes('card for a person'),
      'Summary should mention card creation',
    );
    assert.true(
      result.summary.includes('name and age field'),
      'Summary should mention the specific fields',
    );
  });

  test('successfully summarizes a conversation with cards and files', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    // Create a room with card and file discussion
    const roomId = await createRoomWithHistory('Card Discussion Room', [
      'I have a person card here',
      'And here is the pet definition file',
      'Can you help me understand this structure?',
    ]);

    const input = createMockSummarizeSessionInput(roomId);
    const result = await summarizeCommand.execute(input);

    assert.ok(result, 'Command should return a result');
    assert.ok(result.summary, 'Result should have a summary');
    assert.true(
      result.summary.includes('person card'),
      'Summary should mention person card',
    );
    assert.true(
      result.summary.includes('pet definition file'),
      'Summary should mention pet definition file',
    );
    assert.true(
      result.summary.includes('structure'),
      'Summary should mention understanding structure',
    );
  });

  test('handles empty room gracefully', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    // Create an empty room
    const roomId = createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'Empty Room',
    });
    await waitForRoomEvents(roomId, { messageCount: 0 });

    const input = createMockSummarizeSessionInput(roomId);
    const result = await summarizeCommand.execute(input);

    assert.ok(result, 'Command should return a result');
    assert.notOk(result.summary, 'Result should not have a summary');
  });

  test('handles API errors gracefully', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    // Create a room with error-triggering content
    const roomId = await createRoomWithHistory('Error Room', [
      'This will cause an error',
      'Testing error handling',
    ]);

    const input = createMockSummarizeSessionInput(roomId);

    // `rejects` reports the error it got when the message doesn't match.
    await assert.rejects(
      summarizeCommand.execute(input),
      /Failed to generate summary/,
      'Error message should indicate API failure',
    );
  });

  test('handles room not found gracefully', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    const input = createMockSummarizeSessionInput('non-existent-room-id');

    // The command should throw an error when the room doesn't exist
    try {
      await summarizeCommand.execute(input);
      assert.ok(false, 'Command should have thrown an error');
    } catch (error) {
      assert.ok(error instanceof Error, 'Error should be an Error instance');
      // The error could be about room not found or other matrix-related errors
      const errorMessage = (error as Error).message;
      assert.true(
        errorMessage.includes('room'),
        'Error message should indicate room-related issue',
      );
    }
  });

  test('includes conversation context in summary request', async function (assert) {
    const toolService = getService('tool-service');
    const summarizeCommand = new SummarizeSessionTool(toolService.toolContext);

    // Create a room with specific conversation
    const roomId = await createRoomWithHistory('Context Room', [
      'User: Hello, I need help with my project',
      'AI: I can help you with your project. What do you need?',
      'User: I want to create a new card for a person',
      'AI: Great! Let me help you create a person card.',
    ]);

    const input = createMockSummarizeSessionInput(roomId);
    const result = await summarizeCommand.execute(input);

    assert.ok(result, 'Command should return a result');
    assert.ok(result.summary, 'Result should have a summary');
    assert.true(
      result.summary.includes('project'),
      'Summary should include project context',
    );
    assert.true(
      result.summary.includes('card for a person'),
      'Summary should include card creation context',
    );
  });
});
