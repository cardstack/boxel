import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  CardError,
  IndexQueryEngine,
  IndexWriter,
  TRANSIENT_RENDER_FAILURE_RETRY_BASE_MS,
  TRANSIENT_RENDER_FAILURE_RETRY_CAP,
  VirtualNetwork,
  findTransientIndexRetryRows,
  internalKeyFor,
  markVisitRequestFailure,
  rri,
  type CodeRef,
  type Definition,
  type DefinitionLookup,
  type Diagnostics,
  type Prerenderer,
  type Reader,
  type RenderVisitResponse,
  type ResolvedCodeRef,
  type SerializedError,
} from '@cardstack/runtime-common';
import { serializableError } from '@cardstack/runtime-common/error';
import { IndexRunner } from '@cardstack/runtime-common/index-runner';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testRealm,
} from './helpers/index.ts';

// The index pass's twin of transient-render-failure-test.ts. A realm reset
// re-indexed a JSON Lines log whose visit timed out under an overloaded
// prerender service; the log's file row was stored as an error, and the post
// linking it took the log's error as its own and dropped out of search. A
// visit that did not finish (its render timed out, its prerender request
// aborted) is not a fact about the file: the pass keeps the file's last good
// row, and a card linking the file does not inherit the failure. A genuine
// extract error still counts, and still reaches the card.
//
// A card's own file row is extracted in the same visit as the card's render,
// so a render that kills the page leaves the file with no extract. The file
// row takes the page's error: a timeout keeps its last good row as it does the
// card's, and a crash is stored with its own message, on the file row too,
// although the crash is the card's.

const logName = 'Activity/p1/reactions.jsonl';
const postName = 'Post/p1.json';
const url = (name: string) => `${testRealm}${name}`;

function ref(module: string, name: string): ResolvedCodeRef {
  return { module: module as ResolvedCodeRef['module'], name };
}
const postModule = `${testRealm}post`;
const postRef = ref(postModule, 'Post');

const renderTimeout: SerializedError = {
  status: 504,
  title: 'Render timeout',
  message: 'Render timed-out after 60000 ms',
  additionalErrors: null,
  renderTimeout: true,
};
const genuineError: SerializedError = {
  status: 500,
  title: 'Error',
  message: 'the log is not valid JSON Lines',
  additionalErrors: null,
};

const pageCrash: SerializedError = {
  id: url('Post/p1'),
  status: 500,
  title: 'Error',
  message: 'the post template threw',
  additionalErrors: null,
};

// `aborts` is a prerender request that failed transiently, as the prerender
// client throws it (marked); `refused` is one the prerender path refused, a
// 4xx (unmarked).
// `session-expired` is a visit whose fetch was refused because the render's own
// session had expired.
type LogOutcome =
  | 'good'
  | 'times-out'
  | 'aborts'
  | 'refused'
  | 'broken'
  | 'session-expired';

// The error a render's fetch meets once its session has expired, as the realm
// refuses it.
async function sessionExpired(): Promise<SerializedError> {
  let file = url(logName);
  return serializableError(
    await CardError.fromFetchResponse(
      file,
      new Response('Token expired', {
        status: 401,
        statusText: 'Unauthorized',
      }),
    ),
  );
}

// The post's visit fuses its file extract into the card render, so a card
// render that kills the page (a timeout, or a crash that wedges the tab)
// leaves no page to extract on: the response carries the card's error and the
// page's, and no extract.
type PostOutcome = 'good' | 'page-times-out' | 'page-crashes';

const postSource = JSON.stringify({
  data: {
    type: 'card',
    attributes: {},
    meta: { adoptsFrom: { module: rri(postModule), name: 'Post' } },
  },
});

function reader(): Reader {
  return {
    async readFile(fileURL: URL) {
      let name = fileURL.href.slice(testRealm.length);
      if (name !== logName && name !== postName) {
        return undefined;
      }
      return {
        content: name === postName ? postSource : '{"like":1}\n',
        lastModified: 1,
        path: name,
      };
    },
    async readStream() {
      return undefined;
    },
    async mtimes() {
      return {};
    },
  } as unknown as Reader;
}

function fileExtract(name: string) {
  return {
    id: url(name),
    nonce: 'nonce',
    status: 'ready',
    searchDoc: { name },
    resource: {
      id: url(name),
      type: 'file-meta',
      attributes: { name },
      meta: {
        adoptsFrom: { module: '@cardstack/base/file-api', name: 'FileDef' },
      },
    },
    deps: [],
    types: ['https://cardstack.com/base/file-api/FileDef'],
  };
}

