import QUnit from 'qunit';
const { module, test } = QUnit;

import type { ChatCompletionRequest } from '../lib/chat-completion-request.ts';
import {
  fingerprintRequest,
  fingerprintResponse,
} from '../lib/prompt-fingerprint.ts';

const ROOM = '!room:localhost';
const SECRET = 'a server secret';
const marker = { type: 'ephemeral' as const };

// A request shaped like a turn's: a system message with a cache marker on
// its last part, and a history marker on a later message.
function request(
  historyMarkerAt: number,
  lastUserText = 'and now add a guest list',
): ChatCompletionRequest {
  let texts = ['plan my wedding', 'Here is a planner', lastUserText];
  return {
    model: 'anthropic/claude-sonnet-5',
    provider: { order: ['anthropic'], allow_fallbacks: true },
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'You are the assistant' },
          { type: 'text', text: 'Skills', cache_control: marker } as any,
        ],
      },
      ...texts.map(
        (text, i) =>
          ({
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: [
              {
                type: 'text',
                text,
                ...(i + 1 === historyMarkerAt ? { cache_control: marker } : {}),
              },
            ],
          }) as any,
      ),
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'doThing', parameters: { type: 'object' } },
      },
    ],
  };
}

module('prompt fingerprint', () => {
  test('hashes each message apart, so the first changed message shows', (assert) => {
    let before = fingerprintRequest(request(2), ROOM, SECRET);
    let after = fingerprintRequest(
      request(2, 'and now add a seating chart'),
      ROOM,
      SECRET,
    );
    assert.strictEqual(before.roles, 'suau');
    assert.strictEqual(before.messages!.length, 4);
    assert.deepEqual(
      after.messages!.slice(0, 3),
      before.messages!.slice(0, 3),
      'the unchanged messages hash the same',
    );
    assert.notStrictEqual(after.messages![3], before.messages![3]);
    assert.strictEqual(after.tools, before.tools);
    assert.strictEqual(after.settings, before.settings);
  });

  test('records where the cache markers sit without letting them change a hash', (assert) => {
    let early = fingerprintRequest(request(1), ROOM, SECRET);
    let late = fingerprintRequest(request(2), ROOM, SECRET);
    assert.deepEqual(early.cacheMarkers, ['m0.1', 'm1.0']);
    assert.deepEqual(late.cacheMarkers, ['m0.1', 'm2.0']);
    assert.deepEqual(late.messages, early.messages);
  });

  test('keys every hash with the secret and the room, and leaves them out without a secret', (assert) => {
    let fingerprint = fingerprintRequest(request(2), ROOM, SECRET);
    let otherRoom = fingerprintRequest(request(2), '!other:localhost', SECRET);
    let otherKey = fingerprintRequest(request(2), ROOM, 'another secret');
    for (let other of [otherRoom, otherKey]) {
      assert.notStrictEqual(other.messages![1], fingerprint.messages![1]);
      assert.notStrictEqual(other.tools, fingerprint.tools);
      assert.notStrictEqual(other.settings, fingerprint.settings);
    }
    let unkeyed = fingerprintRequest(request(2), ROOM, undefined);
    assert.deepEqual(
      [unkeyed.messages, unkeyed.tools, unkeyed.settings],
      [null, null, null],
    );
    assert.deepEqual(unkeyed.cacheMarkers, fingerprint.cacheMarkers);

    let recorded = JSON.stringify(fingerprint);
    for (let text of ['plan my wedding', 'You are the assistant', 'doThing']) {
      assert.false(recorded.includes(text), `the record holds no "${text}"`);
    }
  });

  test('reads the cache reads and writes OpenRouter reports', (assert) => {
    assert.deepEqual(
      fingerprintResponse({
        id: 'gen-1',
        provider: 'Anthropic',
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 40,
          prompt_tokens_details: {
            cached_tokens: 900,
            cache_write_tokens: 250,
          },
        },
      }),
      {
        provider: 'Anthropic',
        generationId: 'gen-1',
        promptTokens: 1200,
        completionTokens: 40,
        cachedTokens: 900,
        cacheWriteTokens: 250,
      },
    );
  });
});
