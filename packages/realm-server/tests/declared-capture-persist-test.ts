import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  DeclaredCaptureResult,
  QueuePublisher,
} from '@cardstack/runtime-common';
import {
  canonicalDeclaredCaptureString,
  computeMediaCacheKey,
  declaredCaptureSpecHash,
  logger,
  query,
  REALM_AUTHORITY_RENDER,
  shouldCarryForwardDeclaredEntry,
  type CaptureManifest,
} from '@cardstack/runtime-common';
import {
  declaredCaptureTimingsMs,
  persistDeclaredCaptures,
} from '@cardstack/runtime-common/index-runner/prerender-html-visit';

import { FakeMediaCacheAdapter } from './helpers/fake-media-cache-adapter.ts';
import { setupDB } from './helpers/index.ts';

const realmURL = new URL('http://example.test/realm/');
const sourceURL = `${realmURL.href}mango`;
const jobInfo = {
  jobId: 1,
  reservationId: 1,
  priority: 0,
  queueWaitMs: null,
  concurrencyGroup: null,
  laneFamily: null,
};
const log = logger('declared-capture-persist-test');

// A tiny valid-enough payload; the persist path treats bytes as opaque.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString('base64');

function captureResult(
  overrides: Partial<DeclaredCaptureResult> = {},
): DeclaredCaptureResult {
  return {
    name: 'card',
    specHash: 'a'.repeat(64),
    width: 400,
    height: 300,
    deviceScaleFactor: 2,
    contentType: 'image/png',
    outputType: 'png',
    keyBy: 'generation',
    base64: PNG_BASE64,
    ...overrides,
  };
}

// A tiny stand-in pdf: the persist path treats bytes as opaque, and the page
// count rides on the result, not the bytes.
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3, 4, 5, 6]);
const PDF_BASE64 = Buffer.from(PDF_BYTES).toString('base64');

