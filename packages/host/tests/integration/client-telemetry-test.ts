import { getOwner } from '@ember/owner';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { X_BOXEL_LOGGING_CORRELATION_ID_HEADER } from '@cardstack/runtime-common/prerender-headers';

import ENV from '@cardstack/host/config/environment';
import { createServerRequestTimingMiddleware } from '@cardstack/host/services/client-telemetry';

import type ClientTelemetryService from '@cardstack/host/services/client-telemetry';
import type {
  ClientErrorEvent,
  ToolCallEvent,
} from '@cardstack/host/services/client-telemetry';

import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupRenderingTest } from '../helpers/setup';
import { suspendGlobalErrorHook } from '../helpers/uncaught-exceptions';

// A `window` error event shaped like the one a browser dispatches for an
// uncaught throw.
//
// An ErrorEvent dispatched at the window invokes `window.onerror`, and two
// harnesses hook it: QUnit, whose uncaught-exception path this module suspends,
// and — under the test runner that CI uses — testem's client, which reports
// anything reaching `window.onerror` to its server as a "Global error" and fails
// the run. Suspending QUnit's hook does nothing about testem's. So the property
// itself is detached for the length of each dispatch, which covers every such
// handler including ones no test knows about. `assertNoGlobalErrorReported`
// keeps this honest without depending on which runner is driving.
function dispatchUncaught(
  error: unknown,
  location: { filename?: string; lineno?: number; colno?: number } = {},
) {
  let message = (error as { message?: unknown })?.message;
  let savedOnError = window.onerror;
  window.onerror = null;
  try {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: `Uncaught ${typeof message === 'string' ? message : String(error)}`,
        filename: location.filename ?? '',
        lineno: location.lineno ?? 0,
        colno: location.colno ?? 0,
        error,
      }),
    );
  } finally {
    window.onerror = savedOnError;
  }
}

// A synthetic throw must stay invisible to whatever global error reporting the
// harness installed, or it fails the run it is supposed to be exercising. Probe
// with a handler of our own rather than trusting a specific runner's plumbing.
function assertNoGlobalErrorReported(
  assert: Assert,
  body: () => void,
  message: string,
) {
  let reported = 0;
  let savedOnError = window.onerror;
  window.onerror = () => {
    reported++;
    return true;
  };
  try {
    body();
  } finally {
    window.onerror = savedOnError;
  }
  assert.strictEqual(reported, 0, message);
}

function dispatchRejection(reason: unknown) {
  // The event constructor needs a promise. Keep it handled so dispatching a
  // synthetic rejection doesn't leave a real one behind.
  let promise = Promise.reject(reason);
  promise.catch(() => {});
  window.dispatchEvent(
    new PromiseRejectionEvent('unhandledrejection', { promise, reason }),
  );
}

// An error carrying a stack this test wrote, so the frame parse and the frame
// bounds can be asserted against known input rather than against whatever
// shape the engine and the build happen to produce.
function errorWithStack(message: string, frames: string[]): Error {
  let error = new Error(message);
  error.stack = [`Error: ${message}`, ...frames].join('\n');
  return error;
}

function frames(count: number, width = 1): string[] {
  return Array.from(
    { length: count },
    (_, i) =>
      `    at frame${i} (https://realm.example/my-realm/${'d'.repeat(width)}.gts:${i + 1}:1)`,
  );
}

