import { getService } from '@universal-ember/test-support';

import { module, test } from 'qunit';

import { MAX_AUTOMATION_SCRIPT_CHARS } from '@cardstack/runtime-common/automation-run-command';
import type { RunJournalRead } from '@cardstack/runtime-common/automation-run-journal';

import type {
  FlushableRunProgressSink,
  RunProgressEvent,
} from '@cardstack/host/lib/realm-runner/automation';
import {
  AutomationRunStoppedError,
  REDACTED,
} from '@cardstack/host/lib/realm-runner/automation';
import {
  RESOLVE_LLM,
  resolveChatBody,
  resolveRequest,
} from '@cardstack/host/lib/realm-runner/research';
import type {
  RunBatchSubmit,
  SubmitRunBatch,
} from '@cardstack/host/lib/realm-runner/run-batching';
import {
  JOURNAL_TEXT_METHOD,
  RunJournal,
} from '@cardstack/host/lib/realm-runner/run-journal';
import runRealmCode, {
  RealmCallFailure,
  RealmScriptError,
} from '@cardstack/host/lib/realm-runner/runner';
import {
  AUTOMATION_METHODS,
  FOUND_CARD_SHAPE,
  INTERACTIVE_METHODS,
  MAX_RUN_NOTIFICATIONS,
  NOTIFY_METHODS,
} from '@cardstack/host/lib/realm-runner/surfaces';
import { setTransformTimeLimitsForTests } from '@cardstack/host/lib/realm-runner/transform';
import {
  MAX_TRANSFORMS_IN_FLIGHT,
  MAX_TRANSFORMS_PER_RUN,
} from '@cardstack/host/lib/realm-runner/transform-limits';
import type { AutomationRunContext } from '@cardstack/host/lib/realm-runner/types';
import RunAutomationTool, {
  watchedScriptOutcome,
} from '@cardstack/host/tools/run-automation';
import RunRealmCodeTool, {
  BatchNotReadableYet,
  JournalNotReachable,
  clickRequiredCallsIn,
  runAutomationScript,
  type AutomationRealmIO,
  type AutomationRunOptions,
} from '@cardstack/host/tools/run-realm-code';

import {
  testRealmURL,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

const otherRealmURL = 'http://test-realm/test2/';

// Answers requests for `path` in the test realm with `respond`, ahead of the
// realm, until the returned function is called.
function answerWith(
  path: string,
  respond: () => Response | Promise<Response>,
): () => void {
  let network = getService('network');
  let url = `${testRealmURL}${path}`;
  let handler = async (request: Request) =>
    request.url === url ? respond() : null;
  network.virtualNetwork.mount(handler, { prepend: true });
  return () => network.virtualNetwork.unmount(handler);
}

// A 200 whose body fails partway, as a connection dropped mid-body does.
function tornBody(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('# Par'));
        controller.error(new TypeError('network error'));
      },
    }),
    { status: 200 },
  );
}

const CONTEXT: AutomationRunContext = {
  url: `${testRealmURL}automations/nightly`,
  trigger: { label: 'daily', kind: 'cron' },
  scheduledAt: '2026-11-13T11:30:00.000Z',
  lastSuccessAt: '2026-11-12T11:30:00.000Z',
  params: { since: '2026-01-01' },
  webhookPayload: { event: 'invoice.paid', id: 'evt_1' },
  dryRun: false,
  caps: {
    callApiCalls: 20,
    responseBytes: 5_000_000,
    resolveCalls: 10,
    aiCredits: 50,
    writes: 100,
    seconds: 280,
    dailyCredits: 30,
    monthlyCredits: null,
  },
};

// A script that lists every method the guest can see, as dotted names, and
// which other globals it has.
const SURFACE_SCRIPT = `
  const names = [];
  const walk = (value, prefix) => {
    for (const [key, member] of Object.entries(value)) {
      if (typeof member === 'function') {
        names.push(prefix + key);
        walk(member, prefix + key + '.');
      } else if (key !== 'current' || prefix !== '') {
        walk(member, prefix + key + '.');
      }
    }
  };
  walk(realm, '');
  if (typeof room !== 'undefined') walk(room, 'room.');
  if (typeof console !== 'undefined') walk(console, 'console.');
  return {
    names: names.sort(),
    hasFetch: typeof fetch !== 'undefined',
    current: Object.keys(realm.current).sort(),
  };
`;

async function guestSurface(surface?: 'automation') {
  let result = await runRealmCode(
    {
      code: SURFACE_SCRIPT,
      realmURL: testRealmURL,
      timeoutMs: 5_000,
      ...(surface ? { surface, automation: CONTEXT } : {}),
    },
    async () => null,
  );
  return JSON.parse(result.scriptResult) as {
    names: string[];
    hasFetch: boolean;
    current: string[];
  };
}