function prerenderer(
  logOutcome: () => LogOutcome,
  postOutcome: () => PostOutcome,
  virtualNetwork: VirtualNetwork,
  sessionsUsed: string[],
): Prerenderer {
  return {
    async prerenderVisit(args: {
      url: string;
      auth: string;
    }): Promise<RenderVisitResponse> {
      sessionsUsed.push(args.auth);
      if (args.url === url(logName)) {
        let outcome = logOutcome();
        if (outcome === 'aborts') {
          throw markVisitRequestFailure(
            new Error(
              'Prerender request to http://prerender.test/ aborted after 60000ms (requestId=r1)',
            ),
          );
        }
        if (outcome === 'refused') {
          throw new Error(
            'Prerender request to http://prerender.test/prerender-visit failed with status 400: URL is required',
          );
        }
        if (outcome !== 'good') {
          let errors = {
            'times-out': renderTimeout,
            broken: genuineError,
            'session-expired': await sessionExpired(),
          };
          return {
            fileExtract: {
              id: url(logName),
              nonce: 'nonce',
              status: 'error',
              searchDoc: null,
              deps: [],
              error: {
                type: 'file-error',
                error: errors[outcome],
              },
            },
          } as unknown as RenderVisitResponse;
        }
        return {
          fileExtract: fileExtract(logName),
        } as unknown as RenderVisitResponse;
      }
      let outcome = postOutcome();
      if (outcome !== 'good') {
        let pageError = {
          type: 'instance-error',
          error: outcome === 'page-times-out' ? renderTimeout : pageCrash,
          evict: true,
        };
        return {
          card: {
            serialized: null,
            searchDoc: null,
            displayNames: null,
            deps: null,
            types: null,
            isolatedHTML: null,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            iconHTML: null,
            markdown: null,
            error: pageError,
          },
          pageUnusableError: pageError,
        } as unknown as RenderVisitResponse;
      }
      // The post renders, consuming the log it links.
      return {
        card: {
          serialized: {
            data: {
              id: rri(url('Post/p1')),
              type: 'card',
              attributes: {},
              meta: { adoptsFrom: { module: rri(postModule), name: 'Post' } },
            },
          },
          searchDoc: { cardTitle: 'p1' },
          displayNames: ['Post'],
          deps: [url(logName)],
          types: [internalKeyFor(postRef, undefined, virtualNetwork)],
          isolatedHTML: '<div>p1</div>',
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        },
        fileExtract: fileExtract(postName),
      } as unknown as RenderVisitResponse;
    },
    async releaseBatch() {},
    async prerenderModule() {
      throw new Error('this pass renders no modules');
    },
    async runCommand() {
      throw new Error('this pass runs no commands');
    },
  } as unknown as Prerenderer;
}

const postDef = {
  type: 'card-def',
  codeRef: postRef,
  displayName: 'Post',
  fields: {},
  fieldDefs: {},
} as Definition;

function definitionLookup(): DefinitionLookup {
  const lookup = {
    async lookupDefinition(codeRef: CodeRef) {
      if ('module' in codeRef && codeRef.module === postModule) {
        return postDef;
      }
      throw new Error(
        `unexpected definition lookup: ${JSON.stringify(codeRef)}`,
      );
    },
    async lookupCachedDefinition() {
      return undefined;
    },
    forRealm() {
      return lookup;
    },
  } as unknown as DefinitionLookup;
  return lookup;
}