function pdfCaptureResult(
  overrides: Partial<DeclaredCaptureResult> = {},
): DeclaredCaptureResult {
  return {
    name: 'statement',
    specHash: 'c'.repeat(64),
    deviceScaleFactor: 2,
    pageCount: 3,
    contentType: 'application/pdf',
    outputType: 'pdf',
    keyBy: 'generation',
    base64: PDF_BASE64,
    ...overrides,
  };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let adapter: FakeMediaCacheAdapter;

  setupDB(hooks, {
    beforeEach: async (
      _dbAdapter: PgAdapter,
      _publisher: QueuePublisher,
    ): Promise<void> => {
      dbAdapter = _dbAdapter;
      adapter = new FakeMediaCacheAdapter();
    },
  });

  function persist(args: {
    result: Parameters<typeof persistDeclaredCaptures>[0]['result'];
    priorManifest?: CaptureManifest | null;
    priorCaptureErrors?: Parameters<
      typeof persistDeclaredCaptures
    >[0]['priorCaptureErrors'];
    priorCaptureFailureRenders?: number | null;
    contentHash?: string;
    sourceGeneration?: number;
  }) {
    return persistDeclaredCaptures({
      result: args.result,
      priorManifest: args.priorManifest ?? null,
      priorCaptureErrors: args.priorCaptureErrors ?? null,
      priorCaptureFailureRenders: args.priorCaptureFailureRenders ?? null,
      dbAdapter,
      mediaCacheAdapter: adapter,
      realmURL,
      sourceURL,
      sourceGeneration: args.sourceGeneration ?? 7,
      renderedAs: REALM_AUTHORITY_RENDER,
      contentHash: args.contentHash,
      jobInfo,
      log,
    });
  }

  async function ledgerRows() {
    return (await query(dbAdapter, [
      `SELECT source_url, capture_spec_hash, source_generation, object_key, source_content_hash, lane, content_type, width, height FROM media_cache_ledger ORDER BY capture_spec_hash`,
    ])) as unknown as Record<string, unknown>[];
  }

  test('the declared capture identity applies defaults and keys the slot name', async function (assert) {
    let base = { width: 400, height: 300, format: 'fitted' as const };
    assert.strictEqual(
      await declaredCaptureSpecHash('card', base),
      await declaredCaptureSpecHash('card', {
        ...base,
        deviceScaleFactor: 2,
        background: 'white',
        type: 'png',
      }),
      'implicit and explicit default spellings share one identity',
    );
    assert.notStrictEqual(
      await declaredCaptureSpecHash('card', base),
      await declaredCaptureSpecHash('poster', base),
      'the slot name is part of the identity',
    );
    assert.notStrictEqual(
      await declaredCaptureSpecHash('card', base),
      await declaredCaptureSpecHash('card', { ...base, render: true }),
      'a render-based slot never aliases a format-based one',
    );
    assert.strictEqual(
      await declaredCaptureSpecHash('card', base),
      await declaredCaptureSpecHash('card', {
        ...base,
        keyBy: 'generation',
        useAsThumbnail: true,
      }),
      'invalidation and consumption knobs are not pixel identity',
    );
    let canonical = canonicalDeclaredCaptureString('card', base);
    assert.deepEqual(
      Object.keys(JSON.parse(canonical)),
      [
        'background',
        'declared',
        'deviceScaleFactor',
        'height',
        'source',
        'type',
        'width',
      ],
      'the canonical form is fully-applied and key-sorted',
    );
  });

  test('a fresh capture lands an object, a declared-lane ledger row, and a manifest entry', async function (assert) {
    let specHash = await declaredCaptureSpecHash('card', {
      width: 400,
      height: 300,
      format: 'fitted',
      useAsThumbnail: true,
    });
    let { manifest, errors } = await persist({
      result: {
        entries: [
          captureResult({ specHash, useAsThumbnail: true }),
          captureResult({
            name: 'hero',
            specHash: 'b'.repeat(64),
            contentType: 'image/webp',
            outputType: 'webp',
            width: 640,
            height: 360,
          }),
        ],
      },
    });
    assert.deepEqual(errors, [], 'no per-slot errors');
    let expectedObjectKey = await computeMediaCacheKey(PNG_BYTES);
    assert.deepEqual(Object.keys(manifest!).sort(), ['card', 'hero']);
    assert.deepEqual(manifest!.card, {
      specHash,
      objectKey: expectedObjectKey,
      contentType: 'image/png',
      width: 400,
      height: 300,
      deviceScaleFactor: 2,
      useAsThumbnail: true,
    });
    assert.strictEqual(manifest!.hero.contentType, 'image/webp');
    assert.notOk(
      'sourceContentHash' in manifest!.card,
      'generation-keyed slots record no source hash',
    );

    let rows = await ledgerRows();
    assert.strictEqual(rows.length, 2, 'one ledger row per slot');
    let cardRow = rows.find((r) => r.capture_spec_hash === specHash)!;
    assert.strictEqual(cardRow.lane, 'declared');
    assert.strictEqual(cardRow.source_url, sourceURL, 'extensionless id form');
    assert.strictEqual(cardRow.source_generation, 7);
    assert.strictEqual(cardRow.object_key, expectedObjectKey);
    assert.strictEqual(cardRow.source_content_hash, null);
    assert.strictEqual(cardRow.width, 400);
    assert.strictEqual(cardRow.height, 300);
    assert.ok(
      adapter.objects.has(expectedObjectKey),
      'the bytes landed in the object store',
    );
  });

  test('a pdf capture persists with null dimensions and a paged-document manifest entry', async function (assert) {
    let specHash = await declaredCaptureSpecHash('statement', {
      format: 'isolated',
      type: 'pdf',
    });
    let { manifest, errors } = await persist({
      result: {
        entries: [pdfCaptureResult({ specHash })],
      },
    });
    assert.deepEqual(errors, [], 'no per-slot errors');
    let expectedObjectKey = await computeMediaCacheKey(PDF_BYTES);
    assert.deepEqual(manifest!.statement, {
      specHash,
      objectKey: expectedObjectKey,
      contentType: 'application/pdf',
      pageCount: 3,
      byteSize: PDF_BYTES.byteLength,
    });
    assert.notOk(
      'width' in manifest!.statement,
      'a pdf entry carries no raster geometry',
    );

    let [row] = await ledgerRows();
    assert.strictEqual(row.lane, 'declared');
    assert.strictEqual(row.content_type, 'application/pdf');
    assert.strictEqual(row.width, null, 'a pdf ledger row has null width');
    assert.strictEqual(row.height, null, 'a pdf ledger row has null height');
    assert.ok(
      adapter.objects.has(expectedObjectKey),
      'the pdf bytes landed in the object store',
    );
  });

  test('a pdf capture and a raster capture of the same format hash distinctly', async function (assert) {
    let pdfHash = await declaredCaptureSpecHash('statement', {
      format: 'isolated',
      type: 'pdf',
    });
    let rasterHash = await declaredCaptureSpecHash('statement', {
      format: 'isolated',
      width: 400,
      height: 300,
    });
    assert.notStrictEqual(
      pdfHash,
      rasterHash,
      'the pdf output type gives the slot a distinct capture identity',
    );
    let canonical = JSON.parse(
      canonicalDeclaredCaptureString('statement', {
        format: 'isolated',
        type: 'pdf',
      }),
    );
    assert.deepEqual(
      Object.keys(canonical).sort(),
      ['declared', 'media', 'source', 'type'],
      'a pdf identity is name + source + print media + type, no raster geometry',
    );
    assert.strictEqual(canonical.media, 'print');
    assert.strictEqual(canonical.type, 'pdf');
  });

  test('a file-content-keyed capture records the source hash on ledger and manifest', async function (assert) {
    let { manifest, errors } = await persist({
      result: {
        entries: [captureResult({ keyBy: 'file-content' })],
      },
      contentHash: 'abc123',
    });
    assert.deepEqual(errors, []);
    assert.strictEqual(manifest!.card.sourceContentHash, 'abc123');
    let [row] = await ledgerRows();
    assert.strictEqual(row.source_content_hash, 'abc123');
  });

  test('a carried-forward slot copies the prior manifest entry and persists nothing', async function (assert) {
    let prior: CaptureManifest = {
      card: {
        specHash: 'a'.repeat(64),
        objectKey: 'f'.repeat(64),
        contentType: 'image/png',
        width: 400,
        height: 300,
        deviceScaleFactor: 2,
        sourceContentHash: 'abc123',
      },
    };
    let { manifest, errors } = await persist({
      result: {
        entries: [
          captureResult({
            keyBy: 'file-content',
            carriedForward: true,
            base64: undefined,
          }),
        ],
      },
      priorManifest: prior,
      contentHash: 'abc123',
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(manifest!.card, prior.card, 'the prior entry rides along');
    assert.deepEqual(await ledgerRows(), [], 'no new ledger row');
    assert.strictEqual(adapter.objects.size, 0, 'no object written');
  });

  test("a pdf capture's filename lands on its manifest entry", async function (assert) {
    let { manifest } = await persist({
      result: {
        entries: [pdfCaptureResult({ filename: 'Acme Q3 Statement' })],
      },
    });
    assert.strictEqual(manifest!.statement.filename, 'Acme Q3 Statement');
  });

  test("a carried-forward pdf entry takes the current render's filename", async function (assert) {
    let prior: CaptureManifest = {
      statement: {
        specHash: 'c'.repeat(64),
        objectKey: 'e'.repeat(64),
        contentType: 'application/pdf',
        pageCount: 3,
        byteSize: 10,
        sourceContentHash: 'abc123',
        filename: 'Old Name',
      },
    };
    let carried = (filename?: string) =>
      pdfCaptureResult({
        keyBy: 'file-content',
        carriedForward: true,
        base64: undefined,
        ...(filename !== undefined ? { filename } : {}),
      });

    let renamed = await persist({
      result: { entries: [carried('New Name')] },
      priorManifest: prior,
      contentHash: 'abc123',
    });
    assert.deepEqual(
      renamed.manifest!.statement,
      { ...prior.statement, filename: 'New Name' },
      'the bytes carry forward under the new name',
    );

    let unnamed = await persist({
      result: { entries: [carried()] },
      priorManifest: prior,
      contentHash: 'abc123',
    });
    assert.false(
      'filename' in unnamed.manifest!.statement,
      'a render that resolves no name drops the prior one',
    );
    assert.deepEqual(await ledgerRows(), [], 'no new ledger row');
  });

  test('per-slot failures land in errors and the manifest omits the name', async function (assert) {
    adapter.failNextPut = true;
    let { manifest, errors } = await persist({
      result: {
        entries: [
          captureResult(),
          // A carry-forward whose prior entry vanished is a per-slot error
          // too, not a crash.
          captureResult({
            name: 'poster',
            carriedForward: true,
            base64: undefined,
          }),
        ],
        errors: [{ name: 'hero', message: 'render never painted' }],
      },
    });
    assert.strictEqual(manifest, null, 'nothing persisted, no manifest');
    assert.deepEqual(errors.map((e) => e.name).sort(), [
      'card',
      'hero',
      'poster',
    ]);
    assert.deepEqual(await ledgerRows(), [], 'the failed put left no row');
  });

  test('an absent capture result means no manifest and no errors', async function (assert) {
    let { manifest, errors } = await persist({ result: undefined });
    assert.strictEqual(manifest, null);
    assert.deepEqual(errors, []);
  });

  test('a first failure starts a consecutive-failure run of one', async function (assert) {
    let { errors, captureFailureRenders } = await persist({
      result: {
        entries: [],
        errors: [
          { name: 'hero', message: 'render never painted', captureMs: 800 },
        ],
      },
    });
    assert.deepEqual(errors, [
      {
        name: 'hero',
        message: 'render never painted',
        captureMs: 800,
        consecutiveFailures: 1,
      },
    ]);
    assert.strictEqual(
      captureFailureRenders,
      1,
      'the row-level failing-render counter starts at one too',
    );
  });

  test('a repeat failure of the same slot extends the prior run; other slots start their own', async function (assert) {
    let { errors } = await persist({
      result: {
        entries: [],
        errors: [
          { name: 'hero', message: 'render never painted' },
          { name: 'poster', message: 'image paint timed out' },
        ],
      },
      priorCaptureErrors: [
        {
          name: 'hero',
          message: 'render never painted',
          consecutiveFailures: 2,
        },
        // A slot that failed before but succeeded since (its error entry is
        // gone from this render) contributes nothing; only same-name runs
        // extend.
        { name: 'banner', message: 'stale failure', consecutiveFailures: 2 },
      ],
    });
    assert.deepEqual(
      errors.map(({ name, consecutiveFailures }) => ({
        name,
        consecutiveFailures,
      })),
      [
        { name: 'hero', consecutiveFailures: 3 },
        { name: 'poster', consecutiveFailures: 1 },
      ],
    );
  });

  test('a prior failure recorded without a run count reads as a run of one', async function (assert) {
    let { errors, captureFailureRenders } = await persist({
      result: {
        entries: [],
        errors: [{ name: 'hero', message: 'render never painted' }],
      },
      priorCaptureErrors: [{ name: 'hero', message: 'render never painted' }],
    });
    assert.strictEqual(errors[0].consecutiveFailures, 2);
    assert.strictEqual(
      captureFailureRenders,
      2,
      'a legacy row with recorded failures but no counter reads as one failing render',
    );
  });

  test('the row-level counter extends across renders whose failing names differ', async function (assert) {
    // Per-name runs cannot see this shape — the prior hero run drops because
    // hero is absent from this render's errors, and the '*' run starts at
    // one — so the row counter is what keeps the retry lane bounded.
    let { errors, captureFailureRenders } = await persist({
      result: {
        entries: [],
        errors: [{ name: '*', message: 'roster read failed' }],
      },
      priorCaptureErrors: [
        {
          name: 'hero',
          message: 'render never painted',
          consecutiveFailures: 2,
        },
      ],
      priorCaptureFailureRenders: 2,
    });
    assert.strictEqual(errors[0].consecutiveFailures, 1);
    assert.strictEqual(captureFailureRenders, 3);
  });

  test('a render with no capture failures returns no row-level counter', async function (assert) {
    let { errors, captureFailureRenders } = await persist({
      result: { entries: [captureResult()] },
      priorCaptureErrors: [
        {
          name: 'card',
          message: 'render never painted',
          consecutiveFailures: 2,
        },
      ],
      priorCaptureFailureRenders: 2,
    });
    assert.deepEqual(errors, []);
    assert.strictEqual(
      captureFailureRenders,
      undefined,
      'a healing render drops the counter along with the error entries',
    );
  });

  test('persist-step failures join the bookkeeping too', async function (assert) {
    adapter.failNextPut = true;
    let { errors } = await persist({
      result: { entries: [captureResult()] },
      priorCaptureErrors: [
        {
          name: 'card',
          message: 'failed to persist capture: disk full',
          consecutiveFailures: 1,
        },
      ],
    });
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0].name, 'card');
    assert.strictEqual(errors[0].consecutiveFailures, 2);
  });

  module('declaredCaptureTimingsMs', function () {
    test('collects per-slot timings from captures and failed attempts alike', function (assert) {
      assert.deepEqual(
        declaredCaptureTimingsMs({
          entries: [
            captureResult({ captureMs: 1200 }),
            // A carry-forward rendered nothing, so it records no time.
            captureResult({
              name: 'poster',
              carriedForward: true,
              base64: undefined,
            }),
          ],
          errors: [
            { name: 'hero', message: 'render never painted', captureMs: 900 },
            // A never-attempted slot (roster failure, cap overflow) has none.
            { name: 'banner', message: 'over the capture cap' },
          ],
        }),
        { card: 1200, hero: 900 },
      );
    });

    test('is undefined when nothing recorded a time', function (assert) {
      assert.strictEqual(declaredCaptureTimingsMs(undefined), undefined);
      assert.strictEqual(declaredCaptureTimingsMs({ entries: [] }), undefined);
    });
  });

  // The engine-side carry-forward decision (`captureDeclared`
  // consults this before rendering a slot). Pinned as a unit because the
  // eager pass cannot yet reach it end-to-end: capture runs only for `.json`
  // card instances, and `keyBy: 'file-content'` is only legal on file-backed
  // defs, whose files don't capture in this pass yet.
  module('shouldCarryForwardDeclaredEntry', function () {
    const specHash = 'a'.repeat(64);
    const priorEntry = {
      specHash,
      objectKey: 'f'.repeat(64),
      contentType: 'image/png',
      width: 400,
      height: 300,
      deviceScaleFactor: 2,
      sourceContentHash: 'abc123',
    };

    test('carries forward when spec hash and content hash both match the prior entry', function (assert) {
      assert.true(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash,
          prior: priorEntry,
          contentHash: 'abc123',
        }),
      );
    });

    test('a generation-keyed slot always re-captures', function (assert) {
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'generation',
          specHash,
          prior: priorEntry,
          contentHash: 'abc123',
        }),
      );
    });

    test('a spec change re-captures', function (assert) {
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash: 'b'.repeat(64),
          prior: priorEntry,
          contentHash: 'abc123',
        }),
      );
    });

    test('a source-content change re-captures', function (assert) {
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash,
          prior: priorEntry,
          contentHash: 'def456',
        }),
      );
    });

    test('no prior entry or no content hash re-captures', function (assert) {
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash,
          prior: undefined,
          contentHash: 'abc123',
        }),
      );
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash,
          prior: priorEntry,
          contentHash: undefined,
        }),
      );
      assert.false(
        shouldCarryForwardDeclaredEntry({
          keyBy: 'file-content',
          specHash,
          prior: { ...priorEntry, sourceContentHash: undefined },
          contentHash: 'abc123',
        }),
        'a prior entry that recorded no source hash never matches',
      );
    });
  });
});