module('Integration | tools | run-automation-script', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    activeRealms: [testRealmURL, otherRealmURL],
    autostart: true,
  });
  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {
          'notes/first.md': '# First\n',
          'cursor.txt': 'page-1\n',
          'pet.gts': `
            import { CardDef, field, contains } from '@cardstack/base/card-api';
            import StringField from '@cardstack/base/string';

            export class Pet extends CardDef {
              static displayName = 'Pet';
              @field name = contains(StringField);
            }
          `,
          'Pet/mango.json': {
            data: {
              type: 'card',
              attributes: { name: 'Mango' },
              meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
            },
          },
        },
      }),
    );
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        realmURL: otherRealmURL,
        contents: {
          'notes/elsewhere.md': '# Elsewhere\n',
          'pet.gts': `
            import { CardDef, field, contains } from '@cardstack/base/card-api';
            import StringField from '@cardstack/base/string';

            export class Pet extends CardDef {
              static displayName = 'Pet';
              @field name = contains(StringField);
            }
          `,
          'Pet/kiwi.json': {
            data: {
              type: 'card',
              attributes: { name: 'Kiwi' },
              meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
            },
          },
        },
      }),
    );
    await getService('realm').login(testRealmURL);
  });

  function run(
    code: string,
    overrides: Partial<AutomationRunOptions> = {},
  ): {
    events: RunProgressEvent[];
    done: ReturnType<typeof runAutomationScript>;
  } {
    let events: RunProgressEvent[] = [];
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let done = runAutomationScript({
      code,
      realmURL: testRealmURL,
      automation: CONTEXT,
      secondsCap: 30,
      io: tool.automationRealmIO(testRealmURL),
      progress: { record: (event) => events.push(event) },
      ...overrides,
    });
    return { events, done };
  }

  test('the guest sees exactly the automation surface: no room, no fetch, and console', async function (assert) {
    let surface = await guestSurface('automation');
    assert.deepEqual(surface.names, [...AUTOMATION_METHODS].sort());
    assert.false(surface.hasFetch, 'the script has no fetch');
    assert.deepEqual(surface.current, ['automation', 'url']);
  });

  test('no automation method waits for a click, since a run has no person', function (assert) {
    let named = [...AUTOMATION_METHODS]
      .map((method) => `realm.${method}(); `)
      .join('');
    assert.deepEqual([...clickRequiredCallsIn(named)], []);
    assert.deepEqual(
      [
        ...clickRequiredCallsIn('realm.fs.delete(); realm.fs.download();'),
      ].sort(),
      ['realm.fs.delete', 'realm.fs.download'],
      'the check sees a click-required call',
    );
  });

  test('the interactive surface the guest sees is unchanged', async function (assert) {
    let surface = await guestSurface();
    assert.deepEqual(surface.names, [...INTERACTIVE_METHODS].sort());
    for (let method of NOTIFY_METHODS) {
      assert.false(surface.names.includes(method), `${method} is not on it`);
    }
    assert.deepEqual(surface.current, ['url']);
  });

  test('realm.current.automation tells the script about its run, and it cannot be changed', async function (assert) {
    let { done } = run(`
      const automation = realm.current.automation;
      let changed = true;
      try {
        automation.params.since = 'tomorrow';
        changed = automation.params.since === 'tomorrow';
      } catch {
        changed = false;
      }
      return { automation, changed, frozen: Object.isFrozen(automation.trigger) };
    `);
    let { scriptResult } = await done;
    let result = JSON.parse(scriptResult);
    assert.deepEqual(result.automation, CONTEXT);
    assert.false(result.changed, 'the context is read-only');
    assert.true(result.frozen);
  });

  test('a method off the automation surface is refused in the script', async function (assert) {
    let refused = [
      'realm.fs.delete',
      'realm.fs.download',
      'realm.web.search',
      'realm.web.read',
      'realm.images.generate',
      'realm.capture',
      'realm.workspaces.create',
      'realm.ui.openFile',
      'realm.index.reindex',
      'realm.plan',
      'realm.ask',
      'realm.operations.capabilities',
      'room.enableSkills',
    ];
    let { done } = run(`
      const results = {};
      for (const name of ${JSON.stringify(refused)}) {
        try {
          const method = name.split('.').reduce(
            (value, key) => (value === undefined ? undefined : value[key]),
            globalThis,
          );
          await method('x');
          results[name] = 'ran';
        } catch (error) {
          results[name] = error.name;
        }
      }
      return results;
    `);
    let results = JSON.parse((await done).scriptResult);
    for (let name of refused) {
      assert.strictEqual(results[name], 'TypeError', `${name} is not defined`);
    }
  });

  test('a script reads, writes a file whole and reads its own write, with no 20-file limit', async function (assert) {
    let { done } = run(`
      const before = await realm.fs.readText('cursor.txt');
      await realm.fs.writeText('cursor.txt', 'page-2\\n');
      for (let i = 0; i < 25; i++) {
        await realm.fs.writeText('log/' + i + '.txt', 'line ' + i + '\\n');
      }
      await realm.fs.writeText('notes/first.md', '# First\\n');
      return { before, after: await realm.fs.readText('cursor.txt') };
    `);
    let result = await done;
    assert.deepEqual(JSON.parse(result.scriptResult), {
      before: 'page-1\n',
      after: 'page-2\n',
    });
    assert.strictEqual(result.written.length, 26, 'every write is reported');
    assert.true(result.written.includes(`${testRealmURL}cursor.txt`));
    assert.deepEqual(
      result.unchanged,
      [`${testRealmURL}notes/first.md`],
      'a write of the content the file already held is unchanged',
    );
  });

  test('a run may hold only so much file content, so it cannot fill the tab it shares', async function (assert) {
    // Each `big/` file is near the largest a run reads; a copy holds it once
    // as read and once as written.
    let big = 'x'.repeat(450_000);
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let io = tool.automationRealmIO(testRealmURL);
    let { done } = run(
      `
        let copied = 0;
        try {
          for (let i = 0; i < 40; i++) {
            await realm.fs.copy('big/' + i + '.txt', 'out/' + i + '.txt');
            copied++;
          }
        } catch (error) {
          return { copied, message: error.message };
        }
        return { copied };
      `,
      {
        io: {
          ...io,
          readSource: async (url: string) =>
            url.startsWith(`${testRealmURL}big/`)
              ? { status: 200, content: big, binary: false }
              : { status: 404, content: '', binary: false },
          writeFile: async (_url: string, content: string) => content,
        },
      },
    );
    let result = JSON.parse((await done).scriptResult);
    assert.strictEqual(
      result.copied,
      22,
      'it copies until the next read would pass the limit',
    );
    assert.strictEqual(
      result.message,
      `realm.fs.copy("big/22.txt", "out/22.txt") failed: An automation run may hold at most 20000000 characters of file content; reading ${testRealmURL}big/22.txt would pass it`,
    );
  });

  test('rewriting one file many times holds only its first and latest versions', async function (assert) {
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let io = tool.automationRealmIO(testRealmURL);
    // Each write holds 450,000 characters; 60 of them, if each counted, would
    // pass the limit three times over.
    let { done } = run(
      `
        let size = 450000;
        for (let i = 0; i < 60; i++) {
          await realm.fs.writeText('big.txt', String(i % 10).repeat(size));
        }
        return (await realm.fs.readText('big.txt')).length;
      `,
      {
        io: {
          ...io,
          readSource: async () => ({ status: 404, content: '', binary: false }),
          writeFile: async (_url: string, content: string) => content,
        },
      },
    );
    assert.strictEqual(JSON.parse((await done).scriptResult), 450_000);
  });

  test("a script's searches go to its own realm's search", async function (assert) {
    let { done } = run(`
      const cards = await realm.cards.search({
        filter: {
          on: { module: ${JSON.stringify(`${testRealmURL}pet`)}, name: 'Pet' },
          eq: { name: 'Mango' },
        },
      });
      const entries = await realm.entries.search({}, { limit: 50 });
      return {
        cards: cards.cards.map((card) => card.path),
        entries: entries.entries.length > 0,
      };
    `);
    let result = JSON.parse((await done).scriptResult);
    assert.deepEqual(result.cards, ['Pet/mango.json']);
    assert.true(result.entries);
  });

  test('a script searches only its own realm', async function (assert) {
    let { done } = run(`
      try {
        await realm.entries.search({}, { realms: [${JSON.stringify(otherRealmURL)}] });
        return 'searched';
      } catch (error) {
        return error.message;
      }
    `);
    assert.true(
      JSON.parse((await done).scriptResult).includes(
        'An automation run searches only its own realm',
      ),
    );
  });

  // A run whose token admits reads of the other test realm, as a run of an
  // automation whose card names that realm.
  function runReadingOther(code: string, runToken?: string) {
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    return run(code, {
      io: tool.automationRealmIO(testRealmURL, {
        runToken,
        otherRealms: [otherRealmURL],
      }),
    });
  }

  test('a script reads files, listings and cards of a realm the run reads, by URL', async function (assert) {
    let { done } = runReadingOther(`
      const other = ${JSON.stringify(otherRealmURL)};
      const card = await realm.cards.get(other + 'Pet/kiwi');
      return {
        text: await realm.fs.readText(other + 'notes/elsewhere.md'),
        exists: await realm.fs.exists(other + 'notes/elsewhere.md'),
        missing: await realm.fs.exists(other + 'notes/nowhere.md'),
        listed: (await realm.fs.list(other + 'notes/')).map((e) => e.path),
        card: { id: card.id, path: card.path, name: card.attributes.name, type: card.type },
      };
    `);
    let result = JSON.parse((await done).scriptResult);
    assert.deepEqual(result, {
      text: '# Elsewhere\n',
      exists: true,
      missing: false,
      listed: [`${otherRealmURL}notes/elsewhere.md`],
      card: {
        id: `${otherRealmURL}Pet/kiwi`,
        path: `${otherRealmURL}Pet/kiwi.json`,
        name: 'Kiwi',
        type: { module: `${otherRealmURL}pet`, name: 'Pet' },
      },
    });
  });

  test('a script searches a realm the run reads, alone or beside its own', async function (assert) {
    let { done } = runReadingOther(`
      const other = ${JSON.stringify(otherRealmURL)};
      const cards = await realm.cards.search({
        realm: other,
        filter: { on: { module: other + 'pet', name: 'Pet' }, eq: { name: 'Kiwi' } },
      });
      const entries = await realm.entries.search(
        {},
        { realms: [${JSON.stringify(testRealmURL)}, other], limit: 50 },
      );
      return {
        cards: cards.cards.map((card) => card.path),
        realms: [...new Set(entries.entries.map((e) => e.url.startsWith(other) ? 'other' : 'own'))].sort(),
      };
    `);
    let result = JSON.parse((await done).scriptResult);
    assert.deepEqual(result.cards, [`${otherRealmURL}Pet/kiwi.json`]);
    assert.deepEqual(result.realms, ['other', 'own']);
  });

  test('each read of a realm the run reads carries the run token', async function (assert) {
    let seen: (string | null)[] = [];
    let network = getService('network');
    let handler = async (request: Request) => {
      if (!request.url.startsWith(otherRealmURL)) {
        return null;
      }
      seen.push(request.headers.get('Authorization'));
      return new Response('from the other realm', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    };
    network.virtualNetwork.mount(handler, { prepend: true });
    try {
      let { done } = runReadingOther(
        `return await realm.fs.readText(${JSON.stringify(`${otherRealmURL}notes/elsewhere.md`)});`,
        'the-run-token',
      );
      assert.strictEqual(
        JSON.parse((await done).scriptResult),
        'from the other realm',
      );
    } finally {
      network.virtualNetwork.unmount(handler);
    }
    assert.deepEqual(seen, ['the-run-token']);
  });

  test('a script never writes a realm the run reads', async function (assert) {
    let { done } = runReadingOther(`
      try {
        await realm.fs.writeText(${JSON.stringify(`${otherRealmURL}notes/new.md`)}, 'nope');
        return 'written';
      } catch (error) {
        return error.message;
      }
    `);
    let message = JSON.parse((await done).scriptResult);
    assert.true(
      message.includes('writes only its own realm'),
      `the refusal names the realm the run writes: ${message}`,
    );
  });

  test('a script writes a realm the card gives write, by URL, each write carrying the run token to that realm', async function (assert) {
    let seen: { method: string; url: string; auth: string | null }[] = [];
    let staged = new Map<string, string>();
    let kiwi = JSON.stringify(
      {
        data: {
          type: 'card',
          attributes: { name: 'Kiwi' },
          meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
        },
      },
      null,
      2,
    );
    let network = getService('network');
    let handler = async (request: Request) => {
      if (!request.url.startsWith(otherRealmURL)) {
        return null;
      }
      seen.push({
        method: request.method,
        url: request.url,
        auth: request.headers.get('Authorization'),
      });
      if (request.method === 'GET') {
        let content = staged.get(request.url);
        if (content === undefined && request.url.endsWith('Pet/kiwi.json')) {
          content = kiwi;
        }
        return content === undefined
          ? new Response('not found', { status: 404 })
          : new Response(content, {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            });
      }
      if (request.url === `${otherRealmURL}_atomic`) {
        return new Response(JSON.stringify({ 'atomic:results': [{}] }), {
          status: 201,
          headers: { 'content-type': 'application/vnd.api+json' },
        });
      }
      staged.set(request.url, await request.text());
      return new Response(null, { status: 204 });
    };
    network.virtualNetwork.mount(handler, { prepend: true });
    try {
      let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
      let { done } = run(
        `
          const other = ${JSON.stringify(otherRealmURL)};
          const written = await realm.fs.writeText(other + 'notes/new.md', '# New\\n');
          const updated = await realm.cards.update(other + 'Pet/kiwi', { name: 'Kiwi II' });
          return {
            written: written.path,
            updated: updated.path,
            readBack: await realm.fs.readText(other + 'notes/new.md'),
          };
        `,
        {
          io: tool.automationRealmIO(testRealmURL, {
            runToken: 'the-run-token',
            otherRealms: [otherRealmURL],
            writeRealms: [otherRealmURL],
          }),
        },
      );
      let result = JSON.parse((await done).scriptResult);
      assert.deepEqual(result, {
        written: `${otherRealmURL}notes/new.md`,
        updated: `${otherRealmURL}Pet/kiwi.json`,
        readBack: '# New\n',
      });
    } finally {
      network.virtualNetwork.unmount(handler);
    }
    let writes = seen.filter(({ method }) => method === 'POST');
    assert.deepEqual(
      writes.map(({ url }) => url),
      [`${otherRealmURL}notes/new.md`, `${otherRealmURL}_atomic`],
      'the file is written where it is, and the card update goes to that realm’s own atomic write',
    );
    assert.true(
      seen.every(({ auth }) => auth === 'the-run-token'),
      'every call to the realm carries the run token',
    );
  });

  test('in a realm the card gives write, a .json of plain data is held to the file limit and a card document to the card limit', async function (assert) {
    let posted: string[] = [];
    let network = getService('network');
    let handler = async (request: Request) => {
      if (!request.url.startsWith(otherRealmURL)) {
        return null;
      }
      if (request.method === 'GET') {
        return new Response('not found', { status: 404 });
      }
      posted.push(request.url);
      return new Response(null, { status: 204 });
    };
    let environment = getService('environment-service');
    let limits = {
      card: environment.cardSizeLimitBytes,
      file: environment.fileSizeLimitBytes,
    };
    environment.cardSizeLimitBytes = 512;
    environment.fileSizeLimitBytes = 4096;
    network.virtualNetwork.mount(handler, { prepend: true });
    try {
      let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
      let { done } = run(
        `
          const other = ${JSON.stringify(otherRealmURL)};
          const data = JSON.stringify({ readings: 'x'.repeat(1000) });
          const card = JSON.stringify({
            data: {
              type: 'card',
              attributes: { notes: 'x'.repeat(600) },
              meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
            },
          });
          const saved = await realm.fs.writeText(other + 'feed/day.json', data);
          let refused;
          try {
            await realm.fs.writeText(other + 'Pet/big.json', card);
          } catch (e) {
            refused = e.message;
          }
          return { saved: saved.saved, refused };
        `,
        {
          io: tool.automationRealmIO(testRealmURL, {
            runToken: 'the-run-token',
            otherRealms: [otherRealmURL],
            writeRealms: [otherRealmURL],
          }),
        },
      );
      let result = JSON.parse((await done).scriptResult);
      assert.true(result.saved, 'a 1,000-byte .json of plain data is saved');
      assert.strictEqual(
        result.refused,
        `realm.fs.writeText can write at most 512 bytes in one card's file; the content for ${otherRealmURL}Pet/big.json is 705 bytes`,
      );
    } finally {
      network.virtualNetwork.unmount(handler);
      environment.cardSizeLimitBytes = limits.card;
      environment.fileSizeLimitBytes = limits.file;
    }
    assert.deepEqual(
      posted,
      [`${otherRealmURL}feed/day.json`],
      'only the plain-data file is sent',
    );
  });

  test('a script that writes one other realm is refused a write to another it only reads', async function (assert) {
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let elsewhere = 'http://test-realm/elsewhere/';
    let { done } = run(
      `
        try {
          await realm.fs.writeText(${JSON.stringify(`${otherRealmURL}notes/new.md`)}, 'nope');
          return 'written';
        } catch (error) {
          return error.message;
        }
      `,
      {
        io: tool.automationRealmIO(testRealmURL, {
          otherRealms: [otherRealmURL, elsewhere],
          writeRealms: [elsewhere],
        }),
      },
    );
    let message = JSON.parse((await done).scriptResult);
    assert.true(
      message.includes(
        `writes only its own realm, ${testRealmURL}, and ${elsewhere}`,
      ),
      `the refusal names the realms the run writes: ${message}`,
    );
  });

  test('a run that reads no other realm still searches only its own', async function (assert) {
    let { done } = run(`
      try {
        await realm.cards.search({ realm: ${JSON.stringify(otherRealmURL)} });
        return 'searched';
      } catch (error) {
        return error.message;
      }
    `);
    assert.true(
      JSON.parse((await done).scriptResult).includes(
        'realm.cards.search searches only this realm',
      ),
    );
  });

  test('progress and console lines go to the progress sink with their script line, redacted', async function (assert) {
    let token = 'the-run-token-0123456789';
    let { events, done } = run(
      `realm.progress.plan(['fetch roster', 'write findings']);
realm.progress.milestone('fetch roster');
realm.progress.task('Fetched the roster, key ghp_abcdefghijklmnopqrstuvwxyz0123');
console.log('fetched', { count: 2 });
console.warn('token', ${JSON.stringify(token)});
console.info('key ghp_abcdefghijklmnopqrstuvwxyz0123');
console.error(new Error('upstream refused'));
await realm.activity('Compared the roster');
return 'done';`,
      { secrets: [token] },
    );
    await done;
    let shown = events.map((event) => {
      let { at, ...rest } = event;
      assert.strictEqual(typeof at, 'number');
      return rest;
    });
    assert.deepEqual(shown, [
      { kind: 'plan', milestones: ['fetch roster', 'write findings'] },
      { kind: 'milestone', name: 'fetch roster' },
      { kind: 'task', text: `Fetched the roster, key ${REDACTED}` },
      {
        kind: 'console',
        level: 'log',
        message: 'fetched {"count":2}',
        line: 4,
      },
      { kind: 'console', level: 'warn', message: `token ${REDACTED}`, line: 5 },
      { kind: 'console', level: 'info', message: `key ${REDACTED}`, line: 6 },
      {
        kind: 'console',
        level: 'error',
        message: 'Error: upstream refused',
        line: 7,
      },
      { kind: 'activity', line: 'Compared the roster' },
    ]);
  });

  test('a run reports at most its limit of console and progress lines, and says how many it dropped', async function (assert) {
    let { events, done } = run(`
      for (let i = 0; i < ${MAX_RUN_NOTIFICATIONS + 25}; i++) {
        console.log('line ' + i);
      }
      return 'done';
    `);
    await done;
    let lines = events.filter((event) => event.kind === 'console');
    assert.strictEqual(lines.length, MAX_RUN_NOTIFICATIONS + 1);
    let last = lines[lines.length - 1] as Extract<
      RunProgressEvent,
      { kind: 'console' }
    >;
    assert.strictEqual(last.level, 'warn');
    assert.true(
      last.message.startsWith('25 console and progress lines were dropped'),
      last.message,
    );
  });

  test("the script's result and its error are redacted", async function (assert) {
    let token = 'the-run-token-0123456789';
    let { done } = run(`return { echoed: ${JSON.stringify(token)} };`, {
      secrets: [token],
    });
    assert.deepEqual(JSON.parse((await done).scriptResult), {
      echoed: REDACTED,
    });
    let failed = run(
      `throw new Error('vendor said ' + ${JSON.stringify(token)});`,
      {
        secrets: [token],
      },
    );
    await assert.rejects(failed.done, (error: Error) => {
      return error.message.includes(REDACTED) && !error.message.includes(token);
    });
  });

  test("an error the script throws itself is the script's error, with its line", async function (assert) {
    let { done } = run(`let total = 1;\nthrow new Error('upstream said no');`);
    await assert.rejects(done, (error: unknown) => {
      return (
        error instanceof RealmScriptError &&
        error.scriptError.line === 2 &&
        error.scriptError.message === 'upstream said no'
      );
    });
  });

  test('a script as long as a run takes compiles, runs and reports its lines', async function (assert) {
    // A library of small functions, as a script that carries its own library
    // is, padded with a comment to the longest script a run takes. Its last
    // line throws, so the error's line shows QuickJS read all of it.
    let library: string[] = [];
    let size = 0;
    let count = 0;
    while (size < MAX_AUTOMATION_SCRIPT_CHARS - 1_000) {
      let line = `function step${count}(value) { return { step: ${count}, value: value + ${count} }; }\n`;
      library.push(line);
      size += line.length;
      count++;
    }
    let call = `let total = step0(1).value + step${count - 1}(1).value;\n`;
    let last = `throw new Error('reached the end with ' + total);`;
    let padding =
      MAX_AUTOMATION_SCRIPT_CHARS - size - call.length - last.length - 3;
    let code = `${library.join('')}${call}//${'x'.repeat(padding)}\n${last}`;
    assert.strictEqual(code.length, MAX_AUTOMATION_SCRIPT_CHARS);

    let { done } = run(code);
    await assert.rejects(done, (error: unknown) => {
      return (
        error instanceof RealmScriptError &&
        error.scriptError.line === count + 3 &&
        error.scriptError.message === `reached the end with ${count + 1}`
      );
    });
  });

  test("a realm call's error is the call failing the run, not the script's error", async function (assert) {
    let caught = run(`
      try {
        await realm.cards.get('no/such-card');
        return 'read';
      } catch (error) {
        return { name: error.name, isError: error instanceof Error };
      }
    `);
    assert.deepEqual(JSON.parse((await caught.done).scriptResult), {
      name: 'RealmCallError',
      isError: true,
    });

    let uncaught = run(`await realm.cards.get('no/such-card');`);
    await assert.rejects(uncaught.done, (error: unknown) => {
      return error instanceof RealmCallFailure;
    });

    let rethrown = run(`
      try {
        await realm.cards.get('no/such-card');
      } catch (error) {
        throw new Error('could not read: ' + error.message);
      }
    `);
    await assert.rejects(
      rethrown.done,
      (error: unknown) => error instanceof RealmScriptError,
      'an error the script throws in its place is its own',
    );
  });

  test('a realm call that rejects with a plain object reads as what the object says, naming the call and its path', async function (assert) {
    let rejection = {
      errors: [
        {
          status: 413,
          title: 'Payload Too Large',
          message:
            'File size (600000 bytes) exceeds maximum allowed size (524288 bytes)',
        },
      ],
    };
    let script = (code: string) =>
      runRealmCode(
        {
          code,
          realmURL: testRealmURL,
          timeoutMs: 5_000,
          surface: 'automation',
          automation: CONTEXT,
        },
        (method) =>
          method === 'fs.writeText'
            ? Promise.reject(rejection)
            : Promise.resolve(null),
      );
    let expected =
      'realm.fs.writeText("feed/example-resort/2026-12-01.json") failed: Payload Too Large: File size (600000 bytes) exceeds maximum allowed size (524288 bytes) (HTTP 413)';

    let caught = await script(`
      try {
        await realm.fs.writeText('feed/example-resort/2026-12-01.json', '{}');
      } catch (error) {
        return { name: error.name, message: error.message };
      }
    `);
    assert.deepEqual(JSON.parse(caught.scriptResult), {
      name: 'RealmCallError',
      message: expected,
    });

    await assert.rejects(
      script(
        `await realm.fs.writeText('feed/example-resort/2026-12-01.json', '{}');`,
      ),
      (error: unknown) =>
        error instanceof RealmCallFailure && error.message === expected,
      'a call the script lets through fails the run with the same message',
    );
  });

  test('a run writes a 5 MB JSON file of data and reads it back', async function (assert) {
    let { done } = run(`
      const items = [];
      for (let i = 0; i < 100000; i++) {
        items.push({ i, name: 'forecast ' + i, depth: [i % 7, i % 11, i % 13] });
      }
      const text = JSON.stringify(items);
      await realm.fs.writeText('feed/day.json', text);
      const back = await realm.fs.readText('feed/day.json');
      return {
        written: text.length,
        read: back.length,
        items: JSON.parse(back).length,
      };
    `);
    let result = await done;
    let { written, read, items } = JSON.parse(result.scriptResult);
    assert.true(written > 5_000_000, `the file is ${written} bytes`);
    assert.strictEqual(read, written, 'the run reads back what it wrote');
    assert.strictEqual(items, 100_000);
    assert.deepEqual(result.written, [`${testRealmURL}feed/day.json`]);
  });

  test("a write past the realm's limit for one file is refused before it is sent, naming the call, the limit, the path and the size", async function (assert) {
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let io = tool.automationRealmIO(testRealmURL);
    let sent: string[] = [];
    let { done } = run(
      `
        const messages = [];
        const attempt = async (call) => {
          try {
            await call();
            messages.push('saved');
          } catch (error) {
            messages.push(error.message);
          }
        };
        await attempt(() =>
          realm.fs.writeText('feed/day.json', JSON.stringify({ pad: 'x'.repeat(2000) })),
        );
        await attempt(() =>
          realm.fs.writeText('notes/long.md', '雪'.repeat(400)),
        );
        await attempt(() =>
          realm.fs.writeText(
            'Pet/big.json',
            JSON.stringify({
              data: {
                type: 'card',
                attributes: { name: 'x'.repeat(600) },
                meta: { adoptsFrom: { module: '../pet', name: 'Pet' } },
              },
            }),
          ),
        );
        await attempt(() => realm.fs.writeText('feed/small.json', '{"ok":true}'));
        return messages;
      `,
      {
        io: {
          ...io,
          fileSizeLimitBytes: 1024,
          cardSizeLimitBytes: 512,
          readSource: async () => ({ status: 404, content: '', binary: false }),
          writeFile: async (url: string, content: string) => {
            sent.push(url);
            return content;
          },
        },
      },
    );
    assert.deepEqual(JSON.parse((await done).scriptResult), [
      'realm.fs.writeText can write at most 1 KiB in one file; the content for feed/day.json is 2,010 bytes',
      'realm.fs.writeText can write at most 1 KiB in one file; the content for notes/long.md is 1,200 bytes',
      "realm.fs.writeText can write at most 512 bytes in one card's file; the content for Pet/big.json is 704 bytes",
      'saved',
    ]);
    assert.deepEqual(
      sent,
      [`${testRealmURL}feed/small.json`],
      'nothing past the limit reaches the realm',
    );
  });

  test('a card update the realm refuses once the script ends is the call failing the run', async function (assert) {
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let io = tool.automationRealmIO(testRealmURL);
    let { done } = run(
      `await realm.cards.update('Pet/mango', { name: 'Mango II' });`,
      {
        io: {
          ...io,
          saveCards: async () => {
            throw new Error('The realm refused the write: 422');
          },
        },
      },
    );
    await assert.rejects(done, (error: unknown) => {
      return (
        error instanceof RealmCallFailure &&
        error.message === 'The realm refused the write: 422'
      );
    });
  });

  test('a watcher sees what each fetch ended with, and a body that fails while it is read, until it stops watching', async function (assert) {
    let network = getService('network');
    let seen: string[] = [];
    let unwatch = network.watchFetches((url, result) => {
      seen.push(
        `${new URL(url).pathname.split('/').pop()} ${
          'error' in result ? 'error' : result.response.status
        }`,
      );
      throw new Error('a watcher that throws changes nothing');
    });
    let unmount = answerWith('notes/torn.md', () => tornBody());
    try {
      let found = await network.authedFetch(`${testRealmURL}notes/first.md`, {
        headers: { Accept: 'application/vnd.card+source' },
      });
      let missing = await network.authedFetch(`${testRealmURL}notes/none.md`, {
        headers: { Accept: 'application/vnd.card+source' },
      });
      let torn = await network.fetch(`${testRealmURL}notes/torn.md`);
      await assert.rejects(torn.text());
      // The watch reads its own copy of the body, which fails alongside.
      await new Promise((resolve) => setTimeout(resolve, 0));
      unwatch();
      await network.authedFetch(`${testRealmURL}notes/first.md`, {
        headers: { Accept: 'application/vnd.card+source' },
      });
      assert.deepEqual([found.status, missing.status], [200, 404]);
      assert.deepEqual(
        seen,
        ['first.md 200', 'none.md 404', 'torn.md 200', 'torn.md error'],
        'the torn body is reported again as an error, and the fetch after unwatching is not seen',
      );
    } finally {
      unmount();
    }
  });

  test('a realm call that fails on its own terms is call-failed, and one the platform failed is run-failed', async function (assert) {
    let network = getService('network');
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let outcomeOf = (path: string) =>
      watchedScriptOutcome(
        network,
        () =>
          runAutomationScript({
            code: `await realm.fs.readText(${JSON.stringify(path)});`,
            realmURL: testRealmURL,
            automation: CONTEXT,
            secondsCap: 30,
            io: tool.automationRealmIO(testRealmURL),
            progress: { record: () => undefined },
          }),
        [],
      );
    let reasonOf = async (path: string) => {
      let outcome = await outcomeOf(path);
      return outcome.state === 'error' ? outcome.reason : outcome.state;
    };
    let unmounts = [
      answerWith('notes/down.md', () => new Response('down', { status: 503 })),
      answerWith('notes/shed.md', () => new Response('busy', { status: 429 })),
      answerWith('notes/torn.md', () => tornBody()),
    ];
    try {
      assert.deepEqual(
        {
          missing: await reasonOf('notes/none.md'),
          down: await reasonOf('notes/down.md'),
          shed: await reasonOf('notes/shed.md'),
          torn: await reasonOf('notes/torn.md'),
          read: await reasonOf('notes/first.md'),
        },
        {
          missing: 'call-failed',
          down: 'run-failed',
          shed: 'run-failed',
          torn: 'run-failed',
          read: 'complete',
        },
      );
    } finally {
      unmounts.forEach((unmountOne) => unmountOne());
    }
  });

  test("reading .data from a card a read answers is the script's TypeError, naming the card's shape", async function (assert) {
    let petRef = `{ module: ${JSON.stringify(`${testRealmURL}pet`)}, name: 'Pet' }`;
    for (let { code, answers } of [
      {
        code: `const card = await realm.cards.get('Pet/mango');\nreturn card.data.attributes.name;`,
        answers: 'realm.cards.get returns the card itself',
      },
      {
        code: `const { cards } = await realm.cards.search({ filter: { on: ${petRef}, eq: { name: 'Mango' } } });\nreturn cards[0].data.attributes.name;`,
        answers: 'realm.cards.search returns each card itself',
      },
    ]) {
      let { done } = run(code);
      await assert.rejects(
        done,
        (error: unknown) =>
          error instanceof RealmScriptError &&
          error.scriptError.name === 'TypeError' &&
          error.scriptError.message ===
            `${answers}: ${FOUND_CARD_SHAPE}. There is no .data; read its fields from .attributes and its links from .relationships`,
        answers,
      );
    }
  });

  test('a bad progress argument throws in the script', async function (assert) {
    let { done } = run(`
      const errors = [];
      for (const call of [
        () => realm.progress.milestone(''),
        () => realm.progress.plan([]),
        () => realm.progress.task('Grouped the bug label'),
        () => realm.progress.milestone('Group by label'),
        () => realm.progress.task(''),
        () => realm.progress.task('x'.repeat(201)),
        () => realm.progress.task(3),
      ]) {
        try { call(); } catch (error) { errors.push(error.message); }
      }
      return errors;
    `);
    assert.deepEqual(JSON.parse((await done).scriptResult), [
      'realm.progress.milestone expects milestone names of 1 to 80 characters',
      'realm.progress.plan expects 1 to 50 milestone names',
      'realm.progress.task reports a task inside a milestone: call realm.progress.milestone first',
      'realm.progress.task expects a task of 1 to 200 characters',
      'realm.progress.task expects a task of 1 to 200 characters',
      'realm.progress.task expects a task of 1 to 200 characters',
    ]);
  });

  test('realm.progress.count records nothing, and the run says once that tasks take its place', async function (assert) {
    let { events, done } = run(`realm.progress.milestone('Import');
realm.progress.count(1, 3);
realm.progress.count(2, 3);
realm.progress.count(9, 3);
return 'done';`);
    assert.strictEqual((await done).scriptResult, JSON.stringify('done'));
    assert.deepEqual(
      events.map(({ at: _at, ...rest }) => rest),
      [
        { kind: 'milestone', name: 'Import' },
        {
          kind: 'console',
          level: 'warn',
          message:
            'realm.progress.count records nothing. Report each notable task inside a milestone with realm.progress.task instead.',
          line: 2,
        },
      ],
    );
  });

  test('a script that runs past its seconds cap is stopped at its time limit', async function (assert) {
    let { done } = run('while (true) {}', { secondsCap: 1 });
    await assert.rejects(
      done,
      /reached its time limit of 1 s \(its seconds cap\)/,
    );
  });

  test('a script whose run stops running is stopped, and rejects as a stopped run', async function (assert) {
    let controller = new AbortController();
    let { done } = run('while (true) {}', { signal: controller.signal });
    setTimeout(() => controller.abort(new AutomationRunStoppedError()), 200);
    let error = await done.then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.true(
      error instanceof AutomationRunStoppedError,
      `it rejects with the stopped error, not a plain Error: ${String(error)}`,
    );
  });

  test('a script waiting past its seconds cap is stopped at its time limit', async function (assert) {
    let { done } = run('await new Promise(() => {});', { secondsCap: 1 });
    await assert.rejects(
      done,
      /reached its time limit of 1 s \(its seconds cap\)/,
    );
  });
  test("an uncaught error ends the run's progress with its message, its script line and its stack in the script's lines", async function (assert) {
    let { events, done } = run(
      [
        'function fetchRoster() {',
        "  throw new Error('no roster sk-live-0123456789abcdefgh');",
        '}',
        'fetchRoster();',
      ].join('\n'),
    );
    await assert.rejects(done, /no roster/);
    let last = events[events.length - 1] as Extract<
      RunProgressEvent,
      { kind: 'error' }
    >;
    assert.strictEqual(last.kind, 'error');
    assert.true(last.message.includes('no roster'), last.message);
    assert.false(
      last.message.includes('sk-live-0123456789abcdefgh'),
      'the message is redacted',
    );
    assert.strictEqual(last.line, 2, 'the line it was thrown on');
    assert.true(
      /script line 2[\s\S]*script line 4/.test(last.stack ?? ''),
      `each frame names the script's own line: ${last.stack}`,
    );
    assert.false(
      (last.stack ?? '').includes('realm-code.js'),
      "no frame names the wrapper's file",
    );
    assert.false(
      /script line [05-9]/.test(last.stack ?? ''),
      `no frame is outside the script's 4 lines: ${last.stack}`,
    );
  });

  test("a TypeError's line is reported too", async function (assert) {
    let { events, done } = run(
      ['const roster = null;', 'roster.items;'].join('\n'),
    );
    await assert.rejects(done);
    let last = events[events.length - 1] as Extract<
      RunProgressEvent,
      { kind: 'error' }
    >;
    assert.strictEqual(last.kind, 'error');
    assert.strictEqual(last.line, 2);
  });

  test('a run stopped at its time limit ends its progress with that error', async function (assert) {
    let { events, done } = run('while (true) {}', { secondsCap: 1 });
    await assert.rejects(done);
    let last = events[events.length - 1] as Extract<
      RunProgressEvent,
      { kind: 'error' }
    >;
    assert.strictEqual(last.kind, 'error');
    assert.true(/reached its time limit/.test(last.message), last.message);
    assert.strictEqual(last.line, undefined, 'a time limit names no line');
    assert.strictEqual(last.stack, undefined);
  });
  const CLASSIFY = {
    instruction: 'Classify the ticket',
    outputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
      additionalProperties: false,
    },
  };

  function chatAnswer(content: string) {
    return {
      model: 'openai/gpt-4.1-mini-batch',
      choices: [{ message: { content }, finish_reason: 'stop' }],
    };
  }

  function bodyFor(ticket: string) {
    return resolveChatBody(resolveRequest({ ...CLASSIFY, input: { ticket } }));
  }

  // The run's plan, milestone and task events, in order.
  function milestoneEvents(events: RunProgressEvent[]) {
    return events.flatMap((event) =>
      event.kind === 'plan'
        ? [`plan: ${event.milestones.join(', ')}`]
        : event.kind === 'milestone'
          ? [`milestone: ${event.name}`]
          : event.kind === 'task'
            ? [`task: ${event.text}`]
            : [],
    );
  }

  // A script written for plain `realm.resolve`, which runs the same with
  // batched AI on and off: it reads its cursor, logs, writes a file, asks
  // for two labels together, then writes them.
  const LABELS_SCRIPT = `
    realm.progress.plan(['classify tickets', 'save labels']);
    realm.progress.milestone('classify tickets');
    const cursor = await realm.fs.readText('cursor.txt');
    console.log('cursor ' + cursor.trim());
    await realm.fs.writeText('out/started.txt', 'from ' + cursor.trim());
    const answers = await Promise.all(
      ['one', 'two'].map((ticket) =>
        realm.resolve({ ...${JSON.stringify(CLASSIFY)}, input: { ticket } }),
      ),
    );
    realm.progress.milestone('save labels');
    const labels = answers.map((answer) => answer.output.label);
    await realm.fs.writeText('out/labels.json', JSON.stringify(labels));
    console.log('saved ' + labels.join(','));
    return labels;
  `;

  // One pass of an automation run with batched AI on. `submit` answers the
  // batch a pass ends with, `resolve` answers a request sent at the normal
  // price, and `read` answers the run's journal for a later pass
  // (`replayFrom`). Records what each was sent, and each file the pass
  // wrote.
  function batchingPass(
    code: string,
    {
      submit = async () => ({ id: 'batch_1' }),
      resolve,
      resolveChat,
      read,
      ...overrides
    }: Partial<AutomationRunOptions> & {
      submit?: SubmitRunBatch;
      resolve?: AutomationRealmIO['resolve'];
      resolveChat?: AutomationRealmIO['resolveChat'];
      read?: () => Promise<RunJournalRead>;
    } = {},
  ) {
    let submitted: RunBatchSubmit[] = [];
    let sentNow: unknown[] = [];
    let writes: string[] = [];
    let tool = new RunRealmCodeTool(getService('tool-service').toolContext);
    let base = tool.automationRealmIO(testRealmURL);
    let io: AutomationRealmIO = {
      ...base,
      writeFile: async (url, content, expected) => {
        writes.push(url.slice(testRealmURL.length));
        return await base.writeFile(url, content, expected);
      },
      resolve: async (request, signal) => {
        sentNow.push(request.input);
        if (resolve) {
          return await resolve(request, signal);
        }
        throw new Error('nothing is sent at the normal price');
      },
      ...(resolveChat ? { resolveChat } : {}),
      submitBatch: async (batch, signal) => {
        submitted.push(batch);
        return await submit(batch, signal);
      },
      ...(read ? { readRunJournal: async () => await read() } : {}),
    };
    return {
      submitted,
      sentNow,
      writes,
      ...run(code, {
        io,
        batching: true,
        batchDeadlineMinutes: 90,
        ...overrides,
      }),
    };
  }

  test('with batched AI on, a pass whose script waits only on realm.resolve sends every request it waits on as one batch, and ends', async function (assert) {
    let { submitted, sentNow, writes, events, done } =
      batchingPass(LABELS_SCRIPT);
    let result = await done;

    assert.strictEqual(
      result.waitingOn,
      'batch_1',
      'the run waits on the batch',
    );
    assert.strictEqual(
      sentNow.length,
      0,
      'nothing is sent at the normal price',
    );
    assert.strictEqual(submitted.length, 1, 'one batch is submitted');
    let [batch] = submitted;
    assert.strictEqual(batch.model, RESOLVE_LLM);
    assert.strictEqual(batch.deadlineSeconds, 90 * 60, "the card's deadline");
    assert.strictEqual(batch.milestone, 'classify tickets');
    assert.deepEqual(
      batch.requests,
      [
        { customId: '0', body: bodyFor('one') },
        { customId: '1', body: bodyFor('two') },
      ],
      'each request is the chat completion realm.resolve would send',
    );
    assert.deepEqual(
      batch.journal.map(({ method, customId, value, error }) => ({
        method,
        customId,
        answered: value !== undefined || error !== undefined,
      })),
      [
        { method: 'fs.readText', customId: undefined, answered: true },
        { method: 'fs.writeText', customId: undefined, answered: true },
        { method: 'resolve', customId: '0', answered: false },
        { method: 'resolve', customId: '1', answered: false },
      ],
      'the journal holds every call the pass made, and the requests the batch answers',
    );
    assert.deepEqual(writes, ['out/started.txt'], 'the script went no further');
    assert.true(
      milestoneEvents(events).some((line) =>
        /^task: Sent 2 AI requests as one batch, answered by .*; the run waits for it$/.test(
          line,
        ),
      ),
      milestoneEvents(events).join('\n'),
    );
  });

  test("the next pass replays the run's journal and the batch's answers, and the script goes on from where it stopped", async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;

    let { submitted, sentNow, writes, events, done } = batchingPass(
      LABELS_SCRIPT,
      {
        replayFrom: '2026-11-13T11:30:00.000Z',
        read: async () => ({
          entries: batch.journal,
          batch: {
            id: 'batch_1',
            late: false,
            state: 'completed',
            requests: [
              {
                customId: '0',
                body: bodyFor('one'),
                answer: chatAnswer('{"label":"bug"}'),
              },
              {
                customId: '1',
                body: bodyFor('two'),
                answer: chatAnswer('{"label":"idea"}'),
              },
            ],
          },
        }),
      },
    );
    let result = await done;

    assert.strictEqual(result.waitingOn, undefined, 'the script finished');
    assert.deepEqual(JSON.parse(result.scriptResult), ['bug', 'idea']);
    assert.strictEqual(submitted.length, 0, 'no other batch is submitted');
    assert.strictEqual(
      sentNow.length,
      0,
      'nothing is sent at the normal price',
    );
    assert.deepEqual(
      writes,
      ['out/labels.json'],
      'the write the last pass made is answered from the journal, not made again',
    );
    let consoleLines = events.flatMap((event) =>
      event.kind === 'console' ? [event.message] : [],
    );
    assert.deepEqual(
      consoleLines,
      ['saved bug,idea'],
      'only what the script does past the journal reaches the run log',
    );
    assert.deepEqual(milestoneEvents(events), [
      'task: Batched AI completed: picked up the answers to its 2 AI requests',
      'milestone: save labels',
    ]);
  });

  test("a late batch's requests go at the normal price before the replay, and the script gets those answers", async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;
    let sentLate: Record<string, unknown>[] = [];

    let { events, done } = batchingPass(LABELS_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: {
          id: 'batch_1',
          late: true,
          state: 'in_progress',
          requests: [
            { customId: '0', body: bodyFor('one') },
            { customId: '1', body: bodyFor('two') },
          ],
        },
      }),
      resolveChat: async (body) => {
        sentLate.push(body);
        return { output: { label: 'urgent' }, model: 'openai/gpt-4.1-mini' };
      },
    });
    let result = await done;

    assert.deepEqual(JSON.parse(result.scriptResult), ['urgent', 'urgent']);
    assert.deepEqual(
      sentLate,
      [bodyFor('one'), bodyFor('two')],
      'each request is sent as it was batched',
    );
    assert.true(
      milestoneEvents(events).includes(
        "task: Deadline reached: sent the batch's 2 AI requests at the normal price",
      ),
      milestoneEvents(events).join('\n'),
    );
  });

  test('a batch answer that fails is that request’s realm.resolve error in the next pass', async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;

    let { done } = batchingPass(
      `
      try {
        return await (async () => { ${LABELS_SCRIPT} })();
      } catch (error) {
        return 'failed: ' + error.message;
      }
      `,
      {
        replayFrom: '2026-11-13T11:30:00.000Z',
        read: async () => ({
          entries: batch.journal,
          batch: {
            id: 'batch_1',
            late: false,
            state: 'completed',
            requests: [
              {
                customId: '0',
                body: bodyFor('one'),
                answer: chatAnswer('{"label":"bug"}'),
              },
              {
                customId: '1',
                body: bodyFor('two'),
                answer: chatAnswer('{"category":"bug"}'),
              },
            ],
          },
        }),
      },
    );
    let result = JSON.parse((await done).scriptResult);

    assert.true(
      /does not match outputSchema/.test(result),
      `an answer that doesn't match the request's schema is that request's error: ${result}`,
    );
  });

  test('a script that takes another path on replay fails the run, and commits nothing', async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;
    let entries = batch.journal.map((entry) =>
      entry.method === 'fs.readText'
        ? { ...entry, args: JSON.stringify(['elsewhere.txt']) }
        : entry,
    );

    let { done } = batchingPass(LABELS_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries,
        batch: {
          id: 'batch_1',
          late: false,
          state: 'completed',
          requests: [
            {
              customId: '0',
              body: bodyFor('one'),
              answer: chatAnswer('{"label":"bug"}'),
            },
            {
              customId: '1',
              body: bodyFor('two'),
              answer: chatAnswer('{"label":"idea"}'),
            },
          ],
        },
      }),
    });

    await assert.rejects(done, /took another path/);
  });

  test('a later pass drops a line its script made before the answer to its last journaled call reached it', async function (assert) {
    let script = `
      const pending = Promise.all(
        ['one', 'two'].map((ticket) =>
          realm.resolve({ ...${JSON.stringify(CLASSIFY)}, input: { ticket } }),
        ),
      );
      console.log('asked');
      const answers = await pending;
      console.log('got ' + answers.map((answer) => answer.output.label).join(','));
      return 'done';
    `;
    let first = batchingPass(script);
    await first.done;
    let [batch] = first.submitted;
    assert.deepEqual(
      first.events.flatMap((event) =>
        event.kind === 'console' ? [event.message] : [],
      ),
      ['asked'],
      'the first pass logs its line before its batch',
    );

    let { events, done } = batchingPass(script, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: {
          id: 'batch_1',
          late: false,
          state: 'completed',
          requests: [
            {
              customId: '0',
              body: bodyFor('one'),
              answer: chatAnswer('{"label":"bug"}'),
            },
            {
              customId: '1',
              body: bodyFor('two'),
              answer: chatAnswer('{"label":"idea"}'),
            },
          ],
        },
      }),
    });
    await done;

    assert.deepEqual(
      events.flatMap((event) =>
        event.kind === 'console' ? [event.message] : [],
      ),
      ['got bug,idea'],
      'the line the first pass logged is not logged again',
    );
  });

  test('a later pass whose script takes another path and then throws fails the run as having taken another path', async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;

    let { done } = batchingPass(
      `await realm.fs.readText('cursor.txt'); throw new Error('boom');`,
      {
        replayFrom: '2026-11-13T11:30:00.000Z',
        read: async () => ({
          entries: batch.journal,
          batch: {
            id: 'batch_1',
            late: false,
            state: 'completed',
            requests: [
              {
                customId: '0',
                body: bodyFor('one'),
                answer: chatAnswer('{"label":"bug"}'),
              },
              {
                customId: '1',
                body: bodyFor('two'),
                answer: chatAnswer('{"label":"idea"}'),
              },
            ],
          },
        }),
      },
    );

    await assert.rejects(done, /took another path/);
  });

  test("a later pass's script reads the time the run's first pass started", async function (assert) {
    let { done } = batchingPass(
      `return { day: new Date().toISOString().slice(0, 10), now: Date.now(), called: Date().length > 0, given: new Date('2020-02-02T00:00:00Z').toISOString() };`,
      {
        replayFrom: '2026-01-01T00:00:00.000Z',
        read: async () => ({ entries: [], batch: null }),
      },
    );
    let result = JSON.parse((await done).scriptResult);

    assert.strictEqual(result.day, '2026-01-01');
    assert.true(
      result.now - Date.parse('2026-01-01T00:00:00.000Z') < 60_000,
      `Date.now() reads the first pass's start plus this pass's time: ${result.now}`,
    );
    assert.true(result.called);
    assert.strictEqual(
      result.given,
      '2020-02-02T00:00:00.000Z',
      'a Date made from a given time is that time',
    );
  });

  test('without batching (a Preview, or a card that leaves batched AI off), the same script sends each realm.resolve at the normal price, in one pass', async function (assert) {
    for (let overrides of [
      { automation: { ...CONTEXT, dryRun: true } },
      { batching: false },
    ]) {
      let { submitted, sentNow, done } = batchingPass(LABELS_SCRIPT, {
        ...overrides,
        resolve: async (request) => ({
          output: {
            label: `label-${(request.input as { ticket: string }).ticket}`,
          },
          model: 'test/model',
        }),
      });
      let result = await done;

      assert.strictEqual(result.waitingOn, undefined);
      assert.deepEqual(JSON.parse(result.scriptResult), [
        'label-one',
        'label-two',
      ]);
      assert.strictEqual(submitted.length, 0, 'no batch is submitted');
      assert.deepEqual(sentNow, [{ ticket: 'one' }, { ticket: 'two' }]);
    }
  });

  test('a batch the realm server refuses sends the requests at the normal price, and the pass goes on', async function (assert) {
    let { submitted, sentNow, events, done } = batchingPass(LABELS_SCRIPT, {
      submit: async () => {
        throw new Error(
          "The batch of AI requests was refused: 403 - Batched AI isn't turned on on this realm server, so it submits no batches",
        );
      },
      resolve: async () => ({ output: { label: 'now' }, model: 'test/model' }),
    });
    let result = await done;

    assert.strictEqual(submitted.length, 1);
    assert.strictEqual(result.waitingOn, undefined);
    assert.deepEqual(JSON.parse(result.scriptResult), ['now', 'now']);
    assert.strictEqual(sentNow.length, 2);
    assert.true(
      milestoneEvents(events).some((line) =>
        /isn't turned on on this realm server.*go at the normal price from here on/.test(
          line,
        ),
      ),
      milestoneEvents(events).join('\n'),
    );
  });

  test('a request realm.resolve refuses is not held for a batch: the script gets its error at once', async function (assert) {
    let { submitted, done } = batchingPass(`
      try {
        await realm.resolve({ outputSchema: ${JSON.stringify(CLASSIFY.outputSchema)} });
        return 'resolved';
      } catch (error) {
        return error.message;
      }
    `);
    let result = await done;

    assert.strictEqual(submitted.length, 0);
    assert.true(/instruction/.test(JSON.parse(result.scriptResult)));
  });

  test('a later pass asks again for a completed batch it couldn’t read yet, and gets its results once it can', async function (assert) {
    let first = batchingPass(LABELS_SCRIPT);
    await first.done;
    let [batch] = first.submitted;
    let tries = 0;

    let { done } = batchingPass(LABELS_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => {
        tries++;
        if (tries < 2) {
          throw new BatchNotReadableYet('not yet');
        }
        return {
          entries: batch.journal,
          batch: {
            id: 'batch_1',
            late: false,
            state: 'completed',
            requests: ['one', 'two'].map((ticket, index) => ({
              customId: String(index),
              body: bodyFor(ticket),
              answer: chatAnswer('{"label":"bug"}'),
            })),
          },
        };
      },
    });
    let result = await done;

    assert.strictEqual(tries, 2);
    assert.deepEqual(JSON.parse(result.scriptResult), ['bug', 'bug']);
  });

  test('the automation tool answers waiting for a journal read that never gets an answer, and a script error once a retried read succeeds', async function (assert) {
    let realm = getService('realm');
    let network = getService('network');
    let claims = btoa(
      JSON.stringify({
        run: { id: 'run-1' },
        realmServerURL: 'http://journal.test/',
      }),
    );
    let runToken = `header.${claims}.signature`;
    let originalToken = realm.token;
    realm.token = () => runToken;
    let failures = 0;
    let reads = 0;
    let handler = async (request: Request) => {
      if (request.url === 'http://journal.test/_run-journal') {
        reads++;
        if (reads <= failures) {
          throw new TypeError('Failed to fetch');
        }
        return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      }
      return request.url.startsWith(`${testRealmURL}_run-`)
        ? new Response('{}', { status: 200 })
        : null;
    };
    network.virtualNetwork.mount(handler, { prepend: true });
    let outcomeOf = async () => {
      reads = 0;
      let tool = new RunAutomationTool(getService('tool-service').toolContext);
      let result = await tool.execute({
        json: {
          code: `throw new Error('the script failed');`,
          realmURL: testRealmURL,
          automation: CONTEXT,
          secondsCap: 60,
          endsAt: new Date(Date.now() + 60_000).toISOString(),
          batchDeadlineMinutes: 90,
          batching: true,
          replayFrom: '2026-11-13T11:30:00.000Z',
        },
      });
      return result.json as Record<string, unknown>;
    };
    try {
      failures = 1;
      let recovered = await outcomeOf();
      assert.strictEqual(reads, 2, 'the dropped read is asked again');
      assert.deepEqual(
        [recovered.state, recovered.journalUnreachable],
        ['error', undefined],
        'a script that fails after the retried read ends the run',
      );

      failures = Infinity;
      let unreachable = await outcomeOf();
      assert.strictEqual(reads, 2, 'it asks once more, then gives up');
      assert.deepEqual(
        [unreachable.state, unreachable.journalUnreachable],
        ['waiting', true],
        'a read that never gets an answer leaves the run waiting',
      );
    } finally {
      network.virtualNetwork.unmount(handler);
      realm.token = originalToken;
    }
  });

  test("a journal read the run stopped fails as it was stopped, and one whose answer's body breaks off is a read that got no answer", async function (assert) {
    let network = getService('network');
    let claims = btoa(
      JSON.stringify({
        run: { id: 'run-1' },
        realmServerURL: 'http://journal.test/',
      }),
    );
    let controller = new AbortController();
    let answer: 'stopped' | 'broken body' = 'stopped';
    let handler = async (request: Request) => {
      if (request.url !== 'http://journal.test/_run-journal') {
        return null;
      }
      if (answer === 'stopped') {
        controller.abort();
        throw new TypeError('Failed to fetch');
      }
      return new Response(
        new ReadableStream({
          pull(stream) {
            stream.error(new TypeError('network error'));
          },
        }),
        { status: 200 },
      );
    };
    network.virtualNetwork.mount(handler, { prepend: true });
    try {
      let tool = new RunAutomationTool(getService('tool-service').toolContext);
      let read = tool['runTokenJournalRead'](`header.${claims}.signature`);

      let stopped = await read(controller.signal).then(
        () => undefined,
        (error: unknown) => error,
      );
      assert.true(stopped instanceof TypeError, 'the stop rethrows as it was');
      assert.false(
        stopped instanceof JournalNotReachable,
        'a stopped read is no read to ask again',
      );

      answer = 'broken body';
      await assert.rejects(
        read(new AbortController().signal),
        (error: unknown) => error instanceof JournalNotReachable,
        'a body that breaks off is asked again like a dropped connection',
      );
    } finally {
      network.virtualNetwork.unmount(handler);
    }
  });

  test('a later pass that can’t read its completed batch within its share of the time limit fails with that, for the worker to put the run back to waiting', async function (assert) {
    let tries = 0;
    let { done } = batchingPass(LABELS_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => {
        tries++;
        throw new BatchNotReadableYet("The run couldn't read its batch yet");
      },
    });

    await assert.rejects(done, /couldn't read its batch yet/);
    assert.strictEqual(tries, 2, 'it asks once more, then gives up');
  });

  test("a later pass whose journal can't be read fails its run before the script runs", async function (assert) {
    let { writes, done } = batchingPass(
      `await realm.fs.writeText('ran.txt', 'yes');`,
      {
        replayFrom: '2026-11-13T11:30:00.000Z',
        read: async () => {
          throw new Error(
            "The run couldn't read its journal: 404 - This run has no journal: it never waited on a batch",
          );
        },
      },
    );

    await assert.rejects(done, /couldn't read its journal/);
    assert.deepEqual(writes, []);
  });

  // The ticket a `realm.resolve` chat completion body asks about.
  function ticketOf(body: Record<string, unknown>): string {
    let [, user] = body.messages as { content: string }[];
    return (JSON.parse(user.content) as { input: { ticket: string } }).input
      .ticket;
  }

  test('one realm.resolve script runs to the same result and writes with batched AI off, against the model at the normal price, and on, against a batch', async function (assert) {
    // One mocked model, which labels each ticket, answers both ways.
    let labelFor = (ticket: string) => `label-${ticket}`;

    // Batched AI on: the first pass sends both requests as one batch and
    // ends; the batch answers them; the next pass replays and finishes.
    let first = batchingPass(LABELS_SCRIPT);
    let firstResult = await first.done;
    assert.strictEqual(firstResult.waitingOn, 'batch_1', 'on: the run waits');
    let [batch] = first.submitted;
    let next = batchingPass(LABELS_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: {
          id: 'batch_1',
          late: false,
          state: 'completed',
          requests: batch.requests.map(({ customId, body }) => ({
            customId,
            body,
            answer: chatAnswer(
              JSON.stringify({ label: labelFor(ticketOf(body)) }),
            ),
          })),
        },
      }),
    });
    let onResult = await next.done;
    assert.deepEqual(
      [...first.sentNow, ...next.sentNow],
      [],
      'on: nothing goes at the normal price',
    );

    // Batched AI off: each realm.resolve goes to the model at the normal
    // price, in one pass.
    let off = batchingPass(LABELS_SCRIPT, {
      batching: false,
      resolve: async (request) => ({
        output: {
          label: labelFor((request.input as { ticket: string }).ticket),
        },
        model: 'test/model',
      }),
    });
    let offResult = await off.done;
    assert.strictEqual(off.submitted.length, 0, 'off: no batch is sent');
    assert.deepEqual(
      off.sentNow,
      [{ ticket: 'one' }, { ticket: 'two' }],
      'off: each request goes at the normal price',
    );

    assert.deepEqual(
      JSON.parse(onResult.scriptResult),
      JSON.parse(offResult.scriptResult),
      'the script returns the same either way',
    );
    assert.deepEqual(JSON.parse(offResult.scriptResult), [
      'label-one',
      'label-two',
    ]);
    assert.deepEqual(
      [...first.writes, ...next.writes],
      ['out/started.txt', 'out/labels.json'],
      'batched, the run writes each file once across its passes, as it does in one pass',
    );
  });

  // A request that names its model, asks it to reason, shares a long system
  // text and writes a schema too large for strict output into the prompt.
  const ANALYSE = {
    model: 'anthropic/claude-haiku-5.5',
    reasoning: { effort: 'high' },
    // Long enough that the run's journal holds it once for every request.
    system: 'You read ski tickets for a groomer. '.repeat(40),
    instruction: 'Classify the ticket',
    outputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
    },
    schemaInPrompt: true,
    maxTokens: 64_000,
  };
  const ANALYSE_SCRIPT = LABELS_SCRIPT.replace(
    JSON.stringify(CLASSIFY),
    JSON.stringify(ANALYSE),
  );

  function analyseBodyFor(ticket: string) {
    return resolveChatBody(
      resolveRequest({ ...ANALYSE, input: { ticket } }, { modelOptions: true }),
    );
  }

  test('a script that names a model, its reasoning, a system text and a schema in the prompt runs unchanged with batched AI on, against a batch to that model, and off, at the normal price', async function (assert) {
    assert.notStrictEqual(ANALYSE_SCRIPT, LABELS_SCRIPT);

    // Batched AI on: one batch to the named model, of the bodies
    // realm.resolve sends; the next pass reads each answer out of the
    // fenced JSON the model wrote.
    let first = batchingPass(ANALYSE_SCRIPT);
    assert.strictEqual((await first.done).waitingOn, 'batch_1');
    let [batch] = first.submitted;
    assert.strictEqual(
      batch.model,
      ANALYSE.model,
      'the batch goes to the model',
    );
    assert.deepEqual(batch.requests, [
      { customId: '0', body: analyseBodyFor('one') },
      { customId: '1', body: analyseBodyFor('two') },
    ]);
    let body = batch.requests[0].body as Record<string, any>;
    assert.deepEqual(body.reasoning, { effort: 'high', exclude: true });
    assert.strictEqual(body.temperature, undefined);
    assert.strictEqual(body.response_format, undefined, 'no strict schema');
    assert.deepEqual(body.messages[0].content[0].cache_control, {
      type: 'ephemeral',
    });
    assert.true(
      body.messages[0].content[0].text.endsWith(ANALYSE.system),
      'the system text follows the policy, as one cacheable prefix',
    );
    assert.deepEqual(
      JSON.parse(body.messages[1].content).outputSchema,
      ANALYSE.outputSchema,
      'the schema is in the prompt',
    );

    let next = batchingPass(ANALYSE_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: {
          id: 'batch_1',
          late: false,
          state: 'completed',
          requests: batch.requests.map(({ customId, body }) => ({
            customId,
            body,
            answer: chatAnswer(
              '```json\n' +
                JSON.stringify({ label: `label-${ticketOf(body)}` }) +
                '\n```',
            ),
          })),
        },
      }),
    });
    let onResult = await next.done;

    // Batched AI off: the same script sends each request at the normal
    // price, with the same options.
    let off = batchingPass(ANALYSE_SCRIPT, {
      batching: false,
      resolve: async (request) => {
        assert.strictEqual(request.model, ANALYSE.model);
        assert.deepEqual(request.reasoning, { effort: 'high' });
        assert.strictEqual(request.system, ANALYSE.system);
        assert.true(request.schemaInPrompt);
        assert.strictEqual(request.maxTokens, ANALYSE.maxTokens);
        return {
          output: {
            label: `label-${(request.input as { ticket: string }).ticket}`,
          },
          model: ANALYSE.model,
        };
      },
    });
    let offResult = await off.done;
    assert.strictEqual(off.submitted.length, 0);

    assert.deepEqual(JSON.parse(onResult.scriptResult), [
      'label-one',
      'label-two',
    ]);
    assert.deepEqual(
      JSON.parse(offResult.scriptResult),
      JSON.parse(onResult.scriptResult),
      'the script returns the same either way',
    );
  });

  test('requests waiting together that name different models go at the normal price, and batched AI goes on for the run', async function (assert) {
    let script = `
      const [one, two] = await Promise.all([
        realm.resolve({ ...${JSON.stringify(CLASSIFY)}, input: { ticket: 'one' } }),
        realm.resolve({ ...${JSON.stringify(ANALYSE)}, input: { ticket: 'two' } }),
      ]);
      const three = await realm.resolve({ ...${JSON.stringify(ANALYSE)}, input: { ticket: 'three' } });
      return [one.output.label, two.output.label];
    `;
    let { submitted, sentNow, events, done } = batchingPass(script, {
      resolve: async (request) => ({
        output: {
          label: `label-${(request.input as { ticket: string }).ticket}`,
        },
        model: request.model,
      }),
    });
    let result = await done;

    assert.deepEqual(
      sentNow,
      [{ ticket: 'one' }, { ticket: 'two' }],
      'the two models go at the normal price',
    );
    assert.strictEqual(submitted.length, 1, 'the next request is batched');
    assert.strictEqual(submitted[0].model, ANALYSE.model);
    assert.strictEqual(result.waitingOn, 'batch_1');
    assert.true(
      milestoneEvents(events).some((line) =>
        /ask 2 models .*a batch goes to one model, so they go at the normal price$/.test(
          line,
        ),
      ),
      milestoneEvents(events).join('\n'),
    );
  });

  test("a batch's journal holds a system text its requests share once, and the next pass replays and resends them whole", async function (assert) {
    let first = batchingPass(ANALYSE_SCRIPT);
    await first.done;
    let [batch] = first.submitted;
    let texts = batch.journal.filter(
      (entry) => entry.method === JOURNAL_TEXT_METHOD,
    );
    assert.strictEqual(texts.length, 1, 'the shared text is held once');
    assert.strictEqual(JSON.parse(texts[0].value!), ANALYSE.system);
    let held = batch.journal.filter((entry) => entry.method === 'resolve');
    assert.strictEqual(held.length, 2);
    for (let entry of held) {
      assert.false(
        entry.args.includes(ANALYSE.system),
        'a request names the text rather than carrying it',
      );
    }

    // The batch is late: the next pass sends its requests again at the
    // normal price, rebuilt whole from the journal.
    let resent: Record<string, unknown>[] = [];
    let next = batchingPass(ANALYSE_SCRIPT, {
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: { id: 'batch_1', late: true, state: 'expired', requests: [] },
      }),
      resolveChat: async (body) => {
        resent.push(body);
        return {
          output: { label: `late-${ticketOf(body)}` },
          model: ANALYSE.model,
        };
      },
    });
    let result = await next.done;
    assert.deepEqual(
      resent,
      [analyseBodyFor('one'), analyseBodyFor('two')],
      'each request is sent whole, its system text in place',
    );
    assert.deepEqual(JSON.parse(result.scriptResult), ['late-one', 'late-two']);
    assert.deepEqual(
      next.submitted,
      [],
      'the replay answers the journaled requests rather than holding them again',
    );
  });

  test('a later pass that batches again names the milestone its script entered before the point where the last pass stopped', async function (assert) {
    let script = `
      realm.progress.milestone('classify tickets');
      const one = await realm.resolve({ ...${JSON.stringify(CLASSIFY)}, input: { ticket: 'one' } });
      const two = await realm.resolve({ ...${JSON.stringify(CLASSIFY)}, input: { ticket: 'two' } });
      return [one.output.label, two.output.label];
    `;
    let first = batchingPass(script);
    await first.done;
    let [batch] = first.submitted;
    assert.strictEqual(batch.milestone, 'classify tickets');

    let second = batchingPass(script, {
      submit: async () => ({ id: 'batch_2' }),
      replayFrom: '2026-11-13T11:30:00.000Z',
      read: async () => ({
        entries: batch.journal,
        batch: {
          id: 'batch_1',
          late: false,
          state: 'completed',
          requests: [
            {
              customId: '0',
              body: bodyFor('one'),
              answer: chatAnswer('{"label":"bug"}'),
            },
          ],
        },
      }),
    });
    let result = await second.done;

    assert.strictEqual(result.waitingOn, 'batch_2');
    assert.strictEqual(
      second.submitted[0]?.milestone,
      'classify tickets',
      'the second batch names the milestone the replay passed through',
    );
  });

  test("the progress sink is flushed before each call the realm server logs, so the run's log keeps one order", async function (assert) {
    let order: string[] = [];
    let { done } = run(
      `console.log('before');
       try {
         await realm.operations.invoke('Pet/mango.json', 'missing', {});
       } catch (e) {}
       return 'done';`,
      {
        progress: {
          record: (event) =>
            order.push(event.kind === 'console' ? event.message : event.kind),
          flush: async () => {
            order.push('flush');
          },
        } as FlushableRunProgressSink,
      },
    );
    await done;
    assert.true(
      order.indexOf('flush') > order.indexOf('before'),
      `the sink is flushed after the line before the call: ${order.join(', ')}`,
    );
  });

  // The transform line, without its time, which varies.
  function transformLines(assert: Assert, events: RunProgressEvent[]) {
    return events
      .filter(
        (event): event is Extract<RunProgressEvent, { kind: 'transform' }> =>
          event.kind === 'transform',
      )
      .map(({ at, ms, ...rest }) => {
        assert.strictEqual(typeof at, 'number');
        assert.true(Number.isInteger(ms) && ms >= 0, `ms is ${ms}`);
        return rest;
      });
  }
  test('realm.transform reshapes JSON in an automation run', async function (assert) {
    let { events, done } = run(`
      const orders = [
        { id: 1, total: 40, status: 'paid' },
        { id: 2, total: 15, status: 'refunded' },
        { id: 3, total: 25, status: 'paid' },
      ];
      return await realm.transform(
        orders,
        'map(select(.status == params("status"))) | {count: length, total: (map(.total) | add)}',
        { params: { status: 'paid' } },
      );
    `);
    let result = await done;
    assert.deepEqual(JSON.parse(result.scriptResult), { count: 2, total: 65 });
    assert.deepEqual(transformLines(assert, events), [
      { kind: 'transform', calls: 1, failed: 0, inBytes: 130, outBytes: 22 },
    ]);
  });

  test('an automation run has no limit on how many transforms it runs', async function (assert) {
    let count = MAX_TRANSFORMS_PER_RUN + 20;
    let { events, done } = run(`
      let sum = 0;
      for (let i = 0; i < ${count}; i++) {
        sum += await realm.transform({ i }, '.i + 1');
      }
      return sum;
    `);
    let result = await done;
    assert.strictEqual(
      JSON.parse(result.scriptResult),
      (count * (count + 1)) / 2,
      `all ${count} transforms ran`,
    );
    let [line] = transformLines(assert, events);
    assert.strictEqual(line?.calls, count, 'one line counts every call');
    assert.strictEqual(line?.failed, 0);
  });

  test('an automation run has only so many transforms waiting at once, and an awaited call after them runs', async function (assert) {
    let { events, done } = run(`
      const settled = await Promise.allSettled(
        Array.from({ length: ${MAX_TRANSFORMS_IN_FLIGHT + 4} }, (_, i) =>
          realm.transform({ i }, '.i'),
        ),
      );
      const after = await realm.transform({ a: 1 }, '.a');
      return {
        ran: settled.filter((s) => s.status === 'fulfilled').length,
        refused: settled.filter((s) => s.status === 'rejected').map((s) => s.reason.message),
        after,
      };
    `);
    let { ran, refused, after } = JSON.parse((await done).scriptResult);
    assert.true(
      refused.length > 0,
      `some calls were refused: ${refused.length}`,
    );
    assert.strictEqual(ran + refused.length, MAX_TRANSFORMS_IN_FLIGHT + 4);
    assert.true(
      refused.every((message: string) =>
        message.includes(
          `realm.transform runs at most ${MAX_TRANSFORMS_IN_FLIGHT} programs waiting at once`,
        ),
      ),
      refused.join(' | '),
    );
    assert.strictEqual(after, 1, 'an awaited call after them runs');
    let [line] = transformLines(assert, events);
    assert.deepEqual(
      [line?.calls, line?.failed],
      [MAX_TRANSFORMS_IN_FLIGHT + 5, refused.length],
    );
  });

  test('calls alike that are answered out of order are journaled, and replayed, in the order the script made them', async function (assert) {
    let code = `
      return await Promise.all([
        realm.operations.invoke('Pet/mango.json', 'consult'),
        realm.operations.invoke('Pet/mango.json', 'consult'),
      ]);
    `;
    let request = {
      code,
      realmURL: testRealmURL,
      timeoutMs: 5_000,
      surface: 'automation' as const,
      automation: CONTEXT,
    };
    // The first call is answered only after the second.
    let answerSecond!: () => void;
    let secondAnswered = new Promise<void>(
      (resolve) => (answerSecond = resolve),
    );
    let sent = 0;
    let journal = new RunJournal();
    let first = await runRealmCode(
      request,
      async (method) => {
        if (method !== 'operations.invoke') {
          return null;
        }
        sent += 1;
        if (sent === 1) {
          await secondAnswered;
          return 'first';
        }
        answerSecond();
        return 'second';
      },
      undefined,
      undefined,
      { journal },
    );
    assert.deepEqual(JSON.parse(first.scriptResult), ['first', 'second']);

    let replayed = await runRealmCode(
      request,
      async (method) => {
        if (method === 'operations.invoke') {
          throw new Error('a journaled call is not sent again');
        }
        return null;
      },
      undefined,
      undefined,
      { journal: new RunJournal(journal.entries) },
    );
    assert.deepEqual(
      JSON.parse(replayed.scriptResult),
      ['first', 'second'],
      'each call gets its own answer back on replay',
    );
  });

  test("a transform doesn't wait behind the run's queue of realm calls", async function (assert) {
    let release!: () => void;
    let held = new Promise<void>((resolve) => (release = resolve));
    let unmount = answerWith('notes/held.md', async () => {
      await held;
      return new Response('# Held\n', { status: 200 });
    });
    try {
      let { done } = run(
        `
        const order = [];
        const read = realm.fs.readText('notes/held.md').then(() => order.push('read'));
        order.push('transformed ' + (await realm.transform([1, 2, 3], 'length')));
        console.log('transformed');
        await read;
        return order;
      `,
        {
          progress: {
            record: (event) => {
              if (event.kind === 'console' && event.message === 'transformed') {
                release();
              }
            },
          },
        },
      );
      assert.deepEqual(JSON.parse((await done).scriptResult), [
        'transformed 3',
        'read',
      ]);
    } finally {
      release();
      unmount();
    }
  });

  test('a program past its time is stopped, and the run goes on to its next transform', async function (assert) {
    setTransformTimeLimitsForTests({ timeoutMs: 100, stallGraceMs: 30_000 });
    try {
      let { events, done } = run(`
        let stopped;
        try {
          await realm.transform(null, '[range(100000000)] | length');
        } catch (error) {
          stopped = error.message;
        }
        const after = await realm.transform({ a: 1 }, '.a + 1');
        return { stopped, after };
      `);
      let { stopped, after } = JSON.parse((await done).scriptResult);
      assert.true(
        /exceeded the \d+ms runtime limit/.test(stopped),
        `the program was stopped at its time: ${stopped}`,
      );
      assert.strictEqual(after, 2, 'the next transform ran');
      let [line] = transformLines(assert, events);
      assert.deepEqual(
        [line?.calls, line?.failed],
        [2, 1],
        'the stopped program is a failed call',
      );
    } finally {
      setTransformTimeLimitsForTests(undefined);
    }
  });

  test('a succeeding and a failing transform report one transform line, as the run settles', async function (assert) {
    let { events, done } = run(`
      console.log('start');
      await realm.transform([1, 2], 'add');
      try {
        await realm.transform({}, '.a |');
      } catch {}
      console.log('end');
      return 'done';
    `);
    await done;
    assert.deepEqual(
      events.map((event) =>
        event.kind === 'console' ? event.message : event.kind,
      ),
      ['start', 'end', 'transform'],
      'the line comes after every line the script reported',
    );
    assert.deepEqual(transformLines(assert, events), [
      { kind: 'transform', calls: 2, failed: 1, inBytes: 7, outBytes: 1 },
    ]);
  });

  test('a run that fails reports its transforms before its error', async function (assert) {
    let { events, done } = run(`
      await realm.transform({ a: 1 }, '.a');
      throw new Error('gave up');
    `);
    await assert.rejects(done, /gave up/);
    assert.deepEqual(
      events.map((event) => event.kind),
      ['transform', 'error'],
    );
  });

  test('a run with no transforms reports no transform line', async function (assert) {
    let { events, done } = run(`console.log('no transforms'); return 1;`);
    await done;
    assert.deepEqual(transformLines(assert, events), []);
  });
});