module(basename(import.meta.filename), function (hooks) {
  let adapter: PgAdapter;
  let virtualNetwork: VirtualNetwork;
  let logOutcome: LogOutcome;
  let postOutcome: PostOutcome;
  let sessionsUsed: string[];
  let sessionsAsked: number;
  let jobCounter = 3_000_000;

  hooks.beforeEach(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
    virtualNetwork = new VirtualNetwork();
    logOutcome = 'good';
    postOutcome = 'good';
    sessionsUsed = [];
    sessionsAsked = 0;
  });

  hooks.afterEach(async function () {
    await closeTestPgAdapter(adapter);
  });

  // An incremental pass over `names` alone, its dependents left out so each
  // test says which visits the pass makes.
  async function pass(...names: string[]) {
    // The pass's job follows every job recorded so far, as a job enqueued
    // after them would.
    let [{ next_id }] = (await adapter.execute(
      `SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM jobs`,
    )) as { next_id: number | string }[];
    jobCounter = Math.max(jobCounter, Number(next_id));
    let runner = new IndexRunner({
      realmURL: new URL(testRealm),
      jobInfo: {
        jobId: jobCounter++,
        reservationId: 1,
        priority: 0,
        queueWaitMs: null,
        concurrencyGroup: null,
        laneFamily: null,
      },
      reader: reader(),
      indexWriter: new IndexWriter(adapter),
      // A card's error path reads the module cache for its dependency
      // errors; the post's module has none.
      definitionLookup: {
        async getCachedDefinitionsBatch() {
          return {};
        },
      } as unknown as DefinitionLookup,
      virtualNetwork,
      prerenderer: prerenderer(
        () => logOutcome,
        () => postOutcome,
        virtualNetwork,
        sessionsUsed,
      ),
      auth: () => `sessions-${++sessionsAsked}`,
      // Only a card's error path fetches: the realm's info, to read the
      // module cache for the card's dependency errors.
      fetch: (async (input: string) => {
        if (String(input) === `${testRealm}_info`) {
          return new Response(
            JSON.stringify({ data: { attributes: { visibility: 'public' } } }),
          );
        }
        throw new Error('this pass fetches nothing but the realm info');
      }) as unknown as typeof globalThis.fetch,
      realmOwnerUserId: 'test_realm',
      writtenFileRereadDelaysMs: [],
    });
    await IndexRunner.incremental(runner, {
      changes: names.map((name) => ({
        url: new URL(url(name)),
        operation: 'update' as const,
      })),
    });
  }

  async function row(name: string, type: 'file' | 'instance') {
    let [found] = (await adapter.execute(
      `SELECT has_error, error_doc, pristine_doc, diagnostics, is_deleted
         FROM boxel_index WHERE url = $1 AND type = $2`,
      { bind: [url(name), type] },
    )) as {
      has_error: boolean | null;
      error_doc: SerializedError | null;
      pristine_doc: { attributes?: Record<string, unknown> } | null;
      diagnostics: Diagnostics | null;
      is_deleted: boolean | null;
    }[];
    return found;
  }

  async function searchPosts() {
    let engine = new IndexQueryEngine(
      adapter,
      definitionLookup(),
      virtualNetwork,
    );
    let { cards } = await engine.searchCards(new URL(testRealm), {
      filter: { type: postRef },
    });
    return cards.map((c) => String(c.id));
  }

  // The URLs the reconcile sweep would re-index, every index row aged a day,
  // past its backoff but inside the window the queue keeps finished jobs for.
  // `includeLegacy` is the hourly sweep's.
  async function retriesDue(opts: { includeLegacy?: boolean } = {}) {
    await adapter.execute(
      `UPDATE boxel_index SET indexed_at = (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint - 86400000`,
    );
    return (
      (await findTransientIndexRetryRows(adapter, opts)).get(testRealm) ?? []
    );
  }

  // Records an incremental pass over `name` that finished, `minutesAgo`,
  // without writing its row. Its id follows the job that wrote the failed
  // attempt, as a pass enqueued after that write would.
  async function passFinished(
    name: string,
    minutesAgo: number,
    status: 'resolved' | 'rejected',
    result: Record<string, unknown> | null,
  ) {
    await adapter.execute(
      `INSERT INTO jobs (id, job_type, concurrency_group, args, status, result, timeout, finished_at)
       SELECT GREATEST(
                COALESCE((i.diagnostics ->> 'transientRenderFailureJobId')::int, 0),
                COALESCE((SELECT MAX(id) FROM jobs), 0)
              ) + 1,
              'incremental-index', 'indexing:' || i.realm_url,
              jsonb_build_object('realmURL', i.realm_url,
                'changes', jsonb_build_array(jsonb_build_object('url', i.url, 'operation', 'update'))),
              $3, $4::jsonb, 60, NOW() - ($2 || ' minutes')::interval
         FROM boxel_index i
        WHERE i.url = $1 AND i.type = 'file'`,
      {
        bind: [
          url(name),
          String(minutesAgo),
          status,
          result === null ? null : JSON.stringify(result),
        ],
      },
    );
  }

  // A retry that was rejected or timed out before writing its row.
  async function retryDied(name: string, minutesAgo: number) {
    await passFinished(name, minutesAgo, 'rejected', null);
  }

  // A pass that handed its work to the pass queued behind it and stopped
  // without rendering anything.
  async function passHandedOff(name: string, minutesAgo: number) {
    await passFinished(name, minutesAgo, 'resolved', { handedOffTo: 1 });
  }

  // A pass that ran to its commit, as one whose writer skipped the row would
  // leave it.
  async function passResolved(name: string, minutesAgo: number) {
    await passFinished(name, minutesAgo, 'resolved', { generation: 1 });
  }

  test('each visit renders with the sessions current when it starts', async function (assert) {
    // A pass can outlast one set of sessions, so it can't hold the first.
    await pass(logName, postName);
    assert.deepEqual(sessionsUsed, ['sessions-1', 'sessions-2']);
  });

  const failures = {
    'times-out': 'times out',
    aborts: 'aborts',
    'session-expired': 'meets its own expired session',
  } as const;
  for (let outcome of Object.keys(failures) as (keyof typeof failures)[]) {
    test(`a linked log whose visit ${failures[outcome]} keeps its last good row, and the linking card stays searchable`, async function (assert) {
      await pass(logName, postName);
      assert.false(Boolean((await row(logName, 'file')).has_error));
      assert.deepEqual(await searchPosts(), [url('Post/p1')]);

      // The realm is re-indexed while the prerender service is overloaded.
      logOutcome = outcome;
      await pass(logName);
      await pass(postName);

      let log = await row(logName, 'file');
      assert.false(Boolean(log.has_error), 'the log is not stored as an error');
      assert.strictEqual(log.error_doc, null);
      assert.strictEqual(
        log.pristine_doc?.attributes?.name,
        logName,
        'its last good row is kept',
      );
      assert.deepEqual(
        log.diagnostics?.transientRenderFailure,
        ['file'],
        'the failure is recorded in diagnostics',
      );
      assert.ok(log.diagnostics?.transientRenderError?.message);

      let post = await row(postName, 'instance');
      assert.false(Boolean(post.has_error), 'the post is not errored');
      assert.deepEqual(
        await searchPosts(),
        [url('Post/p1')],
        'the post is still found',
      );
      assert.deepEqual(
        await retriesDue(),
        [url(logName)],
        'the reconcile sweep re-indexes the log',
      );
    });
  }

  test('a log whose visit keeps timing out keeps its last good row past the retries, and is no longer retried', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'times-out';
    for (let i = 0; i <= TRANSIENT_RENDER_FAILURE_RETRY_CAP; i++) {
      if (i > 0) {
        assert.deepEqual(
          await retriesDue(),
          [url(logName)],
          `retry ${i} is due`,
        );
      }
      await pass(logName);
    }
    let log = await row(logName, 'file');
    assert.strictEqual(
      log.diagnostics?.transientRenderFailureRenders,
      TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1,
    );
    assert.false(Boolean(log.has_error), 'still not the log’s error');
    assert.strictEqual(log.pristine_doc?.attributes?.name, logName, 'stale');
    assert.deepEqual(await retriesDue(), [], 'no retry past the cap');

    await pass(postName);
    assert.false(Boolean((await row(postName, 'instance')).has_error));
    assert.deepEqual(await searchPosts(), [url('Post/p1')]);

    logOutcome = 'good';
    await pass(logName);
    assert.notOk(
      (await row(logName, 'file')).diagnostics?.transientRenderFailure,
      'a good visit ends the run',
    );
  });

  test('a log with no good row to keep records its timeout, and the linking card does not inherit it', async function (assert) {
    logOutcome = 'times-out';
    await pass(logName);
    let log = await row(logName, 'file');
    assert.true(
      Boolean(log.has_error),
      'with nothing to keep, the failure is still visible on the log',
    );
    assert.deepEqual(log.diagnostics?.transientRenderFailure, ['file']);
    assert.true(log.error_doc?.noGoodRowToKeep, 'marked as such');
    assert.deepEqual(await retriesDue(), [url(logName)], 'and retried');

    await pass(postName);
    let post = await row(postName, 'instance');
    assert.false(
      Boolean(post.has_error),
      'the post does not take the log’s timeout as its own error',
    );
    assert.deepEqual(await searchPosts(), [url('Post/p1')]);
  });

  test('a log whose prerender request is refused is the log’s error, and the linking card inherits it', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'refused';
    await pass(logName);
    let log = await row(logName, 'file');
    assert.true(Boolean(log.has_error), 'the refusal is the log’s error');
    assert.notOk(log.error_doc?.visitRequestFailure, 'not a request failure');
    assert.notOk(log.diagnostics?.transientRenderFailure, 'nor transient');
    assert.deepEqual(await retriesDue(), [], 'and nothing retries it');

    await pass(postName);
    assert.true(
      Boolean((await row(postName, 'instance')).has_error),
      'the post inherits it, as it would any error of the log',
    );
  });

  test('a failure after the retries ran out starts a new run, with retries of its own', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'times-out';
    for (let i = 0; i <= TRANSIENT_RENDER_FAILURE_RETRY_CAP; i++) {
      await retriesDue();
      await pass(logName);
    }
    assert.deepEqual(await retriesDue(), [], 'the run is spent');

    // The log is indexed again for its own reason, and times out again.
    await pass(logName);
    assert.strictEqual(
      (await row(logName, 'file')).diagnostics?.transientRenderFailureRenders,
      1,
      'a new run',
    );
    assert.deepEqual(await retriesDue(), [url(logName)], 'which is retried');
  });

  test('a retry that dies before writing counts as a failed attempt', async function (assert) {
    let minutes = TRANSIENT_RENDER_FAILURE_RETRY_BASE_MS / 60_000;
    await pass(logName, postName);
    logOutcome = 'times-out';
    await pass(logName);
    await retryDied(logName, 2 * minutes - 1);
    assert.deepEqual(
      await retriesDue(),
      [],
      'the next retry waits out the second interval, timed from the dead one',
    );
    await adapter.execute(
      `UPDATE jobs SET finished_at = NOW() - ($1 || ' minutes')::interval`,
      { bind: [String(2 * minutes + 1)] },
    );
    assert.deepEqual(await retriesDue(), [url(logName)], 'then it is due');

    await retryDied(logName, 60);
    await retryDied(logName, 60);
    assert.deepEqual(
      await retriesDue(),
      [],
      'the failure and three dead retries spend the retries',
    );
  });

  test('a retry that fails after retries that died carries them in its run', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'times-out';
    await pass(logName);
    await retryDied(logName, 24 * 60);
    await retryDied(logName, 24 * 60);
    assert.deepEqual(
      await retriesDue(),
      [url(logName)],
      'the last retry is due',
    );

    await pass(logName);
    assert.strictEqual(
      (await row(logName, 'file')).diagnostics?.transientRenderFailureRenders,
      TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1,
      'the failure, the two retries that died and this one',
    );
    assert.deepEqual(await retriesDue(), [], 'the retries are spent');
  });

  test('a pass that handed its work off is not a retry attempt, and one that ran to its commit is', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'times-out';
    await pass(logName);
    for (let i = 0; i < TRANSIENT_RENDER_FAILURE_RETRY_CAP; i++) {
      await passHandedOff(logName, 24 * 60);
    }
    assert.deepEqual(
      await retriesDue(),
      [url(logName)],
      'passes that handed their work off spend none of the retries',
    );

    for (let i = 0; i < TRANSIENT_RENDER_FAILURE_RETRY_CAP; i++) {
      await passResolved(logName, 24 * 60);
    }
    assert.deepEqual(
      await retriesDue(),
      [],
      'passes that ran to their commit spend them',
    );
  });

  for (let [failure, error] of [
    ['timeout', { ...renderTimeout, renderTimeout: undefined }],
    [
      'expired session',
      {
        status: 401,
        title: 'Unauthorized',
        message: 'unable to fetch http://test-realm/test/log: Token expired',
        additionalErrors: null,
      },
    ],
  ] as const) {
    test(`the hourly sweep re-indexes a legacy row’s stored ${failure} once`, async function (assert) {
      await pass(logName, postName);
      // A failure an earlier release stored as the log's error, with no verdict.
      await adapter.execute(
        `UPDATE boxel_index
          SET has_error = TRUE, error_doc = $1::jsonb, diagnostics = NULL
        WHERE url = $2 AND type = 'file'`,
        {
          bind: [JSON.stringify(error), url(logName)],
        },
      );
      assert.deepEqual(
        await retriesDue(),
        [],
        'the every-minute sweep leaves errored rows alone',
      );
      assert.deepEqual(
        await retriesDue({ includeLegacy: true }),
        [url(logName)],
        'the hourly sweep re-indexes it',
      );

      await retryDied(logName, 60);
      assert.deepEqual(
        await retriesDue({ includeLegacy: true }),
        [],
        'once: after a re-index that died, it is left as it is',
      );
    });
  }

  test('the hourly sweep is not put off a legacy row by a pass that handed its work off', async function (assert) {
    await pass(logName, postName);
    await adapter.execute(
      `UPDATE boxel_index
          SET has_error = TRUE, error_doc = $1::jsonb, diagnostics = NULL
        WHERE url = $2 AND type = 'file'`,
      {
        bind: [
          JSON.stringify({ ...renderTimeout, renderTimeout: undefined }),
          url(logName),
        ],
      },
    );
    await passHandedOff(logName, 60);
    assert.deepEqual(
      await retriesDue({ includeLegacy: true }),
      [url(logName)],
      'a pass that handed its work off did not re-index it',
    );

    await passResolved(logName, 60);
    assert.deepEqual(
      await retriesDue({ includeLegacy: true }),
      [],
      'a pass that ran to its commit did',
    );
  });

  test('a genuinely broken log still errors, and the linking card still inherits it', async function (assert) {
    await pass(logName, postName);
    logOutcome = 'broken';
    await pass(logName);
    let log = await row(logName, 'file');
    assert.true(Boolean(log.has_error), 'the log is in error');
    assert.strictEqual(log.error_doc?.message, genuineError.message);
    assert.notOk(log.diagnostics?.transientRenderFailure);

    await pass(postName);
    let post = await row(postName, 'instance');
    assert.true(Boolean(post.has_error), 'the post inherits it, as before');
    assert.deepEqual(await searchPosts(), []);
  });

  test('a card whose page times out before its extract ran keeps the last good rows of its instance and its file', async function (assert) {
    await pass(logName, postName);
    assert.false(Boolean((await row(postName, 'file')).has_error));

    postOutcome = 'page-times-out';
    await pass(postName);

    let instance = await row(postName, 'instance');
    assert.false(Boolean(instance.has_error), 'the card is not errored');
    let file = await row(postName, 'file');
    assert.false(Boolean(file.has_error), 'nor is its file');
    assert.strictEqual(file.error_doc, null);
    assert.strictEqual(
      file.pristine_doc?.attributes?.name,
      postName,
      'the file keeps its last good row',
    );
    assert.deepEqual(
      file.diagnostics?.transientRenderFailure,
      ['file'],
      'the timeout is recorded in its diagnostics',
    );
    assert.strictEqual(
      file.diagnostics?.transientRenderError?.message,
      renderTimeout.message,
    );
    assert.deepEqual(await searchPosts(), [url('Post/p1')]);
    assert.deepEqual(
      await retriesDue(),
      [url(postName)],
      'the reconcile sweep re-indexes the card',
    );
  });

  test('a card with no good rows whose page times out before its extract ran records the timeout on its file', async function (assert) {
    postOutcome = 'page-times-out';
    await pass(postName);
    let file = await row(postName, 'file');
    assert.true(
      Boolean(file.has_error),
      'with nothing to keep, the failure is visible on the file',
    );
    assert.strictEqual(file.error_doc?.message, renderTimeout.message);
    assert.true(file.error_doc?.noGoodRowToKeep, 'marked as such');
    assert.deepEqual(file.diagnostics?.transientRenderFailure, ['file']);
    assert.deepEqual(await retriesDue(), [url(postName)], 'and retried');
  });

  test('a card whose page crashes before its extract ran records the crash on its file', async function (assert) {
    await pass(logName, postName);
    postOutcome = 'page-crashes';
    await pass(postName);
    let file = await row(postName, 'file');
    assert.true(Boolean(file.has_error), 'the file is in error');
    assert.strictEqual(
      file.error_doc?.message,
      pageCrash.message,
      "the row records the page's error, not a missing message",
    );
    assert.strictEqual(
      file.error_doc?.id,
      url(postName),
      'the error names the file, not the instance',
    );
    assert.notOk(file.diagnostics?.transientRenderFailure, 'not transient');
    assert.deepEqual(await retriesDue(), [], 'and nothing retries it');
  });
});
