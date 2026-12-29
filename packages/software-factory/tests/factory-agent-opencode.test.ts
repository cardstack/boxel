import QUnit from 'qunit';
const { module, test } = QUnit;

import { OpencodeFactoryAgent } from '../src/factory-agent/opencode.ts';
import type { AgentContext } from '../src/factory-agent/index.ts';
import type { PromptLoader } from '../src/factory-prompt-loader.ts';

const stubPromptLoader: PromptLoader = {
  load() {
    return '[test prompt]';
  },
};

function makeContext(): AgentContext {
  return {
    project: { id: 'Projects/demo' },
    issue: { id: 'Issues/demo', issueType: 'feature' },
    knowledge: [],
    skills: [],
    targetRealm: 'https://realms.example.test/testuser/personal/',
    darkfactoryModuleUrl:
      'https://realms.example.test/software-factory/darkfactory',
  };
}

/**
 * Stands in for the opencode SDK client. Its `/event` stream behaves like
 * the SDK's: the connection stays open after the consumer stops iterating,
 * and closes only when the signal passed to `subscribe` aborts.
 */
function makeFakeClient(sessionId: string) {
  let openEventStreams = 0;
  let sessionListCalls = 0;
  let prompts: string[] = [];
  let client = {
    session: {
      create: async () => ({ data: { id: sessionId } }),
      prompt: async ({ body }: { body: { parts: { text: string }[] } }) => {
        prompts.push(body.parts.map((part) => part.text).join(''));
        return {};
      },
      list: async () => {
        sessionListCalls++;
        return { data: [] };
      },
    },
    event: {
      subscribe: async (options?: { signal?: AbortSignal }) => {
        openEventStreams++;
        let signal = options?.signal;
        let closed = new Promise<void>((resolve) => {
          if (!signal) return;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        closed.then(() => openEventStreams--);
        return {
          stream: (async function* () {
            yield {
              type: 'session.error',
              properties: {
                sessionID: sessionId,
                error: {
                  name: 'APIError',
                  data: {
                    message: 'No auth credentials found',
                    statusCode: 401,
                  },
                },
              },
            };
            await closed;
          })(),
        };
      },
    },
  };
  return {
    client,
    prompts,
    openEventStreams: () => openEventStreams,
    sessionListCalls: () => sessionListCalls,
  };
}

function makeAgent(fake: ReturnType<typeof makeFakeClient>) {
  let agent = new OpencodeFactoryAgent(
    {
      model: 'test/model',
      realmServerUrl: 'https://realms.example.test/',
      client: {} as never,
      workspaceDir: '/tmp/unused',
    },
    stubPromptLoader,
  );
  // Stand in for the subprocess `ensureStarted` would spawn.
  Object.assign(agent, {
    opencode: { url: 'http://127.0.0.1:1', close() {} },
    client: fake.client,
    resolvedWorkspaceDir: '/tmp/unused',
  });
  return agent;
}

module('factory-agent-opencode > prompt', function () {
  test('sends validation warnings after the prompt the turn takes without them', async function (assert) {
    let fake = makeFakeClient('ses_test');
    let agent = makeAgent(fake);

    await agent.run(makeContext(), []);
    await agent.run(
      {
        ...makeContext(),
        validationWarnings: 'card.gts:4 use a BXL formula',
      },
      [],
    );

    assert.deepEqual(fake.prompts, [
      '[test prompt]',
      '[test prompt]\n\n# Validation Warnings\n\ncard.gts:4 use a BXL formula\n',
    ]);
  });
});

module('factory-agent-opencode > event stream', function () {
  test('a turn closes its /event connection and stops polling when it ends', async function (assert) {
    let fake = makeFakeClient('ses_test');
    let agent = makeAgent(fake);

    let result = await agent.run(makeContext(), []);

    assert.strictEqual(
      result.status,
      'blocked',
      'the session error ends the turn',
    );
    assert.strictEqual(
      fake.openEventStreams(),
      0,
      'no /event connection is left open for opencode to buffer events into',
    );
    let callsAtEnd = fake.sessionListCalls();
    // Longer than the idle poller's interval.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.strictEqual(
      fake.sessionListCalls(),
      callsAtEnd,
      'the turn stops polling session.list once it is over',
    );
  });
});