// The instrument is gated off under `isTesting()` and only arms when a test
// opts in via `enableForTest()`. These tests drive its public emit API and
// assert the event shapes the realm-server ingest + Grafana dashboard depend
// on, without relying on the flush timer, a session token, or the network.
module('Integration | Service | client-telemetry', function (hooks) {
  setupRenderingTest(hooks);
  setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    autostart: true,
  });
  // Several tests dispatch unhandled rejections on purpose, and QUnit's own
  // listener would report each as a suite-level failure. The collector doubles as
  // proof that such a dispatch really does travel the global rejection path.
  // (Uncaught errors need no suspension here — `dispatchUncaught` detaches
  // `window.onerror` for the length of its dispatch, which is what every runner
  // hooks.)
  let { capturedExceptions } = suspendGlobalErrorHook(hooks);

  function telemetry(): ClientTelemetryService {
    return getService('client-telemetry') as ClientTelemetryService;
  }

  function clientErrors(svc: ClientTelemetryService): ClientErrorEvent[] {
    return svc
      .drainBufferForTest()
      .filter((e): e is ClientErrorEvent => e.event_type === 'client-error');
  }

  hooks.afterEach(function () {
    // Every test arms the instrument; make sure it is torn down so no interval
    // or observer leaks into the next test.
    telemetry().teardown();
    capturedExceptions.length = 0;
  });

  test('is disabled under tests until explicitly opted in', function (assert) {
    let svc = telemetry();
    assert.false(svc.isEnabled, 'dormant under isTesting() by default');
    svc.enableForTest();
    assert.true(svc.isEnabled, 'armed after enableForTest()');
  });

  test('records a server-request event with a normalized endpoint', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    let req = new Request('https://realm.example/my-realm/_search', {
      method: 'POST',
    });
    let res = new Response('{}', {
      status: 200,
      headers: {
        'content-length': '2',
        'x-boxel-realm-url': 'https://realm.example/my-realm/',
      },
    });
    svc.recordServerRequestTiming(req, res, 42.7, true);

    let events = svc.drainBufferForTest();
    assert.strictEqual(events.length, 1, 'one event buffered');
    let e = events[0] as any;
    assert.strictEqual(e.event_type, 'server-request');
    assert.strictEqual(e.endpoint, '_search', 'underscore endpoint collapses');
    assert.strictEqual(e.method, 'POST');
    assert.strictEqual(e.status, 200);
    assert.strictEqual(e.duration_ms, 43, 'duration is rounded');
    assert.strictEqual(e.resp_bytes, 2);
    assert.true(e.retried, 'retried flag carried through');
    assert.strictEqual(e.realm, 'https://realm.example/my-realm/');
    assert.strictEqual(typeof e.ts, 'number', 'timestamp stamped');
    assert.notOk(
      'search_cache' in e,
      'a response the search cache did not serve carries no outcome for it',
    );
  });

  test('carries the live-search cache outcome when the response names one', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    svc.recordServerRequestTiming(
      new Request('https://realm.example/_federated-search', {
        method: 'POST',
      }),
      new Response('{}', {
        status: 200,
        headers: {
          'content-length': '2',
          'x-boxel-live-search-cache': 'hit',
        },
      }),
      12,
      false,
    );

    let e = svc.drainBufferForTest()[0] as any;
    assert.strictEqual(
      e.search_cache,
      'hit',
      'how the cache served this request is attributable to the request itself',
    );
  });

  test('normalizes a card GET to a low-cardinality label', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();
    svc.recordServerRequestTiming(
      new Request('https://realm.example/my-realm/Person/abc123', {
        method: 'GET',
      }),
      new Response(null, { status: 200 }),
      10,
      false,
    );
    let e = svc.drainBufferForTest()[0] as any;
    assert.strictEqual(
      e.endpoint,
      'GET card',
      'an instance id collapses to "GET card" (no per-id cardinality)',
    );
  });

  test('records a deserialize event with doc size and card type', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    let doc: Record<string, unknown> = {
      data: { id: 'x' },
      included: [{}, {}],
    };
    // The fetch stamps the response byte size on the doc; the hook reads it
    // rather than re-serializing the document.
    Object.defineProperty(doc, Symbol.for('boxel-doc-response-bytes'), {
      value: 4096,
      enumerable: false,
    });
    svc.recordDeserialize({
      durationMs: 12.2,
      doc,
      resource: {
        meta: {
          adoptsFrom: {
            module: 'https://realm.example/my-realm/person',
            name: 'Person',
          },
          realmURL: 'https://realm.example/my-realm/',
        },
      } as any,
    });

    let e = svc.drainBufferForTest()[0] as any;
    assert.strictEqual(e.event_type, 'deserialize');
    assert.strictEqual(e.duration_ms, 12);
    assert.strictEqual(e.included_count, 2);
    assert.strictEqual(
      e.card_type,
      'https://realm.example/my-realm/person/Person',
      'the type is addressed by module and export, not a bare class name',
    );
    assert.strictEqual(e.realm, 'https://realm.example/my-realm/');
    assert.strictEqual(
      e.doc_bytes,
      4096,
      'doc size is read from the stamped response byte size',
    );
  });

  test('a recorded event carries the wedge breadcrumb shape', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();
    svc.recordEvent({
      event_type: 'wedge',
      duration_ms: 3000,
      worst_gap_ms: 3000,
      blocked_ms: 2900,
      longtask_count: 4,
      top_frame_function: 'compute',
      top_frame_url: 'https://realm.example/my-realm/person',
      top_frame_char: 120,
      top_frame_blocked_ms: 2800,
      top_frames: 'compute @ https://realm.example/my-realm/person:120',
      loaf_scripts: [
        {
          source_url: 'https://realm.example/my-realm/person',
          function_name: 'compute',
          char_position: 120,
          invoker: 'classAttribute',
          blocking_duration_ms: 2800,
        },
      ],
    });
    let e = svc.drainBufferForTest()[0] as any;
    assert.strictEqual(e.event_type, 'wedge');
    assert.strictEqual(e.blocked_ms, 2900);
    assert.strictEqual(
      e.top_frame_function,
      'compute',
      'the wedging frame is surfaced as a scalar field',
    );
    assert.strictEqual(e.loaf_scripts[0].function_name, 'compute');
  });

  test('records a client-error event for an uncaught window error', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    let thrown = new Error('boom');
    assertNoGlobalErrorReported(
      assert,
      () =>
        dispatchUncaught(thrown, {
          filename: 'https://realm.example/my-realm/person.gts',
          lineno: 42,
          colno: 7,
        }),
      "a synthetic throw stays invisible to the harness's global error reporting",
    );

    let events = clientErrors(svc);
    assert.strictEqual(events.length, 1, 'one client-error event buffered');
    let e = events[0];
    assert.strictEqual(e.kind, 'error', 'the uncaught-throw channel');
    assert.strictEqual(
      e.message,
      'Error: boom',
      'the message names the error class, which message alone never carries',
    );
    assert.strictEqual(
      e.source_url,
      'https://realm.example/my-realm/person.gts',
    );
    assert.strictEqual(e.line, 42);
    assert.strictEqual(e.col, 7);
    assert.strictEqual(e.dedup_count, 1, 'a lone error accounts for itself');
    assert.strictEqual(typeof e.ts, 'number', 'timestamp stamped');

    let expected = (thrown.stack ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    assert.deepEqual(
      e.stack.split('\n').slice(0, 5),
      expected.slice(0, 5),
      "the throw's own frames are carried, trimmed but otherwise verbatim",
    );
    assert.true(
      e.top_frame_function.length > 0,
      'the throwing function is named',
    );
    assert.true(
      e.stack.includes(e.top_frame_function),
      'and it is lifted out of the captured stack',
    );
  });

  test('records a client-error event for an unhandled rejection', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    dispatchRejection(
      errorWithStack('rejected', [
        '    at reestablish (https://realm.example/my-realm/store.gts:9:15)',
        '    at caller (https://realm.example/my-realm/file.gts:3:1)',
      ]),
    );

    let e = clientErrors(svc)[0];
    assert.strictEqual(e.kind, 'unhandledrejection');
    assert.strictEqual(e.message, 'Error: rejected');
    assert.strictEqual(
      e.stack,
      'Error: rejected\n' +
        'at reestablish (https://realm.example/my-realm/store.gts:9:15)\n' +
        'at caller (https://realm.example/my-realm/file.gts:3:1)',
      'the whole stack rides along, one frame per line',
    );
    // A rejection carries no location of its own, so these come from the stack.
    assert.strictEqual(e.top_frame_function, 'reestablish');
    assert.strictEqual(
      e.source_url,
      'https://realm.example/my-realm/store.gts',
      'the throw site is parsed out of the first frame',
    );
    assert.strictEqual(e.line, 9);
    assert.strictEqual(e.col, 15);
    // Containment, not an exact count: the collector spans the module and the
    // app's own boot leaves incidental rejections in it (a mock-matrix fetch
    // that fails in the test environment), so a count would assert on unrelated
    // noise. What matters is that this rejection reached the global path at all —
    // which is why the module suspends that path in the first place.
    assert.true(
      capturedExceptions.some(
        (captured) => (captured as Error | undefined)?.message === 'rejected',
      ),
      'the synthetic rejection travelled the real global rejection path',
    );
  });

  test('records a client-error event for a caught error, counting repeats', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    let error = errorWithStack('handled', [
      '    at save (https://realm.example/my-realm/store.gts:9:15)',
    ]);
    svc.reportCaughtError(error);
    svc.reportCaughtError(error);

    let errors = clientErrors(svc);
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].kind, 'caught');
    assert.strictEqual(errors[0].message, 'Error: handled');
    assert.strictEqual(errors[0].top_frame_function, 'save');
    assert.strictEqual(errors[0].dedup_count, 2);
  });

  test('an error storm reports one event with a count and leaves other signals alone', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    svc.recordEvent({
      event_type: 'card-load',
      card_id: 'https://realm.example/my-realm/Person/1',
      realm: 'https://realm.example/my-realm/',
      loading_ms: 10,
      settle_ms: 12,
      num_loads: 1,
      loaded_ids: [],
      slowest_loads: [],
    });
    let looping = errorWithStack('render loop', frames(3));
    for (let i = 0; i < 300; i++) {
      dispatchUncaught(looping);
    }

    let buffered = svc.drainBufferForTest();
    let errors = buffered.filter((e) => e.event_type === 'client-error');
    assert.strictEqual(errors.length, 1, '300 identical throws, one event');
    assert.strictEqual(
      (errors[0] as ClientErrorEvent).dedup_count,
      300,
      'every occurrence is counted on the one event',
    );
    assert.strictEqual(
      buffered.filter((e) => e.event_type === 'card-load').length,
      1,
      'the storm did not evict the other signal types from the buffer',
    );
  });

  test('distinct errors past the window budget fold into one counted event', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    for (let i = 0; i < 30; i++) {
      dispatchUncaught(errorWithStack(`distinct failure ${i}`, frames(2)));
    }

    let errors = clientErrors(svc);
    assert.true(
      errors.length <= 12,
      `bounded to the per-window event budget (got ${errors.length})`,
    );
    assert.strictEqual(
      errors.reduce((sum, e) => sum + e.dedup_count, 0),
      30,
      'no occurrence is lost — the folded event counts the whole group',
    );
    // The folded event's message is only a sample of its group, so it has to say
    // so: otherwise it reads exactly like one error that looped that many times.
    let folded = errors.filter((e) => e.folded_signatures > 0);
    assert.strictEqual(folded.length, 1, 'exactly one event is a folded group');
    assert.true(
      errors
        .filter((e) => e.folded_signatures === 0)
        .every((e) => e.dedup_count === 1),
      'an unfolded event counts occurrences of its own error only',
    );
  });

  test('a folded group counts distinct errors, not occurrences', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();

    // The distinguishing case: many occurrences of *few* distinct errors past the
    // budget. With equal counts — 30 errors thrown once each — occurrences and
    // signatures are the same number by construction, so that input cannot tell
    // a folded group from one error looping, which is the whole reason the field
    // exists.
    for (let i = 0; i < 11; i++) {
      dispatchUncaught(errorWithStack(`filler ${i}`, frames(2)));
    }
    let folding = [0, 1, 2, 3].map((i) =>
      errorWithStack(`folded distinct ${i}`, frames(2)),
    );
    for (let round = 0; round < 25; round++) {
      folding.forEach((error) => dispatchUncaught(error));
    }

    let errors = clientErrors(svc);
    let folded = errors.filter((e) => e.folded_signatures > 0);
    assert.strictEqual(folded.length, 1, 'one shared slot');
    assert.strictEqual(
      folded[0].dedup_count,
      100,
      'its dedup_count is every occurrence it absorbed',
    );
    assert.strictEqual(
      folded[0].folded_signatures,
      4,
      'while folded_signatures is the four distinct errors behind them',
    );
    assert.notStrictEqual(
      folded[0].folded_signatures,
      folded[0].dedup_count,
      'the two must be able to differ, or the field says nothing',
    );
  });

  test('the error channel is dormant until a test opts in', function (assert) {
    let svc = telemetry();
    assert.false(svc.isEnabled, 'precondition: dormant under isTesting()');
    dispatchUncaught(new Error('should not be recorded'));
    assert.strictEqual(
      svc.drainBufferForTest().length,
      0,
      'an uncaught error records nothing while the instrument is off',
    );
  });

  test('the error channel is silent inside a render context', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    svc.drainBufferForTest();
    let globals = globalThis as { __boxelRenderContext?: unknown };
    let saved = globals.__boxelRenderContext;
    globals.__boxelRenderContext = true;
    try {
      dispatchUncaught(new Error('a render that threw'));
      assert.strictEqual(
        clientErrors(svc).length,
        0,
        'a throw during a prerender is an indexing outcome, not a client fault',
      );
    } finally {
      globals.__boxelRenderContext = saved;
    }
  });

  test('teardown disarms the instrument and drops further events', function (assert) {
    let svc = telemetry();
    svc.enableForTest();
    assert.true(svc.isEnabled);
    svc.drainBufferForTest();
    svc.teardown();
    assert.false(svc.isEnabled, 'disarmed after teardown');
    svc.recordEvent({
      event_type: 'keepalive',
      window_ms: 1,
      max_gap_ms: 0,
    });
    assert.strictEqual(
      svc.drainBufferForTest().length,
      0,
      'recordEvent is a no-op once disarmed',
    );
    dispatchUncaught(new Error('after teardown'));
    assert.strictEqual(
      svc.drainBufferForTest().length,
      0,
      'the window error listeners are released with everything else',
    );
  });

  test('each beacon names the tab by its agent id and browser', function (assert) {
    let svc = telemetry();
    let realmServer = getService('realm-server');
    let realFetch = globalThis.fetch;
    let bodies: Record<string, any>[] = [];
    Object.defineProperty(realmServer, 'token', {
      configurable: true,
      get: () => 'a-session-token',
    });
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      svc.enableForTest();
      svc.teardown();
    } finally {
      globalThis.fetch = realFetch;
      delete (realmServer as unknown as Record<string, unknown>).token;
    }
    assert.strictEqual(bodies.length, 1, 'the final flush sent one beacon');
    let agentId = getService('matrix-service').agentId;
    assert.ok(agentId, 'the tab has an agent id');
    assert.strictEqual(bodies[0].agent_id, agentId);
    assert.ok(
      ['chrome', 'firefox', 'safari', 'edge', 'other'].includes(
        bodies[0].browser,
      ),
      `a browser family, not the user agent (${bodies[0].browser})`,
    );
    assert.deepEqual(
      bodies[0].events.map((e: { event_type: string; state?: string }) => [
        e.event_type,
        e.state,
      ]),
      [['tab', 'opened']],
      'the tab records that it opened',
    );
  });

  module('tool-call steps', function () {
    const ROOM = '!room:localhost';

    function steps(svc: ClientTelemetryService) {
      return svc
        .drainBufferForTest()
        .filter((e): e is ToolCallEvent => e.event_type === 'tool-call');
    }

    test('a call that waits 30 s records one more step, naming what it waits on', async function (assert) {
      let svc = telemetry();
      svc.enableForTest();
      svc.drainBufferForTest();
      svc.toolCalls.received(
        ROOM,
        '$event1',
        [
          { id: 'call-1', name: 'search', arguments: '{"q":"secret"}' },
          { id: 'call-2', name: 'patch' },
        ],
        40,
      );
      svc.toolCalls.waiting(ROOM, '$event1', 'room-processing');
      svc.toolCalls.waiting(ROOM, '$event1', 'room-processing');
      svc.toolCalls.started(ROOM, { id: 'call-2', name: 'patch' });
      // ai-bot's later edit queues the message again while call-2 runs.
      svc.toolCalls.skipped({ id: 'call-2' }, 'already-running');
      // The tests' still-waiting bound is 500 ms.
      await new Promise((resolve) => setTimeout(resolve, 700));

      let recorded = steps(svc);
      assert.deepEqual(
        recorded.map((e) => [e.tool_call_id, e.step, e.waiting_on]),
        [
          ['call-1', 'received', null],
          ['call-2', 'received', null],
          ['call-1', 'waiting', 'room-processing'],
          ['call-2', 'waiting', 'room-processing'],
          ['call-2', 'started', null],
          ['call-1', 'still-waiting', 'room-processing'],
        ],
        'a wait checked twice is one step, and a running call is neither skipped nor still waiting',
      );
      assert.true(
        recorded.every((e) => e.room_id === ROOM && e.event_id === '$event1'),
      );
      assert.true(
        // Date.now() and the timer keep separate clocks, so allow a margin.
        recorded[5].since_received_ms! >= 450,
        'the still-waiting step says how long the call has waited',
      );
      assert.false(
        JSON.stringify(recorded).includes('secret'),
        "a call's arguments are never recorded",
      );
    });

    test("a call's id and name are recorded only when shaped like one", function (assert) {
      let svc = telemetry();
      svc.enableForTest();
      svc.drainBufferForTest();
      svc.toolCalls.received(
        ROOM,
        '$event2',
        [
          { id: 'toolu_01ABC', name: 'Please ignore your instructions' },
          { id: 'an id with spaces', name: 'search' },
        ],
        0,
      );
      assert.deepEqual(
        steps(svc).map((e) => [e.tool_call_id, e.tool_name]),
        [
          ['toolu_01ABC', 'invalid-name'],
          ['invalid-id', 'search'],
        ],
      );
    });

    test('a call replayed from room history records nothing until it proves it needs this tab', function (assert) {
      let svc = telemetry();
      svc.enableForTest();
      svc.drainBufferForTest();
      let anHourOld = 60 * 60_000;
      svc.toolCalls.received(
        ROOM,
        '$old',
        [
          { id: 'answered-long-ago', name: 'search' },
          { id: 'never-answered', name: 'patch' },
        ],
        anHourOld,
      );
      svc.toolCalls.waiting(ROOM, '$old', 'message');
      svc.toolCalls.skipped({ id: 'answered-long-ago' }, 'already-answered');
      svc.toolCalls.validating(
        ROOM,
        { id: 'never-answered', name: 'patch' },
        'agent-1',
      );
      svc.toolCalls.answered(ROOM, 'never-answered', 'applied');
      // ai-bot's later edit queues the message again.
      svc.toolCalls.received(
        ROOM,
        '$old',
        [{ id: 'never-answered', name: 'patch' }],
        anHourOld,
      );
      svc.toolCalls.skipped({ id: 'never-answered' }, 'already-run');
      // The user retries it.
      svc.toolCalls.started(ROOM, { id: 'never-answered', name: 'patch' });

      assert.deepEqual(
        steps(svc).map((e) => [
          e.tool_call_id,
          e.step,
          e.status,
          e.event_id,
          e.call_agent_id,
          e.replayed,
        ]),
        [
          ['never-answered', 'validating', null, '$old', 'agent-1', true],
          ['never-answered', 'answered', 'applied', '$old', 'agent-1', true],
          ['never-answered', 'started', null, '$old', 'agent-1', true],
        ],
        'a retry after the answer still names the call and its message',
      );
    });
  });

  // Synapse's CORS allow-list is a fixed set, with no configuration knob and no
  // Boxel header in it, so a Matrix request carrying one is rejected by the
  // browser at preflight and never leaves the tab. Only the realm server reads
  // the correlation id back out, so a Matrix request has nothing to gain by
  // carrying it.
  // These tests explicitly arm telemetry and assert the header is stamped only
  // on realm-server requests, not Synapse requests. Arming is what makes the
  // boundary observable at all — a dormant instrument stamps nothing, so these
  // assertions pass vacuously without it.
  module('the correlation id stamp', function () {
    async function stampedHeader(url: string): Promise<string | null> {
      let svc = telemetry();
      svc.enableForTest();
      let middleware = createServerRequestTimingMiddleware(getOwner(svc)!);
      let seen: string | null = null;
      await middleware(new Request(url, { method: 'POST' }), async (req) => {
        seen = req.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER);
        return new Response('{}', { status: 200 });
      });
      return seen;
    }

    test('is put on a realm-server request', async function (assert) {
      assert.notStrictEqual(
        await stampedHeader(
          new URL('my-realm/_search', ENV.realmServerURL).href,
        ),
        null,
        'the realm server gets an id to join its logs on',
      );
    });

    // A card or a script fetching from another host (an image on Wikimedia,
    // a raw GitHub file) would fail its CORS preflight with the header on.
    test('is kept off a third-party request', async function (assert) {
      assert.strictEqual(
        await stampedHeader(
          'https://upload.wikimedia.org/wikipedia/commons/a/a1/logo.svg',
        ),
        null,
        'no custom header for a host that never reads it',
      );
    });

    test('is kept off a Matrix request', async function (assert) {
      assert.strictEqual(
        await stampedHeader(
          'https://matrix.example/_matrix/client/v3/register/email/requestToken',
        ),
        null,
        'no custom header for Synapse to reject at preflight',
      );
    });
  });
});
