import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type {
  RealmPermissions,
  RealmAdapter,
  RenderResponse,
  ModuleRenderResponse,
  FileExtractResponse,
  RenderRouteOptions,
  SerializedError,
  CaptureRequestSpec,
  CapturePrerenderResponse,
} from '@cardstack/runtime-common';
import type { Realm as RuntimeRealm } from '@cardstack/runtime-common';
import { VirtualNetwork } from '@cardstack/runtime-common';
import type { Prerenderer } from '../prerender/index.ts';
import { buildCreatePrerenderAuth } from '../prerender/auth.ts';
import { toAffinityKey } from '../prerender/affinity.ts';
import { PagePool } from '../prerender/page-pool.ts';
import { RenderRunner } from '../prerender/render-runner.ts';
import { BrowserManager } from '../prerender/browser-manager.ts';
import type { RealmHttpServer } from '../server.ts';
import Koa from 'koa';
import Router from '@koa/router';
import supertest from 'supertest';
import type { Prerenderer as RuntimePrerenderer } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres/pg-adapter';
import {
  prerenderModuleCodec,
  prerenderVisitCodec,
} from '../handlers/handle-prerender-proxy.ts';
import { serve } from '../realm-procedures/http.ts';
import { prerenderModule } from '../realm-procedures/procedures/prerender-module.ts';
import {
  prerenderCard as prerenderCardProcedure,
  prerenderFileExtract as prerenderFileExtractProcedure,
} from '../realm-procedures/procedures/prerender-visit.ts';
import { jwtMiddleware } from '../middleware/index.ts';
import { registerServedRealm } from './helpers/capture-route.ts';
import { createJWT } from '../utils/jwt.ts';

import {
  setupPermissionedRealmsCached,
  cleanWhiteSpace,
  testCreatePrerenderAuth,
  getPrerendererForTesting,
  realmSecretSeed,
} from './helpers/index.ts';
import { prerenderCard, prerenderFileExtract } from './helpers/prerender.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';
import { colorCoverage, decodePngRGBA, type RgbaImage } from './helpers/png.ts';
import {
  baseCardRef,
  trimExecutableExtension,
  rri,
  baseRealmRRI,
  baseRRI,
  executableExtensions,
  FILEDEF_CODE_REF_BY_EXTENSION,
} from '@cardstack/runtime-common';
import {
  installDelayedRuntimeRealmSearchPatch,
  installBlockedRequestPatch,
  installFlakyRealmFetchPatch,
  installRealmServerAssertOwnRealmServerBypassPatch,
  installHeldRealmResponsePatch,
  installSearchRequestObserverPatch,
  installThrottledRAFPatch,
} from './helpers/prerender-page-patches.ts';
import { buildCreateOAuthTabAuth } from '../lib/oauth-tab-token.ts';

class TestSemaphore {
  #available: number;
  #queue: Array<(release: () => void) => void> = [];

  constructor(max: number) {
    this.#available = Math.max(1, max);
  }

  async acquire(): Promise<() => void> {
    if (this.#available > 0) {
      this.#available--;
      return this.#release;
    }
    return await new Promise<() => void>((resolve) => {
      this.#queue.push(resolve);
    });
  }

  #release = () => {
    let next = this.#queue.shift();
    if (next) {
      next(this.#release);
      return;
    }
    this.#available++;
  };
}

interface StubPagePoolOptions {
  maxPages: number;
  renderSemaphore?: { acquire(): Promise<() => void> };
  createContextDelay?: (contextNumber: number) => Promise<void>;
  disableStandbyRefill?: boolean;
  standbyTimeoutMs?: number;
  closeContextDelay?: (id: string) => Promise<void>;
  onContextCreated?: (id: string) => void;
  onContextClosed?: (id: string) => void;
  // Default `true` for back-compat with existing tab-routing unit
  // tests that predate the admission feature. Admission-control
  // tests opt in by passing `false`.
  disableFileAdmission?: boolean;
}

const PAGE_POOL_CAPACITY_OVERRIDE_ENV_KEYS = [
  'PRERENDER_PAGE_POOL_MIN',
  'PRERENDER_PAGE_POOL_MAX',
  'PRERENDER_PAGE_POOL_INITIAL',
  'PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX',
  'PRERENDER_HIGH_PRIORITY_THRESHOLD',
  'PRERENDER_POOL_IDLE_CONTRACTION_MS',
] as const;

function withEnvUnset<T>(keys: readonly string[], fn: () => T): T {
  let previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (let key of keys) {
      delete process.env[key];
    }
    return fn();
  } finally {
    for (let [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function makeStubPagePool(opts: StubPagePoolOptions) {
  function makeStorage(): Storage {
    let values: Record<string, string> = {};
    return {
      getItem(key: string) {
        return values[key] ?? null;
      },
      setItem(key: string, value: string) {
        values[key] = value;
      },
      removeItem(key: string) {
        delete values[key];
      },
      clear() {
        values = {};
      },
      key(index: number) {
        return Object.keys(values)[index] ?? null;
      },
      get length() {
        return Object.keys(values).length;
      },
    } as Storage;
  }

  let contextCounter = 0;
  let contextsCreated: string[] = [];
  let contextsClosed: string[] = [];
  let browser = {
    async createBrowserContext() {
      let counter = ++contextCounter;
      if (opts.createContextDelay) {
        await opts.createContextDelay(counter);
      }
      let id = `ctx-${counter}`;
      contextsCreated.push(id);
      opts.onContextCreated?.(id);
      let localStorage = makeStorage();
      let context = {
        async newPage() {
          return {
            async goto(_url: string, _opts?: any) {
              return;
            },
            async waitForFunction(_fn: any) {
              return true;
            },
            async evaluate(fn: (...args: any[]) => any, ...args: any[]) {
              let originalLocalStorage = (globalThis as any).localStorage;
              (globalThis as any).localStorage = localStorage;
              try {
                return await fn(...args);
              } finally {
                (globalThis as any).localStorage = originalLocalStorage;
              }
            },
            async close() {
              // CS-10817 step 3: PagePool closes individual pool pages
              // (without closing the shared context) on entry
              // disposal. Context-level bookkeeping still runs via
              // the context.close() hook above.
              return;
            },
            browserContext() {
              return context;
            },
            removeAllListeners() {
              return;
            },
            on() {
              return;
            },
          } as any;
        },
        async close() {
          if (opts.closeContextDelay) {
            await opts.closeContextDelay(id);
          }
          contextsClosed.push(id);
          opts.onContextClosed?.(id);
          return;
        },
      } as any;
      return context;
    },
  };
  let browserManager = {
    async getBrowser() {
      return browser as any;
    },
    async cleanupUserDataDirs() {
      return;
    },
  };
  // These stub tests exercise PagePool behavior via explicit
  // `options.maxPages` and per-test env setup. Shield construction from
  // repo-wide dev defaults in `mise-tasks/lib/env-vars.sh`, which now
  // exports `PRERENDER_PAGE_POOL_MIN/MAX=4` and would otherwise override
  // the caller's `maxPages`. Keep other env knobs available so tests that
  // intentionally set them (for example `PRERENDER_SHARED_CONTEXT_CAP`)
  // still exercise the requested behavior.
  let pool = withEnvUnset(
    PAGE_POOL_CAPACITY_OVERRIDE_ENV_KEYS,
    () =>
      new PagePool({
        maxPages: opts.maxPages,
        serverURL: 'http://localhost',
        browserManager: browserManager as any,
        boxelHostURL: 'http://localhost:4200',
        standbyTimeoutMs: opts.standbyTimeoutMs ?? 500,
        renderSemaphore: opts.renderSemaphore,
        disableStandbyRefill: opts.disableStandbyRefill,
        disableFileAdmission: opts.disableFileAdmission ?? true,
      }),
  );
  return { pool, contextsCreated, contextsClosed };
}

// Decode a base64 PNG's signature + IHDR dimensions without an image library.
// The 8-byte PNG signature is followed by the IHDR chunk, whose big-endian
// width/height live at byte offsets 16 and 20.
function decodePng(base64: string): {
  isPng: boolean;
  width: number;
  height: number;
} {
  let buf = Buffer.from(base64, 'base64');
  let signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  let isPng = buf.length >= 24 && signature.every((byte, i) => buf[i] === byte);
  return {
    isPng,
    width: isPng ? buf.readUInt32BE(16) : 0,
    height: isPng ? buf.readUInt32BE(20) : 0,
  };
}

// The paper size of a PDF's first page, read from its first `/MediaBox`
// (PDF user-space points, 1/72 inch). Chromium writes the MediaBox
// uncompressed, so a byte scan reads it without a PDF library — enough to
// assert a CSS-driven `@page { size: … }` reached the print job.
function firstMediaBox(
  bytes: Buffer,
): { width: number; height: number } | undefined {
  let text = bytes.toString('latin1');
  let m = text.match(
    /\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/,
  );
  if (!m) {
    return undefined;
  }
  return {
    width: Number(m[3]) - Number(m[1]),
    height: Number(m[4]) - Number(m[2]),
  };
}

// Count the pixels exactly matching an RGB color — enough to assert a
// media-gated style is (or is not) visible in a capture without depending on
// where the styled element lays out.
function countPixelsOfColor(
  image: RgbaImage,
  [r, g, b]: [number, number, number],
): number {
  let count = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    if (
      image.data[i] === r &&
      image.data[i + 1] === g &&
      image.data[i + 2] === b
    ) {
      count++;
    }
  }
  return count;
}

// Count pixels in `clip` that differ from the region of `full` anchored at
// (originX+dx, originY+dy). A pixel differs if any RGBA channel differs; a
// sample that falls outside `full` counts as a difference so an offset can't
// score well by sliding off the image.
function regionMismatch(
  clip: RgbaImage,
  full: RgbaImage,
  originX: number,
  originY: number,
  dx: number,
  dy: number,
): number {
  let mismatches = 0;
  for (let y = 0; y < clip.height; y++) {
    for (let x = 0; x < clip.width; x++) {
      let fx = originX + dx + x;
      let fy = originY + dy + y;
      let ci = (y * clip.width + x) * 4;
      if (fx < 0 || fy < 0 || fx >= full.width || fy >= full.height) {
        mismatches++;
        continue;
      }
      let fi = (fy * full.width + fx) * 4;
      if (
        clip.data[ci] !== full.data[fi] ||
        clip.data[ci + 1] !== full.data[fi + 1] ||
        clip.data[ci + 2] !== full.data[fi + 2] ||
        clip.data[ci + 3] !== full.data[fi + 3]
      ) {
        mismatches++;
      }
    }
  }
  return mismatches;
}

// Assert a clip image exactly equals the region of `full` anchored at
// (originX, originY). Exact, not tolerant: both rects are integer-valued at
// deviceScaleFactor 1, so puppeteer passes them to Page.runCapture
// unchanged and there is no rounding to absorb — any nonzero mismatch is a
// finding. On failure, the ±1px whole-pixel offset neighborhood is searched
// purely to enrich the message: a best offset of (±1, ±1) with mismatches
// near 0 says the clip origin mapping is off by one pixel, while high
// mismatches at every offset say the content itself differs.
function assertExactRegionMatch(
  assert: Assert,
  clip: RgbaImage,
  full: RgbaImage,
  originX: number,
  originY: number,
  label: string,
): void {
  let mismatches = regionMismatch(clip, full, originX, originY, 0, 0);
  let detail = '';
  if (mismatches !== 0) {
    let best = { dx: 0, dy: 0, mismatches };
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        let candidate = regionMismatch(clip, full, originX, originY, dx, dy);
        if (candidate < best.mismatches) {
          best = { dx, dy, mismatches: candidate };
        }
      }
    }
    detail = ` — ${mismatches} differing pixels at (0,0); best offset in the ±1px neighborhood is (dx=${best.dx}, dy=${best.dy}) with ${best.mismatches} mismatches`;
  }
  assert.strictEqual(mismatches, 0, `${label}${detail}`);
}

module(basename(import.meta.filename), function () {
  module('prerender - mutating tests', function (hooks) {
    let realmURL = 'http://127.0.0.1:4450/test/';
    let prerenderServerURL = new URL(realmURL).origin;
    let testUserId = '@user1:localhost';
    let permissions: RealmPermissions = {
      [realmURL]: ['read', 'write', 'realm-owner'],
    };
    let prerenderer: Prerenderer;
    let realmAdapter: RealmAdapter;
    let realmHttpServer: RealmHttpServer;
    let realm: RuntimeRealm;
    let dbAdapter: PgAdapter;
    let auth = () => {
      let sessions = JSON.parse(
        testCreatePrerenderAuth(testUserId, permissions),
      ) as Record<string, string>;
      let token = sessions[realmURL];
      if (token) {
        sessions[new URL(realmURL).origin + '/'] = token;
      }
      return JSON.stringify(sessions);
    };

    hooks.before(async () => {
      prerenderer = getPrerendererForTesting({
        maxPages: 2,
        serverURL: prerenderServerURL,
      });
    });

    hooks.after(async () => {
      await prerenderer.stop();
    });

    hooks.afterEach(async () => {
      await prerenderer.disposeAffinity({
        affinityType: 'realm',
        affinityValue: realmURL,
      });
    });

    setupPermissionedRealmsCached(hooks, {
      realms: [
        {
          realmURL,
          permissions: {
            '*': ['read'],
            [testUserId]: ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            'person.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>{{@model.name}}</template>
                }
              }
            `,
            '1.json': {
              data: {
                attributes: {
                  name: 'Maple',
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./person'),
                    name: 'Person',
                  },
                },
              },
            },
          },
        },
      ],
      onRealmSetup({ dbAdapter: setupDbAdapter, realms: setupRealms }) {
        ({ realm, realmAdapter, realmHttpServer } = setupRealms[0]);
        dbAdapter = setupDbAdapter;
        permissions = {
          [realmURL]: ['read', 'write', 'realm-owner'],
        };
      },
    });

    test('reuses pooled page and picks up updated instance', async function (assert) {
      const cardURL = `${realmURL}1`;

      let first = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.false(first.pool.reused, 'first call not reused');
      assert.false(first.pool.evicted, 'first call not evicted');
      assert.strictEqual(
        first.response.serialized?.data.attributes?.name,
        'Maple',
        'first render sees original value',
      );

      await realmAdapter.write(
        '1.json',
        JSON.stringify(
          {
            data: {
              attributes: {
                name: 'Juniper',
              },
              meta: {
                adoptsFrom: {
                  module: rri('./person'),
                  name: 'Person',
                },
              },
            },
          },
          null,
          2,
        ),
      );

      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();

      let second = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.true(second.pool.reused, 'second call reused pooled page');
      assert.false(second.pool.evicted, 'second call not evicted');
      assert.strictEqual(
        second.pool.pageId,
        first.pool.pageId,
        'same page reused',
      );
      assert.strictEqual(
        second.response.serialized?.data.attributes?.name,
        'Juniper',
        'second render picks up updated value',
      );
    });

    test('the loader-reset reason tells an unsynchronized tab apart from a module change', async function (assert) {
      // `moduleEvaluationCount` is the cost a reader wants attributed, and
      // two unrelated things drive it up: a pass that changed a module and
      // asked every tab to drop its graph, and a tab the pool routed this
      // pass onto that had never synchronized to the realm's epoch series.
      // `loaderResetReason` is what separates them, so each of the three
      // states a visit can leave behind is pinned here.
      //
      // The module's `afterEach` disposes the affinity, and the wait below
      // settles the refill that dispose kicked off, so the first visit
      // commandeers a fresh standby at once rather than parking for one.
      await prerenderer.warmStandbys();
      const cardURL = `${realmURL}1`;
      let visit = (loaderEpoch: string) =>
        prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
          renderOptions: { loaderEpoch },
        });

      let cold = await visit('epoch-1');
      assert.false(cold.pool.reused, 'the first visit gets a page of its own');
      assert.strictEqual(
        cold.meta?.diagnostics?.loaderResetReason,
        'firstEpoch',
        `a tab that has recorded no epoch names the pool's routing rather than a module change, got: ${JSON.stringify(cold.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.ok(
        (cold.meta?.diagnostics?.moduleEvaluationCount ?? 0) > 0,
        `and rebuilds the graph the reset discarded, got: ${JSON.stringify(cold.meta?.diagnostics?.moduleEvaluationCount)}`,
      );
      assert.strictEqual(
        cold.meta?.diagnostics?.moduleReEvaluationCount,
        0,
        `each of which is the card's first evaluation on this page, got: ${JSON.stringify(cold.meta?.diagnostics?.moduleReEvaluationCount)}`,
      );

      let warm = await visit('epoch-1');
      assert.true(warm.pool.reused, 'the second visit reuses that page');
      assert.strictEqual(
        warm.meta?.diagnostics?.loaderResetReason,
        undefined,
        `an unchanged epoch clears nothing, got: ${JSON.stringify(warm.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.strictEqual(
        warm.meta?.diagnostics?.moduleEvaluationCount,
        0,
        `so the graph the first visit evaluated is still there, got: ${JSON.stringify(warm.meta?.diagnostics?.moduleEvaluationCount)}`,
      );
      assert.strictEqual(
        warm.meta?.diagnostics?.moduleReEvaluationCount,
        0,
        `and nothing is evaluated again, got: ${JSON.stringify(warm.meta?.diagnostics?.moduleReEvaluationCount)}`,
      );

      let changed = await visit('epoch-2');
      assert.true(changed.pool.reused, 'the third visit reuses it too');
      assert.strictEqual(
        changed.meta?.diagnostics?.loaderResetReason,
        'loaderEpoch',
        `a moved epoch is a drop, and the page that paid for it names the epoch, got: ${JSON.stringify(changed.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.ok(
        (changed.meta?.diagnostics?.moduleEvaluationCount ?? 0) > 0,
        `and evaluates the graph again, got: ${JSON.stringify(changed.meta?.diagnostics?.moduleEvaluationCount)}`,
      );
      assert.ok(
        (changed.meta?.diagnostics?.moduleReEvaluationCount ?? 0) > 0,
        `which counts as evaluating again, since an earlier loader on this page had evaluated it, got: ${JSON.stringify(changed.meta?.diagnostics?.moduleReEvaluationCount)}`,
      );
    });

    test('a card visit names a loader replacement that happened between its visits', async function (assert) {
      // The render route is not the only thing on a tab that replaces the
      // loader. The module route synchronizes to the realm's loader epoch
      // under a key of its own, so a module render that moves that key
      // replaces the loader between two card visits whose own epoch never
      // changed. The next card visit names the replacement and what made it,
      // so whatever the visit evaluates reads as the cost of a replacement
      // made elsewhere rather than as a warm tab that evaluated a graph for
      // no reason. How much it evaluates depends on what the module render
      // already evaluated again in the new loader, so only the naming is
      // asserted here.
      //
      // Settles the refill for the same reason as the test above.
      await prerenderer.warmStandbys();
      const cardURL = `${realmURL}1`;
      let visit = () =>
        prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
          renderOptions: { loaderEpoch: 'epoch-1' },
        });

      await visit();
      let warm = await visit();
      assert.strictEqual(
        warm.meta?.diagnostics?.loaderResetReason,
        undefined,
        `a second visit at the same epoch names no reset, got: ${JSON.stringify(warm.meta?.diagnostics?.loaderResetReason)}`,
      );

      let moduleRender = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: `${realmURL}person.gts`,
        auth: auth(),
        renderOptions: { loaderEpoch: 'module-epoch-1' },
      });
      assert.strictEqual(
        moduleRender.pool.pageId,
        warm.pool.pageId,
        'the module render runs on the same page',
      );

      let after = await visit();
      assert.strictEqual(
        after.pool.pageId,
        warm.pool.pageId,
        'and so does the next card visit',
      );
      assert.strictEqual(
        after.meta?.diagnostics?.loaderResetReason,
        'betweenVisits',
        `the card visit names the replacement it did not make, got: ${JSON.stringify(after.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.strictEqual(
        after.meta?.diagnostics?.loaderReplacedBy,
        'module-route loader epoch changed',
        `and what made it, got: ${JSON.stringify(after.meta?.diagnostics?.loaderReplacedBy)}`,
      );
    });

    test('a page warmed without an epoch reports a discard the pass did not cause', async function (assert) {
      // Not every visit carries an epoch. An on-demand render carries none,
      // and the module route holds its epoch under a key of its own, so both
      // leave a page with a warm loader and no epoch recorded against this
      // route. The first epoch-carrying visit onto such a page discards a real
      // graph without the pass having done anything to deserve it, which is
      // the case `loaderEpoch` describes wrongly by billing the pass for it.
      //
      // Settles the refill for the same reason as the test above, so the
      // warming visit commandeers a fresh standby at once rather than parking
      // for one.
      await prerenderer.warmStandbys();
      const cardURL = `${realmURL}1`;
      let base = {
        affinityType: 'realm' as const,
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
      };

      let warming = await prerenderCard(prerenderer, { ...base, auth: auth() });
      assert.false(warming.pool.reused, 'the warming visit gets a new page');
      assert.strictEqual(
        warming.meta?.diagnostics?.loaderResetReason,
        undefined,
        `a visit carrying no epoch runs no epoch synchronization, got: ${JSON.stringify(warming.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.ok(
        (warming.meta?.diagnostics?.moduleEvaluationCount ?? 0) > 0,
        `and leaves the loader holding the graph it evaluated, got: ${JSON.stringify(warming.meta?.diagnostics?.moduleEvaluationCount)}`,
      );

      let epochCarrying = await prerenderCard(prerenderer, {
        ...base,
        auth: auth(),
        renderOptions: { loaderEpoch: 'epoch-1' },
      });
      assert.true(epochCarrying.pool.reused, 'and the next visit reuses it');
      assert.strictEqual(
        epochCarrying.meta?.diagnostics?.loaderResetReason,
        'firstEpoch',
        `the first epoch onto a warm page discards a graph the pass did not cause, got: ${JSON.stringify(epochCarrying.meta?.diagnostics?.loaderResetReason)}`,
      );
      assert.ok(
        (epochCarrying.meta?.diagnostics?.moduleEvaluationCount ?? 0) > 0,
        `and pays to rebuild it, got: ${JSON.stringify(epochCarrying.meta?.diagnostics?.moduleEvaluationCount)}`,
      );
      assert.ok(
        (epochCarrying.meta?.diagnostics?.moduleReEvaluationCount ?? 0) > 0,
        `by evaluating again what the warming visit evaluated, got: ${JSON.stringify(epochCarrying.meta?.diagnostics?.moduleReEvaluationCount)}`,
      );
    });

    test("a module's lowered operations report whether they read the actor", async function (assert) {
      // Lowering runs in the prerender host, and this is where the realm
      // server sees what it produced: the visit hands back the definitions it
      // built, so a member computed at lowering time is asserted on directly
      // rather than through indexing and an endpoint. `readsActor` is what
      // lets a transport refuse an operation needing an identity before any of
      // a batch runs, so it has to survive this channel to be worth anything.
      const moduleURL = `${realmURL}report.gts`;
      await realmAdapter.write(
        'report.gts',
        `
          import { CardDef, FieldDef, field, contains, containsMany, StringField, Component } from '@cardstack/base/card-api';
          import { operation, params, actor } from '@cardstack/base/operations';

          export class ReportComment extends FieldDef {
            @field body = contains(StringField);
            @field postedBy = contains(StringField);
          }

          export class ExternalReport extends CardDef {
            static displayName = "External Report";
            @field status = contains(StringField);
            @field comments = containsMany(ReportComment);

            @operation static addComment = {
              base: 'transform',
              params: { body: StringField },
              append: {
                to: 'comments',
                value: { body: params('body'), postedBy: actor() },
              },
            };

            @operation static escalate = {
              base: 'transform',
              set: { status: 'escalated' },
            };

            static isolated = class extends Component<typeof this> {
              <template>{{@model.status}}</template>
            }
          }
        `,
      );
      realm.__testOnlyClearCaches();

      let result = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: moduleURL,
        auth: auth(),
        renderOptions: { clearCache: true },
      });

      let key = `${trimExecutableExtension(rri(moduleURL))}/ExternalReport`;
      let entry = result.response.definitions[key];
      if (entry?.type === 'definition') {
        let operations = entry.definition.operations ?? {};
        let issues = operations.addComment?.issues ?? [];
        assert.deepEqual(issues, [], 'the declaration lowers cleanly');
        assert.true(
          operations.addComment?.readsActor,
          'an operation whose program names actor() says so',
        );
        assert.strictEqual(
          operations.escalate?.readsActor,
          undefined,
          'and one that never reads it carries nothing, which is the absence ' +
            'a transport reads as "no identity needed"',
        );
      } else {
        assert.ok(false, "the visit should carry the type's definition");
      }
    });

    test('module prerender reuses pooled page after updates', async function (assert) {
      const moduleURL = `${realmURL}person.gts`;

      let first = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: moduleURL,
        auth: auth(),
      });

      assert.false(first.pool.reused, 'first module render not reused');

      await realmAdapter.write(
        'person.gts',
        `
          import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
          export class Person extends CardDef {
            static displayName = "Updated Person";
            @field name = contains(StringField);
            static isolated = class extends Component<typeof this> {
              <template>{{@model.name}}</template>
            }
          }
        `,
      );
      realm.__testOnlyClearCaches(); // out write bypasses the index so we need to manually flush the realm cache

      let second = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: moduleURL,
        auth: auth(),
        renderOptions: { clearCache: true },
      });

      assert.true(
        second.pool.reused,
        'second module render reused pooled page',
      );
      assert.strictEqual(
        first.pool.pageId,
        second.pool.pageId,
        'same page reused',
      );
      let key = `${trimExecutableExtension(rri(moduleURL))}/Person`;
      let entry = second.response.definitions[key];
      assert.ok(entry, 'updated module definition entry present');
      assert.strictEqual(
        entry?.type,
        'definition',
        'updated module definition entry correct',
      );
      if (entry?.type === 'definition') {
        assert.strictEqual(
          entry.definition.displayName,
          'Updated Person',
          'updated module definition observed',
        );
      } else {
        assert.ok(false, 'updated module definition entry should be present');
      }
    });

    test('module prerender surfaces syntax errors', async function (assert) {
      const modulePath = 'person.gts';
      const moduleURL = `${realmURL}${modulePath}`;

      await realmAdapter.write(modulePath, 'export const Broken = ;');
      realm.__testOnlyClearCaches();

      let result = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: moduleURL,
        auth: auth(),
      });

      assert.strictEqual(
        result.response.status,
        'error',
        'module render errored',
      );
      assert.strictEqual(
        result.response.error?.error.status,
        406,
        'syntax error surfaces as 406',
      );
      assert.false(result.pool.evicted, 'page not evicted for syntax error');
    });

    // A user's module check (the AI assistant's correctness check) goes
    // through the `/_prerender-module` proxy and lands on the warm tab of the
    // realm's affinity, which keeps every module it has evaluated. Checking a
    // module, fixing it through the realm, and checking it again has to
    // report the fixed module, not the copy the tab evaluated first.
    test('module proxy reports a module rewritten through the realm on the same warm tab', async function (assert) {
      const modulePath = 'proxy-import-check.gts';
      const moduleURL = `${realmURL}${modulePath}`;
      const moduleSource = (cardApi: string) => `
        import { CardDef, field, contains, StringField, Component } from '${cardApi}';
        export class ProxyImportCheck extends CardDef {
          static displayName = "Proxy Import Check";
          @field name = contains(StringField);
          static isolated = class extends Component<typeof this> {
            <template>{{@model.name}}</template>
          }
        }
      `;

      // The proxy takes the runtime-common Prerenderer, which answers with the
      // module response alone. Record the pool metadata beside it so the test
      // can show both checks ran in the same tab.
      let pools: { reused: boolean; pageId: string }[] = [];
      let proxiedPrerenderer: RuntimePrerenderer = {
        async prerenderModule(args) {
          let result = await prerenderer.prerenderModule(args);
          pools.push({
            reused: result.pool.reused,
            pageId: result.pool.pageId,
          });
          return result.response;
        },
        async prerenderVisit() {
          throw new Error('not used by the module proxy');
        },
        async runCommand() {
          throw new Error('not used by the module proxy');
        },
      };
      // The test server mounts the realm without the `realm_registry` row a
      // deployment gives it, which the route finds its target realm by.
      await registerServedRealm(dbAdapter, realmURL);
      let app = new Koa();
      let router = new Router();
      router.post(
        '/_prerender-module',
        jwtMiddleware(realmSecretSeed, dbAdapter),
        serve(
          prerenderModule,
          {
            dbAdapter,
            matrixServerName: 'localhost',
            serverURL: new URL(realmURL).origin + '/',
            virtualNetwork: new VirtualNetwork(),
            prerenderer: proxiedPrerenderer,
            // The same origin-level session `auth()` adds for this realm.
            createPrerenderAuth: (userId, realmPermissions) => {
              let sessions = JSON.parse(
                testCreatePrerenderAuth(userId, realmPermissions),
              ) as Record<string, string>;
              let token = sessions[realmURL];
              if (token) {
                sessions[new URL(realmURL).origin + '/'] = token;
              }
              return JSON.stringify(sessions);
            },
            createOAuthTabAuth: buildCreateOAuthTabAuth(realmSecretSeed),
          },
          prerenderModuleCodec,
        ),
      );
      app.use(router.routes());
      let token = createJWT(
        { user: testUserId, sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let checkModule = async () => {
        let response = await supertest(app.callback())
          .post('/_prerender-module')
          .set('Authorization', `Bearer ${token}`)
          .send({
            data: {
              type: 'prerender-module-request',
              attributes: { realm: realmURL, url: moduleURL },
            },
          })
          .expect(201);
        return response.body.data.attributes as ModuleRenderResponse;
      };

      await realm.write(
        modulePath,
        moduleSource('@cardstack/base/card-api-broken'),
      );
      await realm.indexing();

      let broken = await checkModule();
      assert.strictEqual(broken.status, 'error', 'the broken module errors');
      assert.true(
        String(broken.error?.error.message).includes('card-api-broken'),
        `the error names the missing import: ${broken.error?.error.message}`,
      );

      await realm.write(modulePath, moduleSource('@cardstack/base/card-api'));
      await realm.indexing();

      let fixed = await checkModule();

      assert.strictEqual(pools.length, 2, 'both checks rendered');
      assert.true(pools[1].reused, 'the second check reused a pooled tab');
      assert.strictEqual(
        pools[1].pageId,
        pools[0].pageId,
        'the second check ran in the tab that evaluated the broken module',
      );
      assert.strictEqual(
        fixed.status,
        'ready',
        `the fixed module renders: ${fixed.error?.error.message}`,
      );
      let key = `${trimExecutableExtension(rri(moduleURL))}/ProxyImportCheck`;
      assert.strictEqual(
        fixed.definitions[key]?.type,
        'definition',
        'the fixed module carries its definition',
      );
    });

    // The `/_prerender-card` and `/_prerender-file-extract` proxies render
    // under the caller's session, on a warm tab that index passes never use:
    // they run under the realm's authority session, a different affinity. So
    // no index pass resets this tab after a module write, and the tab keeps
    // the module it evaluated first unless the proxy sends the realm's loader
    // epoch. Each test renders through its proxy, rewrites the module through
    // the realm, and renders again on the same tab.
    let visitProxy = async (kind: 'card' | 'file-extract') => {
      // The proxy takes the runtime-common Prerenderer, which answers with the
      // visit response alone. Record the pool metadata beside it so a test can
      // show both renders ran in the same tab.
      let pools: { reused: boolean; pageId: string }[] = [];
      let proxiedPrerenderer: RuntimePrerenderer = {
        async prerenderModule() {
          throw new Error(`not used by the ${kind} proxy`);
        },
        async prerenderVisit(args) {
          let result = await prerenderer.prerenderVisit(args);
          pools.push({
            reused: result.pool.reused,
            pageId: result.pool.pageId,
          });
          return result.response;
        },
        async runCommand() {
          throw new Error(`not used by the ${kind} proxy`);
        },
      };
      // The test server mounts the realm without the `realm_registry` row a
      // deployment gives it, which the route finds its target realm by.
      await registerServedRealm(dbAdapter, realmURL);
      let deps = {
        dbAdapter,
        matrixServerName: 'localhost',
        serverURL: new URL(realmURL).origin + '/',
        virtualNetwork: new VirtualNetwork(),
        prerenderer: proxiedPrerenderer,
        // The same origin-level session `auth()` adds for this realm.
        createPrerenderAuth: (
          userId: string,
          realmPermissions: Parameters<typeof testCreatePrerenderAuth>[1],
        ) => {
          let sessions = JSON.parse(
            testCreatePrerenderAuth(userId, realmPermissions),
          ) as Record<string, string>;
          let token = sessions[realmURL];
          if (token) {
            sessions[new URL(realmURL).origin + '/'] = token;
          }
          return JSON.stringify(sessions);
        },
      };
      let app = new Koa();
      let router = new Router();
      router.post(
        `/_prerender-${kind}`,
        jwtMiddleware(realmSecretSeed, dbAdapter),
        kind === 'card'
          ? serve(prerenderCardProcedure, deps, prerenderVisitCodec('card'))
          : serve(
              prerenderFileExtractProcedure,
              deps,
              prerenderVisitCodec('file-extract'),
            ),
      );
      app.use(router.routes());
      let token = createJWT(
        { user: testUserId, sessionRoom: '!room:localhost' },
        realmSecretSeed,
      );
      let render = async (url: string, renderOptions?: RenderRouteOptions) => {
        let response = await supertest(app.callback())
          .post(`/_prerender-${kind}`)
          .set('Authorization', `Bearer ${token}`)
          .send({
            data: {
              attributes: { realm: realmURL, url, renderOptions },
            },
          })
          .expect(201);
        return response.body.data.attributes;
      };
      return { pools, render };
    };

    test('card proxy renders a module rewritten through the realm on the same warm tab', async function (assert) {
      const modulePath = 'proxy-render-check.gts';
      const cardURL = `${realmURL}proxy-render-check-1`;
      const moduleSource = (version: string) => `
        import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
        export class ProxyRenderCheck extends CardDef {
          static displayName = "Proxy Render Check";
          @field name = contains(StringField);
          static isolated = class extends Component<typeof this> {
            <template>${version}: {{@model.name}}</template>
          }
        }
      `;
      let { pools, render } = await visitProxy('card');

      await realm.write(modulePath, moduleSource('Version one'));
      await realm.write(
        'proxy-render-check-1.json',
        JSON.stringify({
          data: {
            attributes: { name: 'Maple' },
            meta: {
              adoptsFrom: {
                module: rri('./proxy-render-check'),
                name: 'ProxyRenderCheck',
              },
            },
          },
        }),
      );
      await realm.indexing();

      let first = (await render(cardURL)) as RenderResponse;
      assert.true(
        cleanWhiteSpace(first.isolatedHTML ?? '').includes(
          'Version one: Maple',
        ),
        `the first render uses the first module: ${first.isolatedHTML}`,
      );

      await realm.write(modulePath, moduleSource('Version two'));
      await realm.indexing();

      let second = (await render(cardURL)) as RenderResponse;

      assert.strictEqual(pools.length, 2, 'both renders ran');
      assert.true(pools[1].reused, 'the second render reused a pooled tab');
      assert.strictEqual(
        pools[1].pageId,
        pools[0].pageId,
        'the second render ran in the tab that evaluated the first module',
      );
      assert.true(
        cleanWhiteSpace(second.isolatedHTML ?? '').includes(
          'Version two: Maple',
        ),
        `the second render uses the rewritten module: ${second.isolatedHTML}`,
      );
    });

    test('file-extract proxy extracts with a FileDef rewritten through the realm on the same warm tab', async function (assert) {
      const modulePath = 'proxy-extract-check.gts';
      const fileURL = `${realmURL}proxy-extract-check.txt`;
      const moduleSource = (displayName: string) => `
        import { FileDef } from '@cardstack/base/file-api';
        export class ProxyExtractCheck extends FileDef {
          static displayName = "${displayName}";
        }
      `;
      const renderOptions: RenderRouteOptions = {
        fileDefCodeRef: {
          module: rri(`${realmURL}proxy-extract-check`),
          name: 'ProxyExtractCheck',
        },
      };
      let { pools, render } = await visitProxy('file-extract');

      await realm.write(modulePath, moduleSource('First Extract'));
      await realm.write('proxy-extract-check.txt', 'some text');
      await realm.indexing();

      let first = (await render(fileURL, renderOptions)) as FileExtractResponse;
      assert.strictEqual(
        first.status,
        'ready',
        `the first extract succeeds: ${first.error?.error.message}`,
      );
      assert.true(
        first.displayNames?.includes('First Extract'),
        `the first extract uses the first FileDef: ${JSON.stringify(first.displayNames)}`,
      );

      await realm.write(modulePath, moduleSource('Second Extract'));
      await realm.indexing();

      let second = (await render(
        fileURL,
        renderOptions,
      )) as FileExtractResponse;

      assert.strictEqual(pools.length, 2, 'both extracts ran');
      assert.true(pools[1].reused, 'the second extract reused a pooled tab');
      assert.strictEqual(
        pools[1].pageId,
        pools[0].pageId,
        'the second extract ran in the tab that evaluated the first FileDef',
      );
      assert.true(
        second.displayNames?.includes('Second Extract'),
        `the second extract uses the rewritten FileDef: ${JSON.stringify(second.displayNames)}`,
      );
    });

    test('file extract surfaces broken FileDef module error without remote prerender timeout', async function (assert) {
      await realmAdapter.write(
        'filedef-mismatch.gts',
        `
          import { FileDef as BaseFileDef } from "@cardstack/base/file-api";
          import { MissingChild } from "./missing-child";

          export class FileDef extends BaseFileDef {
            static missingChild = MissingChild;
          }
        `,
      );
      await realmAdapter.write('broken-file.mismatch', 'broken mismatch file');
      realm.__testOnlyClearCaches();

      let result = await prerenderFileExtract(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: `${realmURL}broken-file.mismatch`,
        auth: auth(),
        renderOptions: {
          fileExtract: true,
          fileDefCodeRef: {
            module: rri(`${realmURL}filedef-mismatch`),
            name: 'FileDef',
          },
        },
      });

      assert.strictEqual(
        result.response.status,
        'error',
        'file extract reports error for broken FileDef module',
      );
      assert.ok(result.response.error, 'error payload is present');
      assert.ok(
        result.response.error?.error.message?.includes(
          'Received HTTP 404 from server',
        ),
        `error message should mention module 404, got: ${result.response.error?.error.message}`,
      );
      let messageIncludesTimeoutMarker = Boolean(
        result.response.error?.error.message?.includes('Prerender request to'),
      );
      assert.false(
        messageIncludesTimeoutMarker,
        'error should not be reported as a remote prerender request timeout',
      );
      assert.false(
        result.pool.timedOut,
        'pool should not mark this as a prerender timeout',
      );
    });

    test('transient 502 on dep fetch retries instead of timing out', async function (assert) {
      // While prerendering, the host's render-timer-stub suppresses
      // window.setTimeout. The loader's transient-5xx retry uses setTimeout-
      // based backoff, so a single 502 on a dep fetch used to hang the
      // entire render at `await sleep(delayMs)` for the full 90 s render
      // timeout. The fix routes the loader's retry sleep through
      // scheduleNativeTimeout (see loader-service.ts), bypassing the stub.
      // This test simulates a transient 502 on the card's module fetch and
      // asserts the prerender recovers within the retry budget rather than
      // timing out.
      let modulePath = 'flaky-target.gts';
      let moduleURL = `${realmURL}${modulePath}`;
      let cardPath = 'flaky-1.json';
      let cardURL = `${realmURL}flaky-1`;

      await realmAdapter.write(
        modulePath,
        `
          import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
          export class FlakyTarget extends CardDef {
            static displayName = 'FlakyTarget';
            @field name = contains(StringField);
            static isolated = class extends Component<typeof this> {
              <template><span data-test-name>{{@model.name}}</span></template>
            }
          }
        `,
      );
      await realmAdapter.write(
        cardPath,
        JSON.stringify(
          {
            data: {
              attributes: { name: 'Recovered' },
              meta: {
                adoptsFrom: {
                  module: rri('./flaky-target'),
                  name: 'FlakyTarget',
                },
              },
            },
          },
          null,
          2,
        ),
      );
      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();

      // Strip executable extensions from both sides so the matcher fires
      // for every fetch shape the loader may issue: `flaky-target.gts`
      // (the source URL), `flaky-target` (extensionless — what the card's
      // adoptsFrom.module resolves to via rri), or the canonicalized form
      // surfaced through X-Boxel-Canonical-Path. Without this, the matcher
      // would miss the actual fetch, and the test would fail on its
      // injected-failure count without ever exercising the retry path.
      let stripExecExt = (u: string) => {
        for (let ext of executableExtensions) {
          if (u.endsWith(ext)) {
            return u.slice(0, -ext.length);
          }
        }
        return u;
      };
      let targetTrimmed = stripExecExt(moduleURL);
      let flakyPatch = installFlakyRealmFetchPatch(realmHttpServer, {
        // Fail only the module's own fetches, in any of the shapes above.
        matcher: (url) => stripExecExt(url.split('?')[0]) === targetTrimmed,
        failuresBeforeSuccess: 1,
      });
      try {
        let started = Date.now();
        // clearCache forces the host's loader to drop its cached fetch +
        // module entries before the render, so the dep fetch the patch
        // is targeting actually goes to the network rather than coming
        // from the in-process loader cache populated by fullIndex above.
        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
          renderOptions: { clearCache: true },
        });
        let elapsedMs = Date.now() - started;
        let trace = `requests the patch saw:\n${flakyPatch.trace()}`;

        assert.strictEqual(
          flakyPatch.failuresInjected(),
          1,
          `patch injected exactly one transient 502 for the dep fetch\n${trace}`,
        );
        assert.notOk(
          result.response.error,
          `render recovered from transient 502 (error: ${JSON.stringify(
            result.response.error?.error ?? null,
          )})\n${trace}`,
        );
        assert.false(
          result.pool.timedOut,
          'render did not hit the 90s prerender timeout',
        );
        assert.true(
          elapsedMs < 30_000,
          `render completes within retry budget; observed ${elapsedMs}ms (90s would mean retry sleep is hung)`,
        );
        assert.strictEqual(
          result.response.serialized?.data.attributes?.name,
          'Recovered',
          'card data rendered correctly after retry',
        );
      } finally {
        flakyPatch.restore();
      }
    });

    // Renders `person.gts` while the realm closes every connection for one kind
    // of request to it unanswered, past the browser's own connection retries,
    // so the tab's fetch rejects with `Failed to fetch`. The realm answers
    // again once `failingAttempts` attempts have run.
    async function renderModuleDroppingRequests(
      method: 'GET' | 'HEAD',
      failingAttempts: number,
    ) {
      let moduleURL = `${realmURL}person.gts`;
      let attempts: string[] = [];
      let flakyPatch = installFlakyRealmFetchPatch(realmHttpServer, {
        matcher: (url, requestMethod) =>
          attempts.length < failingAttempts &&
          requestMethod === method &&
          url.split('?')[0] === moduleURL,
        failuresBeforeSuccess: Infinity,
        dropConnection: true,
      });
      let originalAttempt = RenderRunner.prototype.prerenderModuleAttempt;
      RenderRunner.prototype.prerenderModuleAttempt = async function (
        this: RenderRunner,
        args: Parameters<RenderRunner['prerenderModuleAttempt']>[0],
      ) {
        let result = await originalAttempt.call(this, args);
        attempts.push(
          `${result.response.status}: ${result.response.error?.error.message ?? ''}`,
        );
        return result;
      };
      try {
        let { response } = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: moduleURL,
          auth: auth(),
          // A new epoch makes the first attempt fetch the module's source
          // rather than reuse it. The retry keeps the loader that failed, as
          // a definition lookup's does.
          renderOptions: { loaderEpoch: `dropped-request-${Date.now()}` },
        });
        return {
          response,
          attempts,
          detail: `attempts: ${JSON.stringify(attempts)}; realm requests:\n${flakyPatch.trace()}`,
        };
      } finally {
        RenderRunner.prototype.prerenderModuleAttempt = originalAttempt;
        flakyPatch.restore();
      }
    }

    for (let [method, what] of [
      ['HEAD', 'timestamp request'],
      ['GET', 'source request'],
    ] as const) {
      test(`a module render whose ${what} fails at the network layer recovers on a retry`, async function (assert) {
        let { response, attempts, detail } = await renderModuleDroppingRequests(
          method,
          1,
        );
        assert.strictEqual(attempts.length, 2, `rendered again; ${detail}`);
        assert.true(
          /^error: .*Failed to fetch$/.test(attempts[0] ?? ''),
          `the first attempt failed on the dropped request; ${detail}`,
        );
        assert.strictEqual(response.status, 'ready', detail);
        assert.strictEqual(
          response.definitions[
            `${trimExecutableExtension(rri(`${realmURL}person.gts`))}/Person`
          ]?.type,
          'definition',
          'the definition was read',
        );
      });
    }

    test('a module render that keeps failing at the network layer is marked as a network failure', async function (assert) {
      let { response, attempts, detail } = await renderModuleDroppingRequests(
        'HEAD',
        Infinity,
      );
      assert.strictEqual(attempts.length, 2, `retried only once; ${detail}`);
      assert.strictEqual(response.status, 'error', detail);
      assert.true(
        response.error?.error.gatewayFailure,
        `the error says nothing about the module itself; ${detail}`,
      );
    });
  });

  module('prerender - capture', function (hooks) {
    let realmURL = 'http://127.0.0.1:4461/test/';
    let prerenderServerURL = new URL(realmURL).origin;
    let testUserId = '@user1:localhost';
    let permissions: RealmPermissions = {
      [realmURL]: ['read', 'write', 'realm-owner'],
    };
    let prerenderer: Prerenderer;
    let realm: RuntimeRealm;
    let realmHttpServer: RealmHttpServer;
    let auth = () => {
      let sessions = JSON.parse(
        testCreatePrerenderAuth(testUserId, permissions),
      ) as Record<string, string>;
      let token = sessions[realmURL];
      if (token) {
        sessions[new URL(realmURL).origin + '/'] = token;
      }
      return JSON.stringify(sessions);
    };

    let capture = (
      cardURL: string,
      captureSpec?: CaptureRequestSpec,
      format: 'isolated' | 'embedded' | 'fitted' = 'isolated',
    ) =>
      prerenderer.prerenderCapture({
        realm: realmURL,
        url: cardURL,
        auth: auth(),
        format,
        ...(captureSpec ? { captureSpec } : {}),
      });

    // A file capture: the file is extracted and rendered through the FileDef
    // its extension maps to, as the capture task asks for one.
    let captureFile = (fileURL: string) =>
      prerenderer.prerenderCapture({
        realm: realmURL,
        url: fileURL,
        auth: auth(),
        format: 'isolated',
        renderOptions: {
          fileExtract: true,
          fileRender: true,
          fileDefCodeRef:
            FILEDEF_CODE_REF_BY_EXTENSION[
              fileURL.slice(fileURL.lastIndexOf('.'))
            ],
        },
      });

    hooks.before(async () => {
      prerenderer = getPrerendererForTesting({
        maxPages: 2,
        serverURL: prerenderServerURL,
      });
    });

    hooks.after(async () => {
      await prerenderer.stop();
    });

    hooks.afterEach(async () => {
      await prerenderer.disposeAffinity({
        affinityType: 'realm',
        affinityValue: realmURL,
      });
    });

    setupPermissionedRealmsCached(hooks, {
      realms: [
        {
          realmURL,
          permissions: {
            '*': ['read'],
            [testUserId]: ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            'person.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>{{@model.name}}</template>
                }
              }
            `,
            // A page whose rendered body is a solid color no shell chrome
            // uses, so a capture shows whether the HTML itself was drawn.
            'swatch.html': `<!doctype html><html><head><title>Swatch</title></head><body style="margin:0;background:rgb(255,0,254);height:2000px"><h1>Swatch</h1></body></html>`,
            'notes.md': `# Release notes\n\nThe capture draws this markdown file.\n`,
            'long.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Long extends CardDef {
                static displayName = "Long";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div style="height: 1500px; background: linear-gradient(#fff, #000);">{{@model.name}}</div>
                  </template>
                }
              }
            `,
            '1.json': {
              data: {
                attributes: { name: 'Maple' },
                meta: {
                  adoptsFrom: { module: rri('./person'), name: 'Person' },
                },
              },
            },
            'giant.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Giant extends CardDef {
                static displayName = "Giant";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div data-card-field="name" style="height: 6000px; background: linear-gradient(#fff, #000);">{{@model.name}}</div>
                  </template>
                }
              }
            `,
            // A card with hand-authored data-card-field markers at fixed sizes,
            // so a `target` capture's crop dimensions are layout-independent and
            // predictable. Authored data-* survives into the rendered HTML, so a
            // target selector addresses a known element without depending on the
            // base realm's own field-boundary stamping.
            'disco.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Disco extends CardDef {
                static displayName = "Disco";
                @field title = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div data-card-field="title" style="box-sizing: border-box; width: 200px; height: 50px;">{{@model.title}}</div>
                    <div data-card-field="tag" style="box-sizing: border-box; width: 120px; height: 40px;">one</div>
                    <div data-card-field="tag" style="box-sizing: border-box; width: 120px; height: 40px;">two</div>
                  </template>
                }
              }
            `,
            // Named `disco-card`, not `disco`: an instance sharing its
            // extensionless alias with `disco.gts` would make the render
            // route's card id ambiguous (see the `tall`/`long` note above).
            'disco-card.json': {
              data: {
                attributes: { title: 'Discoverable' },
                meta: {
                  adoptsFrom: { module: rri('./disco'), name: 'Disco' },
                },
              },
            },
            // Evaluating this module leaves a rejected promise nobody handles,
            // so the error reaches the window while the card's model is still
            // building, before the render template is on the page.
            'stray-rejection.gts': `
              import { CardDef } from '@cardstack/base/card-api';
              Promise.reject(new Error('stray rejection from the module'));
              export class StrayRejection extends CardDef {
                static displayName = "StrayRejection";
              }
            `,
            'stray-rejection-card.json': {
              data: {
                meta: {
                  adoptsFrom: {
                    module: rri('./stray-rejection'),
                    name: 'StrayRejection',
                  },
                },
              },
            },
            // Named `tall`, not `long`: an instance sharing its extensionless
            // alias with `long.gts` would make the render route's
            // extensionless card id ambiguous — the module source wins the
            // lookup and the render errors trying to parse it as JSON, even
            // though indexing (which uses full URLs) stays clean.
            'tall.json': {
              data: {
                attributes: { name: 'Tall Card' },
                meta: {
                  adoptsFrom: { module: rri('./long'), name: 'Long' },
                },
              },
            },
            'huge.json': {
              data: {
                attributes: { name: 'Huge Card' },
                meta: {
                  adoptsFrom: { module: rri('./giant'), name: 'Giant' },
                },
              },
            },
            // Short under screen media, 60000px tall and magenta under print
            // media — styles only a print-media render applies. A pdf capture
            // asking for screen media stays a page or two (a render that fell
            // back to page.pdf()'s print default would blow past the page
            // cap); a raster capture shows the magenta only if the settle
            // itself ran under print media.
            'print-probe.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class PrintProbe extends CardDef {
                static displayName = "PrintProbe";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div class="pdf-media-probe">{{@model.name}}</div>
                    <style scoped>
                      .pdf-media-probe { height: 200px; }
                      @media print { .pdf-media-probe { height: 60000px; background: rgb(255, 0, 254); } }
                    </style>
                  </template>
                }
              }
            `,
            // Named `print-probe-card`, not `print-probe`, for the same
            // extensionless-id reason as `disco`/`tall` above.
            'print-probe-card.json': {
              data: {
                attributes: { name: 'Print Probe' },
                meta: {
                  adoptsFrom: {
                    module: rri('./print-probe'),
                    name: 'PrintProbe',
                  },
                },
              },
            },
            // Drives the print-CSS acceptance: an `@page { size: A4 }` rule
            // (honored by preferCSSPageSize) sets the paper size, and three
            // `break-after: page` sheets paginate to three A4 pages — but only
            // under print media, where `@page` and `break-*` apply. `@page` is
            // an at-rule with no selector, so it passes through scoped-css
            // untouched into the document stylesheet the print job reads.
            'paged.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Paged extends CardDef {
                static displayName = "Paged";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <section class="sheet">{{@model.name}} — sheet one</section>
                    <section class="sheet">sheet two</section>
                    <section class="sheet">sheet three</section>
                    <style scoped>
                      @page { size: A4; margin: 0; }
                      .sheet { break-after: page; height: 120px; }
                    </style>
                  </template>
                }
              }
            `,
            // Tall under screen media — ~29 pages at Chrome's default paper
            // (1056px of content per page at 96dpi letter with no margins),
            // comfortably past CAPTURE_PDF_MAX_PAGES — so a pdf capture of
            // it must error on the page cap rather than paginate it all.
            'skyscraper.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Skyscraper extends CardDef {
                static displayName = "Skyscraper";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div style="height: 30000px; background: linear-gradient(#fff, #000);">{{@model.name}}</div>
                  </template>
                }
              }
            `,
            // Named `paged-card`, not `paged`, for the same extensionless-id
            // reason as `disco`/`tall` above.
            'paged-card.json': {
              data: {
                attributes: { name: 'Paged' },
                meta: {
                  adoptsFrom: { module: rri('./paged'), name: 'Paged' },
                },
              },
            },
            // Named `skyscraper-card`, not `skyscraper`, for the same
            // extensionless-id reason as `disco`/`tall` above.
            'skyscraper-card.json': {
              data: {
                attributes: { name: 'Skyscraper' },
                meta: {
                  adoptsFrom: {
                    module: rri('./skyscraper'),
                    name: 'Skyscraper',
                  },
                },
              },
            },
          },
        },
      ],
      onRealmSetup({ realms: setupRealms }) {
        ({ realm, realmHttpServer } = setupRealms[0]);
        permissions = {
          [realmURL]: ['read', 'write', 'realm-owner'],
        };
      },
    });

    test('default capture is a PNG at the 800x600 viewport', async function (assert) {
      let { response } = await capture(`${realmURL}1`);
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      assert.ok(response.base64, 'returns base64 image data');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'payload is a PNG (magic bytes)');
      assert.strictEqual(png.width, 800, 'PNG is 800px wide');
      assert.strictEqual(png.height, 600, 'PNG is 600px tall');
      assert.strictEqual(response.width, 800, 'reports 800 CSS px wide');
      assert.strictEqual(response.height, 600, 'reports 600 CSS px tall');
    });

    test('a file capture draws the rendered HTML of an HTML file', async function (assert) {
      let { response } = await captureFile(`${realmURL}swatch.html`);
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'payload is a PNG');
      assert.strictEqual(png.width, 800, 'PNG is 800px wide');
      // The page's body color fills its rendered area, so it should cover a
      // large share of the frame, not just paint a stray pixel.
      let coverage = colorCoverage(response.base64!, [255, 0, 254]);
      assert.true(
        coverage > 0.33,
        `the page's own body color fills the preview (${Math.round(coverage * 100)}% of the capture)`,
      );
    });

    test('a file capture draws a markdown file', async function (assert) {
      let { response } = await captureFile(`${realmURL}notes.md`);
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      assert.true(decodePng(response.base64!).isPng, 'payload is a PNG');
    });

    test('a card capture on a tab that just captured a file renders the card', async function (assert) {
      let fileCapture = await captureFile(`${realmURL}swatch.html`);
      assert.strictEqual(fileCapture.response.status, 'ready');
      let { response } = await capture(`${realmURL}1`);
      assert.strictEqual(response.status, 'ready', 'card capture succeeded');
      assert.strictEqual(
        colorCoverage(response.base64!, [255, 0, 254]),
        0,
        "the card capture shows none of the file's page",
      );
    });

    test('viewport override widens the capture to 1280', async function (assert) {
      let { response } = await capture(`${realmURL}1`, {
        viewport: { width: 1280, height: 720 },
      });
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'payload is a PNG');
      assert.strictEqual(png.width, 1280, 'PNG is 1280px wide');
      assert.strictEqual(png.height, 720, 'PNG is 720px tall');
      assert.strictEqual(response.width, 1280, 'reports 1280 CSS px wide');
    });

    test('fullPage captures beyond the viewport height for a long card', async function (assert) {
      let { response } = await capture(`${realmURL}tall`, {
        fullPage: true,
      });
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'payload is a PNG');
      assert.strictEqual(png.width, 800, 'PNG keeps the 800px viewport width');
      assert.true(
        png.height > 600,
        `fullPage is taller than the 600px viewport (got ${png.height})`,
      );
      assert.strictEqual(
        png.height,
        response.height,
        'reported height matches the captured PNG height',
      );
    });

    test('clip captures exactly the requested region', async function (assert) {
      let { response } = await capture(`${realmURL}tall`, {
        clip: { x: 0, y: 0, width: 400, height: 300 },
      });
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'payload is a PNG');
      assert.strictEqual(png.width, 400, 'PNG matches the clip width');
      assert.strictEqual(png.height, 300, 'PNG matches the clip height');
      assert.strictEqual(response.width, 400, 'reports the clip width');
      assert.strictEqual(response.height, 300, 'reports the clip height');
    });

    test('a clip capture matches the corresponding region of a fullPage capture', async function (assert) {
      // A clip capture must be the exact pixels of the matching crop of a
      // fullPage capture. All three captures come from one batch — a single
      // settled render — so this compares crops of one DOM, not
      // independently-hydrated renders. Neither entry changes the viewport:
      // both reduce to a single Page.runCapture with
      // captureBeyondViewport, so nothing reflows between entries. The `tall`
      // card is a top-anchored 1500px vertical gradient with its name at the
      // top-left: the gradient makes a 1px *vertical* shift change every
      // sampled color, and the name's text glyphs make a 1px *horizontal*
      // shift detectable (the gradient alone is horizontally uniform).
      let { response } = await capture(`${realmURL}tall`, {
        captures: [
          { name: 'full', fullPage: true },
          // Top-left region including the card name; kept clear of the
          // right-edge scrollbar column.
          { name: 'topLeft', clip: { x: 0, y: 0, width: 400, height: 300 } },
          // Non-origin region deep in the gradient: pins that a clip with a
          // non-zero offset maps to the same rows of the fullPage capture.
          { name: 'deep', clip: { x: 100, y: 500, width: 300, height: 200 } },
        ],
      });
      assert.strictEqual(response.status, 'ready', 'batch capture succeeded');
      let byName = Object.fromEntries(
        (response.captures ?? []).map((c) => [c.name, c]),
      );
      let full = decodePngRGBA(byName.full.base64);

      let topLeftPng = decodePngRGBA(byName.topLeft.base64);
      assert.strictEqual(topLeftPng.width, 400, 'top-left clip is 400 wide');
      assert.strictEqual(topLeftPng.height, 300, 'top-left clip is 300 tall');
      assertExactRegionMatch(
        assert,
        topLeftPng,
        full,
        0,
        0,
        'top-left clip equals the fullPage crop at (0,0) exactly',
      );

      let deepPng = decodePngRGBA(byName.deep.base64);
      assert.strictEqual(deepPng.width, 300, 'deep clip is 300 wide');
      assert.strictEqual(deepPng.height, 200, 'deep clip is 200 tall');
      assertExactRegionMatch(
        assert,
        deepPng,
        full,
        100,
        500,
        'offset clip equals the fullPage crop at (100,500) exactly',
      );
    });

    test('fullPage rejects a document past the physical-pixel cap', async function (assert) {
      // The parse cannot bound a fullPage capture's extent (the document's
      // scroll size), so the capture path enforces the physical-pixel cap:
      // a 6000px-tall document at 3× is ~18k physical px, past the 16384
      // Chromium texture cap.
      let { response } = await capture(`${realmURL}huge`, {
        fullPage: true,
        deviceScaleFactor: 3,
      });
      assert.strictEqual(response.status, 'error', 'capture is refused');
      assert.true(
        (response.error ?? '').includes('physical pixels'),
        `error names the cap: ${response.error}`,
      );
    });

    test('a target capture rejects an element past the physical-pixel cap', async function (assert) {
      // An element's extent is unknowable at parse time too: the 6000px-tall
      // element at 3× is ~18k physical px, past the 16384 cap.
      let { response } = await capture(`${realmURL}huge`, {
        target: '[data-card-field="name"]',
        deviceScaleFactor: 3,
      });
      assert.strictEqual(response.status, 'error', 'capture is refused');
      assert.true(
        (response.error ?? '').includes('physical pixels'),
        `error names the cap: ${response.error}`,
      );
    });

    test('fullPage within the cap still captures at scale', async function (assert) {
      // The same document is fine at 1× (6000 < 16384) — the cap composes
      // with the scale factor rather than banning tall documents outright.
      let { response } = await capture(`${realmURL}huge`, {
        fullPage: true,
      });
      assert.strictEqual(response.status, 'ready', 'capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(
        png.height > 5000,
        `captures the full document (got ${png.height})`,
      );
      assert.strictEqual(
        png.height,
        response.height,
        'reported height matches the captured PNG height',
      );
    });

    test('viewport override is restored on the pooled page between captures', async function (assert) {
      // A leaked viewport would silently resize the next capture (and any index
      // prerender) reusing this pooled page. Custom capture in the middle, plain
      // captures on either side must both stay at the default viewport.
      let before = decodePng((await capture(`${realmURL}1`)).response.base64!);
      assert.strictEqual(before.width, 800, 'first plain capture is 800 wide');

      let custom = decodePng(
        (
          await capture(`${realmURL}1`, {
            viewport: { width: 1280, height: 900 },
            deviceScaleFactor: 2,
          })
        ).response.base64!,
      );
      assert.strictEqual(
        custom.width,
        2560,
        'custom capture is 1280 * 2x wide',
      );

      let after = decodePng((await capture(`${realmURL}1`)).response.base64!);
      assert.strictEqual(
        after.width,
        800,
        'viewport restored: later plain capture is back to 800 wide',
      );
      assert.strictEqual(after.height, 600, 'restored height is 600');
    });

    test('a custom-viewport capture leaves indexed HTML unchanged', async function (assert) {
      let cardURL = `${realmURL}1`;
      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();
      let baseline = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      // Capture at a large custom viewport + 2x scale on the same affinity's
      // pooled page.
      await capture(cardURL, {
        viewport: { width: 1440, height: 2000 },
        deviceScaleFactor: 2,
      });

      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();
      let after = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.strictEqual(
        cleanWhiteSpace(after.response.isolatedHTML ?? ''),
        cleanWhiteSpace(baseline.response.isolatedHTML ?? ''),
        'indexed isolated HTML is identical before and after the capture',
      );
    });

    test('a batch of 3 yields 3 named captures from one settle', async function (assert) {
      let { response } = await capture(`${realmURL}tall`, {
        captures: [
          { name: 'wide', viewport: { width: 1280, height: 720 } },
          { name: 'full', fullPage: true },
          { name: 'thumb', clip: { x: 0, y: 0, width: 200, height: 150 } },
        ],
      });
      assert.strictEqual(response.status, 'ready', 'batch succeeded');
      assert.strictEqual(response.captures?.length, 3, 'returns 3 captures');
      assert.deepEqual(
        response.captures?.map((c) => c.name),
        ['wide', 'full', 'thumb'],
        'captures are named and ordered as requested',
      );

      let byName = Object.fromEntries(
        (response.captures ?? []).map((c) => [c.name, c]),
      );
      let wide = decodePng(byName.wide.base64);
      assert.strictEqual(wide.width, 1280, 'wide capture is 1280 wide');

      let full = decodePng(byName.full.base64);
      assert.true(full.height > 720, 'fullPage capture exceeds the viewport');

      let thumb = decodePng(byName.thumb.base64);
      assert.strictEqual(thumb.width, 200, 'thumb clip width');
      assert.strictEqual(thumb.height, 150, 'thumb clip height');

      // Back-compat mirror: top-level fields echo captures[0].
      assert.strictEqual(
        response.base64,
        byName.wide.base64,
        'top-level base64 mirrors captures[0]',
      );
      assert.strictEqual(response.width, byName.wide.width);
      assert.strictEqual(response.height, byName.wide.height);
    });

    test('a bare batch entry reverts to the base viewport, not the previous entry', async function (assert) {
      // The most confusable part of the merge: a second entry that declares no
      // viewport must resolve from the page's base viewport (800), not inherit
      // the first entry's 1280. This also guards `sameViewport`'s switch-back —
      // if it wrongly kept 1280, the bare entry would capture at 1280.
      let { response } = await capture(`${realmURL}tall`, {
        captures: [
          { name: 'wide', viewport: { width: 1280, height: 720 } },
          { name: 'base' },
        ],
      });
      assert.strictEqual(response.status, 'ready', 'batch succeeded');
      let byName = Object.fromEntries(
        (response.captures ?? []).map((c) => [c.name, c]),
      );
      assert.strictEqual(
        decodePng(byName.wide.base64).width,
        1280,
        'wide entry captures at its declared width',
      );
      assert.strictEqual(
        decodePng(byName.base.base64).width,
        800,
        'bare entry reverts to the 800-wide base viewport',
      );
    });

    test('singular-shape request stays byte-compatible under the new response', async function (assert) {
      let singular = await capture(`${realmURL}1`);
      let batchOfOne = await capture(`${realmURL}1`, {
        captures: [{ name: 'default' }],
      });

      // Both shapes describe one capture at the default viewport.
      assert.strictEqual(singular.response.captures?.length, 1);
      assert.strictEqual(batchOfOne.response.captures?.length, 1);
      let a = decodePng(singular.response.base64!);
      let b = decodePng(batchOfOne.response.base64!);
      assert.deepEqual(
        { width: a.width, height: a.height },
        { width: 800, height: 600 },
        'singular request still renders at 800x600',
      );
      assert.deepEqual(
        { width: b.width, height: b.height },
        { width: a.width, height: a.height },
        'batch-of-one matches the singular dimensions',
      );
      assert.strictEqual(
        singular.response.width,
        800,
        'top-level width preserved for singular callers',
      );
      assert.strictEqual(singular.response.height, 600);
      assert.strictEqual(
        singular.response.contentType,
        'image/png',
        'contentType preserved',
      );
    });

    test('a pdf capture paginates the settled render', async function (assert) {
      let { response } = await capture(`${realmURL}tall`, { type: 'pdf' });
      assert.strictEqual(response.status, 'ready', 'pdf capture succeeded');
      assert.strictEqual(
        response.contentType,
        'application/pdf',
        'the response declares the paged content type',
      );
      let bytes = Buffer.from(response.base64!, 'base64');
      assert.strictEqual(
        bytes.subarray(0, 5).toString('latin1'),
        '%PDF-',
        'payload is a PDF (magic bytes)',
      );
      assert.strictEqual(
        bytes.toString('latin1').match(/\/Title \(([^)]*)\)/)?.[1],
        'Untitled Long',
        "the document's title metadata is the card's title, not the host page's",
      );
      let first = response.captures?.[0];
      assert.ok(
        (first?.pageCount ?? 0) >= 1,
        `reports at least one page (got ${first?.pageCount})`,
      );
      assert.strictEqual(
        first?.width,
        undefined,
        'a paged capture reports no pixel width',
      );

      // Pooled-page hygiene: the same page then serves a raster capture with
      // the canonical geometry, undisturbed by the pdf leg.
      let raster = await capture(`${realmURL}1`);
      assert.strictEqual(raster.response.status, 'ready');
      let png = decodePng(raster.response.base64!);
      assert.deepEqual(
        { width: png.width, height: png.height },
        { width: 800, height: 600 },
        'the next raster capture still renders at the default viewport',
      );
    });

    test('a pdf capture renders under the media the spec asks, not page.pdf print default', async function (assert) {
      // `page.pdf()` renders under print media unless told otherwise, so the
      // `media` axis has to pin it. The probe card is 200px under screen media
      // and 60000px under print — a print render would page past the cap and
      // error, a screen render stays within it. The spec asks for the default
      // (screen), so the capture must emulate screen and succeed.
      let { response } = await capture(`${realmURL}print-probe-card`, {
        type: 'pdf',
      });
      assert.strictEqual(
        response.status,
        'ready',
        `screen-media pdf stays within the page cap (got ${response.status}: ${response.error ?? ''})`,
      );
      assert.strictEqual(response.contentType, 'application/pdf');
      let first = response.captures?.[0];
      assert.ok(
        (first?.pageCount ?? 0) <= 5,
        `paginates as a short screen render, not the tall print one (got ${first?.pageCount} pages)`,
      );
    });

    test('a media=print pdf paginates to the CSS paper size', async function (assert) {
      // The acceptance: print media engages the card's `@page`/`break-*` CSS,
      // so the paged card's `@page { size: A4 }` sets the paper and its three
      // `break-after: page` sheets produce a multi-page A4 document.
      let { response } = await capture(`${realmURL}paged-card`, {
        type: 'pdf',
        media: 'print',
      });
      assert.strictEqual(
        response.status,
        'ready',
        `print pdf succeeded (got ${response.status}: ${response.error ?? ''})`,
      );
      assert.strictEqual(response.contentType, 'application/pdf');
      let bytes = Buffer.from(response.base64!, 'base64');
      let first = response.captures?.[0];
      assert.ok(
        (first?.pageCount ?? 0) >= 2,
        `break-after: page paginates to multiple pages (got ${first?.pageCount})`,
      );
      let box = firstMediaBox(bytes);
      assert.ok(box, 'the PDF declares a page box');
      // A4 portrait is 210×297mm = 595.28×841.89pt; allow a couple points for
      // Chromium's rounding. A Letter fallback (612×792) — the paper a render
      // that ignored `@page` would use — is well outside this window.
      let isA4 =
        box != null &&
        Math.abs(box.width - 595) <= 3 &&
        Math.abs(box.height - 842) <= 3;
      assert.ok(
        isA4,
        `paper size is A4, not the Letter fallback (got ${box?.width}×${box?.height}pt)`,
      );
    });

    test('a pdf capture paginates its own card, not the one the pooled page was already showing', async function (assert) {
      // The pooled page keeps the previous capture's render route up while the
      // next transition is in flight, and Ember holds the old URL through a
      // loading substate. The route-arrival wait matches on the path suffix,
      // which every card's render route shares (`/html/isolated/0`), so
      // without an identity check it returns on the *previous* render and
      // `page.pdf()` paginates the host's loading screen as valid-looking
      // bytes: one Letter page, no card.
      //
      // So: leave the page on one card's render, then capture a different one.
      let first = await capture(`${realmURL}1`, { type: 'pdf' });
      assert.strictEqual(first.response.status, 'ready', 'first pdf captured');

      let { response } = await capture(`${realmURL}paged-card`, {
        type: 'pdf',
        media: 'print',
      });
      assert.strictEqual(
        response.status,
        'ready',
        `second pdf captured (got ${response.status}: ${response.error ?? ''})`,
      );
      let entry = response.captures?.[0];
      assert.ok(
        (entry?.pageCount ?? 0) >= 2,
        `paginated the paged card's own flow, not a one-page loading screen (got ${entry?.pageCount})`,
      );
      let box = firstMediaBox(Buffer.from(response.base64!, 'base64'));
      let isA4 =
        box != null &&
        Math.abs(box.width - 595) <= 3 &&
        Math.abs(box.height - 842) <= 3;
      assert.ok(
        isA4,
        `paper is the card's own A4 \`@page\`, not the Letter fallback a render without the card would use (got ${box?.width}×${box?.height}pt)`,
      );
    });

    test('print media does not bleed into the next pooled capture', async function (assert) {
      // Media emulation is sticky per pooled page, so a print capture must
      // restore screen media in its `finally`. Engage print on the page…
      let printed = await capture(`${realmURL}paged-card`, {
        type: 'pdf',
        media: 'print',
      });
      assert.strictEqual(printed.response.status, 'ready', 'print capture ran');

      // …then a default (screen) pdf of the print-probe must settle under
      // screen again — 200px, a page or two — not the 60000px print layout a
      // leaked emulation would render and page past the cap on.
      let probe = await capture(`${realmURL}print-probe-card`, {
        type: 'pdf',
      });
      assert.strictEqual(
        probe.response.status,
        'ready',
        `screen pdf after a print capture stays within the cap (got ${probe.response.status}: ${probe.response.error ?? ''})`,
      );
      assert.ok(
        (probe.response.captures?.[0]?.pageCount ?? 0) <= 5,
        `the next render is the short screen layout (got ${probe.response.captures?.[0]?.pageCount} pages)`,
      );

      // …and a plain raster still renders at the canonical viewport.
      let raster = await capture(`${realmURL}1`);
      assert.strictEqual(raster.response.status, 'ready');
      let png = decodePng(raster.response.base64!);
      assert.deepEqual(
        { width: png.width, height: png.height },
        { width: 800, height: 600 },
        'the next raster capture still renders at the default viewport',
      );
    });

    test('a media=print raster captures the print-media render and restores screen media', async function (assert) {
      // The raster path is where the render-level emulation is load-bearing on
      // its own: a pdf capture's print job re-lays-out under its own pinned
      // media whatever the settle used, but a raster photographs the settled
      // layout as-is — the probe's print-only magenta reaches its pixels only
      // if the settle itself ran under print media.
      let magenta: [number, number, number] = [255, 0, 254];
      let printed = await capture(`${realmURL}print-probe-card`, {
        media: 'print',
      });
      assert.strictEqual(
        printed.response.status,
        'ready',
        `print raster succeeded (got ${printed.response.status}: ${printed.response.error ?? ''})`,
      );
      let printedPng = decodePngRGBA(printed.response.base64!);
      assert.ok(
        countPixelsOfColor(printedPng, magenta) > 1000,
        'the print-only background is visible: the settle ran under print media',
      );

      // A raster capture has no capture-time media pin of its own, so the
      // render-level restore is all that keeps this capture's print emulation
      // off the pooled page — the same probe under the default (screen) media
      // must show none of the print-only color.
      let after = await capture(`${realmURL}print-probe-card`);
      assert.strictEqual(after.response.status, 'ready');
      let afterPng = decodePngRGBA(after.response.base64!);
      assert.strictEqual(
        countPixelsOfColor(afterPng, magenta),
        0,
        'the next capture settles under screen media again',
      );
    });

    test('a pdf capture past the page cap errors naming the cap', async function (assert) {
      // The skyscraper fixture is 30000px tall under screen media — well past
      // the page cap at Chrome's default paper — so the capture must refuse
      // it by name, never truncate it to a partial document.
      let { response } = await capture(`${realmURL}skyscraper-card`, {
        type: 'pdf',
      });
      assert.strictEqual(response.status, 'error', 'capture is refused');
      assert.true(
        (response.error ?? '').includes('page cap'),
        `the error names the page cap (got: ${response.error})`,
      );
      assert.strictEqual(
        response.base64,
        undefined,
        'no truncated document rides the error',
      );
    });

    test('a target capture crops to the addressed element', async function (assert) {
      // A `target` selector crops the shot to that element's box. The fixture's
      // `title` field is a fixed 200×50, so the crop dimensions are predictable.
      // Pixel-exact crop equivalence is the acceptance sweep's job; this pins
      // the dimensional contract.
      let { response } = await capture(`${realmURL}disco-card`, {
        target: '[data-card-field="title"]',
      });
      assert.strictEqual(response.status, 'ready', 'target capture succeeded');
      let png = decodePng(response.base64!);
      assert.true(png.isPng, 'target capture is a PNG');
      assert.strictEqual(
        png.width,
        200,
        'target PNG width equals the element box width',
      );
      assert.strictEqual(
        png.height,
        50,
        'target PNG height equals the element box height',
      );
      assert.strictEqual(response.width, 200, 'reports the element CSS width');
      assert.strictEqual(response.height, 50, 'reports the element CSS height');
    });

    test('a target matching no element is a named capture error', async function (assert) {
      let { response } = await capture(`${realmURL}disco-card`, {
        target: '[data-card-field="does-not-exist"]',
      });
      assert.strictEqual(response.status, 'error', 'a missing target errors');
      assert.ok(
        response.error?.includes('[data-card-field="does-not-exist"]'),
        `the error names the selector (got: ${response.error})`,
      );
    });

    test('a capture whose realm-info fetch fails at the network layer recovers on a retry', async function (assert) {
      // While the first attempt runs, the realm closes every connection for
      // its `_info` unanswered — past the browser's own connection retries —
      // so the tab's realm-info fetch rejects with a bare `Failed to fetch`,
      // the shape a connection dropped under load takes. Once that attempt
      // returns, the realm answers again, so only a retry of the capture can
      // produce the image.
      let infoURL = `${realmURL}_info`;
      let firstAttemptRunning = true;
      let attempts: string[] = [];
      let flakyPatch = installFlakyRealmFetchPatch(realmHttpServer, {
        matcher: (url) => firstAttemptRunning && url.split('?')[0] === infoURL,
        failuresBeforeSuccess: Infinity,
        dropConnection: true,
      });
      let originalAttempt = RenderRunner.prototype.runCaptureAttempt;
      RenderRunner.prototype.runCaptureAttempt = async function (
        this: RenderRunner,
        args: Parameters<RenderRunner['runCaptureAttempt']>[0],
      ) {
        try {
          let result = await originalAttempt.call(this, args);
          attempts.push(
            `${result.response.status}${result.response.error ? `: ${result.response.error}` : ''}`,
          );
          return result;
        } finally {
          firstAttemptRunning = false;
        }
      };
      try {
        let { response } = await capture(`${realmURL}disco-card`, {
          target: '[data-card-field="title"]',
        });
        let detail = `attempts: ${JSON.stringify(attempts)}; realm requests:\n${flakyPatch.trace()}`;
        assert.true(
          flakyPatch.failuresInjected() > 0,
          `the first attempt's realm-info fetch was dropped; ${detail}`,
        );
        assert.strictEqual(
          attempts.length,
          2,
          `the capture ran again; ${detail}`,
        );
        assert.true(
          /^(error|unusable): Failed to fetch$/.test(attempts[0] ?? ''),
          `the first attempt failed on the dropped fetch; ${detail}`,
        );
        assert.strictEqual(
          response.status,
          'ready',
          `the capture recovered on its retry (got ${response.status}: ${response.error ?? ''}); ${detail}`,
        );
        assert.strictEqual(response.width, 200, 'and cropped to the target');
      } finally {
        RenderRunner.prototype.runCaptureAttempt = originalAttempt;
        flakyPatch.restore();
      }
    });

    test('a capture succeeds when the catalog realm list fails to load', async function (assert) {
      // The host asks the realm server for its catalog realms when a render
      // first uses the realm-server service. No card render reads the answer.
      let blocked = installBlockedRequestPatch('/_catalog-realms');
      try {
        let { response } = await capture(`${realmURL}disco-card`, {
          target: '[data-card-field="title"]',
        });
        assert.true(
          blocked.failedRequests().length > 0,
          'the catalog realm request failed in the tab that rendered the card',
        );
        assert.strictEqual(
          response.status,
          'ready',
          `the capture succeeded (got ${response.status}: ${response.error ?? ''})`,
        );
        assert.strictEqual(response.width, 200, 'and cropped to the target');
      } finally {
        await blocked.restore();
      }
    });

    test('an unhandled error raised before the render template mounts is reported by its message', async function (assert) {
      // The prerenderer checks the page for a result once per animation
      // frame. Slow frames, as on a loaded machine, let the template mount
      // after the error and before the next check.
      let throttle = installThrottledRAFPatch(500);
      try {
        let { response } = await capture(`${realmURL}stray-rejection-card`);
        assert.strictEqual(response.status, 'unusable', 'the capture failed');
        assert.strictEqual(
          response.error,
          'stray rejection from the module',
          'the error is the one the page raised',
        );

        let visit = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}stray-rejection-card.json`,
          auth: auth(),
        });
        assert.strictEqual(
          visit.response.error?.error.message,
          'stray rejection from the module',
          'an index visit reports the same error',
        );
      } finally {
        throttle.restore();
      }
    });

    test('an XPath-shaped target is a named capture error, not a wrong crop', async function (assert) {
      // The parse does not special-case XPath; the capture path resolves the
      // selector with `document.querySelector`, which cannot execute XPath, so
      // an XPath-shaped string dead-ends as a named "invalid selector" error.
      let { response } = await capture(`${realmURL}disco-card`, {
        target: '//div[@data-card-field]',
      });
      assert.strictEqual(response.status, 'error', 'an XPath target errors');
      assert.ok(
        response.error?.includes('//div[@data-card-field]'),
        `the error names the selector (got: ${response.error})`,
      );
    });

    test('a fitted batch of 3 envelopes yields 3 differently-sized PNGs', async function (assert) {
      // The canonical fitted matrix renders one card at many box sizes off a
      // single hydrate: each entry re-transitions the same card into a new
      // envelope box and the capture is sized to that box.
      let { response } = await capture(
        `${realmURL}1`,
        {
          captures: [
            { name: 'sm', envelope: { width: 150, height: 170 } },
            { name: 'md', envelope: { width: 250, height: 275 } },
            { name: 'lg', envelope: { width: 400, height: 300 } },
          ],
        },
        'fitted',
      );
      assert.strictEqual(response.status, 'ready', 'fitted batch succeeded');
      assert.strictEqual(response.captures?.length, 3, 'returns 3 captures');
      assert.deepEqual(
        response.captures?.map((c) => c.name),
        ['sm', 'md', 'lg'],
        'captures are named and ordered as requested',
      );

      let byName = Object.fromEntries(
        (response.captures ?? []).map((c) => [c.name, c]),
      );
      let sm = decodePng(byName.sm.base64);
      assert.true(sm.isPng, 'sm is a PNG');
      assert.deepEqual(
        { width: sm.width, height: sm.height },
        { width: 150, height: 170 },
        'sm PNG matches its envelope',
      );
      let md = decodePng(byName.md.base64);
      assert.deepEqual(
        { width: md.width, height: md.height },
        { width: 250, height: 275 },
        'md PNG matches its envelope',
      );
      let lg = decodePng(byName.lg.base64);
      assert.deepEqual(
        { width: lg.width, height: lg.height },
        { width: 400, height: 300 },
        'lg PNG matches its envelope',
      );
      assert.deepEqual(
        response.captures?.map((c) => ({ width: c.width, height: c.height })),
        [
          { width: 150, height: 170 },
          { width: 250, height: 275 },
          { width: 400, height: 300 },
        ],
        'reported CSS dims match each envelope',
      );
    });

    test('a fitted envelope capture leaves indexed HTML unchanged', async function (assert) {
      // The envelope wrapper only exists on the capture render (it rides on
      // query params). A pooled page reused by indexing must not inherit it.
      let cardURL = `${realmURL}1`;
      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();
      let baseline = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      let { response } = await capture(
        cardURL,
        { envelope: { width: 250, height: 275 } },
        'fitted',
      );
      // A singular envelope must reach the capture exactly like a batch
      // entry's: the PNG is sized to the box, not the default viewport.
      assert.strictEqual(response.status, 'ready', 'fitted capture succeeded');
      let png = decodePng(response.base64!);
      assert.deepEqual(
        { width: png.width, height: png.height },
        { width: 250, height: 275 },
        'singular fitted PNG matches its envelope',
      );

      await realm.realmIndexUpdater.fullIndex();
      realm.__testOnlyClearCaches();
      let after = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.strictEqual(
        cleanWhiteSpace(after.response.isolatedHTML ?? ''),
        cleanWhiteSpace(baseline.response.isolatedHTML ?? ''),
        'indexed isolated HTML is identical before and after the fitted capture',
      );
    });
  });

  function defineNonMutatingRunnerTests() {
    module('runner behavior', function (hooks) {
      let realmURL = 'http://127.0.0.1:4455/test/';
      let prerenderServerURL = new URL(realmURL).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {
        [realmURL]: ['read', 'write', 'realm-owner'],
      };
      let prerenderer: Prerenderer;
      let auth = () => {
        let sessions = JSON.parse(
          testCreatePrerenderAuth(testUserId, permissions),
        ) as Record<string, string>;
        let token = sessions[realmURL];
        if (token) {
          sessions[new URL(realmURL).origin + '/'] = token;
        }
        return JSON.stringify(sessions);
      };

      hooks.before(async () => {
        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: prerenderServerURL,
        });
      });

      hooks.after(async () => {
        await prerenderer.stop();
      });

      hooks.beforeEach(async () => {
        await prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: realmURL,
        });
      });

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL,
            permissions: {
              '*': ['read'],
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'person.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>{{@model.name}}</template>
                }
              }
            `,
              '1.json': {
                data: {
                  attributes: {
                    name: 'Maple',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./person'),
                      name: 'Person',
                    },
                  },
                },
              },
              'no-icon.gts': `
                import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
                export class NoIcon extends CardDef {
                  static displayName = "No Icon";
                  static icon = class extends Component<typeof this> {
                    <template></template>
                  }
                  @field name = contains(StringField);
                  static isolated = class extends Component<typeof this> {
                    <template>{{@model.name}}</template>
                  }
                }
              `,
              'no-icon.json': {
                data: {
                  attributes: {
                    name: 'Missing Icon',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./no-icon'),
                      name: 'NoIcon',
                    },
                  },
                },
              },
              'bad-icon-import.gts': `
                import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
                export class BadIconImport extends CardDef {
                  static displayName = "Bad Icon Import";
                  static icon = undefined as any;
                  @field name = contains(StringField);
                  static isolated = class extends Component<typeof this> {
                    <template>{{@model.name}}</template>
                  }
                }
              `,
              'bad-icon-import.json': {
                data: {
                  attributes: {
                    name: 'Bad Icon',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./bad-icon-import'),
                      name: 'BadIconImport',
                    },
                  },
                },
              },
              'broken.gts': 'export const Broken = ;',
              'broken.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./broken'),
                      name: 'Broken',
                    },
                  },
                },
              },
              'owner-with-broken-pet.gts': `
                import { CardDef, field, contains, linksTo, StringField, Component } from '@cardstack/base/card-api';
                export class Pet extends CardDef {
                  static displayName = "Pet";
                  @field name = contains(StringField);
                }
                export class OwnerWithBrokenPet extends CardDef {
                  static displayName = "Owner With Broken Pet";
                  @field name = contains(StringField);
                  @field pet = linksTo(Pet);
                  static isolated = class extends Component<typeof this> {
                    <template>{{@model.name}}{{#if @model.pet}}{{@model.pet.name}}{{/if}}</template>
                  }
                }
              `,
              // Links to ./missing-pet, which does not exist — the lazy load
              // 404s and the broken slot renders the placeholder. The card
              // itself indexes cleanly; the missing target is carried in
              // `deps` so invalidation can reach the card if the target is
              // created later.
              'owner-with-broken-pet.json': {
                data: {
                  attributes: {
                    name: 'Owner',
                  },
                  relationships: {
                    pet: {
                      links: {
                        self: './missing-pet',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./owner-with-broken-pet'),
                      name: 'OwnerWithBrokenPet',
                    },
                  },
                },
              },
              'owner-with-broken-pets.gts': `
                import { CardDef, field, contains, linksToMany, StringField, Component } from '@cardstack/base/card-api';
                export class Pet extends CardDef {
                  static displayName = "Pet";
                  @field name = contains(StringField);
                }
                export class OwnerWithBrokenPets extends CardDef {
                  static displayName = "Owner With Broken Pets";
                  @field name = contains(StringField);
                  @field pets = linksToMany(Pet);
                  static isolated = class extends Component<typeof this> {
                    <template>{{@model.name}}{{#each @model.pets as |pet|}}{{#if pet}}{{pet.name}}{{/if}}{{/each}}</template>
                  }
                }
              `,
              'real-pet.json': {
                data: {
                  attributes: {
                    name: 'Real Pet',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./owner-with-broken-pets'),
                      name: 'Pet',
                    },
                  },
                },
              },
              // One present element (./real-pet) and one broken element
              // (./missing-pet-2, which does not exist): the present slot
              // loads while the broken slot 404s and renders the
              // per-element placeholder. The card itself indexes cleanly.
              'owner-with-broken-pets.json': {
                data: {
                  attributes: {
                    name: 'Owner',
                  },
                  relationships: {
                    'pets.0': {
                      links: {
                        self: './real-pet',
                      },
                    },
                    'pets.1': {
                      links: {
                        self: './missing-pet-2',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./owner-with-broken-pets'),
                      name: 'OwnerWithBrokenPets',
                    },
                  },
                },
              },
              'rejects.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              export class Rejects extends CardDef {
                static isolated = class extends Component<typeof this> {
                  constructor(...args) {
                    super(...args);
                    Promise.reject(new Error('reject boom'));
                  }
                  <template>oops</template>
                }
              }
            `,
              'rejects.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./rejects'),
                      name: 'Rejects',
                    },
                  },
                },
              },
              'resize-observer-loop.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              import { modifier } from 'ember-modifier';
              // each delivery grows the element it observes, so the browser
              // skips the re-notification for that frame, reports the loop
              // notice, and delivers it on the next frame, until 100px
              const growOnResize = modifier((el) => {
                let observer = new ResizeObserver(() => {
                  if (el.offsetHeight < 100) {
                    el.style.height = \`\${el.offsetHeight + 10}px\`;
                  }
                });
                observer.observe(el);
                return () => observer.disconnect();
              });
              export class ResizeObserverLoop extends CardDef {
                static isolated = class extends Component<typeof this> {
                  <template>
                    <div class='resize-loop' {{growOnResize}}>resizes itself</div>
                  </template>
                }
              }
            `,
              'resize-observer-loop.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./resize-observer-loop'),
                      name: 'ResizeObserverLoop',
                    },
                  },
                },
              },
              'rsvp-rejects.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              import * as RSVP from 'rsvp';
              export class RsvpRejects extends CardDef {
                static isolated = class extends Component<typeof this> {
                  constructor(...args) {
                    super(...args);
                    RSVP.reject(new Error('rsvp boom'));
                  }
                  <template>oops</template>
                }
              }
            `,
              'rsvp-rejects.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./rsvp-rejects'),
                      name: 'RsvpRejects',
                    },
                  },
                },
              },
              // Simulates the runloop-swallowed-exception class of render
              // failure. The template renders fine, but a MutationObserver
              // forces every Glimmer update of [data-prerender-status]
              // back to "loading" — the same end-state produced when the
              // real template throws and the runloop catches the
              // exception without any JS event firing. The desync
              // detector should recognise this as `model.status=ready`
              // vs DOM=loading and write data-prerender-status="unusable"
              // directly via Document API, evicting the page (Glimmer's
              // failure to advance the binding IS the signal that the
              // runloop is dead — half-rendered state can't be reused).
              // The console.error call simulates Chrome's "Uncaught (in
              // promise) ..." log so the captured additionalErrors has
              // a stack-bearing entry the test can assert on.
              'desync-repro.gts': `
              import { registerDestructor } from '@ember/destroyable';
              import { CardDef, Component } from '@cardstack/base/card-api';
              export class DesyncRepro extends CardDef {
                static isolated = class extends Component<typeof this> {
                  constructor(...args) {
                    super(...args);
                    // Install the observer synchronously: by the time this
                    // child component constructor runs, the parent template
                    // has already rendered the [data-prerender] container
                    // into the DOM, so we don't need to defer the install.
                    // We deliberately avoid setTimeout here because the
                    // prerender timer stub blocks zero-delay callbacks
                    // during prerender, which would skip the install.
                    let container = document.querySelector('[data-prerender]');
                    if (container) {
                      let observer = new MutationObserver(() => {
                        if (container.getAttribute('data-prerender-status') === 'ready') {
                          container.setAttribute('data-prerender-status', 'loading');
                        }
                      });
                      observer.observe(container, {
                        attributes: true,
                        attributeFilter: ['data-prerender-status'],
                      });
                      // Disconnect when this component tears down so the
                      // observer doesn't persist into a subsequent render
                      // if the page were reused (it shouldn't be, since the
                      // detector marks the page 'unusable' and the pool
                      // evicts — but belt and suspenders).
                      registerDestructor(this, () => observer.disconnect());
                    }
                    console.error('desync-repro: simulated runloop-swallowed render exception');
                  }
                  <template>ok</template>
                }
              }
            `,
              'desync-repro.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./desync-repro'),
                      name: 'DesyncRepro',
                    },
                  },
                },
              },
              'throws.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              export class Throws extends CardDef {
                static isolated = class extends Component<typeof this> {
                  get explode() {
                    throw new Error('boom');
                  }
                  <template>{{this.explode}}</template>
                }
              }
            `,
              'throws.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./throws'),
                      name: 'Throws',
                    },
                  },
                },
              },
              // Module evaluates a top-level throw, mirroring the
              // wrong-subpath import class of bug (CS-11024). The route's
              // model() rejects when the loader imports the module, the
              // route's `error` action fires with the active transition,
              // and #processRenderError lifts data-prerender-status='error'
              // — historically before render.error's <pre> had been
              // populated, so the prerender server captured an empty
              // payload and synthesized "invalid error payload" instead of
              // surfacing the real underlying throw.
              'eval-throw.gts': `
              import { CardDef } from '@cardstack/base/card-api';
              throw new Error('module-eval-throw');
              export class EvalThrow extends CardDef {
                static displayName = 'Eval Throw';
              }
            `,
              'eval-throw.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./eval-throw'),
                      name: 'EvalThrow',
                    },
                  },
                },
              },
              'console-error.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              export class ConsoleError extends CardDef {
                static isolated = class extends Component<typeof this> {
                  get explode() {
                    console.error('console boom');
                    throw new Error('boom');
                  }
                  <template>{{this.explode}}</template>
                }
              }
            `,
              'console-error.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./console-error'),
                      name: 'ConsoleError',
                    },
                  },
                },
              },
              'console-no-error.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              export class ConsoleNoError extends CardDef {
                static isolated = class extends Component<typeof this> {
                  constructor(...args) {
                    super(...args);
                    console.error('console boom');
                  }
                  <template>ok</template>
                }
              }
            `,
              'console-no-error.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./console-no-error'),
                      name: 'ConsoleNoError',
                    },
                  },
                },
              },
              'directory-query.gts': `
              import { CardDef, field, contains, linksTo, linksToMany, StringField, Component, queryableValue } from '@cardstack/base/card-api';

              export class Person extends CardDef {
                static displayName = 'Person';
                @field name = contains(StringField);
                @field team = contains(StringField);
                @field managerName = contains(StringField);
                @field manager = linksTo(() => Person);
                @field reports = linksToMany(() => Person, {
                  query: {
                    filter: {
                      eq: {
                        managerName: '$this.name',
                      },
                    },
                    page: {
                      size: 10,
                      number: 0,
                    },
                  },
                });

                // Keep person-instance indexing deterministic for this test:
                // this avoids firing query fields when Person cards are
                // prerendered in isolation during indexing.
                static isolated = class extends Component<typeof this> {
                  <template>
                    <span data-test-person-name>{{@model.name}}</span>
                    <span data-test-person-team>{{@model.team}}</span>
                  </template>
                };
              }

              export class Directory extends CardDef {
                static displayName = 'Directory';
                @field teamFilter = contains(StringField);
                @field staff = linksToMany(() => Person, {
                  query: {
                    filter: {
                      eq: {
                        team: '$this.teamFilter',
                      },
                    },
                    page: {
                      size: 10,
                      number: 0,
                    },
                  },
                });

                static [queryableValue](value: Directory | null) {
                  if (!value) {
                    return null;
                  }
                  return {
                    teamFilter: value.teamFilter,
                    staff: (value.staff ?? []).map((person) => ({
                      name: person.name,
                      manager: person.manager
                        ? {
                            name: person.manager.name,
                          }
                        : null,
                      reports: (person.reports ?? []).map((report) => ({
                        name: report.name,
                        manager: report.manager
                          ? {
                              name: report.manager.name,
                            }
                          : null,
                      })),
                    })),
                  };
                }

                static isolated = class extends Component<typeof this> {
                  <template>
                    <div data-test-directory-team>{{@model.teamFilter}}</div>
                    <div id="heroGridPlane" data-test-hero-grid-plane>
                      {{#each @model.staff as |person|}}
                        <div class="hero-mini-card" data-test-hero-mini-card>
                          <div data-test-staff-name>{{person.name}}</div>
                          <div data-test-staff-manager>
                            {{#if person.manager}}
                              {{person.manager.name}}
                            {{/if}}
                          </div>
                          <ul data-test-staff-reports>
                            {{#each person.reports as |report|}}
                              <li class="hero-mini-card" data-test-staff-report data-test-hero-mini-card>
                                {{report.name}}
                                <span data-test-staff-report-manager>
                                  {{#if report.manager}}
                                    {{report.manager.name}}
                                  {{/if}}
                                </span>
                              </li>
                            {{/each}}
                          </ul>
                        </div>
                      {{/each}}
                    </div>
                  </template>
                };
              }
            `,
              'directory-ops.json': {
                data: {
                  attributes: {
                    teamFilter: 'Ops',
                  },
                  relationships: {
                    staff: {
                      links: { self: null },
                      data: [],
                      meta: {
                        errors: [
                          {
                            realm: 'https://unreachable-realm.example.com/',
                            type: 'fetch-error',
                            message: 'Could not reach remote realm',
                            status: 502,
                          },
                        ],
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Directory',
                    },
                  },
                },
              },
              'person-alice.json': {
                data: {
                  attributes: {
                    name: 'Alice',
                    team: 'Leadership',
                    managerName: '',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Person',
                    },
                  },
                },
              },
              'person-bob.json': {
                data: {
                  attributes: {
                    name: 'Bob',
                    team: 'Ops',
                    managerName: 'Alice',
                  },
                  relationships: {
                    manager: {
                      links: {
                        self: './person-alice',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Person',
                    },
                  },
                },
              },
              'person-carol.json': {
                data: {
                  attributes: {
                    name: 'Carol',
                    team: 'Ops',
                    managerName: 'Alice',
                  },
                  relationships: {
                    manager: {
                      links: {
                        self: './person-alice',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Person',
                    },
                  },
                },
              },
              'person-dave.json': {
                data: {
                  attributes: {
                    name: 'Dave',
                    team: 'Ops',
                    managerName: 'Bob',
                  },
                  relationships: {
                    manager: {
                      links: {
                        self: './person-bob',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Person',
                    },
                  },
                },
              },
              'person-eve.json': {
                data: {
                  attributes: {
                    name: 'Eve',
                    team: 'Sales',
                    managerName: 'Bob',
                  },
                  relationships: {
                    manager: {
                      links: {
                        self: './person-bob',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./directory-query'),
                      name: 'Person',
                    },
                  },
                },
              },
              'notes.txt': 'Hello from file extract',
            },
          },
        ],
        onRealmSetup() {
          permissions = {
            [realmURL]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      test('prerenderModule returns module metadata', async function (assert) {
        const moduleURL = `${realmURL}person.gts`;

        let result = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: moduleURL,
          auth: auth(),
        });

        assert.false(result.pool.reused, 'first module render not reused');
        assert.strictEqual(
          result.response.status,
          'ready',
          'module marked ready',
        );
        let key = `${trimExecutableExtension(rri(moduleURL))}/Person`;
        let entry = result.response.definitions[key];
        assert.ok(entry, 'definition captured');
        assert.strictEqual(
          entry?.type,
          'definition',
          'definition entry type correct',
        );
        if (entry?.type === 'definition') {
          assert.ok(entry.definition.displayName, 'display name present');
        } else {
          assert.ok(false, 'module definition should be present');
        }
      });

      test('card prerender hoists module transpile errors', async function (assert) {
        let brokenCard = `${realmURL}broken.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: brokenCard,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        assert.strictEqual(
          result.response.error?.error.status,
          406,
          'status is 406',
        );
        assert.strictEqual(
          result.response.error?.error.message,
          `Parse Error at broken.gts:1:23: 1:24 (${realmURL}broken)`,
          'message includes enough information for AI to fix the problem',
        );
        assert.ok(
          result.response.error?.error.stack?.includes('at transpileModule'),
          `stack should include "at transpileModule" but was ${result.response.error?.error.stack}`,
        );
        let additionalErrors = result.response.error?.error.additionalErrors;
        if (additionalErrors !== null) {
          assert.ok(
            Array.isArray(additionalErrors),
            'additionalErrors is an array when present',
          );
          assert.ok(
            additionalErrors?.every(
              (entry) =>
                entry?.title === 'Console error' ||
                entry?.title === 'Console assert',
            ),
            'additionalErrors only include console entries',
          );
        }
        let deps = result.response.error?.error.deps ?? [];
        assert.ok(
          deps.some((dep) => dep.includes(`${realmURL}broken`)),
          'deps include failing module',
        );
      });

      test('an index visit of a card whose module fails to compile fails fast on a page left at another card’s meta route, and the next card on that page indexes cleanly', async function (assert) {
        // Indexing renders a realm's cards under realm authority.
        let indexAuth = () => {
          let sessions = JSON.parse(
            testCreatePrerenderAuth(testUserId, permissions, {
              realmAuthority: true,
            }),
          ) as Record<string, string>;
          let token = sessions[realmURL];
          if (token) {
            sessions[new URL(realmURL).origin + '/'] = token;
          }
          return JSON.stringify(sessions);
        };
        let jobId = 'compile-error-on-stale-meta-route.1';
        let indexVisit = (fileName: string, opts?: { timeoutMs: number }) =>
          prerenderer.prerenderVisit({
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: `${realmURL}${fileName}`,
            auth: indexAuth(),
            visitType: 'index',
            jobId,
            renderOptions: {
              cardRender: true,
              fileExtract: true,
              fileRender: true,
              fileDefCodeRef: {
                module: baseRRI('json-file-def'),
                name: 'JsonFileDef',
              },
            },
            ...(opts ? { opts } : {}),
          });

        // The second visit of the same card takes both icons from the job's
        // memo, so it makes no transition after its meta route, and the page
        // stays at that card's meta URL. That is how the pages of an indexing
        // job are left between visits.
        await indexVisit('1.json');
        let warm = await indexVisit('1.json');
        assert.notOk(warm.response.card?.error, 'the good card indexes');
        let memo = prerenderer.getIconMemo(
          toAffinityKey({
            affinityType: 'realm',
            affinityValue: realmURL,
            auth: indexAuth(),
          }),
          jobId,
        );
        assert.strictEqual(
          memo?.hits,
          2,
          'the second visit reused both icons, so it ended on the meta route',
        );

        let timeoutMs = 20_000;
        let started = Date.now();
        let { response, pool } = await indexVisit('broken.json', {
          timeoutMs,
        });
        let elapsedMs = Date.now() - started;

        assert.strictEqual(
          pool.pageId,
          warm.pool.pageId,
          'the broken card renders on the page the good card left',
        );
        assert.false(pool.timedOut, 'the visit does not time out');
        assert.strictEqual(
          response.card?.error?.error.status,
          406,
          `the compile error is reported: ${JSON.stringify(
            response.card?.error?.error.message ?? null,
          )}`,
        );
        assert.ok(
          response.card?.error?.error.message?.startsWith('Parse Error'),
          `the error is the parse error, not a render timeout: ${response.card?.error?.error.message}`,
        );
        assert.ok(
          elapsedMs < timeoutMs,
          `the visit fails before its render timeout; observed ${elapsedMs}ms`,
        );

        // The page now shows the broken card's error, still at the good
        // card's meta URL. The next visit must wait for its own render and
        // not end on that error.
        let next = await indexVisit('1.json');
        assert.strictEqual(
          next.pool.pageId,
          warm.pool.pageId,
          'the good card renders on the page the broken card left',
        );
        assert.false(next.pool.timedOut, 'the next visit does not time out');
        assert.notOk(
          next.response.card?.error,
          `the good card indexes without an error: ${JSON.stringify(
            next.response.card?.error?.error.message ?? null,
          )}`,
        );
      });

      test('card prerender succeeds for a card with a broken linksTo target — the broken slot is captured in deps for invalidation, the entry indexes cleanly', async function (assert) {
        let cardURL = `${realmURL}owner-with-broken-pet.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.notOk(
          result.response.error,
          `prerender succeeds despite the broken linksTo — broken slot renders inline, error: ${JSON.stringify(result.response.error?.error ?? null)}`,
        );
        assert.ok(
          result.response.serialized,
          'prerender returns the serialized JSON:API document',
        );
        let deps = result.response.deps ?? [];
        assert.ok(
          deps.some((dep) => dep.includes('missing-pet')),
          `deps include the broken link reference so invalidation can reach the card if the target is created later, got: ${JSON.stringify(deps)}`,
        );
      });

      test('card prerender succeeds for a card with a broken linksToMany element — the broken element is captured in deps for invalidation, the entry indexes cleanly', async function (assert) {
        let cardURL = `${realmURL}owner-with-broken-pets.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.notOk(
          result.response.error,
          `prerender succeeds despite the broken linksToMany element — broken slot renders inline, error: ${JSON.stringify(result.response.error?.error ?? null)}`,
        );
        assert.ok(
          result.response.serialized,
          'prerender returns the serialized JSON:API document',
        );
        let deps = result.response.deps ?? [];
        assert.ok(
          deps.some((dep) => dep.includes('missing-pet-2')),
          `deps include the broken element reference, got: ${JSON.stringify(deps)}`,
        );
      });

      test('card prerender records a broken linksTo target on meta.diagnostics.brokenLinks for persistence', async function (assert) {
        // The broken-link findings ride the same consolidated diagnostics
        // channel as the server timings: render.meta runs getBrokenLinks on
        // the settled instance, attaches the findings to its diagnostics
        // block, and the Prerenderer lifts that onto
        // `response.meta.diagnostics` — exactly the blob the indexer flattens
        // into `boxel_index.diagnostics`.
        let result = await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}owner-with-broken-pet.json`,
          auth: auth(),
          renderOptions: { cardRender: true },
        });

        assert.notOk(
          result.response.card?.error,
          'prerender succeeds — the card indexes cleanly',
        );
        let brokenLinks = result.response.meta?.diagnostics?.brokenLinks;
        assert.strictEqual(
          brokenLinks?.length,
          1,
          `meta.diagnostics.brokenLinks has the single broken slot, got: ${JSON.stringify(
            brokenLinks,
          )}`,
        );
        assert.strictEqual(
          brokenLinks?.[0]?.fieldName,
          'pet',
          'broken-link finding names the linksTo field',
        );
        assert.ok(
          brokenLinks?.[0]?.reference.includes('missing-pet'),
          `broken-link finding carries the broken reference, got: ${brokenLinks?.[0]?.reference}`,
        );
        assert.strictEqual(
          brokenLinks?.[0]?.kind,
          'not-found',
          'a missing realm target is classified not-found',
        );
      });

      test('card prerender records a broken linksToMany element on meta.diagnostics.brokenLinks for persistence', async function (assert) {
        let result = await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}owner-with-broken-pets.json`,
          auth: auth(),
          renderOptions: { cardRender: true },
        });

        assert.notOk(
          result.response.card?.error,
          'prerender succeeds — the card indexes cleanly',
        );
        let brokenLinks = result.response.meta?.diagnostics?.brokenLinks;
        // Only the broken element is recorded; the present sibling slot
        // (./real-pet) produces no finding.
        assert.strictEqual(
          brokenLinks?.length,
          1,
          `meta.diagnostics.brokenLinks has only the broken element, got: ${JSON.stringify(
            brokenLinks,
          )}`,
        );
        assert.strictEqual(
          brokenLinks?.[0]?.fieldName,
          'pets',
          'broken-link finding names the linksToMany field',
        );
        assert.ok(
          brokenLinks?.[0]?.reference.includes('missing-pet-2'),
          `broken-link finding carries the broken element reference, got: ${brokenLinks?.[0]?.reference}`,
        );
        assert.strictEqual(
          brokenLinks?.[0]?.kind,
          'not-found',
          'a missing realm element is classified not-found',
        );
      });

      test('card prerender records the search-doc settle aggregates on meta.diagnostics for persistence', async function (assert) {
        // The settle aggregates ride the same consolidated diagnostics
        // channel as the timings and broken-link findings: render.meta
        // stamps searchDocSettleMs / searchDocSettlePasses on every card
        // visit, and the Prerenderer lifts them onto
        // `response.meta.diagnostics` — the blob the indexer flattens into
        // `boxel_index.diagnostics`. The per-field / per-link-load detail
        // (searchDocFieldsMs / searchDocLinkLoads) is floor-bounded so its
        // presence depends on real timings; only its shape is asserted when
        // it appears.
        let result = await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}1.json`,
          auth: auth(),
          renderOptions: { cardRender: true },
        });

        assert.notOk(result.response.card?.error, 'prerender succeeds');
        let diagnostics = result.response.meta?.diagnostics;
        assert.strictEqual(
          typeof diagnostics?.searchDocSettleMs,
          'number',
          `searchDocSettleMs is stamped, got: ${diagnostics?.searchDocSettleMs}`,
        );
        assert.ok(
          (diagnostics?.searchDocSettleMs ?? -1) >= 0,
          `searchDocSettleMs is non-negative, got: ${diagnostics?.searchDocSettleMs}`,
        );
        // A card whose first walk fires no lazy getter loads settles with
        // zero discarded passes, so 0 is the healthy floor.
        assert.strictEqual(
          typeof diagnostics?.searchDocSettlePasses,
          'number',
          `searchDocSettlePasses is stamped, got: ${diagnostics?.searchDocSettlePasses}`,
        );
        assert.ok(
          (diagnostics?.searchDocSettlePasses ?? -1) >= 0,
          `searchDocSettlePasses counts the discarded walks, got: ${diagnostics?.searchDocSettlePasses}`,
        );
        if (diagnostics?.searchDocFieldsMs !== undefined) {
          assert.ok(
            Object.values(diagnostics.searchDocFieldsMs).every(
              (ms) => typeof ms === 'number' && ms >= 1,
            ),
            'retained per-field timings are all at/over the persistence floor',
          );
        }
        if (diagnostics?.searchDocLinkLoads !== undefined) {
          assert.ok(
            diagnostics.searchDocLinkLoads.every(
              (l) =>
                typeof l.path === 'string' &&
                typeof l.target === 'string' &&
                l.ms >= 1,
            ),
            'retained link loads carry path + target and are at/over the floor',
          );
        }
      });

      test('card prerender surfaces actionable error for bad icon import', async function (assert) {
        let cardURL = `${realmURL}bad-icon-import.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        assert.strictEqual(
          result.response.error?.error.status,
          500,
          'bad icon import error surfaces as 500',
        );
        assert.ok(
          result.response.error?.error.message?.includes(
            'static icon of BadIconImport is undefined',
          ),
          `error message describes the bad icon import, got: ${result.response.error?.error.message}`,
        );
      });

      test('card prerender surfaces empty render container', async function (assert) {
        let cardURL = `${realmURL}no-icon.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        assert.strictEqual(
          result.response.error?.error.title,
          'Invalid render response',
          'error title indicates invalid render payload',
        );
        assert.ok(
          result.response.error?.error.message?.includes(
            '[data-prerender] has no child element to capture',
          ),
          `error message mentions empty prerender container, got: ${result.response.error?.error.message}`,
        );
        let errorDeps = result.response.error?.error.deps;
        assert.notStrictEqual(
          errorDeps,
          null,
          'short-circuit invalid render response includes non-null deps',
        );
        let deps = errorDeps ?? [];
        assert.true(
          Array.isArray(deps),
          'short-circuit invalid render response deps are an array',
        );
        assert.true(
          [`${realmURL}no-icon`, `${realmURL}no-icon.json`].some((dep) =>
            deps.includes(dep),
          ),
          `synthesized invalid render error includes fallback dep context (deps: ${JSON.stringify(deps)})`,
        );
      });

      test('card prerender surfaces runtime render errors without timing out', async function (assert) {
        let cardURL = `${realmURL}throws.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        assert.strictEqual(
          result.response.error?.error.status,
          500,
          'runtime error surfaces as 500',
        );
        assert.ok(
          result.response.error?.error.message?.includes('boom'),
          `runtime error message includes thrown message, got: ${result.response.error?.error.message}`,
        );
        assert.false(
          result.pool.timedOut,
          'runtime error should not be mistaken for timeout',
        );
        assert.true(
          result.pool.evicted,
          'runtime error evicts prerender page to recover clean state',
        );
      });

      test('card prerender includes console errors when render fails', async function (assert) {
        let cardURL = `${realmURL}console-error.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        let additionalErrors = result.response.error?.error.additionalErrors;
        assert.ok(
          Array.isArray(additionalErrors),
          'additionalErrors includes console errors',
        );
        let consoleEntry = additionalErrors?.find(
          (error: any) =>
            typeof error?.message === 'string' &&
            error.message.includes('console boom'),
        ) as { message?: string; stack?: string } | undefined;
        assert.ok(
          consoleEntry,
          `console error message is captured, got: ${JSON.stringify(additionalErrors)}`,
        );
        // Puppeteer's CDP stackTrace() doesn't fire for every
        // console.error call site (it depends on the originating runtime
        // task), and when it does fire the frames point at the bundled
        // chunk.js URLs (no source maps at capture time). What matters
        // is that the captured frame list round-trips into the error
        // doc as a non-empty stack string when present — that's the
        // only lead a debugger has when the desync detector fires with
        // no other signal.
        if (typeof consoleEntry?.stack === 'string') {
          assert.ok(
            consoleEntry.stack.length > 0,
            `captured console error stack is non-empty when present, got: ${consoleEntry.stack}`,
          );
        }
      });

      test('card prerender ignores console errors on success', async function (assert) {
        let cardURL = `${realmURL}console-no-error.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.notOk(result.response.error, 'prerender succeeds');
      });

      // Pins down the bucket-to-additionalErrors merge for
      // `source: 'exception'` entries on the timeout error-doc path.
      // We can't synthesize a fixture that produces real CDP
      // `Runtime.exceptionThrown` events (Ember's runloop catches
      // synthetic throws before V8 classifies them as uncaught), so
      // we use the `__test_seedRevokedException` seam to mimic the
      // end state of a real CDP throw+revoke pair on the actual
      // page being rendered. The render itself is healthy — the
      // `simulateTimeoutMs` / tight `timeoutMs` combo forces a
      // server-side "Render timeout" doc, and we verify the seeded
      // entry rides along on `additionalErrors` with the
      // revoked-by-late-catch title from render-runner's serializer.
      test('CDP-trapped revoked exception lands in timeout error-doc additionalErrors', async function (assert) {
        let cardURL = `${realmURL}1.json`;
        let result = await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
          renderOptions: { cardRender: true },
          // tight timeout + simulated delay → server-side withTimeout
          // wins and we surface a Render timeout doc.
          opts: { timeoutMs: 1, simulateTimeoutMs: 200 },
          // Seed runs AFTER `resetConsoleErrors` (render-runner moved
          // the onTabAcquired callback to that point), so the seed
          // survives into the bucket the merge later drains.
          onTabAcquired: ({ pageId }) => {
            prerenderer.__test_seedRevokedException(
              pageId,
              {
                type: 'error',
                text: 'TypeError: simulated whitepaper-class bug',
                source: 'exception',
                stackFrames: [
                  {
                    url: 'http://localhost:4200/host.js',
                    lineNumber: 42,
                    columnNumber: 7,
                  },
                ],
              },
              424241,
            );
          },
        });

        let timeoutError =
          (result.response.card?.error as any) ??
          (result.response.pageUnusableError as any);
        assert.ok(timeoutError, 'render times out');
        assert.strictEqual(
          timeoutError?.error?.title,
          'Render timeout',
          'timeout doc title',
        );

        let additionalErrors: any[] =
          timeoutError?.error?.additionalErrors ?? [];
        let revokedEntry = additionalErrors.find(
          (e) => e?.title === 'Uncaught exception (revoked by late .catch)',
        );
        assert.ok(
          revokedEntry,
          `seeded revoked exception surfaces on the timeout doc; ` +
            `additionalErrors titles: ${JSON.stringify(
              additionalErrors.map((e) => e?.title),
            )}`,
        );
        assert.ok(
          revokedEntry?.message?.includes('whitepaper-class bug'),
          `revoked entry preserves the actionable exception message; got: ${revokedEntry?.message}`,
        );
        let revokedStack: unknown = revokedEntry?.stack;
        assert.ok(
          typeof revokedStack === 'string'
            ? revokedStack.includes('UncaughtExceptionRevoked')
            : false,
          `revoked entry stack uses the UncaughtExceptionRevoked header; got: ${revokedStack}`,
        );
      });

      test('card prerender surfaces unhandled promise rejection without timing out', async function (assert) {
        let cardURL = `${realmURL}rejects.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        assert.strictEqual(
          result.response.error?.error.status,
          500,
          'unhandled rejection surfaces as 500',
        );
        assert.ok(
          result.response.error?.error.message?.includes('reject boom'),
          `unhandled rejection message includes thrown message, got: ${result.response.error?.error.message}`,
        );
        assert.false(
          result.pool.timedOut,
          'unhandled rejection should not be mistaken for timeout',
        );
        assert.true(
          result.pool.evicted,
          'unhandled rejection evicts prerender page to recover clean state',
        );
      });

      test('card prerender renders a card whose ResizeObserver resizes what it observes', async function (assert) {
        let cardURL = `${realmURL}resize-observer-loop.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.notOk(
          result.response.error,
          `ResizeObserver loop notice is not a render error, got: ${result.response.error?.error.message}`,
        );
        assert.ok(
          /<div(?=[^>]*class="resize-loop)(?=[^>]*style="height:\s*\d+px)/.test(
            result.response.isolatedHTML ?? '',
          ),
          `the observer resized its element before capture, got: ${result.response.isolatedHTML}`,
        );
        assert.false(
          result.pool.evicted,
          'the page is not evicted as unusable',
        );
      });

      test('card prerender detects DOM desync when Glimmer binding never flips to ready', async function (assert) {
        // The desync-repro fixture renders successfully but forces the
        // [data-prerender-status] attribute back to "loading" every time
        // Glimmer tries to flip it — the same end-state produced in
        // production when a template throws and the runloop swallows the
        // exception with no JS event firing. The desync detector should
        // spot model.status=ready vs DOM=loading after Backburner's
        // flush window and write the terminal state directly. The
        // fixture also calls console.error; puppeteer's CDP capture
        // preserves a stack trace on that console message so the error
        // doc lands with a lead back at the offending module.
        let cardURL = `${realmURL}desync-repro.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(
          result.response.error,
          'desync detector produces an error doc',
        );
        assert.strictEqual(
          result.response.error?.error.title,
          'Render binding desync',
          'error title names the desync class',
        );
        assert.strictEqual(
          result.response.error?.error.status,
          500,
          'desync surfaces as 500',
        );
        assert.ok(
          result.response.error?.error.message
            ?.toLowerCase()
            .includes('ember rendering error'),
          `desync message names the failure class (Ember rendering error), got: ${result.response.error?.error.message}`,
        );
        assert.ok(
          result.response.error?.error.message
            ?.toLowerCase()
            .includes('additional errors'),
          `desync message points users at the Additional Errors section, got: ${result.response.error?.error.message}`,
        );
        // Desync IS the signal that the runloop stopped advancing this
        // card's render — Glimmer's binding never landed. The page is
        // carrying a half-finished render tree, so the pool must evict
        // it; reusing would bleed the broken state into the next render.
        assert.true(
          result.pool.evicted,
          'desync signals a dead runloop — page is evicted',
        );
        assert.false(
          result.pool.timedOut,
          'desync detector fires well before cardRenderTimeout',
        );

        // The desync detector carries very little context on its own —
        // the real lead is the console.error(s) the page logged while
        // the render was in-flight, which the render-runner appends to
        // additionalErrors with their CDP-reported stack frames.
        let additionalErrors =
          result.response.error?.error.additionalErrors ?? [];
        let consoleEntry = additionalErrors.find(
          (error: any) =>
            typeof error?.message === 'string' &&
            error.message.includes('desync-repro'),
        ) as { message?: string; stack?: string } | undefined;
        assert.ok(
          consoleEntry,
          `console error message is captured in additionalErrors, got: ${JSON.stringify(additionalErrors)}`,
        );
        // Stack is best-effort: puppeteer's CDP stackTrace() doesn't
        // fire reliably for every console.error site, and when it does
        // the frames point at bundled chunk.js URLs (no source maps at
        // capture time). Verify only that a non-empty stack round-trips
        // into the error doc when one was attached.
        if (typeof consoleEntry?.stack === 'string') {
          assert.ok(
            consoleEntry.stack.length > 0,
            `captured console error stack is non-empty when present, got: ${consoleEntry.stack}`,
          );
        }
      });

      test('card prerender surfaces RSVP rejection without timing out', async function (assert) {
        let cardURL = `${realmURL}rsvp-rejects.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports RSVP rejection');
        assert.strictEqual(
          result.response.error?.error.status,
          500,
          'RSVP rejection surfaces as 500',
        );
        assert.ok(
          result.response.error?.error.message?.includes('rsvp boom'),
          `RSVP rejection message includes thrown message, got: ${result.response.error?.error.message}`,
        );
        assert.false(
          result.pool.timedOut,
          'RSVP rejection should not be mistaken for timeout',
        );
        assert.true(
          result.pool.evicted,
          'RSVP rejection evicts prerender page to recover clean state',
        );
      });

      test('card prerender surfaces errors thrown before the render model hook', async function (assert) {
        let originalGetPage = PagePool.prototype.getPage;
        try {
          PagePool.prototype.getPage = async function (
            this: PagePool,
            realm: string,
          ) {
            let pageInfo = await originalGetPage.call(this, realm);
            let page = pageInfo.page as any;
            let originalEvaluate = page?.evaluate?.bind(page);
            if (originalEvaluate) {
              let injected = false;
              page.evaluate = async (...args: any[]) => {
                if (!injected) {
                  injected = true;
                  await originalEvaluate(() => {
                    // Vite builds the host as pure ESM with no AMD registry;
                    // reach the render route class via the Ember
                    // ApplicationInstance exposed by the
                    // export-application-global instance-initializer.
                    let appInstance = (window as any)['@cardstack/host'];
                    let RenderRouteClass =
                      appInstance?.factoryFor?.('route:render')?.class;
                    if (!RenderRouteClass?.prototype) {
                      throw new Error(
                        'render route class not found for injection',
                      );
                    }
                    let originalBeforeModel =
                      RenderRouteClass.prototype.beforeModel;
                    RenderRouteClass.prototype.beforeModel = async function (
                      ...bmArgs: any[]
                    ) {
                      if (originalBeforeModel) {
                        await originalBeforeModel.apply(this, bmArgs as any);
                      }
                      RenderRouteClass.prototype.beforeModel =
                        originalBeforeModel;
                      throw new Error('boom before model');
                    };
                  });
                }
                return originalEvaluate(...args);
              };
            }
            return { ...pageInfo, page };
          };

          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: `${realmURL}1.json`,
            auth: auth(),
          });

          assert.ok(result.response.error, 'prerender reports error');
          assert.ok(
            result.response.error?.error.message?.includes('boom before model'),
            'captures error thrown before model hook',
          );
          assert.true(
            result.pool.evicted,
            'pre-model error evicts prerender page for clean state',
          );
          assert.true(
            (result.response.error as any)?.evict,
            'error payload flags eviction',
          );
          assert.false(result.pool.timedOut, 'error is not treated as timeout');
          let errorDeps = result.response.error?.error.deps;
          assert.notStrictEqual(
            errorDeps,
            null,
            'pre-model short-circuit error includes non-null deps',
          );
          let deps = errorDeps ?? [];
          assert.true(
            Array.isArray(deps),
            'pre-model short-circuit deps are an array',
          );
          assert.true(
            [`${realmURL}1.json`, `${realmURL}1`].some((dep) =>
              deps.includes(dep),
            ),
            `pre-model fallback error includes dep context from transition params (deps: ${JSON.stringify(deps)})`,
          );
        } finally {
          PagePool.prototype.getPage = originalGetPage;
        }
      });

      // CS-11024: a card whose module throws synchronously during
      // evaluation drives the route-error path. data-prerender-status='error'
      // used to be lifted before the render.error template populated the
      // <pre data-prerender-error>, letting the prerender server capture an
      // empty payload and synthesize "invalid error payload". The fix
      // defers the status flip to afterRender so the captured error is the
      // actual underlying throw.
      test('card prerender surfaces module-evaluation throw via the error route', async function (assert) {
        let cardURL = `${realmURL}eval-throw.json`;

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.ok(result.response.error, 'prerender reports error');
        let message = result.response.error?.error.message ?? '';
        assert.true(
          message.includes('module-eval-throw'),
          `error surfaces actual underlying throw, got: ${message}`,
        );
        assert.false(
          /returned an invalid error payload/.test(message),
          `error is not the synthesized "invalid error payload" fallback (got: ${message})`,
        );
        assert.false(
          result.pool.timedOut,
          'module-evaluation throw is not treated as timeout',
        );
      });

      test('card prerender resolves query fallback via per-URL GETs and renders nested relationships', async function (assert) {
        const cardURL = `${realmURL}directory-ops`;
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();
        let delayedSearchPatch = installDelayedRuntimeRealmSearchPatch(150);
        try {
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: cardURL,
            auth: auth(),
          });

          assert.notOk(result.response.error, 'prerender succeeds');
          // Source-mode instance loads (the prerender's contract) leave
          // `relationships.{queryField}.data` empty in every fetched
          // doc, so each query-backed field still fires a live
          // `_federated-search` to populate. The PR's win lands on the
          // *response side*: each search returns `data` + IDs but stops
          // short of expanding the linked resources into `included[]`,
          // so per-search payloads drop by ~10-60×. Track the search
          // count to guard against a regression in either direction.
          assert.true(
            delayedSearchPatch.getRequestCount() > 0,
            `prerender ran query-backed fallback _search calls (raw-source mode does not carry pre-resolved IDs): count=${delayedSearchPatch.getRequestCount()}`,
          );

          let isolatedHTML = cleanWhiteSpace(
            result.response.isolatedHTML ?? '',
          );
          assert.ok(
            /data-test-staff-name[^>]*>\s*Bob\s*</.test(isolatedHTML),
            `isolated html includes query results: ${isolatedHTML}`,
          );
          assert.ok(
            /data-test-staff-manager[^>]*>\s*Alice\s*</.test(isolatedHTML),
            `isolated html includes lazy relationship from query result: ${isolatedHTML}`,
          );
          assert.ok(
            /data-test-staff-report[^>]*>\s*Eve/.test(isolatedHTML),
            `isolated html includes nested query results: ${isolatedHTML}`,
          );
          assert.ok(
            /data-test-staff-report-manager[^>]*>\s*Bob\s*</.test(isolatedHTML),
            `isolated html includes nested relationship loads: ${isolatedHTML}`,
          );
          assert.ok(
            /id="heroGridPlane"/.test(isolatedHTML),
            `isolated html includes hero grid container: ${isolatedHTML}`,
          );
          let heroMiniCards =
            isolatedHTML.match(/class="hero-mini-card"/g) ?? [];
          assert.ok(
            heroMiniCards.length >= 3,
            `isolated html includes hero mini cards from query and nested query loads: ${isolatedHTML}`,
          );

          // Query-backed relationships are never captured in the search doc:
          // they can't be invalidated when their matching cards change, so an
          // indexed copy would go stale. The search doc is generated from the
          // field definitions, so a card's custom queryableValue does not inject
          // them either. The query field's results still render (asserted above)
          // and the host re-resolves them at view time.
          assert.strictEqual(
            result.response.searchDoc?.staff,
            undefined,
            'query-backed field is not captured in the search doc',
          );
        } finally {
          await realmServerPatch.restore();
          delayedSearchPatch.restore();
        }
      });

      test('module prerender evicts pooled page on timeout', async function (assert) {
        const moduleURL = `${realmURL}person.gts`;

        let first = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: moduleURL,
          auth: auth(),
        });
        assert.false(first.pool.reused, 'initial module render not reused');
        assert.false(first.pool.evicted, 'initial module render not evicted');

        let timedOut = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: moduleURL,
          auth: auth(),
          opts: { timeoutMs: 1, simulateTimeoutMs: 25 },
        });

        assert.strictEqual(
          timedOut.response.status,
          'error',
          'timeout returns error response',
        );
        assert.strictEqual(
          timedOut.response.error?.error.title,
          'Render timeout',
          'timeout surfaces render timeout title',
        );
        assert.strictEqual(
          timedOut.response.error?.error.status,
          504,
          'timeout surfaces 504 status',
        );
        assert.true(timedOut.pool.timedOut, 'timeout flagged on pool');
        assert.true(timedOut.pool.evicted, 'pool evicted after timeout');
        assert.notStrictEqual(
          timedOut.pool.pageId,
          'unknown',
          'timeout retains page identifier',
        );

        // The timeout error must carry the structured diagnostics
        // block so operators can classify the stall. Diagnostics
        // live on `response.meta.diagnostics` (the consolidated
        // channel — the indexer reads from there and persists into
        // `boxel_index.diagnostics`, mirroring to
        // `error_doc.diagnostics` at write time for UI compat).
        let diagnostics = (timedOut.response as any)?.meta?.diagnostics;
        assert.strictEqual(
          typeof diagnostics,
          'object',
          'timeout error includes diagnostics object',
        );
        assert.notStrictEqual(diagnostics, null, 'diagnostics is not null');
        assert.strictEqual(
          typeof diagnostics?.launchMs,
          'number',
          'diagnostics.launchMs is populated by server-side enrichment',
        );
        let waitsShape =
          typeof diagnostics?.waits?.semaphoreMs === 'number' &&
          typeof diagnostics?.waits?.admissionMs === 'number' &&
          typeof diagnostics?.waits?.tabQueueMs === 'number' &&
          typeof diagnostics?.waits?.tabStartupMs === 'number';
        assert.true(
          waitsShape,
          'diagnostics.waits carries per-stage breakdown',
        );
        assert.strictEqual(
          typeof diagnostics?.renderElapsedMs,
          'number',
          'diagnostics.renderElapsedMs is populated',
        );
        assert.strictEqual(
          typeof diagnostics?.totalElapsedMs,
          'number',
          'diagnostics.totalElapsedMs is populated',
        );
        // Note: diagnostics.requestId is only populated on the HTTP
        // path (prerender-app stamps it from x-boxel-prerender-request-id).
        // The in-process Prerenderer call used by this test doesn't
        // have one, so we don't assert it here. See the separate
        // prerender-server-test for the HTTP-path requestId coverage.
        // Host-side fields (recentModuleEvaluations / cardDocsInFlight
        // / queryLoadsInFlight) are also best-effort: the withTimeout
        // capture at `timeoutMs:1` races the page teardown, so the
        // page may already be closed by the time we attempt the
        // diagnostic page.evaluate(). When present, their shape must
        // be { url, ms } — when absent, the server-side timings
        // above are sufficient to classify the stall as a timeout.
        let moduleEvals = diagnostics?.recentModuleEvaluations;
        if (Array.isArray(moduleEvals) && moduleEvals.length > 0) {
          let allShaped = moduleEvals.every(
            (e: any) => typeof e?.url === 'string' && typeof e?.ms === 'number',
          );
          assert.true(
            allShaped,
            `diagnostics.recentModuleEvaluations entries carry { url, ms }`,
          );
        }

        let afterTimeout = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: moduleURL,
          auth: auth(),
        });
        assert.false(
          afterTimeout.pool.reused,
          'timeout eviction prevents reuse on next render',
        );
        assert.false(
          afterTimeout.pool.evicted,
          'no eviction on recovery render',
        );
        assert.false(afterTimeout.pool.timedOut, 'no timeout after recovery');
        assert.strictEqual(
          afterTimeout.response.status,
          'ready',
          'subsequent render succeeds',
        );
      });

      test('card prerender timeout surfaces query-field and linked-field load timings in diagnostics', async function (assert) {
        // CS-10872: exercise a card render that depends on a
        // `linksToMany` query field (which itself fans out into
        // per-row `linksTo` loads). We slow the server-side search
        // enough that a tight render timeout catches the render with
        // a pending query-field load and/or its linked-field loads.
        // The assertions below require the diagnostics to name the
        // individual query and linked-field URLs, not just a count.
        const cardURL = `${realmURL}directory-ops`;
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();
        let delayedSearchPatch = installDelayedRuntimeRealmSearchPatch(8_000);
        try {
          let result = await prerenderer.prerenderVisit({
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: cardURL,
            auth: auth(),
            renderOptions: { cardRender: true },
            opts: { timeoutMs: 2_000 },
          });

          let timeoutError =
            (result.response.card?.error as any) ??
            (result.response.pageUnusableError as any);
          assert.ok(
            timeoutError,
            'timed-out card render surfaces a RenderError',
          );
          assert.strictEqual(
            timeoutError?.error?.title,
            'Render timeout',
            'error title is "Render timeout"',
          );

          // Diagnostics live on `response.meta.diagnostics` — the
          // consolidated channel the indexer reads from and persists
          // onto `boxel_index.diagnostics` (mirrored to
          // `error_doc.diagnostics` for UI compat).
          let diagnostics = (result.response as any)?.meta?.diagnostics;
          assert.strictEqual(
            typeof diagnostics,
            'object',
            'timeout error carries diagnostics block',
          );
          assert.notStrictEqual(diagnostics, null, 'diagnostics is not null');

          // Server-side launch / render breakdown must always be present.
          assert.strictEqual(
            typeof diagnostics?.launchMs,
            'number',
            'diagnostics.launchMs populated',
          );
          let waitsShape =
            typeof diagnostics?.waits?.semaphoreMs === 'number' &&
            typeof diagnostics?.waits?.admissionMs === 'number' &&
            typeof diagnostics?.waits?.tabQueueMs === 'number' &&
            typeof diagnostics?.waits?.tabStartupMs === 'number';
          assert.true(waitsShape, 'diagnostics.waits breakdown populated');
          assert.strictEqual(
            typeof diagnostics?.renderElapsedMs,
            'number',
            'diagnostics.renderElapsedMs populated',
          );

          // Render-stage breadcrumb: we got past route setup, so the
          // stage should name *something* from buildModel:* or later.
          assert.strictEqual(
            typeof diagnostics?.renderStage,
            'string',
            `diagnostics.renderStage populated (got ${JSON.stringify(
              diagnostics?.renderStage,
            )})`,
          );

          // The core assertion: the in-flight OR recent query-load
          // list must name at least one entry. Whether it's still
          // pending or just completed depends on exact timing of the
          // delayed search vs. the 2s timeout, so we accept either.
          let queryLoads: Array<Record<string, unknown>> = [
            ...(Array.isArray(diagnostics?.queryLoadsInFlight)
              ? diagnostics.queryLoadsInFlight
              : []),
            ...(Array.isArray(diagnostics?.recentQueryLoads)
              ? diagnostics.recentQueryLoads
              : []),
          ];
          assert.true(
            queryLoads.length > 0,
            `diagnostics surface at least one query load (in-flight or recent): ${JSON.stringify(
              diagnostics,
            )}`,
          );
          // Every tracked query load should be tagged with a source
          // string (SearchResource annotates seed/search/live-refresh).
          let allTagged = queryLoads.every((entry) => {
            let meta = (entry as any)?.meta ?? entry;
            return typeof meta?.source === 'string';
          });
          assert.true(
            allTagged,
            'each query load entry is tagged with a `source` identifier',
          );

          // Loader must have recorded at least one module evaluation
          // for the directory-query module (or its dependencies). The
          // history is bounded and captures Glimmer-compile cost.
          let moduleEvals = diagnostics?.recentModuleEvaluations;
          let moduleEvalsShape =
            Array.isArray(moduleEvals) &&
            moduleEvals.length > 0 &&
            moduleEvals.every(
              (e: any) =>
                typeof e?.url === 'string' && typeof e?.ms === 'number',
            );
          assert.true(
            moduleEvalsShape,
            'diagnostics.recentModuleEvaluations names compiled modules with ms timings',
          );
        } finally {
          await realmServerPatch.restore();
          delayedSearchPatch.restore();
        }
      });

      test('file prerender returns extracted metadata', async function (assert) {
        const fileURL = `${realmURL}notes.txt`;

        let result = await prerenderFileExtract(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: fileURL,
          auth: auth(),
          renderOptions: { fileExtract: true },
        });

        assert.strictEqual(
          result.response.status,
          'ready',
          'file extract reports ready',
        );
        assert.strictEqual(
          result.response.searchDoc?.name,
          'notes.txt',
          'search doc includes name',
        );
        assert.ok(
          result.response.deps.includes(`${baseRealmRRI}card-api`),
          'deps include base card-api module (where FileDef is defined)',
        );
        assert.notOk(
          result.response.deps.includes(fileURL),
          'deps exclude the file url itself',
        );
      });
    });
  }

  function defineRuntimeDepsResetTests() {
    module('runtime deps reset', function (hooks) {
      let realmURL = 'http://127.0.0.1:4457/test/';
      let prerenderServerURL = new URL(realmURL).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {
        [realmURL]: ['read', 'write', 'realm-owner'],
      };
      let prerenderer: Prerenderer;
      let auth = () => {
        let sessions = JSON.parse(
          testCreatePrerenderAuth(testUserId, permissions),
        ) as Record<string, string>;
        let token = sessions[realmURL];
        if (token) {
          sessions[new URL(realmURL).origin + '/'] = token;
        }
        return JSON.stringify(sessions);
      };

      hooks.before(async () => {
        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: prerenderServerURL,
        });
      });

      hooks.after(async () => {
        await prerenderer.stop();
      });

      hooks.beforeEach(async () => {
        await prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: realmURL,
        });
      });

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL,
            permissions: {
              '*': ['read'],
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'person.gts': `
                import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
                export class Person extends CardDef {
                  static displayName = "Person";
                  @field name = contains(StringField);
                  static isolated = class extends Component<typeof this> {
                    <template>{{@model.name}}</template>
                  }
                }
              `,
              'dep-reset-consumer.gts': `
                import { CardDef, field, linksTo, Component } from '@cardstack/base/card-api';
                import { Person } from './person';
                export class DepResetConsumer extends CardDef {
                  static displayName = 'Dep Reset Consumer';
                  @field friend = linksTo(() => Person);
                  static isolated = class extends Component<typeof this> {
                    <template><@fields.friend/></template>
                  }
                }
              `,
              'dep-reset-consumer-a.json': {
                data: {
                  relationships: {
                    friend: {
                      links: {
                        self: './dep-reset-friend-a',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dep-reset-consumer'),
                      name: 'DepResetConsumer',
                    },
                  },
                },
              },
              'dep-reset-consumer-b.json': {
                data: {
                  relationships: {
                    friend: {
                      links: {
                        self: './dep-reset-friend-b',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dep-reset-consumer'),
                      name: 'DepResetConsumer',
                    },
                  },
                },
              },
              'dep-reset-friend-a.json': {
                data: {
                  attributes: {
                    name: 'Friend A',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./person'),
                      name: 'Person',
                    },
                  },
                },
              },
              'dep-reset-friend-b.json': {
                data: {
                  attributes: {
                    name: 'Friend B',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./person'),
                      name: 'Person',
                    },
                  },
                },
              },
            },
          },
        ],
        onRealmSetup() {
          permissions = {
            [realmURL]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      test('resets runtime deps between consecutive prerenders', async function (assert) {
        let first = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}dep-reset-consumer-a`,
          auth: auth(),
        });
        let firstDeps = first.response.deps ?? [];
        assert.true(
          firstDeps.includes(`${realmURL}dep-reset-friend-a.json`),
          'first prerender includes first relationship target',
        );

        let second = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}dep-reset-consumer-b`,
          auth: auth(),
        });
        let secondDeps = second.response.deps ?? [];
        assert.true(
          secondDeps.includes(`${realmURL}dep-reset-friend-b.json`),
          'second prerender includes second relationship target',
        );
        assert.false(
          secondDeps.includes(`${realmURL}dep-reset-friend-a.json`),
          'second prerender deps do not leak first prerender relationship target',
        );
      });
    });
  }

  function defineLivePrerenderedSearchFallbackTests() {
    module('live prerendered search fallback', function (hooks) {
      let realmURL = 'http://127.0.0.1:4456/test/';
      let prerenderServerURL = new URL(realmURL).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {
        [realmURL]: ['read', 'write', 'realm-owner'],
      };
      let prerenderer: Prerenderer;
      let dbAdapter: any;
      let auth = () => {
        let sessions = JSON.parse(
          testCreatePrerenderAuth(testUserId, permissions),
        ) as Record<string, string>;
        let token = sessions[realmURL];
        if (token) {
          sessions[new URL(realmURL).origin + '/'] = token;
        }
        return JSON.stringify(sessions);
      };

      hooks.before(async () => {
        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: prerenderServerURL,
        });
      });

      hooks.after(async () => {
        await prerenderer.stop();
      });

      hooks.beforeEach(async () => {
        await prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: realmURL,
        });
      });

      async function overrideIndexedIsolatedHTML(url: string, html: string) {
        let alternate = url.endsWith('.json')
          ? url.replace(/\.json$/, '')
          : `${url}.json`;
        // The isolated-HTML injection reads from prerendered_html.
        await dbAdapter.execute(
          `UPDATE prerendered_html SET isolated_html = $1 WHERE url = $2 OR url = $3`,
          { bind: [html, url, alternate] },
        );
      }

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL,
            permissions: {
              '*': ['read'],
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'card-search.gts': `
              import { CardDef, Component, field, contains, StringField } from '@cardstack/base/card-api';

              export class CardSearchResult extends CardDef {
                static displayName = 'Card Search Result';
                @field label = contains(StringField);
                static fitted = class extends Component<typeof this> {
                  <template>
                    <div class="card-search-result-sentinel" data-test-card-result-value>{{@model.label}}</div>
                    <style scoped>
                      .card-search-result-sentinel { border-top: 4px solid rgb(7, 8, 9); }
                    </style>
                  </template>
                };
                static embedded = this.fitted;
                static isolated = this.fitted;
              }

              export class CardSearchInner extends CardDef {
                static displayName = 'Card Search Inner';
                static isolated = class extends Component<typeof this> {
                  get query() {
                    return {
                      filter: {
                        'item.on': {
                          module: new URL('./card-search', import.meta.url).href,
                          name: 'CardSearchResult',
                        },
                      },
                      realms: [new URL('./', import.meta.url).href],
                    };
                  }

                  <template>
                    <div data-test-card-search-host-ran>host ran</div>
                    {{#if @context.searchResultsComponent}}
                      <@context.searchResultsComponent @query={{this.query}} @mode='none' />
                    {{else}}
                      <div data-test-card-search-component-missing>missing</div>
                    {{/if}}
                  </template>
                };
              }
            `,
              'card-search-inner.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./card-search'),
                      name: 'CardSearchInner',
                    },
                  },
                },
              },
              'card-search-result-1.json': {
                data: {
                  attributes: {
                    label: 'CARD_RESULT_VALUE',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./card-search'),
                      name: 'CardSearchResult',
                    },
                  },
                },
              },
              'file-search.gts': `
              import { CardDef, Component } from '@cardstack/base/card-api';
              import { rri } from '@cardstack/runtime-common';

              export class FileSearchInner extends CardDef {
                static displayName = 'File Search Inner';
                static isolated = class extends Component<typeof this> {
                  get realmHref() {
                    let id = this.args.model?.id;
                    if (!id) {
                      return '';
                    }
                    return new URL('.', id).href;
                  }

                  get query() {
                    return {
                      filter: {
                        'item.on': {
                          module: rri('@cardstack/base/card-api'),
                          name: 'FileDef',
                        },
                      },
                      realms: [new URL('./', import.meta.url).href],
                    };
                  }

                  <template>
                    <div data-test-file-search-host-ran>File Host ran</div>
                    {{#if @context.searchResultsComponent}}
                      <@context.searchResultsComponent @query={{this.query}} @mode='none' />
                    {{else}}
                      <div data-test-file-search-component-missing>missing</div>
                    {{/if}}
                  </template>
                };
              }
            `,
              'file-search-inner.json': {
                data: {
                  meta: {
                    adoptsFrom: {
                      module: rri('./file-search'),
                      name: 'FileSearchInner',
                    },
                  },
                },
              },
              'hello.md': '# Hello from FileDef content',
            },
          },
        ],
        onRealmSetup({ dbAdapter: setupDbAdapter }) {
          dbAdapter = setupDbAdapter;
          permissions = {
            [realmURL]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      test('search prerenders the live rendered result, beating stale indexed HTML and keeping its unique scoped CSS', async function (assert) {
        const cardURL = `${realmURL}card-search-inner`;
        const sentinel = 'SENTINEL_STALE_CARD_HTML';
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();

        try {
          let indexedRows = await dbAdapter.execute(
            `SELECT url FROM boxel_index WHERE url LIKE $1 ORDER BY url`,
            { bind: [`${realmURL}%card-search%`] },
          );
          assert.ok(
            indexedRows.length > 0,
            `expected indexed rows for card-search fixtures, got: ${JSON.stringify(indexedRows)}`,
          );

          // Plant a stale indexed rendering for the result so a live win is
          // observable: the prerendered search must re-render the result from
          // its card+source, not echo this indexed HTML.
          await overrideIndexedIsolatedHTML(
            `${realmURL}card-search-result-1`,
            `<div data-test-stale-card-html>${sentinel}</div>`,
          );

          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: cardURL,
            auth: auth(),
          });

          assert.notOk(result.response.error, 'prerender succeeds');
          let isolatedHTML = cleanWhiteSpace(
            result.response.isolatedHTML ?? '',
          );

          assert.ok(
            isolatedHTML.includes('CARD_RESULT_VALUE'),
            `isolated html includes the live result value: ${isolatedHTML}`,
          );
          assert.notOk(
            isolatedHTML.includes(sentinel),
            `isolated html does not include the stale indexed sentinel: ${isolatedHTML}`,
          );
          assert.ok(
            isolatedHTML.includes('card-search-result-sentinel'),
            `isolated html includes the result's unique css class: ${isolatedHTML}`,
          );
          assert.ok(
            /card-search-result-sentinel[^>]*data-scopedcss-[a-f0-9]{10}-[a-f0-9]{10}/.test(
              isolatedHTML,
            ),
            `isolated html keeps the scoped css marker on the live result: ${isolatedHTML}`,
          );
        } finally {
          await realmServerPatch.restore();
        }
      });

      test('search prerenders a FileDef result and renders live over stale indexed HTML', async function (assert) {
        const cardURL = `${realmURL}file-search-inner`;
        const sentinel = 'SENTINEL_STALE_FILE_HTML';
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();

        try {
          // Diagnostic: confirm the file is indexed so an empty result set
          // localizes to the prerender search path, not a missing index row.
          let fileRows = await dbAdapter.execute(
            `SELECT url FROM boxel_index WHERE url LIKE $1 ORDER BY url`,
            { bind: [`${realmURL}%hello.md%`] },
          );
          assert.ok(
            fileRows.length > 0,
            `expected an indexed row for hello.md, got: ${JSON.stringify(fileRows)}`,
          );

          await overrideIndexedIsolatedHTML(
            `${realmURL}hello.md`,
            `<article data-test-stale-file-html>${sentinel}</article>`,
          );

          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: cardURL,
            auth: auth(),
          });

          assert.notOk(result.response.error, 'prerender succeeds');
          let isolatedHTML = cleanWhiteSpace(
            result.response.isolatedHTML ?? '',
          );

          // The per-result wrapper is `data-test-search-result={{entry.id}}`, so
          // the file's URL appearing proves a file entry was surfaced (and not
          // the empty result list a dropped file would leave).
          assert.ok(
            isolatedHTML.includes('hello.md'),
            `isolated html surfaces the FileDef result identity: ${isolatedHTML}`,
          );
          assert.notOk(
            isolatedHTML.includes(sentinel),
            `isolated html does not include the stale file sentinel: ${isolatedHTML}`,
          );
        } finally {
          await realmServerPatch.restore();
        }
      });

      test('a card rendering the @context.searchResultsComponent prerenders with its results present, not an empty list', async function (assert) {
        // The search resource registers its in-flight fetch with the render
        // store's readiness signal, so the /render settle loop waits for results
        // before HTML capture. Without that wiring the search resolves only
        // after capture and the prerendered html shows an empty result list —
        // the bug this test guards. Driven through the real prerenderer (the
        // host test harness can't cover the /render route).
        const cardURL = `${realmURL}card-search-inner`;
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();

        try {
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL,
            realm: realmURL,
            url: cardURL,
            auth: auth(),
          });

          assert.notOk(
            result.response.error,
            `prerender succeeds: ${JSON.stringify(result.response.error)}`,
          );
          let isolatedHTML = cleanWhiteSpace(
            result.response.isolatedHTML ?? '',
          );

          assert.ok(
            isolatedHTML.includes('data-test-card-search-host-ran'),
            `the host template ran: ${isolatedHTML}`,
          );
          assert.notOk(
            isolatedHTML.includes('data-test-card-search-component-missing'),
            'the searchResultsComponent is provided in the render context',
          );
          assert.ok(
            isolatedHTML.includes('CARD_RESULT_VALUE'),
            `prerendered html includes the search result — the /render settle loop waited for the search before HTML capture: ${isolatedHTML}`,
          );
        } finally {
          await realmServerPatch.restore();
        }
      });
    });
  }

  module('prerender - non-mutating tests', function () {
    defineNonMutatingRunnerTests();
    defineRuntimeDepsResetTests();
    defineLivePrerenderedSearchFallbackTests();
    defineNonMutatingStaticTests();
  });

  module('prerender - permissioned auth failures', function (hooks) {
    let providerRealmURL = 'http://127.0.0.1:4451/test/';
    let consumerRealmURL = 'http://127.0.0.1:4452/test/';
    let prerenderServerURL = new URL(consumerRealmURL).origin;
    let testUserId = '@user1:localhost';
    let permissions: RealmPermissions = {};
    let indexingReady: Promise<void> = Promise.resolve();
    let prerenderer: Prerenderer;
    let auth = () => testCreatePrerenderAuth(testUserId, permissions);

    hooks.before(async () => {
      prerenderer = getPrerendererForTesting({
        maxPages: 2,
        serverURL: prerenderServerURL,
      });
    });

    hooks.after(async () => {
      await prerenderer.stop();
    });

    hooks.beforeEach(async function () {
      await indexingReady;
      permissions = {
        [consumerRealmURL]: ['read', 'write', 'realm-owner'],
      };
    });

    hooks.afterEach(async () => {
      await Promise.all([
        prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: providerRealmURL,
        }),
        prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: consumerRealmURL,
        }),
      ]);
    });

    setupPermissionedRealmsCached(hooks, {
      mode: 'before',
      realms: [
        {
          realmURL: providerRealmURL,
          permissions: {
            // consumer's matrix user is not authorized to read
            nobody: ['read', 'write'],
          },
          fileSystem: {
            'article.gts': `
              import { contains, field, CardDef } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              export class Article extends CardDef {
                @field title = contains(StringField);
              }
            `,
            'secret.json': {
              data: {
                attributes: {
                  cardTitle: 'Top Secret',
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./article'),
                    name: 'Article',
                  },
                },
              },
            },
            'secret.txt': 'Top Secret file',
          },
        },
        {
          realmURL: consumerRealmURL,
          permissions: {
            '*': ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            'website.gts': `
              import { contains, field, CardDef, linksTo } from "@cardstack/base/card-api";
              import { Article } from "${providerRealmURL}article" // importing from another realm;
              export class Website extends CardDef {
                @field linkedArticle = linksTo(Article);
              }
            `,
            'website-1.json': {
              data: {
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: rri('./website'),
                    name: 'Website',
                  },
                },
              },
            },
            'auth-proxy.gts': `
              import { contains, field, CardDef, linksTo, Component } from "@cardstack/base/card-api";
              import StringField from "@cardstack/base/string";
              import { bxl, jq } from "@cardstack/bxl";
              // define a local stand-in type so the consumer realm doesn't need to import provider modules
              export class RemoteArticle extends CardDef {
                @field title = contains(StringField);
              }
              export class AuthProxy extends CardDef {
                @field linkedArticle = linksTo(RemoteArticle);
                @field articleTitle = contains(StringField, {
                  computeVia: bxl(jq\`.linkedArticle.title\`),
                });
                static isolated = class extends Component<typeof this> {
                  <template>
                    <@fields.articleTitle />
                  </template>
                }
              }
            `,
            'auth-proxy-1.json': {
              data: {
                attributes: {},
                relationships: {
                  linkedArticle: {
                    links: {
                      self: `${providerRealmURL}secret`,
                    },
                  },
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./auth-proxy'),
                    name: 'AuthProxy',
                  },
                },
              },
            },
          },
        },
      ],
      onRealmSetup({ realms }) {
        indexingReady = Promise.all(
          realms.map(({ realm }) => realm.indexing()),
        ).then(() => undefined);
        permissions = {
          [consumerRealmURL]: ['read', 'write', 'realm-owner'],
        };
      },
    });

    test('module prerender surfaces auth error without timing out', async function (assert) {
      const moduleURL = `${consumerRealmURL}website.gts`;

      let result = await prerenderer.prerenderModule({
        affinityType: 'realm',
        affinityValue: consumerRealmURL,
        realm: consumerRealmURL,
        url: moduleURL,
        auth: auth(),
      });

      assert.ok(
        result.response.error,
        'auth failure returns an error response',
      );
      let status = result.response.error?.error.status;
      assert.strictEqual(status, 401, 'auth error status should be 401');
      assert.notStrictEqual(
        result.response.error?.error.title,
        'Render timeout',
        'auth failure is not reported as a timeout',
      );
      assert.false(
        result.pool.timedOut,
        'auth failure should not mark prerender as timed out',
      );
      assert.false(
        result.pool.evicted,
        'auth failure should not evict prerender page',
      );
    });

    test('file prerender surfaces auth error without timing out', async function (assert) {
      const fileURL = `${providerRealmURL}secret.txt`;

      let result = await prerenderFileExtract(prerenderer, {
        affinityType: 'realm',
        affinityValue: providerRealmURL,
        realm: providerRealmURL,
        url: fileURL,
        auth: auth(),
        renderOptions: { fileExtract: true },
      });

      assert.ok(
        result.response.error,
        'auth failure returns an error response',
      );
      let status = result.response.error?.error.status;
      assert.strictEqual(status, 401, 'auth error status should be 401');
      assert.notStrictEqual(
        result.response.error?.error.title,
        'Render timeout',
        'auth failure is not reported as a timeout',
      );
      assert.false(
        result.pool.timedOut,
        'auth failure should not mark prerender as timed out',
      );
      assert.false(
        result.pool.evicted,
        'auth failure should not evict prerender page',
      );
    });

    test('a file visit whose session has expired says so on the extract and the rendering', async function (assert) {
      // The HTML job keeps a file's last good rendering over a failure of the
      // render's own session, and reads that from the rendering's error.
      let createExpiredAuth = buildCreatePrerenderAuth(
        realmSecretSeed,
        undefined,
        undefined,
        { renderSessionLifetimeSeconds: () => -60 },
      );
      let { response } = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: providerRealmURL,
        realm: providerRealmURL,
        url: `${providerRealmURL}secret.txt`,
        auth: createExpiredAuth(
          testUserId,
          { [providerRealmURL]: ['read', 'realm-owner'] },
          { realmAuthority: true },
        ),
        visitType: 'prerender-html',
        renderOptions: {
          fileExtract: true,
          fileRender: true,
          fileDefCodeRef: FILEDEF_CODE_REF_BY_EXTENSION['.txt'],
          fileContentHash: 'content-hash',
          fileContentSize: 15,
        },
      });

      assert.strictEqual(response.fileExtract?.status, 'error');
      assert.true(response.fileExtract?.error?.error.sessionExpired);
      assert.strictEqual(response.fileRender?.error?.error.status, 401);
      assert.true(response.fileRender?.error?.error.sessionExpired);
    });

    test('card prerender surfaces auth error without timing out', async function (assert) {
      const cardURL = `${consumerRealmURL}auth-proxy-1`;

      let result = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: consumerRealmURL,
        realm: consumerRealmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.ok(
        result.response.error,
        'auth failure returns an error response',
      );
      let status = result.response.error?.error.status;
      assert.strictEqual(status, 401, 'auth error status should be 401');
      assert.notStrictEqual(
        result.response.error?.error.title,
        'Render timeout',
        'auth failure is not reported as a timeout',
      );
      assert.false(
        result.pool.timedOut,
        'auth failure should not mark prerender as timed out',
      );
      assert.false(
        result.pool.evicted,
        'auth failure should not evict prerender page',
      );
    });

    test('card prerender surfaces auth error from linked fetch', async function (assert) {
      const cardURL = `${consumerRealmURL}auth-proxy-1`;

      let result = await prerenderCard(prerenderer, {
        affinityType: 'realm',
        affinityValue: consumerRealmURL,
        realm: consumerRealmURL,
        url: cardURL,
        auth: auth(),
      });

      assert.ok(result.response.error, 'auth failure returns an error');
      assert.strictEqual(
        result.response.error?.error.status,
        401,
        'linked fetch auth error surfaces as 401',
      );
      assert.notStrictEqual(
        result.response.error?.error.title,
        'Render timeout',
        'auth failure not misreported as timeout',
      );
      assert.false(result.pool.timedOut, 'prerender did not time out');
    });

    test('a fused index visit mirrors an auth error onto the file half without a fallback transition', async function (assert) {
      const cardFileURL = `${providerRealmURL}secret.json`;

      let { response, pool } = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: providerRealmURL,
        realm: providerRealmURL,
        url: cardFileURL,
        auth: auth(),
        visitType: 'index',
        renderOptions: { cardRender: true, fileExtract: true },
      });

      assert.strictEqual(
        response.card?.error?.error.status,
        401,
        'card half carries the auth error',
      );
      assert.strictEqual(
        response.fileExtract?.status,
        'error',
        'file half is an error row',
      );
      assert.strictEqual(
        response.fileExtract?.error?.error.status,
        401,
        'file half mirrors the auth error',
      );
      // A fallback extract would hit the same auth wall, so none runs — the
      // file half is synthesized from the card error instead.
      assert.strictEqual(
        response.meta?.diagnostics?.indexRoutesMs?.file?.fileExtract,
        undefined,
        'no standalone extract transition runs on the auth path',
      );
      assert.false(pool.timedOut, 'auth failure is not reported as a timeout');
      assert.false(pool.evicted, 'auth failure does not evict the page');
    });
  });

  module('prerender - public query fallback', function (hooks) {
    let publicRealmURL = 'http://127.0.0.1:4454/test/';
    let prerenderServerURL = new URL(publicRealmURL).origin;
    let testUserId = '@user1:localhost';
    let permissions: RealmPermissions = {};
    let prerenderer: Prerenderer;
    let auth = () => testCreatePrerenderAuth(testUserId, permissions);

    hooks.before(async () => {
      prerenderer = getPrerendererForTesting({
        maxPages: 2,
        serverURL: prerenderServerURL,
      });
    });

    hooks.after(async () => {
      await prerenderer.stop();
    });

    hooks.beforeEach(function () {
      permissions = {
        [publicRealmURL]: ['read', 'write', 'realm-owner'],
      };
    });

    hooks.afterEach(async () => {
      await prerenderer.disposeAffinity({
        affinityType: 'realm',
        affinityValue: publicRealmURL,
      });
    });

    let makeQueryDirectoryFileSystem = () => ({
      'person.gts': `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class Person extends CardDef {
          @field name = contains(StringField);
        }
      `,
      'person-1.json': {
        data: {
          attributes: {
            name: 'Alpha',
          },
          meta: {
            adoptsFrom: {
              module: rri('./person'),
              name: 'Person',
            },
          },
        },
      },
      'person-2.json': {
        data: {
          attributes: {
            name: 'Beta',
          },
          meta: {
            adoptsFrom: {
              module: rri('./person'),
              name: 'Person',
            },
          },
        },
      },
      'query-directory.gts': `
        import { field, CardDef, Component, linksToMany } from "@cardstack/base/card-api";
        import { Person } from "./person";

        export class QueryDirectory extends CardDef {
          @field people = linksToMany(() => Person, {
            query: {
              filter: {
                eq: {
                  name: "Beta",
                },
              },
            },
          });

          static isolated = class extends Component<typeof this> {
            <template>
              <ul data-test-directory-people>
                {{#each @model.people as |person|}}
                  <li data-test-directory-person-name>{{person.name}}</li>
                {{/each}}
              </ul>
            </template>
          };
        }
      `,
      'query-directory-1.json': {
        data: {
          attributes: {},
          meta: {
            adoptsFrom: {
              module: rri('./query-directory'),
              name: 'QueryDirectory',
            },
          },
        },
      },
      'query-directory-proxy.gts': `
        import { field, CardDef, Component, linksTo } from "@cardstack/base/card-api";
        import { QueryDirectory } from "./query-directory";

        export class QueryDirectoryProxy extends CardDef {
          @field directory = linksTo(() => QueryDirectory);

          static isolated = class extends Component<typeof this> {
            <template>
              <@fields.directory @format="isolated" />
            </template>
          };
        }
      `,
      'query-directory-proxy-1.json': {
        data: {
          attributes: {},
          relationships: {
            directory: {
              links: {
                self: './query-directory-1',
              },
            },
          },
          meta: {
            adoptsFrom: {
              module: rri('./query-directory-proxy'),
              name: 'QueryDirectoryProxy',
            },
          },
        },
      },
    });

    setupPermissionedRealmsCached(hooks, {
      mode: 'before',
      realms: [
        {
          realmURL: publicRealmURL,
          permissions: {
            '*': ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            ...makeQueryDirectoryFileSystem(),
          },
        },
      ],
      onRealmSetup() {
        permissions = {
          [publicRealmURL]: ['read', 'write', 'realm-owner'],
        };
      },
    });

    test('card prerender in a public realm authorizes query fallback search for source-loaded linked cards', async function (assert) {
      const cardURL = `${publicRealmURL}query-directory-proxy-1.json`;
      let realmServerPatch =
        installRealmServerAssertOwnRealmServerBypassPatch();
      let delayedSearchPatch = installDelayedRuntimeRealmSearchPatch(150);
      try {
        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: publicRealmURL,
          realm: publicRealmURL,
          url: cardURL,
          auth: auth(),
        });

        assert.notOk(
          result.response.error,
          'prerender succeeds for linked query-backed card in public realm',
        );
        assert.true(
          delayedSearchPatch.getRequestCount() > 0,
          'fallback search requests occurred',
        );

        let isolatedHTML = cleanWhiteSpace(result.response.isolatedHTML ?? '');
        assert.ok(
          /data-test-directory-person-name[^>]*>\s*Beta\s*</.test(isolatedHTML),
          `isolated html includes query result Beta: ${isolatedHTML}`,
        );
      } finally {
        await realmServerPatch.restore();
        delayedSearchPatch.restore();
      }
    });
  });

  module(
    'prerender - permissioned auth failures (private query fallback)',
    function (hooks) {
      let privateRealmURL = 'http://127.0.0.1:4453/test/';
      let prerenderServerURL = new URL(privateRealmURL).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {};
      let prerenderer: Prerenderer;
      let realmHttpServer: RealmHttpServer;
      let auth = () => testCreatePrerenderAuth(testUserId, permissions);

      hooks.before(async () => {
        // A tab that misses its reset budget is retired, and the tests here
        // that warm a tab need the next visit to get it back.
        let resetBudget = process.env.PRERENDER_POST_RENDER_RESET_MS;
        process.env.PRERENDER_POST_RENDER_RESET_MS = '10000';
        try {
          prerenderer = getPrerendererForTesting({
            maxPages: 2,
            serverURL: prerenderServerURL,
          });
        } finally {
          if (resetBudget === undefined) {
            delete process.env.PRERENDER_POST_RENDER_RESET_MS;
          } else {
            process.env.PRERENDER_POST_RENDER_RESET_MS = resetBudget;
          }
        }
      });

      hooks.after(async () => {
        await prerenderer.stop();
      });

      hooks.beforeEach(function () {
        permissions = {
          [privateRealmURL]: ['read', 'write', 'realm-owner'],
        };
      });

      hooks.afterEach(async () => {
        await prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: privateRealmURL,
        });
      });

      let makeQueryDirectoryFileSystem = () => ({
        'person.gts': `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";

          export class Person extends CardDef {
            @field name = contains(StringField);
          }
        `,
        'person-1.json': {
          data: {
            attributes: {
              name: 'Alpha',
            },
            meta: {
              adoptsFrom: {
                module: rri('./person'),
                name: 'Person',
              },
            },
          },
        },
        'person-2.json': {
          data: {
            attributes: {
              name: 'Beta',
            },
            meta: {
              adoptsFrom: {
                module: rri('./person'),
                name: 'Person',
              },
            },
          },
        },
        'query-directory.gts': `
          import { field, CardDef, Component, linksToMany } from "@cardstack/base/card-api";
          import { Person } from "./person";

          export class QueryDirectory extends CardDef {
            @field people = linksToMany(() => Person, {
              query: {
                filter: {
                  eq: {
                    name: "Beta",
                  },
                },
              },
            });

            static isolated = class extends Component<typeof this> {
              <template>
                <ul data-test-directory-people>
                  {{#each @model.people as |person|}}
                    <li data-test-directory-person-name>{{person.name}}</li>
                  {{/each}}
                </ul>
              </template>
            };
          }
        `,
        'query-directory-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri('./query-directory'),
                name: 'QueryDirectory',
              },
            },
          },
        },
        'lead.gts': `
          import { contains, field, CardDef, linksToMany } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { Person } from "./person";

          export class Lead extends CardDef {
            @field people = linksToMany(() => Person, {
              query: { filter: { eq: { name: "Beta" } } },
            });
            @field leadName = contains(StringField, {
              // @js-compute-fixture: throws without the query's rows, where a formula gives null
              computeVia: function (this: Lead) {
                return this.people[0].name;
              },
            });
          }
        `,
        'lead-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri('./lead'),
                name: 'Lead',
              },
            },
          },
        },
        'query-directory-proxy.gts': `
          import { field, CardDef, Component, linksTo } from "@cardstack/base/card-api";
          import { QueryDirectory } from "./query-directory";

          export class QueryDirectoryProxy extends CardDef {
            @field directory = linksTo(() => QueryDirectory);

            static isolated = class extends Component<typeof this> {
              <template>
                <@fields.directory @format="isolated" />
              </template>
            };
          }
        `,
        'query-directory-proxy-1.json': {
          data: {
            attributes: {},
            relationships: {
              directory: {
                links: {
                  self: './query-directory-1',
                },
              },
            },
            meta: {
              adoptsFrom: {
                module: rri('./query-directory-proxy'),
                name: 'QueryDirectoryProxy',
              },
            },
          },
        },
        'photo.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#ff00fe"/></svg>`,
        'photo.gts': `
          import { CardDef, Component } from "@cardstack/base/card-api";

          export class Photo extends CardDef {
            static isolated = class extends Component<typeof this> {
              src = new URL("./photo.svg", import.meta.url).href;
              <template>
                <img src={{this.src}} width="200" height="200" alt="" />
              </template>
            };
            static captures = {
              tile: { format: "isolated", width: 200, height: 200 },
            };
          }
        `,
        'photo-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: { module: rri('./photo'), name: 'Photo' },
            },
          },
        },
        'fallback-photo.gts': `
          import { CardDef, Component } from "@cardstack/base/card-api";
          import { on } from "@ember/modifier";
          import { tracked } from "@glimmer/tracking";

          // Shows a fallback in place of an image that fails to load.
          export class FallbackPhoto extends CardDef {
            static isolated = class extends Component<typeof this> {
              @tracked failed = false;
              src = new URL("./photo.svg", import.meta.url).href;
              onError = () => {
                this.failed = true;
              };
              <template>
                {{#if this.failed}}
                  <span>No photo</span>
                {{else}}
                  <img
                    src={{this.src}}
                    width="200"
                    height="200"
                    alt=""
                    {{on "error" this.onError}}
                  />
                {{/if}}
              </template>
            };
            static captures = {
              tile: { format: "isolated", width: 200, height: 200 },
            };
          }
        `,
        'fallback-photo-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri('./fallback-photo'),
                name: 'FallbackPhoto',
              },
            },
          },
        },
        'photo-print.gts': `
          import { CardDef, Component } from "@cardstack/base/card-api";
          import { on } from "@ember/modifier";

          // Signals that it can't be captured when its image fails to load.
          class Print extends Component {
            src = new URL("./photo.svg", import.meta.url).href;
            onError = (event) => {
              event.target.setAttribute("data-capture-failed", "no photo");
            };
            <template>
              <img
                src={{this.src}}
                width="200"
                height="200"
                alt=""
                {{on "error" this.onError}}
              />
            </template>
          }

          // Only their captures show the image.
          export class PhotoPoster extends CardDef {
            static captures = {
              tile: { render: Print, width: 200, height: 200 },
            };
          }
          export class PhotoDocument extends CardDef {
            static captures = {
              tile: { render: Print, type: "pdf" },
            };
          }
        `,
        'photo-poster-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: { module: rri('./photo-print'), name: 'PhotoPoster' },
            },
          },
        },
        'photo-document-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri('./photo-print'),
                name: 'PhotoDocument',
              },
            },
          },
        },
        'backdrop.gts': `
          import { CardDef, Component } from "@cardstack/base/card-api";
          import { htmlSafe } from "@ember/template";

          export class Backdrop extends CardDef {
            static isolated = class extends Component<typeof this> {
              style = htmlSafe(
                "width: 200px; height: 200px; background-image: url(" +
                  new URL("./photo.svg", import.meta.url).href +
                  ")",
              );
              <template>
                <div style={{this.style}}></div>
              </template>
            };
          }
        `,
        'backdrop-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: { module: rri('./backdrop'), name: 'Backdrop' },
            },
          },
        },
        'missing-photo.gts': `
          import { CardDef, Component } from "@cardstack/base/card-api";

          export class MissingPhoto extends CardDef {
            static isolated = class extends Component<typeof this> {
              src = new URL("./no-such-photo.svg", import.meta.url).href;
              <template>
                <img src={{this.src}} width="200" height="200" alt="" />
              </template>
            };
            static captures = {
              tile: { format: "isolated", width: 200, height: 200 },
            };
          }
        `,
        'missing-photo-1.json': {
          data: {
            attributes: {},
            meta: {
              adoptsFrom: {
                module: rri('./missing-photo'),
                name: 'MissingPhoto',
              },
            },
          },
        },
      });

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL: privateRealmURL,
            permissions: {
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              ...makeQueryDirectoryFileSystem(),
            },
          },
        ],
        onRealmSetup({ realms }) {
          ({ realmHttpServer } = realms[0]);
          permissions = {
            [privateRealmURL]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      test('card prerender in a private realm sends auth header on query fallback federated search', async function (assert) {
        const cardURL = `${privateRealmURL}query-directory-proxy-1.json`;
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();
        let searchRequestObserverPatch = installSearchRequestObserverPatch();
        let delayedSearchPatch = installDelayedRuntimeRealmSearchPatch(150);
        try {
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: privateRealmURL,
            realm: privateRealmURL,
            url: cardURL,
            auth: auth(),
          });

          assert.notOk(
            result.response.error,
            'prerender succeeds for linked query-backed card in private realm',
          );
          assert.true(
            delayedSearchPatch.getRequestCount() > 0,
            'fallback search requests occurred',
          );

          let isolatedHTML = cleanWhiteSpace(
            result.response.isolatedHTML ?? '',
          );
          assert.ok(
            /data-test-directory-person-name[^>]*>\s*Beta\s*</.test(
              isolatedHTML,
            ),
            `isolated html includes query result Beta: ${isolatedHTML}`,
          );

          let searchRequests = searchRequestObserverPatch.getRequests();
          assert.true(
            searchRequests.length > 0,
            'federated search request was observed at browser layer',
          );
          let querySearchRequests = searchRequests.filter(
            (request) => request.method === 'QUERY',
          );
          assert.true(
            querySearchRequests.length > 0,
            'federated search QUERY request was observed',
          );
          assert.true(
            querySearchRequests.every((request) => request.hasAuthorization),
            `all federated search QUERY requests include Authorization header: ${JSON.stringify(searchRequests)}`,
          );
        } finally {
          delayedSearchPatch.restore();
          searchRequestObserverPatch.restore();
          await realmServerPatch.restore();
        }
      });

      type VisitType = 'index' | 'prerender-html';

      let sessionsLasting = (lifetimeSeconds: number) =>
        buildCreatePrerenderAuth(realmSecretSeed, undefined, undefined, {
          renderSessionLifetimeSeconds: () => lifetimeSeconds,
        })(testUserId, permissions, { realmAuthority: true });

      // The visits of a test name one job, so they share a render scope, in
      // which a tab keeps the cards it has loaded for the visits that follow.
      let visitInJob = (
        visitType: VisitType,
        path: string,
        lifetimeSeconds: number,
        { captures = false }: { captures?: boolean } = {},
      ) =>
        prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: privateRealmURL,
          realm: privateRealmURL,
          url: `${privateRealmURL}${path}`,
          auth: sessionsLasting(lifetimeSeconds),
          visitType,
          jobId: `session-expires-during-visit-${visitType}.1`,
          renderOptions: { cardRender: true },
          ...(captures ? { captures: {} } : {}),
        });

      // Run a render whose session expires just after it loads the card's
      // module. The realm accepts the session for the module, then holds the
      // module's body until the session has expired, so whatever the card asks
      // the realm for next is refused.
      async function asSessionExpires<T>(
        cardModule: RegExp,
        render: (lifetimeSeconds: number) => Promise<T>,
      ): Promise<T> {
        let lifetimeSeconds = 15;
        let holdPatch = installHeldRealmResponsePatch(realmHttpServer, {
          matcher: (url) => cardModule.test(url),
          until: Date.now() + (lifetimeSeconds + 1) * 1000,
        });
        try {
          return await render(lifetimeSeconds);
        } finally {
          holdPatch.restore();
        }
      }

      // Visit a card whose session expires just before its query field
      // searches.
      async function visitAsSessionExpires(
        assert: Assert,
        visitType: VisitType,
        card: { path: string; module: RegExp },
      ) {
        // Leaves the tab holding everything the visit reads but the card
        // itself and its module. That includes the realm's host routes, which
        // a job reads once for each tab: a visit that read them itself would
        // fail on that read, whatever became of its search.
        let warm = await visitInJob(visitType, 'person-1.json', 600);
        assert.notOk(warm.response.card?.error, 'the tab is warm');

        let searchRequestObserverPatch = installSearchRequestObserverPatch();
        try {
          let { response, pool } = await asSessionExpires(
            card.module,
            (lifetimeSeconds) =>
              visitInJob(visitType, card.path, lifetimeSeconds),
          );
          assert.true(pool.reused, 'the visit got the warm tab');
          assert.deepEqual(
            searchRequestObserverPatch
              .getRequests()
              .filter((request) => request.method === 'QUERY')
              .map((request) => request.hasAuthorization),
            [false],
            'the search went out without the expired session',
          );
          return response;
        } finally {
          searchRequestObserverPatch.restore();
        }
      }

      test('an HTML visit whose session expires before its query field searches fails as an expired session', async function (assert) {
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();
        try {
          let response = await visitAsSessionExpires(assert, 'prerender-html', {
            path: 'query-directory-1.json',
            module: /\/query-directory(\.gts)?$/,
          });
          assert.strictEqual(response.card?.error?.error.status, 401);
          assert.true(response.card?.error?.error.sessionExpired);

          let later = await visitInJob(
            'prerender-html',
            'query-directory-proxy-1.json',
            600,
          );
          assert.true(later.pool.reused, 'the next visit gets the same tab');
          assert.notOk(later.response.card?.error, 'the next visit succeeds');
          let isolatedHTML = cleanWhiteSpace(
            later.response.card?.isolatedHTML ?? '',
          );
          assert.ok(
            /data-test-directory-person-name[^>]*>\s*Beta\s*</.test(
              isolatedHTML,
            ),
            `a card that links to the failed one renders its rows: ${isolatedHTML}`,
          );
        } finally {
          await realmServerPatch.restore();
        }
      });

      test('an index visit of a card that throws without the rows its expired session kept from it fails as an expired session', async function (assert) {
        let realmServerPatch =
          installRealmServerAssertOwnRealmServerBypassPatch();
        try {
          let response = await visitAsSessionExpires(assert, 'index', {
            path: 'lead-1.json',
            module: /\/lead(\.gts)?$/,
          });
          assert.strictEqual(response.card?.error?.error.status, 401);
          assert.true(
            response.card?.error?.error.sessionExpired,
            `the error is the expiry: ${response.card?.error?.error.message}`,
          );

          let later = await visitInJob('index', 'lead-1.json', 600);
          assert.true(later.pool.reused, 'the retry gets the same tab');
          assert.notOk(later.response.card?.error, 'the retry succeeds');
        } finally {
          await realmServerPatch.restore();
        }
      });

      for (let { shows, path, cardModule, raster = true } of [
        {
          shows: 'an image in a format it captures',
          path: 'photo-1.json',
          cardModule: /\/photo(\.gts)?$/,
        },
        {
          shows: 'an image it replaces when the image fails',
          path: 'fallback-photo-1.json',
          cardModule: /\/fallback-photo(\.gts)?$/,
        },
        {
          shows: 'an image in a capture-only component',
          path: 'photo-poster-1.json',
          cardModule: /\/photo-print(\.gts)?$/,
        },
        {
          shows: 'an image in a pdf',
          path: 'photo-document-1.json',
          cardModule: /\/photo-print(\.gts)?$/,
          raster: false,
        },
      ]) {
        test(`an HTML visit whose session expires before its card loads ${shows} fails as an expired session, and captures nothing`, async function (assert) {
          // Leaves the tab holding what a job reads once for each tab, so the
          // image is the only thing the visit is refused.
          let warm = await visitInJob('prerender-html', 'person-1.json', 600);
          assert.notOk(warm.response.card?.error, 'the tab is warm');

          let { response } = await asSessionExpires(
            cardModule,
            (lifetimeSeconds) =>
              visitInJob('prerender-html', path, lifetimeSeconds, {
                captures: true,
              }),
          );
          let error = response.card?.error?.error;
          assert.strictEqual(error?.status, 401);
          assert.true(error?.sessionExpired);
          assert.true(
            error?.message.includes('photo.svg'),
            `the error names the image: ${error?.message}`,
          );
          assert.deepEqual(
            response.card?.captures?.entries,
            [],
            'the visit has no capture to store',
          );

          let later = await visitInJob('prerender-html', path, 600, {
            captures: true,
          });
          assert.true(later.pool.reused, 'the retry gets the same tab');
          assert.notOk(later.response.card?.error, 'the retry succeeds');
          let captured = later.response.card?.captures?.entries[0]?.base64;
          assert.ok(captured, 'the retry captures the card');
          if (raster) {
            assert.true(
              colorCoverage(captured!, [255, 0, 254]) > 0.9,
              'the retry captures the image',
            );
          }
        });
      }

      test('a capture whose session expires before its card loads a background image fails', async function (assert) {
        let capture = (path: string, lifetimeSeconds: number) =>
          prerenderer.prerenderCapture({
            realm: privateRealmURL,
            url: `${privateRealmURL}${path}`,
            auth: sessionsLasting(lifetimeSeconds),
            format: 'isolated',
            captureSpec: { viewport: { width: 200, height: 200 } },
          });
        let warm = await capture('person-1', 600);
        assert.strictEqual(warm.response.status, 'ready', 'the tab is warm');

        let { response } = await asSessionExpires(
          /\/backdrop(\.gts)?$/,
          (lifetimeSeconds) => capture('backdrop-1', lifetimeSeconds),
        );
        assert.strictEqual(response.status, 'error');
        assert.true(
          response.error?.includes('photo.svg: Token expired'),
          `the error names the image and the expiry: ${response.error}`,
        );
        assert.notOk(response.base64, 'the capture has no image to store');

        let later = await capture('backdrop-1', 600);
        assert.strictEqual(later.response.status, 'ready');
        assert.true(
          colorCoverage(later.response.base64!, [255, 0, 254]) > 0.9,
          'a later capture shows the image',
        );
      });

      test('a card whose image does not finish loading is captured without it', async function (assert) {
        let holdMs = 40_000;
        let holdPatch = installHeldRealmResponsePatch(realmHttpServer, {
          matcher: (url) => /\/photo\.svg$/.test(url),
          until: Date.now() + holdMs,
        });
        try {
          let startedAt = Date.now();
          let { response } = await prerenderer.prerenderCapture({
            realm: privateRealmURL,
            url: `${privateRealmURL}photo-1`,
            auth: sessionsLasting(600),
            format: 'isolated',
            captureSpec: { viewport: { width: 200, height: 200 } },
          });
          assert.strictEqual(response.status, 'ready');
          assert.true(
            Date.now() - startedAt < holdMs,
            'the capture stops waiting before the image arrives',
          );
        } finally {
          holdPatch.restore();
        }
      });

      test('a card whose image is missing is captured without it', async function (assert) {
        let { response } = await visitInJob(
          'prerender-html',
          'missing-photo-1.json',
          600,
          { captures: true },
        );
        assert.notOk(response.card?.error, 'the visit succeeds');
        assert.strictEqual(response.card?.captures?.errors, undefined);
        assert.ok(
          response.card?.captures?.entries[0]?.base64,
          'the card is captured',
        );
      });
    },
  );

  function defineNonMutatingStaticTests() {
    module('formats and pooling', function (hooks) {
      let realmURL1 = 'http://127.0.0.1:4447/test/';
      let realmURL2 = 'http://127.0.0.1:4448/test/';
      let realmURL3 = 'http://127.0.0.1:4449/test/';
      let prerenderServerURL = new URL(realmURL1).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {};
      let prerenderer: Prerenderer;
      let auth = () => testCreatePrerenderAuth(testUserId, permissions);
      const disposeAllRealms = async () => {
        await Promise.all([
          prerenderer.disposeAffinity({
            affinityType: 'realm',
            affinityValue: realmURL1,
          }),
          prerenderer.disposeAffinity({
            affinityType: 'realm',
            affinityValue: realmURL2,
          }),
          prerenderer.disposeAffinity({
            affinityType: 'realm',
            affinityValue: realmURL3,
          }),
        ]);
        // `disposeAffinity` only KICKS standby refill — it doesn't await
        // it. Waiting here lets the next affinity-pooling test commandeer
        // a ready standby rather than park for one.
        await prerenderer.warmStandbys();
      };

      hooks.before(async function () {
        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: prerenderServerURL,
        });
      });

      hooks.after(async function () {
        await prerenderer.stop();
      });

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL: realmURL1,
            permissions: {
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'person.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static fitted = <template><@fields.name/></template>
              }
            `,
              '1.json': {
                data: {
                  attributes: {
                    name: 'Hassan',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./person'),
                      name: 'Person',
                    },
                  },
                },
              },
              '2.json': {
                data: {
                  attributes: {
                    name: 'Mango',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./person'),
                      name: 'Person',
                    },
                  },
                },
              },
            },
          },
          {
            realmURL: realmURL2,
            permissions: {
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'broken-card.gts': `
              import {
            `,
              'broken.json': {
                data: {
                  attributes: {
                    name: 'Broken',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./broken-card'),
                      name: 'Broken',
                    },
                  },
                },
              },
              'cat.gts': `
              import { CardDef, field, contains, linksTo, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              import { Person } from '${realmURL1}person';
              export class Cat extends CardDef {
                @field name = contains(StringField);
                @field owner = linksTo(Person, { searchable: true });
                static displayName = "Cat";
                static embedded = <template>{{@fields.name}} says Meow. owned by <@fields.owner /></template>
              }
            `,
              'dog.gts': `
              import { CardDef, field, contains, linksTo, StringField, Component } from '@cardstack/base/card-api';
              import { Person } from '${realmURL1}person';
              export class Dog extends CardDef {
                static displayName = "Dog";
                @field name = contains(StringField);
                @field owner = linksTo(Person, { searchable: true });
                static isolated = class extends Component<typeof this> {
                  // owner is intentionally not in isolated template; searchable: true pulls it into the search doc anyway
                  <template>{{@model.name}}</template>
                }
              }
            `,
              'dog-many.gts': `
              import { CardDef, field, contains, linksToMany, StringField, Component } from '@cardstack/base/card-api';
              import { Person } from '${realmURL1}person';
              export class DogMany extends CardDef {
                static displayName = "Dog Many";
                @field name = contains(StringField);
                @field owners = linksToMany(Person, { searchable: true });
                static isolated = class extends Component<typeof this> {
                  // owners is intentionally not in isolated template; searchable: true pulls them into the search doc anyway
                  <template>{{@model.name}}</template>
                }
              }
            `,
              'dog-profile.gts': `
              import { CardDef, FieldDef, field, contains, linksTo, linksToMany, StringField, Component } from '@cardstack/base/card-api';
              import { Person } from '${realmURL1}person';

              class DogProfileField extends FieldDef {
                @field primaryOwner = linksTo(Person);
                @field caretakers = linksToMany(Person);
              }

              export class DogProfile extends CardDef {
                static displayName = "Dog Profile";
                @field name = contains(StringField);
                @field profile = contains(DogProfileField, { searchable: ['primaryOwner', 'caretakers'] });
                static isolated = class extends Component<typeof this> {
                  // profile is intentionally not in isolated template; the contained field's
                  // searchable routes pull its primaryOwner / caretakers links into the search doc
                  <template>{{@model.name}}</template>
                }
              }
            `,
              'non-isolated-links-card.gts': `
              import { CardDef, FieldDef, field, contains, linksTo, linksToMany, StringField, Component } from '@cardstack/base/card-api';
              import { Person } from '${realmURL1}person';

              class RelationshipField extends FieldDef {
                @field lead = linksTo(Person);
                @field members = linksToMany(Person);
              }

              export class NonIsolatedLinks extends CardDef {
                static displayName = 'Non Isolated Links';
                @field name = contains(StringField);
                @field owner = linksTo(Person, { searchable: true });
                @field owners = linksToMany(Person, { searchable: true });
                @field profile = contains(RelationshipField, { searchable: ['lead', 'members'] });

                static isolated = class extends Component<typeof this> {
                  <template><div data-test-isolated-name>{{@model.name}}</div></template>
                };

                static embedded = class extends Component<typeof this> {
                  <template>
                    <div data-test-embedded-owner>
                      <span data-test-embedded-owner>{{@model.owner.name}}</span>
                    </div>
                    <div data-test-embedded-owners>
                      {{#each @model.owners as |owner|}}
                        <span data-test-embedded-owner-name>{{owner.name}}</span>
                      {{/each}}
                    </div>
                    <div data-test-embedded-profile-lead>
                      <span data-test-embedded-profile-lead-name>{{@model.profile.lead.name}}</span>
                    </div>
                    <div data-test-embedded-profile-members>
                      {{#each @model.profile.members as |member|}}
                        <span data-test-embedded-profile-member-name>{{member.name}}</span>
                      {{/each}}
                    </div>
                  </template>
                };
              }
            `,
              '1.json': {
                data: {
                  attributes: {
                    name: 'Maple',
                  },
                  relationships: {
                    owner: {
                      links: { self: `${realmURL1}1` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./cat'),
                      name: 'Cat',
                    },
                  },
                },
              },
              'is-used.json': {
                data: {
                  attributes: {
                    name: 'Mango',
                  },
                  relationships: {
                    owner: {
                      links: { self: `${realmURL1}1` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dog'),
                      name: 'Dog',
                    },
                  },
                },
              },
              'is-used-many.json': {
                data: {
                  attributes: {
                    name: 'Mango Many',
                  },
                  relationships: {
                    'owners.0': {
                      links: { self: `${realmURL1}1` },
                    },
                    'owners.1': {
                      links: { self: `${realmURL1}2` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dog-many'),
                      name: 'DogMany',
                    },
                  },
                },
              },
              'is-used-field-def.json': {
                data: {
                  attributes: {
                    name: 'Mango Profile',
                    profile: {},
                  },
                  relationships: {
                    'profile.primaryOwner': {
                      links: { self: `${realmURL1}1` },
                    },
                    'profile.caretakers.0': {
                      links: { self: `${realmURL1}1` },
                    },
                    'profile.caretakers.1': {
                      links: { self: `${realmURL1}2` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dog-profile'),
                      name: 'DogProfile',
                    },
                  },
                },
              },
              'non-isolated-links.json': {
                data: {
                  attributes: {
                    name: 'Mango Non Isolated',
                    profile: {},
                    cardInfo: {
                      name: null,
                      summary: null,
                      cardThumbnailURL: null,
                      notes: null,
                    },
                  },
                  relationships: {
                    'cardInfo.theme': {
                      links: { self: `${realmURL2}non-isolated-theme` },
                    },
                    owner: {
                      links: { self: `${realmURL1}1` },
                    },
                    'owners.0': {
                      links: { self: `${realmURL1}1` },
                    },
                    'owners.1': {
                      links: { self: `${realmURL1}2` },
                    },
                    'profile.lead': {
                      links: { self: `${realmURL1}1` },
                    },
                    'profile.members.0': {
                      links: { self: `${realmURL1}1` },
                    },
                    'profile.members.1': {
                      links: { self: `${realmURL1}2` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./non-isolated-links-card'),
                      name: 'NonIsolatedLinks',
                    },
                  },
                },
              },
              'non-isolated-theme.json': {
                data: {
                  type: 'card',
                  attributes: {
                    markUsage: {
                      socialMediaProfileIcon:
                        'https://example.com/non-isolated-social-icon.png',
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('@cardstack/base/brand-guide'),
                      name: 'default',
                    },
                  },
                },
              },
              'missing-link.json': {
                data: {
                  attributes: {
                    name: 'Missing Owner',
                  },
                  relationships: {
                    owner: {
                      links: { self: `${realmURL1}missing-owner` },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./cat'),
                      name: 'Cat',
                    },
                  },
                },
              },
              'fetch-failed.json': {
                data: {
                  attributes: {
                    name: 'Missing Owner',
                  },
                  relationships: {
                    owner: {
                      links: {
                        self: 'http://localhost:9000/this-is-a-link-to-nowhere',
                      },
                    },
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./cat'),
                      name: 'Cat',
                    },
                  },
                },
              },
              'intentional-error.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              export class IntentionalError extends CardDef {
                @field name = contains(StringField);
                static displayName = "Intentional Error";
                static isolated = class extends Component {
                  get message() {
                    if (this.args.model.name === 'Intentional Error') {
                      throw new Error('intentional failure during render')
                    }
                    return this.args.model.name;
                  }
                  <template>{{this.message}}</template>
                }
              }
            `,
              '2.json': {
                data: {
                  attributes: {
                    name: 'Intentional Error',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./intentional-error'),
                      name: 'IntentionalError',
                    },
                  },
                },
              },
              'timer-error-card.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              export class TimerError extends CardDef {
                @field name = contains(StringField);
                static displayName = "Timer Error";
                static isolated = class extends Component {
                  get message() {
                    setTimeout(() => {}, 0);
                    setInterval(() => {}, 5);
                    throw new Error('timer error during render');
                  }
                  <template>{{this.message}}</template>
                }
              }
            `,
              'timer-error.json': {
                data: {
                  attributes: {
                    name: 'Timer Error',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./timer-error-card'),
                      name: 'TimerError',
                    },
                  },
                },
              },
              'timer-timeout-card.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              setTimeout(() => {}, 0);
              setInterval(() => {}, 5);
              export class TimerTimeout extends CardDef {
                @field name = contains(StringField);
                static displayName = "Timer Timeout";
                static isolated = class extends Component {
                  get message() {
                    setTimeout(() => {}, 0);
                    setInterval(() => {}, 5);
                    return this.args.model.name;
                  }
                  <template>{{this.message}}</template>
                }
              }
            `,
              'timer-timeout.json': {
                data: {
                  attributes: {
                    name: 'Timer Timeout',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./timer-timeout-card'),
                      name: 'TimerTimeout',
                    },
                  },
                },
              },
              // A card that throws during render (handled by the prerender route)
              // and then blocks the event loop long enough that Ember health probe times out,
              // causing data-prerender-status to be set to 'unusable' by the error handler without
              // transitioning to the render-error route (so nothing overwrites our dataset).
              'unusable-error.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              export class UnusableError extends CardDef {
                @field name = contains(StringField);
                static displayName = "Unusable Error";
                static isolated = class extends Component {
                  get trigger() {
                    throw new Error('forced unusable for test');
                  }
                  <template>{{this.trigger}}</template>
                }
              }
            `,
              '3.json': {
                data: {
                  attributes: {
                    name: 'Force Unusable',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./unusable-error'),
                      name: 'UnusableError',
                    },
                  },
                },
              },
              'embedded-error.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              export class EmbeddedError extends CardDef {
                @field name = contains(StringField);
                static displayName = "Embedded Error";
                static isolated = <template>
  <pre data-prerender-error>
  {
    "type": "error",
    "error": {
      "id": "embedded-error",
      "status": 500,
      "title": "Embedded error",
      "message": "error flagged from DOM",
      "additionalErrors": null
    }
  }
  </pre>
</template>
              }
            `,
              '4.json': {
                data: {
                  attributes: {
                    name: 'Embedded Error',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./embedded-error'),
                      name: 'EmbeddedError',
                    },
                  },
                },
              },
            },
          },
          {
            realmURL: realmURL3,
            permissions: {
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: {
              'dog.gts': `
              import { CardDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { Component } from '@cardstack/base/card-api';
              export class Dog extends CardDef {
                @field name = contains(StringField);
                static displayName = "Dog";
                static embedded = <template>{{@fields.name}} wags tail</template>
              }
            `,
              '1.json': {
                data: {
                  attributes: {
                    name: 'Taro',
                  },
                  meta: {
                    adoptsFrom: {
                      module: rri('./dog'),
                      name: 'Dog',
                    },
                  },
                },
              },
            },
          },
        ],
        onRealmSetup: () => {
          permissions = {
            [realmURL1]: ['read', 'write', 'realm-owner'],
            [realmURL2]: ['read', 'write', 'realm-owner'],
            [realmURL3]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      module('basics', function (hooks) {
        hooks.beforeEach(disposeAllRealms);
        let result: RenderResponse;

        hooks.before(async () => {
          const testCardURL = `${realmURL2}1`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          result = response;
        });

        test('embedded HTML', function (assert) {
          assert.ok(
            /Maple\s+says\s+Meow/.test(
              cleanWhiteSpace(result.embeddedHTML![`${realmURL2}cat/Cat`]),
            ),
            `failed to match embedded html:${JSON.stringify(result.embeddedHTML)}`,
          );
        });

        test('parent embedded HTML', function (assert) {
          assert.ok(
            /data-test-card-thumbnail-placeholder/.test(
              result.embeddedHTML!['@cardstack/base/card-api/CardDef'],
            ),
            `failed to match embedded html:${JSON.stringify(result.embeddedHTML)}`,
          );
        });

        test('isolated HTML', function (assert) {
          assert.ok(
            /data-test-field="cardInfo-summary"/.test(result.isolatedHTML!),
            `failed to match isolated html:${result.isolatedHTML}`,
          );
        });

        test('atom HTML', function (assert) {
          assert.ok(
            /Untitled Cat/.test(result.atomHTML!),
            `failed to match atom html:${result.atomHTML}`,
          );
        });

        test('icon HTML', function (assert) {
          assert.ok(
            result.iconHTML?.startsWith('<svg'),
            `iconHTML: ${result.iconHTML}`,
          );
        });

        test('head HTML', function (assert) {
          assert.ok(result.headHTML, 'headHTML should be present');
          let cleanedHead = cleanWhiteSpace(result.headHTML!);

          assert.ok(
            cleanedHead.includes(
              '<title data-test-card-head-title>Untitled Cat</title>',
            ),
            `failed to find title in head html:${cleanedHead}`,
          );
          assert.ok(
            cleanedHead.includes('property="og:title" content="Untitled Cat"'),
            `failed to find og:title in head html:${cleanedHead}`,
          );
          assert.ok(
            cleanedHead.includes(`property="og:url" content="${realmURL2}1"`),
            `failed to find og:url in head html:${cleanedHead}`,
          );
          assert.ok(
            cleanedHead.includes('name="twitter:card" content="summary"'),
            `failed to find twitter:card in head html:${cleanedHead}`,
          );
        });

        test('serialized', function (assert) {
          assert.strictEqual(result.serialized?.data.attributes?.name, 'Maple');
        });

        test('displayNames', function (assert) {
          assert.deepEqual(result.displayNames, ['Cat', 'Card']);
        });

        test('deps', function (assert) {
          // spot check a few deps, as the whole list is overwhelming...
          assert.ok(
            result.deps?.includes(baseCardRef.module),
            `${baseCardRef.module} is a dep`,
          );
          assert.ok(
            result.deps?.includes(`${realmURL1}person`),
            `${realmURL1}person is a dep`,
          );
          assert.ok(
            result.deps?.includes(`${realmURL2}cat`),
            `${realmURL2}cat is a dep`,
          );
          assert.ok(
            result.deps?.find((d) =>
              d.match(
                /^@cardstack\/base\/card-api\.gts\..*glimmer-scoped\.css$/,
              ),
            ),
            `glimmer scoped css from ${baseCardRef.module} is a dep`,
          );
        });

        test('types', function (assert) {
          assert.deepEqual(result.types, [
            `${realmURL2}cat/Cat`,
            '@cardstack/base/card-api/CardDef',
            '@cardstack/base/card-api/BaseDef',
          ]);
        });

        test('searchDoc', function (assert) {
          assert.strictEqual(result.searchDoc?.name, 'Maple');
          assert.strictEqual(result.searchDoc?._cardType, 'Cat');
          assert.strictEqual(result.searchDoc?.owner.name, 'Hassan');
        });

        test('searchable field includes a field in search doc that is not rendered in template', async function (assert) {
          const testCardURL = `${realmURL2}is-used`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.ok(
            /Mango/.test(response.isolatedHTML!),
            `failed to match isolated html:${response.isolatedHTML}`,
          );
          assert.false(
            /data-test-field="owner"/.test(response.isolatedHTML!),
            `owner field is not rendered in isolated html`,
          );
          assert.strictEqual(
            response.searchDoc?.owner.name,
            'Hassan',
            'linked field is included in search doc via searchable: true',
          );
        });

        test('searchable linksToMany field includes links in search doc that are not rendered in template', async function (assert) {
          const testCardURL = `${realmURL2}is-used-many`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.ok(
            /Mango Many/.test(response.isolatedHTML!),
            `failed to match isolated html:${response.isolatedHTML}`,
          );
          assert.false(
            /data-test-field="owners"/.test(response.isolatedHTML!),
            `owners field is not rendered in isolated html`,
          );
          assert.strictEqual(
            response.searchDoc?.owners?.[0]?.name,
            'Hassan',
            'first linked record is included in search doc via searchable: true',
          );
          assert.strictEqual(
            response.searchDoc?.owners?.[1]?.name,
            'Mango',
            'second linked record is included in search doc via searchable: true',
          );
        });

        test('searchable compound field includes nested linksTo relationship in search doc', async function (assert) {
          const testCardURL = `${realmURL2}is-used-field-def`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.ok(
            /Mango Profile/.test(response.isolatedHTML!),
            `failed to match isolated html:${response.isolatedHTML}`,
          );
          assert.false(
            /data-test-field="profile"/.test(response.isolatedHTML!),
            `profile field is not rendered in isolated html`,
          );
          assert.strictEqual(
            response.searchDoc?.profile?.primaryOwner?.name,
            'Hassan',
            'nested linksTo relationship is included in search doc via searchable route on the contained field',
          );
        });

        test('searchable compound field includes nested linksToMany relationships in search doc', async function (assert) {
          const testCardURL = `${realmURL2}is-used-field-def`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.ok(
            /Mango Profile/.test(response.isolatedHTML!),
            `failed to match isolated html:${response.isolatedHTML}`,
          );
          assert.false(
            /data-test-field="profile"/.test(response.isolatedHTML!),
            `profile field is not rendered in isolated html`,
          );
          assert.strictEqual(
            response.searchDoc?.profile?.caretakers?.[0]?.name,
            'Hassan',
            'first nested linksToMany relationship is included in search doc via searchable route on the contained field',
          );
          assert.strictEqual(
            response.searchDoc?.profile?.caretakers?.[1]?.name,
            'Mango',
            'second nested linksToMany relationship is included in search doc via searchable route on the contained field',
          );
        });

        test('non-isolated formats render linked fields and those links appear in search doc', async function (assert) {
          const testCardURL = `${realmURL2}non-isolated-links`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          let headHTML = cleanWhiteSpace(response.headHTML ?? '');
          assert.ok(
            /<link rel="icon" href="https:\/\/example\.com\/non-isolated-social-icon\.png"/.test(
              headHTML,
            ),
            `head html includes favicon from cardInfo.theme: ${headHTML}`,
          );
          assert.ok(
            /<link rel="apple-touch-icon" href="https:\/\/example\.com\/non-isolated-social-icon\.png"/.test(
              headHTML,
            ),
            `head html includes apple-touch-icon from cardInfo.theme: ${headHTML}`,
          );

          let embedded =
            response.embeddedHTML?.[
              `${realmURL2}non-isolated-links-card/NonIsolatedLinks`
            ] ?? '';
          let cleanedEmbedded = cleanWhiteSpace(embedded);
          assert.ok(
            /data-test-embedded-owner[^>]*>\s*Hassan\s*</.test(cleanedEmbedded),
            `embedded html includes direct linksTo value Hassan: ${cleanedEmbedded}`,
          );
          assert.ok(
            /data-test-embedded-owner-name[^>]*>\s*Hassan\s*</.test(
              cleanedEmbedded,
            ),
            `embedded html includes direct linksToMany value Hassan: ${cleanedEmbedded}`,
          );
          assert.ok(
            /data-test-embedded-owner-name[^>]*>\s*Mango\s*</.test(
              cleanedEmbedded,
            ),
            `embedded html includes direct linksToMany value Mango: ${cleanedEmbedded}`,
          );
          assert.ok(
            /data-test-embedded-profile-lead-name[^>]*>\s*Hassan\s*</.test(
              cleanedEmbedded,
            ),
            `embedded html includes nested FieldDef linksTo value Hassan: ${cleanedEmbedded}`,
          );
          assert.ok(
            /data-test-embedded-profile-member-name[^>]*>\s*Hassan\s*</.test(
              cleanedEmbedded,
            ),
            `embedded html includes nested FieldDef linksToMany value Hassan: ${cleanedEmbedded}`,
          );
          assert.ok(
            /data-test-embedded-profile-member-name[^>]*>\s*Mango\s*</.test(
              cleanedEmbedded,
            ),
            `embedded html includes nested FieldDef linksToMany value Mango: ${cleanedEmbedded}`,
          );

          assert.strictEqual(
            response.searchDoc?.owner?.name,
            'Hassan',
            'searchDoc includes direct linksTo data from non-isolated render',
          );
          assert.strictEqual(
            response.searchDoc?.owners?.[0]?.name,
            'Hassan',
            'searchDoc includes direct linksToMany first value from non-isolated render',
          );
          assert.strictEqual(
            response.searchDoc?.owners?.[1]?.name,
            'Mango',
            'searchDoc includes direct linksToMany second value from non-isolated render',
          );
          assert.strictEqual(
            response.searchDoc?.profile?.lead?.name,
            'Hassan',
            'searchDoc includes nested FieldDef linksTo data from non-isolated render',
          );
          assert.strictEqual(
            response.searchDoc?.profile?.members?.[0]?.name,
            'Hassan',
            'searchDoc includes nested FieldDef linksToMany first value from non-isolated render',
          );
          assert.strictEqual(
            response.searchDoc?.profile?.members?.[1]?.name,
            'Mango',
            'searchDoc includes nested FieldDef linksToMany second value from non-isolated render',
          );
        });
      });

      module('errors', function (hooks) {
        hooks.beforeEach(disposeAllRealms);
        test('error during render', async function (assert) {
          const testCardURL = `${realmURL2}2`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let { error, ...restOfResult } = response;

          assert.strictEqual(error?.error.id, testCardURL);
          assert.strictEqual(
            error?.error.message,
            'intentional failure during render',
          );
          assert.strictEqual(error?.error.status, 500);
          assert.ok(error?.error.stack, 'stack trace exists in error');

          // TODO Perhaps if we add error handlers for the /render/html subroute
          // these all wont be empty, as this is triggering in the /render route
          // error handler and hence stomping over all the subroutes.
          assert.deepEqual(restOfResult, {
            displayNames: null,
            deps: null,
            searchDoc: null,
            serialized: null,
            types: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            headHTML: null,
            iconHTML: null,
            isolatedHTML: null,
            markdown: null,
          });
        });

        test('error includes blocked timer summary when timers fire', async function (assert) {
          const testCardURL = `${realmURL2}timer-error`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.ok(response.error, 'error present for timer error');
          let message = response.error?.error.message ?? '';
          assert.ok(
            message.includes('timer error during render'),
            `error message includes original error text, got: ${message}`,
          );
          let stack = response.error?.error.stack ?? '';
          assert.ok(
            stack.includes('Timers blocked during prerender'),
            'timer summary appended to stack',
          );
          let timeoutMatch = stack.match(/setTimeout:\s+(\d+)/);
          assert.ok(timeoutMatch, 'setTimeout count included');
          assert.ok(
            Number(timeoutMatch?.[1]) >= 1,
            `expected at least one setTimeout, got: ${timeoutMatch?.[1]}`,
          );
          let intervalMatch = stack.match(/setInterval:\s+(\d+)/);
          assert.ok(intervalMatch, 'setInterval count included');
          assert.ok(
            Number(intervalMatch?.[1]) >= 1,
            `expected at least one setInterval, got: ${intervalMatch?.[1]}`,
          );
          assert.ok(
            stack.includes('at get message'),
            'timer summary includes a call stack',
          );
        });

        test('timeout includes blocked timer summary in stack', async function (assert) {
          const testCardURL = `${realmURL2}timer-timeout`;
          await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
            opts: { timeoutMs: 1000, simulateTimeoutMs: 2000 },
          });

          assert.strictEqual(
            response.error?.error.title,
            'Render timeout',
            'timeout surfaced',
          );
          let stack = response.error?.error.stack ?? '';
          assert.ok(
            stack.includes('Timers blocked during prerender'),
            'timer summary appended to timeout stack',
          );
          assert.ok(
            /setTimeout:\s+\d+/.test(stack),
            'timeout stack includes setTimeout count',
          );
          assert.ok(
            /setInterval:\s+\d+/.test(stack),
            'timeout stack includes setInterval count',
          );
        });

        test('a card whose linksTo target is missing prerenders cleanly and does not evict the page', async function (assert) {
          const testCardURL = `${realmURL2}missing-link`;
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let { response } = result;

          assert.notOk(
            response.error,
            `prerender succeeds — broken slot renders inline, error: ${JSON.stringify(response.error?.error ?? null)}`,
          );
          assert.false(
            result.pool.evicted,
            'missing link does not evict prerender page',
          );
          assert.false(
            result.pool.timedOut,
            'missing link does not mark prerender timeout',
          );
        });

        test('a card whose linksTo target fails to fetch prerenders cleanly and does not evict the page', async function (assert) {
          const testCardURL = `${realmURL2}fetch-failed`;
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let { response } = result;

          assert.notOk(
            response.error,
            `prerender succeeds — broken slot renders inline, error: ${JSON.stringify(response.error?.error ?? null)}`,
          );
          assert.false(
            result.pool.evicted,
            'fetch-failed link does not evict prerender page',
          );
          assert.false(
            result.pool.timedOut,
            'fetch-failed link does not mark prerender timeout',
          );
        });

        test('embedded error markup triggers render error', async function (assert) {
          const testCardURL = `${realmURL2}4`;
          let { response } = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          assert.ok(response.error, 'error captured');
          assert.strictEqual(response.error?.error.id, 'embedded-error');
          assert.strictEqual(
            response.error?.error.message,
            'error flagged from DOM',
          );
          assert.strictEqual(response.error?.error.title, 'Embedded error');
          assert.strictEqual(response.error?.error.status, 500);
        });

        test('unusable triggers eviction and short-circuit', async function (assert) {
          // Render the card that forces unusable
          const unusableURL = `${realmURL2}3`;
          let unusable = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: unusableURL,
            auth: auth(),
          });

          // We should see an error with evict semantics and short-circuited payloads
          assert.ok(unusable.response.error, 'error present for unusable');
          assert.strictEqual(unusable.response.error?.error.id, unusableURL);
          assert.strictEqual(
            unusable.response.error?.error.message,
            'forced unusable for test',
          );
          assert.strictEqual(unusable.response.error?.error.status, 500);
          assert.strictEqual(
            unusable.response.isolatedHTML,
            null,
            'isolatedHTML null when short-circuited',
          );
          assert.strictEqual(
            unusable.response.embeddedHTML,
            null,
            'embeddedHTML null when short-circuited',
          );
          assert.strictEqual(
            unusable.response.atomHTML,
            null,
            'atomHTML null when short-circuited',
          );
          assert.strictEqual(
            unusable.response.iconHTML,
            null,
            'iconHTML null when short-circuited',
          );
          assert.deepEqual(
            {
              serialized: unusable.response.serialized,
              searchDoc: unusable.response.searchDoc,
              displayNames: unusable.response.displayNames,
              types: unusable.response.types,
              deps: unusable.response.deps,
            },
            {
              serialized: null,
              searchDoc: null,
              displayNames: null,
              types: null,
              deps: null,
            },
            'meta fields are null when short-circuited',
          );
          assert.true(
            unusable.pool.evicted,
            'pool notes eviction for unusable',
          );
          assert.false(
            unusable.pool.timedOut,
            'unusable eviction does not mark timeout',
          );
          assert.notStrictEqual(
            unusable.pool.pageId,
            'unknown',
            'evicted unusable run retains page identifier',
          );

          // After unusable, the realm should be evicted; a subsequent render should not reuse
          const healthyURL = `${realmURL2}1`;
          let next = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: healthyURL,
            auth: auth(),
          });
          assert.false(
            next.pool.reused,
            'did not reuse after unusable eviction',
          );
          assert.false(next.pool.evicted, 'subsequent render not evicted');
        });

        test('prerender surfaces module syntax errors without timing out', async function (assert) {
          const cardURL = `${realmURL2}broken`;
          let broken = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: cardURL,
            auth: auth(),
          });
          assert.ok(broken.response.error, 'syntax error captured');
          assert.strictEqual(
            broken.response.error?.error.status,
            406,
            'syntax error reported as 406',
          );
          assert.false(
            broken.pool.timedOut,
            'syntax error does not hit timeout',
          );
        });
      });

      module('affinity pooling', function (hooks) {
        hooks.beforeEach(disposeAllRealms);
        test('evicts on timeout and does not reuse', async function (assert) {
          const testCardURL = `${realmURL2}1`;
          // First render to initialize pool
          let first = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          assert.false(first.pool.reused, 'first call not reused');

          // Now trigger a timeout; this should evict the realm
          let timeoutRun = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
            opts: { timeoutMs: 1, simulateTimeoutMs: 5 },
          });
          assert.strictEqual(
            timeoutRun.response.error?.error.title,
            'Render timeout',
            'got timeout error',
          );
          assert.true(timeoutRun.pool.evicted, 'timeout eviction reflected');
          assert.true(timeoutRun.pool.timedOut, 'timeout flagged on pool');
          assert.notStrictEqual(
            timeoutRun.pool.pageId,
            'unknown',
            'timeout eviction retains page identifier',
          );

          // A subsequent render should not reuse the previously pooled page
          let afterTimeout = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          assert.false(
            afterTimeout.pool.reused,
            'did not reuse after timeout eviction',
          );
          assert.false(afterTimeout.pool.evicted, 'no eviction on new render');
          assert.false(afterTimeout.pool.timedOut, 'no timeout on new render');
        });

        test('reuses the same page within a realm', async function (assert) {
          const testCardURL = `${realmURL2}1`;
          let first = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let second = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          assert.strictEqual(
            first.pool.affinityValue,
            realmURL2,
            'first realm matches',
          );
          assert.strictEqual(
            second.pool.affinityValue,
            realmURL2,
            'second realm matches',
          );
          assert.strictEqual(
            first.pool.pageId,
            second.pool.pageId,
            'pageId reused',
          );
          assert.false(first.pool.reused, 'first call not reused');
          assert.true(second.pool.reused, 'second call reused');
          assert.false(first.pool.timedOut, 'first call not timed out');
          assert.false(second.pool.timedOut, 'second call not timed out');
        });

        test('reuses the same page within a user affinity', async function (assert) {
          const testCardURL = `${realmURL2}1`;
          const userAffinityValue = testUserId;
          let first = await prerenderCard(prerenderer, {
            affinityType: 'user',
            affinityValue: userAffinityValue,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let second = await prerenderCard(prerenderer, {
            affinityType: 'user',
            affinityValue: userAffinityValue,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          assert.strictEqual(
            first.pool.affinityValue,
            userAffinityValue,
            'first user affinity matches',
          );
          assert.strictEqual(
            second.pool.affinityValue,
            userAffinityValue,
            'second user affinity matches',
          );
          assert.strictEqual(
            first.pool.pageId,
            second.pool.pageId,
            'pageId reused',
          );
          assert.false(first.pool.reused, 'first call not reused');
          assert.true(second.pool.reused, 'second call reused');
          assert.false(first.pool.timedOut, 'first call not timed out');
          assert.false(second.pool.timedOut, 'second call not timed out');
        });

        test('does not reuse across affinity types when affinity values match', async function (assert) {
          const testCardURL = `${realmURL2}1`;
          const sharedAffinityValue = 'shared-affinity-value';

          let firstRealm = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: sharedAffinityValue,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let firstUser = await prerenderCard(prerenderer, {
            affinityType: 'user',
            affinityValue: sharedAffinityValue,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });
          let secondRealm = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: sharedAffinityValue,
            realm: realmURL2,
            url: testCardURL,
            auth: auth(),
          });

          assert.notStrictEqual(
            firstRealm.pool.pageId,
            firstUser.pool.pageId,
            'realm and user affinities do not share tabs',
          );
          assert.false(
            firstUser.pool.reused,
            'first user-affinity call is fresh',
          );
          assert.strictEqual(
            secondRealm.pool.pageId,
            firstRealm.pool.pageId,
            'realm affinity continues to reuse realm tab',
          );
          assert.true(
            secondRealm.pool.reused,
            'realm tab reuse remains intact',
          );
        });

        test('refreshes prerender session when auth changes for the same realm', async function (assert) {
          const testCardURL = `${realmURL2}1`;
          let authA = testCreatePrerenderAuth(testUserId, {
            [realmURL2]: ['read', 'write', 'realm-owner'],
          });
          let authB = testCreatePrerenderAuth(testUserId, {
            [realmURL2]: ['read', 'write', 'realm-owner'],
            [realmURL1]: ['read', 'write', 'realm-owner'], // introduce a different token set
          });

          let first = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: authA,
          });
          let second = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL,
            auth: authB,
          });

          assert.false(first.pool.reused, 'first call not reused');
          assert.false(
            second.pool.reused,
            'auth change forces a fresh prerender page',
          );
          assert.notStrictEqual(
            first.pool.pageId,
            second.pool.pageId,
            'new page allocated when auth differs',
          );
          assert.strictEqual(
            second.response.serialized?.data.attributes?.name,
            'Maple',
            'second render still succeeds with new session',
          );
        });

        test('does not reuse across different realms', async function (assert) {
          const testCardURL1 = `${realmURL1}1`;
          const testCardURL2 = `${realmURL2}1`;
          let r1 = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL1,
            realm: realmURL1,
            url: testCardURL1,
            auth: auth(),
          });
          let r2 = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: testCardURL2,
            auth: auth(),
          });
          // A tab never moves to another affinity, so realm2's render gets
          // a fresh standby. Dump both call's `tabStartupMs` / `tabQueueMs`
          // and the live queue snapshot so the CI log shows where the
          // standby pool was if this ever fails.
          let queueSnapshot = prerenderer.getQueueDepthSnapshot();
          assert.notStrictEqual(
            r1.pool.pageId,
            r2.pool.pageId,
            `distinct pages per realm — ` +
              `r1.pageId=${r1.pool.pageId} ` +
              `r2.pageId=${r2.pool.pageId} ` +
              `r1.waits=${JSON.stringify(r1.timings.waits)} ` +
              `r2.waits=${JSON.stringify(r2.timings.waits)} ` +
              `queueSnapshot=${JSON.stringify(queueSnapshot)}`,
          );
          assert.false(r1.pool.reused, 'first realm first call not reused');
          assert.false(r2.pool.reused, 'second realm first call not reused');
        });

        test('evicts LRU when capacity reached', async function (assert) {
          const cardA = `${realmURL1}1`;
          const cardB = `${realmURL2}1`;
          const cardC = `${realmURL3}1`;

          // `desiredStandbyCount` caps at 1 once any tab is active, so a
          // fire-and-forget refill kicked off by the previous acquisition
          // may not have produced a real standby by the time the next
          // sequential acquisition runs, and that acquisition would park
          // for it. Awaiting `warmStandbys` between phases blocks until any
          // in-flight standby creation AND any LRU eviction kicked by the
          // post-acquire refill have settled, so the next call commandeers
          // a fresh standby at once.
          let firstA = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL1,
            realm: realmURL1,
            url: cardA,
            auth: auth(),
          });
          await prerenderer.warmStandbys();
          let firstAWaits = firstA.timings.waits;

          let firstB = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL2,
            realm: realmURL2,
            url: cardB,
            auth: auth(),
          });
          await prerenderer.warmStandbys();
          let firstBWaits = firstB.timings.waits;

          // Now adding C should evict the LRU (A), since maxPages=2
          let firstC = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL3,
            realm: realmURL3,
            url: cardC,
            auth: auth(),
          });
          await prerenderer.warmStandbys();
          let firstCWaits = firstC.timings.waits;

          // Returning to A should not reuse because it was evicted
          let secondA = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: realmURL1,
            realm: realmURL1,
            url: cardA,
            auth: auth(),
          });
          let secondAWaits = secondA.timings.waits;
          // Snapshot the live pool state at the assertion site so that
          // if it ever fails the YAML failure block names the in-flight
          // standby count and per-call wait shape. Without this the only
          // hint a reviewer gets is two identical UUIDs and no provenance.
          let queueSnapshot = prerenderer.getQueueDepthSnapshot();
          let diagnostics =
            `firstA.pageId=${firstA.pool.pageId} ` +
            `firstB.pageId=${firstB.pool.pageId} ` +
            `firstC.pageId=${firstC.pool.pageId} ` +
            `secondA.pageId=${secondA.pool.pageId} ` +
            `firstA.reused=${firstA.pool.reused} ` +
            `firstB.reused=${firstB.pool.reused} ` +
            `firstC.reused=${firstC.pool.reused} ` +
            `secondA.reused=${secondA.pool.reused} ` +
            `firstA.waits=${JSON.stringify(firstAWaits)} ` +
            `firstB.waits=${JSON.stringify(firstBWaits)} ` +
            `firstC.waits=${JSON.stringify(firstCWaits)} ` +
            `secondA.waits=${JSON.stringify(secondAWaits)} ` +
            `queueSnapshot=${JSON.stringify(queueSnapshot)}`;
          assert.false(
            firstA.pool.reused,
            `first A not reused — ${diagnostics}`,
          );
          assert.false(
            firstB.pool.reused,
            `first B not reused — ${diagnostics}`,
          );
          assert.false(
            firstC.pool.reused,
            `first C not reused — ${diagnostics}`,
          );
          assert.false(
            secondA.pool.reused,
            `A was evicted, so not reused — ${diagnostics}`,
          );
          assert.notStrictEqual(
            firstA.pool.pageId,
            secondA.pool.pageId,
            `A got a new page after eviction — ${diagnostics}`,
          );
        });

        test('serializes prerenders when only one tab is available', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let semaphore = new TestSemaphore(1);
          let active = 0;
          let maxActive = 0;
          let pool: PagePool | undefined;

          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '1';
            ({ pool } = makeStubPagePool({
              maxPages: 1,
              renderSemaphore: semaphore,
            }));
            await pool.warmStandbys();

            let run = async (realm: string) => {
              let lease = await pool!.getPage(realm);
              active++;
              maxActive = Math.max(maxActive, active);
              await new Promise((resolve) => setTimeout(resolve, 25));
              active--;
              lease.release();
            };

            await Promise.all([run('realm-a'), run('realm-b')]);

            assert.strictEqual(
              maxActive,
              1,
              'renders serialize when only one tab is allowed',
            );
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('runs prerenders in parallel when multiple tabs are available', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let semaphore = new TestSemaphore(2);
          let active = 0;
          let maxActive = 0;
          let pool: PagePool | undefined;

          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              renderSemaphore: semaphore,
            }));
            await pool.warmStandbys();

            let run = async (realm: string) => {
              let lease = await pool!.getPage(realm);
              active++;
              maxActive = Math.max(maxActive, active);
              await new Promise((resolve) => setTimeout(resolve, 25));
              active--;
              lease.release();
            };

            await Promise.all([run('realm-a'), run('realm-a')]);

            assert.strictEqual(
              maxActive,
              2,
              'renders run in parallel on separate tabs',
            );
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('file-queue admission holds the last tab for module calls', async function (assert) {
          // Invariant: `fileTabsBusy ≤ N − 1`. With tab-max=2, at most
          // one file render can be admitted at a time, reserving the
          // other tab for module calls. This prevents the self-
          // referential prerender deadlock (a file render blocked on a
          // module extraction that's queued behind it).
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let semaphore = new TestSemaphore(2);
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              renderSemaphore: semaphore,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            let firstFile = await pool.getPage('realm-a', 'file');
            let secondFileAdmitted = false;
            let secondFilePromise = pool
              .getPage('realm-a', 'file')
              .then((lease) => {
                secondFileAdmitted = true;
                return lease;
              });
            await new Promise((r) => setTimeout(r, 10));
            assert.false(
              secondFileAdmitted,
              'second file call waits behind admission control',
            );

            let moduleLease = await pool.getPage('realm-a', 'module');
            assert.ok(
              moduleLease.page,
              'module call bypasses admission and lands on a tab',
            );
            moduleLease.release();

            firstFile.release();
            let secondFile = await secondFilePromise;
            assert.true(
              secondFileAdmitted,
              'releasing the first file frees the admission slot',
            );
            secondFile.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('cancelling while waiting for file admission releases cleanly', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let semaphore = new TestSemaphore(2);
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              renderSemaphore: semaphore,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            let firstFile = await pool.getPage('realm-a', 'file');
            let controller = new AbortController();
            let cancelled = pool.getPage('realm-a', 'file', {
              signal: controller.signal,
            });
            controller.abort();
            await assert.rejects(
              cancelled,
              'aborted while queued on admission',
            );

            // Subsequent module call still goes through.
            let moduleLease = await pool.getPage('realm-a', 'module');
            assert.ok(moduleLease.page);
            moduleLease.release();

            firstFile.release();
            // And after releasing, a new file admission succeeds.
            let thirdFile = await pool.getPage('realm-a', 'file');
            thirdFile.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('waits.admissionMs reports time spent in the file-admission queue', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a', 'file');
            // Semantic check: the first call did not queue, so the
            // file-admission semaphore has no pending waiters. We use
            // the queue-depth snapshot rather than asserting against
            // first.waits.admissionMs — the latter is wall-clock and
            // can register as 1–2ms on slow CI from microtask
            // round-trip alone, even when the semaphore had a slot
            // immediately available. The intent of the test is "didn't
            // queue", which `admission.pending` answers directly.
            let snapAfterFirst = pool
              .getQueueDepthSnapshot()
              .affinities.find((a) => a.affinityKey === 'realm-a');
            let pendingAfterFirst = snapAfterFirst
              ? snapAfterFirst.admission.pending
              : 0;
            assert.strictEqual(
              pendingAfterFirst,
              0,
              'first file call did not queue (no admission waiters)',
            );

            // Second file call blocks on the admission semaphore (cap=1
            // at tabMax=2). Release the first after a short hold; the
            // second's admissionMs should reflect that hold.
            let holdMs = 20;
            let secondPromise = pool.getPage('realm-a', 'file');
            // Yield once so the second call's `acquire` lands in the
            // queue, then verify it's actually queued. Microtask flush
            // is enough — `acquire` queues synchronously after the
            // initial `await throwIfAborted` boundary.
            await new Promise((r) => setImmediate(r));
            let snapWhileQueued = pool
              .getQueueDepthSnapshot()
              .affinities.find((a) => a.affinityKey === 'realm-a');
            let pendingWhileQueued = snapWhileQueued
              ? snapWhileQueued.admission.pending
              : 0;
            assert.strictEqual(
              pendingWhileQueued,
              1,
              'second file call is queued behind admission',
            );

            setTimeout(() => first.release(), holdMs);
            let second = await secondPromise;
            assert.ok(
              second.waits.admissionMs >= holdMs - 5,
              `second file call reports admissionMs ≥ ${holdMs}ms (actual: ${second.waits.admissionMs})`,
            );
            second.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('module / command calls bypass admission, waits.admissionMs is zero', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            // Hold the only admission slot with a file call.
            let fileLease = await pool.getPage('realm-a', 'file');

            // Module / command calls bypass admission and land immediately.
            let moduleLease = await pool.getPage('realm-a', 'module');
            assert.strictEqual(
              moduleLease.waits.admissionMs,
              0,
              'module call skips admission entirely',
            );
            moduleLease.release();

            let commandLease = await pool.getPage('realm-a', 'command');
            assert.strictEqual(
              commandLease.waits.admissionMs,
              0,
              'command call skips admission entirely',
            );
            commandLease.release();

            fileLease.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('getQueueDepthSnapshot reports per-affinity admission pending/cap', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            // Before any file call has hit this affinity, admission
            // semaphore hasn't been lazily created. Snapshot reports
            // cap=0, pending=0 so operators can distinguish "admission
            // not configured for this affinity yet" from "cap is 0".
            let first = await pool.getPage('realm-a', 'file');
            let snap1 = pool.getQueueDepthSnapshot();
            let a1 = snap1.affinities.find((a) => a.affinityKey === 'realm-a');
            assert.ok(a1, 'realm-a shows up in snapshot');
            assert.strictEqual(
              a1!.admission.cap,
              1,
              'admission cap = affinityTabMax − 1',
            );
            assert.strictEqual(
              a1!.admission.pending,
              0,
              'no admission waiters when only caller holds the slot',
            );

            // Second file call blocks on admission. Snapshot should
            // report one pending waiter.
            let secondPromise = pool.getPage('realm-a', 'file');
            await new Promise((r) => setTimeout(r, 10));
            let snap2 = pool.getQueueDepthSnapshot();
            let a2 = snap2.affinities.find((a) => a.affinityKey === 'realm-a');
            assert.strictEqual(
              a2!.admission.pending,
              1,
              'one waiter queued behind the exhausted admission semaphore',
            );

            first.release();
            let second = await secondPromise;
            second.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('idle file-admission semaphore is dropped so the map does not grow unbounded', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            // While a file call holds admission, the semaphore is
            // present in the snapshot with a non-zero cap.
            let lease = await pool.getPage('realm-a', 'file');
            let busySnap = pool.getQueueDepthSnapshot();
            let busyAffinity = busySnap.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              busyAffinity!.admission.cap,
              1,
              'semaphore is present while a file call holds admission',
            );

            // After release and with no waiters, the semaphore is
            // idle. It should be dropped so the map stays bounded by
            // affinities currently serving a file call, not by total
            // affinities ever seen.
            lease.release();
            let idleSnap = pool.getQueueDepthSnapshot();
            let idleAffinity = idleSnap.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              idleAffinity!.admission.cap,
              0,
              'semaphore is dropped once in-use and pending both return to 0',
            );
            assert.strictEqual(
              idleAffinity!.admission.pending,
              0,
              'no waiters on the dropped semaphore',
            );

            // A fresh file call on the same affinity lazy-creates a
            // new semaphore — cheap, and the admission cap is
            // recomputed from the current affinityTabMax.
            let next = await pool.getPage('realm-a', 'file');
            let reusedSnap = pool.getQueueDepthSnapshot();
            let reusedAffinity = reusedSnap.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              reusedAffinity!.admission.cap,
              1,
              'subsequent file call lazy-creates a fresh semaphore',
            );
            next.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('PRERENDER_AFFINITY_FILE_CONCURRENCY unset: cap equals the deadlock-safety ceiling (no behavior change)', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let prevFileConcurrency =
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '5';
            delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            ({ pool } = makeStubPagePool({
              maxPages: 5,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();
            let lease = await pool.getPage('realm-a', 'file');
            let snap = pool.getQueueDepthSnapshot();
            let affinity = snap.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              affinity!.admission.cap,
              4,
              'default cap equals ceiling (affinityTabMax=5 → 4)',
            );
            lease.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
            if (prevFileConcurrency === undefined) {
              delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            } else {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY =
                prevFileConcurrency;
            }
          }
        });

        test('PRERENDER_AFFINITY_FILE_CONCURRENCY lowers the cap below the ceiling', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let prevFileConcurrency =
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '5';
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY = '1';
            ({ pool } = makeStubPagePool({
              maxPages: 5,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a', 'file');
            let snap1 = pool.getQueueDepthSnapshot();
            let affinity1 = snap1.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              affinity1!.admission.cap,
              1,
              'cap lowered to env override when override < ceiling',
            );

            // Second file call blocks on admission because cap=1.
            let holdMs = 20;
            let secondPromise = pool.getPage('realm-a', 'file');
            setTimeout(() => first.release(), holdMs);
            let second = await secondPromise;
            assert.ok(
              second.waits.admissionMs >= holdMs - 5,
              `second file call waited for admission (${second.waits.admissionMs}ms)`,
            );
            second.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
            if (prevFileConcurrency === undefined) {
              delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            } else {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY =
                prevFileConcurrency;
            }
          }
        });

        test('PRERENDER_AFFINITY_FILE_CONCURRENCY above ceiling is clamped to the ceiling', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let prevFileConcurrency =
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '3';
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY = '99';
            ({ pool } = makeStubPagePool({
              maxPages: 3,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();
            let lease = await pool.getPage('realm-a', 'file');
            let snap = pool.getQueueDepthSnapshot();
            let affinity = snap.affinities.find(
              (a) => a.affinityKey === 'realm-a',
            );
            assert.strictEqual(
              affinity!.admission.cap,
              2,
              'cap clamped to deadlock-safety ceiling (tabMax=3 → 2) even when env asks for 99',
            );
            lease.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
            if (prevFileConcurrency === undefined) {
              delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            } else {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY =
                prevFileConcurrency;
            }
          }
        });

        test('invalid PRERENDER_AFFINITY_FILE_CONCURRENCY falls back to the ceiling', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let prevFileConcurrency =
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '5';
            // Includes the empty-string case: it fails the
            // `raw !== ''` guard in the constructor and is treated
            // like unset — no warning, falls through to the ceiling.
            for (let badValue of ['0', '-1', '3.5', 'abc', 'NaN', '']) {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY = badValue;
              let { pool } = makeStubPagePool({
                maxPages: 5,
                disableFileAdmission: false,
              });
              try {
                await pool.warmStandbys();
                let lease = await pool.getPage('realm-a', 'file');
                let snap = pool.getQueueDepthSnapshot();
                let affinity = snap.affinities.find(
                  (a) => a.affinityKey === 'realm-a',
                );
                assert.strictEqual(
                  affinity!.admission.cap,
                  4,
                  `invalid env value ${JSON.stringify(badValue)} falls back to ceiling (4)`,
                );
                lease.release();
              } finally {
                await pool.closeAll();
              }
            }
          } finally {
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
            if (prevFileConcurrency === undefined) {
              delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            } else {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY =
                prevFileConcurrency;
            }
          }
        });

        test('module / command calls still bypass admission when PRERENDER_AFFINITY_FILE_CONCURRENCY=1', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let prevFileConcurrency =
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
          let pool: PagePool | undefined;
          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '3';
            process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY = '1';
            ({ pool } = makeStubPagePool({
              maxPages: 3,
              disableFileAdmission: false,
            }));
            await pool.warmStandbys();

            // A file call holds the only admission slot.
            let fileLease = await pool.getPage('realm-a', 'file');

            // Module and command calls skip admission entirely — they
            // don't queue behind the file slot. Both should land
            // immediately on a fresh tab.
            let moduleLease = await pool.getPage('realm-a', 'module');
            assert.strictEqual(
              moduleLease.waits.admissionMs,
              0,
              'module call bypasses admission even with cap exhausted',
            );
            moduleLease.release();

            let commandLease = await pool.getPage('realm-a', 'command');
            assert.strictEqual(
              commandLease.waits.admissionMs,
              0,
              'command call bypasses admission even with cap exhausted',
            );
            commandLease.release();

            fileLease.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
            if (prevFileConcurrency === undefined) {
              delete process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY;
            } else {
              process.env.PRERENDER_AFFINITY_FILE_CONCURRENCY =
                prevFileConcurrency;
            }
          }
        });

        test('prefers idle tab aligned to realm over standby tabs', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 2 });
          await pool.warmStandbys();

          let first = await pool.getPage('realm-a');
          first.release();
          await pool.warmStandbys();

          let second = await pool.getPage('realm-a');
          assert.strictEqual(
            second.pageId,
            first.pageId,
            'idle aligned tab reused when available',
          );
          assert.true(second.reused, 'reuse flagged for aligned idle tab');

          second.release();
          await pool.closeAll();
        });

        test('prefers standby over idle tabs from other realms', async function (assert) {
          let originalNow = Date.now;
          let now = 1000;
          (Date as any).now = () => now;
          let { pool } = makeStubPagePool({ maxPages: 1 });

          try {
            await pool.warmStandbys(); // standby at t=1000
            now = 1100;
            let realmALease = await pool.getPage('realm-a');
            realmALease.release();

            now = 2000;
            await pool.warmStandbys(); // standby created after idle realm tab
            let realmBLease = await pool.getPage('realm-b');
            assert.notStrictEqual(
              realmBLease.pageId,
              realmALease.pageId,
              'standby chosen instead of commandeering an idle realm tab',
            );
            assert.false(
              realmBLease.reused,
              'standby assignment marked as not reused',
            );
            realmBLease.release();
          } finally {
            await pool.closeAll();
            (Date as any).now = originalNow;
          }
        });

        test('enforces per-realm tab cap by queueing on an existing tab', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          let resolved = false;

          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '1';
            ({ pool } = makeStubPagePool({ maxPages: 2 }));
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a');
            let secondPromise = pool.getPage('realm-a').then((lease) => {
              resolved = true;
              return lease;
            });

            await new Promise((resolve) => setTimeout(resolve, 5));
            assert.false(resolved, 'second request waits when tab cap reached');

            first.release();
            let second = await secondPromise;
            assert.strictEqual(
              second.pageId,
              first.pageId,
              'queued request reuses the existing tab',
            );
            assert.true(second.reused, 'reuse flagged for queued request');
            second.release();
          } finally {
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('queues on the least-pending tab when the realm cap is met', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          let originalNow = Date.now;
          let now = 1000;
          (Date as any).now = () => now;
          let thirdResolved = false;
          let fourthResolved = false;

          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({ maxPages: 2 }));
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a');
            now = 1100;
            let second = await pool.getPage('realm-a');

            let thirdPromise = pool.getPage('realm-a').then((lease) => {
              thirdResolved = true;
              return lease;
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
            let fourthPromise = pool.getPage('realm-a').then((lease) => {
              fourthResolved = true;
              return lease;
            });

            second.release();
            await new Promise((resolve) => setTimeout(resolve, 5));
            assert.true(
              fourthResolved,
              'request queued on least-pending tab unblocks first',
            );
            assert.false(
              thirdResolved,
              'request queued on busier tab still waits',
            );

            let fourth = await fourthPromise;
            assert.strictEqual(
              fourth.pageId,
              second.pageId,
              'fourth request queued on least-pending tab',
            );

            first.release();
            let third = await thirdPromise;
            assert.strictEqual(
              third.pageId,
              first.pageId,
              'third request queued on the LRU tab when pending counts tied',
            );
            fourth.release();
            third.release();
          } finally {
            (Date as any).now = originalNow;
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('a queued cross-realm request waits for a tab of its own realm', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 1 });
          await pool.warmStandbys();

          let first = await pool.getPage('realm-a');
          await pool.warmStandbys();
          let blocker = await pool.getPage('realm-c');

          let order: string[] = [];
          let secondPromise = pool.getPage('realm-a').then((lease) => {
            order.push('a');
            return lease;
          });
          let thirdPromise = pool.getPage('realm-b').then((lease) => {
            order.push('b');
            return lease;
          });

          first.release();

          let second = await secondPromise;
          assert.deepEqual(order, ['a'], 'queued realm-a request runs first');
          assert.true(
            pool.getWarmAffinities().includes('realm-a'),
            'tab aligned to realm-a while queued work runs',
          );
          second.release();
          blocker.release();

          let third = await thirdPromise;
          assert.deepEqual(
            order,
            ['a', 'b'],
            'queued realm-b request runs after',
          );
          assert.true(
            pool.getWarmAffinities().includes('realm-b'),
            'realm-b has a tab when its queued request starts',
          );
          assert.notStrictEqual(
            third.pageId,
            first.pageId,
            "realm-b's request does not run on realm-a's tab",
          );
          assert.notStrictEqual(
            third.pageId,
            blocker.pageId,
            "realm-b's request does not run on realm-c's tab",
          );
          third.release();

          await pool.closeAll();
        });

        test('does not reassign a busy tab with queued work across realms', async function (assert) {
          let { pool } = makeStubPagePool({
            maxPages: 1,
            disableStandbyRefill: true,
          });

          try {
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a');

            let secondPromise = pool.getPage('realm-a');
            let thirdPromise = pool.getPage('realm-b');

            await assert.rejects(
              thirdPromise,
              /No standby page available for prerender/,
              'cross-realm request rejects when only busy tab has queued work',
            );

            first.release();
            let second = await secondPromise;
            assert.strictEqual(
              second.pageId,
              first.pageId,
              'queued same-realm request keeps the original tab',
            );
            second.release();

            assert.false(
              pool.getWarmAffinities().includes('realm-b'),
              'cross-realm request does not reassign the tab',
            );
          } finally {
            await pool.closeAll();
          }
        });

        test("a cross-realm request never takes another realm's tab, busy or freed", async function (assert) {
          let { pool } = makeStubPagePool({
            maxPages: 1,
            disableStandbyRefill: true,
          });

          try {
            await pool.warmStandbys();

            let first = await pool.getPage('realm-a');

            let sameResolved = false;
            let crossPromise = pool.getPage('realm-b');
            let samePromise = pool.getPage('realm-a').then((lease) => {
              sameResolved = true;
              return lease;
            });

            await assert.rejects(
              crossPromise,
              /No standby page available for prerender/,
              'the cross-realm request finds no tab it may take',
            );
            assert.false(sameResolved, 'the same-realm request queues');

            first.release();

            let same = await samePromise;
            assert.strictEqual(
              same.pageId,
              first.pageId,
              'the same-realm request uses the same tab',
            );
            assert.false(
              pool.getWarmAffinities().includes('realm-b'),
              "the tab is still realm-a's",
            );
            same.release();
          } finally {
            await pool.closeAll();
          }
        });

        test('does not oversubscribe contexts during async eviction', async function (assert) {
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          let pool: PagePool | undefined;
          let active = 0;
          let peak = 0;
          let resolveClose!: () => void;
          let closeGate = new Promise<void>((resolve) => {
            resolveClose = resolve;
          });

          try {
            process.env.PRERENDER_AFFINITY_TAB_MAX = '2';
            ({ pool } = makeStubPagePool({
              maxPages: 2,
              closeContextDelay: async () => closeGate,
              onContextCreated() {
                active++;
                peak = Math.max(peak, active);
              },
              onContextClosed() {
                active--;
              },
            }));

            await pool.warmStandbys();

            let first = await pool.getPage('realm-a');
            let second = await pool.getPage('realm-a');

            await pool.disposeAffinity('realm-a', { awaitIdle: false });
            await pool.warmStandbys();

            assert.ok(
              peak <= 3,
              'context count stays within maxPages+1 during async eviction',
            );

            first.release();
            second.release();
            resolveClose();
          } finally {
            if (resolveClose) {
              resolveClose();
            }
            await pool?.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });

        test('creates spare standby when pool is at capacity', async function (assert) {
          let { pool, contextsCreated } = makeStubPagePool({ maxPages: 1 });
          await pool.warmStandbys();
          assert.strictEqual(
            contextsCreated.length,
            1,
            'initial standby created up to maxPages',
          );

          let first = await pool.getPage('realm-standby');
          assert.false(first.reused, 'first checkout uses standby page');

          await pool.warmStandbys();
          assert.strictEqual(
            contextsCreated.length,
            2,
            'spare standby created once the only slot is occupied',
          );
          first.release();
          await pool.closeAll();
        });

        test('standby pages bind to the first realm they serve', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 2 });
          await pool.warmStandbys(); // fill initial standbys

          let realmAFirst = await pool.getPage('realm-a');
          let realmAFirstId = realmAFirst.pageId;
          realmAFirst.release();
          await pool.warmStandbys(); // replenish after consuming standby
          let realmBFirst = await pool.getPage('realm-b');
          let realmBFirstId = realmBFirst.pageId;
          realmBFirst.release();
          await pool.warmStandbys(); // replenish again to keep standbys warm

          let realmASecond = await pool.getPage('realm-a');
          let realmBSecond = await pool.getPage('realm-b');

          assert.false(realmAFirst.reused, 'first realm A call not reused');
          assert.false(realmBFirst.reused, 'first realm B call not reused');
          assert.true(realmASecond.reused, 'realm A reuses its page');
          assert.true(realmBSecond.reused, 'realm B reuses its page');
          assert.strictEqual(
            realmASecond.pageId,
            realmAFirstId,
            'realm A keeps the same page',
          );
          assert.strictEqual(
            realmBSecond.pageId,
            realmBFirstId,
            'realm B keeps the same page',
          );
          assert.notStrictEqual(
            realmAFirstId,
            realmBFirstId,
            'distinct pages per realm from standbys',
          );
          realmASecond.release();
          realmBSecond.release();
          await pool.closeAll();
        });

        test('each tab uses a separate browser context', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 2 });
          await pool.warmStandbys();

          let first = await pool.getPage('realm-a');
          let second = await pool.getPage('realm-b');

          assert.notStrictEqual(
            first.page.browserContext(),
            second.page.browserContext(),
            'pages from different tabs are isolated by browser context',
          );
          await first.page.evaluate(
            (key: string, value: string) => localStorage.setItem(key, value),
            'boxel-test-local-storage-key',
            'realm-a-value',
          );
          let firstValue = await first.page.evaluate(
            (key: string) => localStorage.getItem(key),
            'boxel-test-local-storage-key',
          );
          let secondValue = await second.page.evaluate(
            (key: string) => localStorage.getItem(key),
            'boxel-test-local-storage-key',
          );
          assert.strictEqual(
            firstValue,
            'realm-a-value',
            'localStorage value is readable in the context that set it',
          );
          assert.strictEqual(
            secondValue,
            null,
            'localStorage value is not visible across browser contexts',
          );

          first.release();
          second.release();
          await pool.closeAll();
        });

        test('evicts idle realms without touching standbys', async function (assert) {
          let { pool, contextsCreated, contextsClosed } = makeStubPagePool({
            maxPages: 2,
          });
          await pool.warmStandbys();

          assert.strictEqual(
            contextsCreated.length,
            2,
            'initial standbys created up to maxPages',
          );

          let realmLease = await pool.getPage('realm-a');
          await pool.warmStandbys(); // ensure standby pool replenishment settles before idle sweep
          realmLease.release();

          let originalNow = Date.now;
          try {
            let now = Date.now();
            (Date as any).now = () => now + 13 * 60 * 60 * 1000; // 13 hours later

            let evicted = await pool.evictIdleAffinities(12 * 60 * 60 * 1000);

            assert.deepEqual(evicted, ['realm-a'], 'idle affinity evicted');
            assert.deepEqual(
              pool.getWarmAffinities(),
              [],
              'affinity entry removed from warm set',
            );
            let closedAtEviction = [...contextsClosed];
            assert.deepEqual(
              closedAtEviction,
              [contextsCreated[0]],
              'only the realm-bound page closed during idle eviction',
            );
            assert.true(
              contextsCreated.length > closedAtEviction.length,
              'standby pages remain available after idle eviction',
            );
          } finally {
            (Date as any).now = originalNow;
            await pool.closeAll();
          }
        });

        test('idle eviction skips unassigned standbys', async function (assert) {
          let { pool, contextsCreated, contextsClosed } = makeStubPagePool({
            maxPages: 1,
          });
          await pool.warmStandbys();

          let createdBeforeSweep = contextsCreated.length;
          let evicted = await pool.evictIdleAffinities(1);
          let closedAfterSweep = contextsClosed.length;

          assert.deepEqual(evicted, [], 'no idle affinities to evict');
          assert.strictEqual(
            contextsCreated.length,
            createdBeforeSweep,
            'standby pool untouched by idle eviction',
          );
          assert.strictEqual(
            closedAfterSweep,
            0,
            'no contexts closed when only standbys are present',
          );
          await pool.closeAll();
        });
      });

      module('shared BrowserContext (CS-10817)', function () {
        test('disposeAffinity with retainSharedContext keeps an orphan for re-warm', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 2 });
          await pool.warmStandbys();

          let first = await pool.getPage('realm-a');
          let firstContext = first.page.browserContext();
          first.release();
          // Simulates the eviction path in render-runner.ts (unusable
          // / retry) — the page is dead but the realm's warm cache
          // in the BrowserContext is still valid.
          await pool.disposeAffinity('realm-a', {
            awaitIdle: true,
            retainSharedContext: true,
          });

          let snapshot = pool.getSharedContextSnapshot();
          let orphan = snapshot.entries.find(
            (e) => e.affinityKey === 'realm-a',
          );
          assert.ok(orphan, 'shared context row kept for realm-a');
          assert.strictEqual(
            orphan?.pageCount,
            0,
            'pageCount is zero (orphan)',
          );
          assert.false(
            orphan?.closing,
            'orphan is not marked closing until cap evicts or explicit close',
          );
          // Subsequent getPage for the same affinity must reuse the
          // orphan context, not spawn a fresh one.
          let second = await pool.getPage('realm-a');
          assert.strictEqual(
            second.page.browserContext(),
            firstContext,
            're-warm spawns the new page in the orphan BrowserContext',
          );
          second.release();
          await pool.closeAll();
        });

        test('disposeAffinity without retainSharedContext closes the context', async function (assert) {
          let { pool } = makeStubPagePool({ maxPages: 2 });
          await pool.warmStandbys();

          let first = await pool.getPage('realm-a');
          let firstContext = first.page.browserContext();
          first.release();
          await pool.disposeAffinity('realm-a');

          assert.strictEqual(
            pool
              .getSharedContextSnapshot()
              .entries.find((e) => e.affinityKey === 'realm-a'),
            undefined,
            'dispose without retain tears the shared-context row down',
          );

          let second = await pool.getPage('realm-a');
          assert.notStrictEqual(
            second.page.browserContext(),
            firstContext,
            'post-dispose visit gets a fresh BrowserContext',
          );
          second.release();
          await pool.closeAll();
        });

        test('LRU evicts the oldest orphan when #sharedContextCap is exceeded', async function (assert) {
          let originalNow = Date.now;
          let now = 1000;
          (Date as any).now = () => now;
          let previousCap = process.env.PRERENDER_SHARED_CONTEXT_CAP;
          process.env.PRERENDER_SHARED_CONTEXT_CAP = '2';
          let { pool, contextsClosed } = makeStubPagePool({
            maxPages: 3,
            disableStandbyRefill: true,
          });
          let orphanFor = async (affinityKey: string) => {
            let lease = await pool.getPage(affinityKey);
            lease.release();
            await pool.disposeAffinity(affinityKey, {
              awaitIdle: true,
              retainSharedContext: true,
            });
            now += 10;
          };
          try {
            await pool.warmStandbys();

            await orphanFor('realm-a'); // t=1000
            await orphanFor('realm-b'); // t=1010
            // size = 2 so far; still within cap=2.
            assert.strictEqual(
              pool.getSharedContextSnapshot().entries.length,
              2,
              'two orphans retained under the cap',
            );

            // Creating a third orphan pushes total to 3 > cap=2 —
            // oldest orphan (realm-a) evicted.
            await orphanFor('realm-c');
            let snapshot = pool.getSharedContextSnapshot();
            assert.false(
              snapshot.entries.some((e) => e.affinityKey === 'realm-a'),
              'oldest orphan evicted by LRU when cap exceeded',
            );
            assert.true(
              snapshot.entries.some((e) => e.affinityKey === 'realm-b'),
              'newer orphan retained',
            );
            assert.true(
              snapshot.entries.some((e) => e.affinityKey === 'realm-c'),
              'most-recent orphan retained',
            );
            assert.ok(
              contextsClosed.length >= 1,
              'evicted orphan context was closed by LRU sweep',
            );
          } finally {
            await pool.closeAll();
            (Date as any).now = originalNow;
            if (previousCap === undefined) {
              delete process.env.PRERENDER_SHARED_CONTEXT_CAP;
            } else {
              process.env.PRERENDER_SHARED_CONTEXT_CAP = previousCap;
            }
          }
        });

        test('LRU does not evict active (in-use) shared contexts', async function (assert) {
          let previousCap = process.env.PRERENDER_SHARED_CONTEXT_CAP;
          process.env.PRERENDER_SHARED_CONTEXT_CAP = '1';
          let { pool } = makeStubPagePool({
            maxPages: 3,
            disableStandbyRefill: true,
          });
          try {
            await pool.warmStandbys();

            // realm-a is held — active (pageCount=1). Exceeding cap
            // must NOT evict it.
            let first = await pool.getPage('realm-a');

            // Orphan realm-b.
            let second = await pool.getPage('realm-b');
            second.release();
            await pool.disposeAffinity('realm-b', {
              awaitIdle: true,
              retainSharedContext: true,
            });

            // Claim realm-c — two shared contexts exist (realm-a
            // active, realm-b orphan). Claiming realm-c pushes total
            // to 3 > cap=1; sweep should close realm-b, leave realm-a.
            let third = await pool.getPage('realm-c');

            let snapshot = pool.getSharedContextSnapshot();
            assert.true(
              snapshot.entries.some((e) => e.affinityKey === 'realm-a'),
              'active realm-a context survives LRU sweep',
            );
            assert.false(
              snapshot.entries.some((e) => e.affinityKey === 'realm-b'),
              'orphan realm-b evicted to make room under cap',
            );

            first.release();
            third.release();
          } finally {
            await pool.closeAll();
            if (previousCap === undefined) {
              delete process.env.PRERENDER_SHARED_CONTEXT_CAP;
            } else {
              process.env.PRERENDER_SHARED_CONTEXT_CAP = previousCap;
            }
          }
        });

        test('additional tabs at tabMax > 1 do not leak their BrowserContext on close', async function (assert) {
          // Regression guard: when a second/third getPage takes
          // another standby, that standby's BrowserContext is
          // different from the one recorded in `#sharedContexts` for
          // the affinity. `#closeEntry` has to notice the mismatch
          // and close the entry's own context — otherwise the
          // shared-context bookkeeping would only tear down the
          // first-registered context and leak the rest.
          let prevTabMax = process.env.PRERENDER_AFFINITY_TAB_MAX;
          process.env.PRERENDER_AFFINITY_TAB_MAX = '3';
          let { pool, contextsCreated, contextsClosed } = makeStubPagePool({
            maxPages: 3,
          });
          try {
            await pool.warmStandbys();

            let createdBefore = contextsCreated.length;
            let first = await pool.getPage('realm-a');
            let second = await pool.getPage('realm-a');
            let third = await pool.getPage('realm-a');

            // First page adopts a standby's context; subsequent tabs
            // take another standby, so the contexts differ —
            // #closeEntry's mismatch branch is what guarantees no
            // leak.
            assert.notStrictEqual(
              first.page.browserContext(),
              second.page.browserContext(),
              'second tab uses the next standby BrowserContext',
            );
            assert.strictEqual(
              pool.getSharedContextSnapshot().entries.length,
              1,
              'sharedContexts tracks exactly one context for the affinity',
            );

            let closedBefore = contextsClosed.length;
            first.release();
            second.release();
            third.release();
            await pool.disposeAffinity('realm-a');

            let netCreated = contextsCreated.length - createdBefore;
            let netClosed = contextsClosed.length - closedBefore;
            assert.strictEqual(
              netClosed,
              netCreated,
              'every BrowserContext opened during the test was closed — no leak',
            );
          } finally {
            await pool.closeAll();
            if (prevTabMax === undefined) {
              delete process.env.PRERENDER_AFFINITY_TAB_MAX;
            } else {
              process.env.PRERENDER_AFFINITY_TAB_MAX = prevTabMax;
            }
          }
        });
      });
    });
  }

  module('prerender - module retries', function () {
    test('module prerender retries with clear cache on retry signature', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderModuleAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts: Array<RenderRouteOptions | undefined> = [];
      let retryRealm = 'https://retry.example/';
      let moduleURL = `${retryRealm}module.gts`;

      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderModuleAttempt = async function (
          args: Parameters<RenderRunner['prerenderModuleAttempt']>[0],
        ) {
          let { affinityType, affinityValue, url, renderOptions } = args;
          attempts.push(renderOptions);
          attemptCount++;
          let baseResponse = {
            id: url,
            nonce: `nonce-${attemptCount}`,
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: [],
            definitions: {},
          };
          let response: ModuleRenderResponse =
            attemptCount === 1
              ? {
                  ...baseResponse,
                  status: 'error',
                  error: {
                    type: 'module-error',
                    error: {
                      message: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                      status: 500,
                      title: 'boom',
                      additionalErrors: null,
                      stack: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                    },
                  },
                }
              : {
                  ...baseResponse,
                  status: 'ready',
                };

          return {
            response,
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: `page-${attemptCount}`,
              affinityType,
              affinityValue,
              reused: attemptCount > 1,
              evicted: false,
              timedOut: false,
            },
          };
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });

        let result = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: retryRealm,
          realm: retryRealm,
          url: moduleURL,
          auth: 'test-auth',
        });

        assert.strictEqual(
          attempts.length,
          2,
          'prerender retries once with clearCache',
        );
        assert.strictEqual(
          attempts[0],
          undefined,
          'first attempt uses provided render options',
        );
        assert.deepEqual(
          attempts[1],
          { clearCache: true },
          'second attempt enables clearCache',
        );
        assert.strictEqual(
          result.response.status,
          'ready',
          'successful response returned after retry',
        );
      } finally {
        RenderRunner.prototype.prerenderModuleAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });
  });

  module('prerender - host chunk import failures', function () {
    // What a tab reports once it has failed to fetch a host chunk: the
    // loader's message for the module that needed the chunk, with Chrome's
    // import failure as its cause.
    function hostChunkImportFailure(chunkURL: string) {
      return {
        message: `encountered error loading module "https://chunk-retry.example/module.gts": unable to fetch https://packages/@cardstack/runtime-common/helpers/ai`,
        status: 500,
        title: 'boom',
        additionalErrors: [
          {
            message: `fetch failed for https://packages/@cardstack/runtime-common/helpers/ai: Failed to fetch dynamically imported module: ${chunkURL}`,
            status: 500,
            additionalErrors: null,
          },
        ],
      };
    }

    function attemptResult<T>(
      response: T,
      args: { affinityType: 'realm' | 'user'; affinityValue: string },
      attemptCount: number,
      evicted: boolean,
    ) {
      return {
        response,
        timings: {
          launchMs: 0,
          renderMs: 1,
          waits: {
            semaphoreMs: 0,
            admissionMs: 0,
            tabQueueMs: 0,
            tabStartupMs: 0,
            tabProbeMs: 0,
          },
        },
        pool: {
          pageId: `page-${attemptCount}`,
          affinityType: args.affinityType,
          affinityValue: args.affinityValue,
          reused: false,
          evicted,
          timedOut: false,
        },
      };
    }

    test('a host chunk import failure is recognised through the errors nested under it', async function (assert) {
      let runner = new RenderRunner({
        pagePool: undefined as unknown as PagePool,
        boxelHostURL: 'https://host.example',
      });
      assert.strictEqual(
        runner.failedHostChunkImport({
          type: 'module-error',
          error: hostChunkImportFailure(
            'https://host.example/assets/ai-abc123.js',
          ),
        }),
        'https://host.example/assets/ai-abc123.js',
        'names the chunk from the nested cause',
      );
      assert.strictEqual(
        runner.failedHostChunkImport({
          type: 'module-error',
          error: {
            message: `encountered error loading module "https://chunk-retry.example/module.gts": unable to fetch https://chunk-retry.example/missing.gts: 404`,
            status: 404,
            additionalErrors: null,
          },
        }),
        undefined,
        'a card module the loader could not fetch is not a host chunk failure',
      );
      assert.strictEqual(
        runner.failedHostChunkImport(undefined),
        undefined,
        'no error, no failure',
      );
    });

    // A tab whose module route answers with `routeResponse`, in a pool that
    // records the affinities it disposes. It answers the few page calls a
    // module render makes: the session write, the transition to the module
    // route, the wait for its output, and the read of that output.
    function fakeModuleTab(
      routeResponse: (id: string, nonce: string) => ModuleRenderResponse,
    ) {
      let disposed: string[] = [];
      let transition: { id: string; nonce: string } | undefined;
      let page = {
        url: () => 'https://host.example/module',
        isClosed: () => false,
        waitForFunction: async () => ({}),
        evaluate: async (_fn: unknown, ...args: unknown[]) => {
          if (args[0] === 'module' && Array.isArray(args[1])) {
            let [id, nonce] = args[1] as [string, string];
            transition = { id, nonce };
            return undefined;
          }
          if (args.length === 0 && transition) {
            let response = routeResponse(transition.id, transition.nonce);
            return {
              status: response.status,
              value: JSON.stringify(response),
              id: transition.id,
              nonce: transition.nonce,
            };
          }
          return undefined;
        },
      };
      let pagePool = {
        getPage: async () => ({
          page,
          reused: true,
          launchMs: 0,
          waits: {
            semaphoreMs: 0,
            admissionMs: 0,
            tabQueueMs: 0,
            tabStartupMs: 0,
            tabProbeMs: 0,
          },
          pageId: 'fake-tab',
          release: () => {},
        }),
        resetConsoleErrors: () => {},
        takeConsoleErrors: () => [],
        disposeAffinity: async (affinityKey: string) => {
          disposed.push(affinityKey);
        },
      };
      return { pagePool: pagePool as unknown as PagePool, disposed };
    }

    function moduleRouteError(
      id: string,
      nonce: string,
      error: ModuleRenderResponse['error'],
    ): ModuleRenderResponse {
      return {
        id,
        nonce,
        status: 'error',
        isShimmed: false,
        lastModified: 0,
        createdAt: 0,
        deps: [],
        definitions: {},
        error,
      };
    }

    test('a module render whose route reports a failed host chunk import evicts the tab', async function (assert) {
      let realm = 'https://chunk-retry.example/';
      let { pagePool, disposed } = fakeModuleTab((id, nonce) =>
        moduleRouteError(id, nonce, {
          type: 'module-error',
          error: hostChunkImportFailure(
            'https://host.example/assets/ai-abc123.js',
          ),
        }),
      );
      let runner = new RenderRunner({
        pagePool,
        boxelHostURL: 'https://host.example',
      });
      let result = await runner.prerenderModuleAttempt({
        affinityType: 'realm',
        affinityValue: realm,
        realm,
        url: `${realm}module.gts`,
        auth: 'test-auth',
      });
      assert.strictEqual(
        result.response.status,
        'error',
        'the route error is returned',
      );
      assert.true(result.pool.evicted, 'the attempt reports the tab evicted');
      assert.deepEqual(
        disposed,
        [
          toAffinityKey({
            affinityType: 'realm',
            affinityValue: realm,
            auth: 'test-auth',
          }),
        ],
        'the tab is disposed so the next attempt gets a fresh one',
      );
    });

    test('a module render whose route reports an ordinary module error keeps the tab', async function (assert) {
      let realm = 'https://chunk-retry.example/';
      let { pagePool, disposed } = fakeModuleTab((id, nonce) =>
        moduleRouteError(id, nonce, {
          type: 'module-error',
          error: {
            message: `encountered error loading module "${id}": rejected promise from an RSVP chain`,
            status: 500,
            additionalErrors: null,
          },
        }),
      );
      let runner = new RenderRunner({
        pagePool,
        boxelHostURL: 'https://host.example',
      });
      let result = await runner.prerenderModuleAttempt({
        affinityType: 'realm',
        affinityValue: realm,
        realm,
        url: `${realm}broken.gts`,
        auth: 'test-auth',
      });
      assert.strictEqual(
        result.response.status,
        'error',
        'the route error is returned',
      );
      assert.false(result.pool.evicted, 'the tab is not evicted');
      assert.deepEqual(disposed, [], 'nothing is disposed');
    });

    test('module prerender retries on a fresh tab when the evicted tab failed to import a host chunk', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderModuleAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts: Array<RenderRouteOptions | undefined> = [];
      let realm = 'https://chunk-retry.example/';
      let moduleURL = `${realm}module.gts`;
      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderModuleAttempt = async function (
          args: Parameters<RenderRunner['prerenderModuleAttempt']>[0],
        ) {
          attempts.push(args.renderOptions);
          attemptCount++;
          let baseResponse = {
            id: args.url,
            nonce: `nonce-${attemptCount}`,
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: [],
            definitions: {},
          };
          let response: ModuleRenderResponse =
            attemptCount === 1
              ? {
                  ...baseResponse,
                  status: 'error',
                  error: {
                    type: 'module-error',
                    error: hostChunkImportFailure(
                      'https://host.example/assets/ai-abc123.js',
                    ),
                  },
                }
              : { ...baseResponse, status: 'ready' };
          return attemptResult(
            response,
            args,
            attemptCount,
            attemptCount === 1,
          );
        };
        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });
        let result = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: moduleURL,
          auth: 'test-auth',
        });
        assert.strictEqual(attempts.length, 2, 'one retry on a fresh tab');
        assert.strictEqual(
          attempts[1],
          undefined,
          'the retry renders with the same options, not a cleared cache',
        );
        assert.strictEqual(
          result.response.status,
          'ready',
          'the fresh tab result is returned',
        );
      } finally {
        RenderRunner.prototype.prerenderModuleAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });

    test('module prerender returns a module error that names no host chunk without retrying', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderModuleAttempt;
      let prerenderer: Prerenderer | undefined;
      let attemptCount = 0;
      let realm = 'https://chunk-retry.example/';
      try {
        RenderRunner.prototype.prerenderModuleAttempt = async function (
          args: Parameters<RenderRunner['prerenderModuleAttempt']>[0],
        ) {
          attemptCount++;
          let response: ModuleRenderResponse = {
            id: args.url,
            nonce: `nonce-${attemptCount}`,
            isShimmed: false,
            lastModified: 0,
            createdAt: 0,
            deps: [],
            definitions: {},
            status: 'error',
            error: {
              type: 'module-error',
              error: {
                message: `encountered error loading module "${args.url}": SyntaxError: Unexpected token`,
                status: 500,
                additionalErrors: null,
              },
            },
          };
          return attemptResult(response, args, attemptCount, false);
        };
        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });
        let result = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: `${realm}broken.gts`,
          auth: 'test-auth',
        });
        assert.strictEqual(attemptCount, 1, 'no retry');
        assert.strictEqual(
          result.response.status,
          'error',
          'the module error is returned',
        );
      } finally {
        RenderRunner.prototype.prerenderModuleAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });

    // Renders a module against a stubbed attempt that answers each call with
    // the next of `answers`, the last one repeating.
    async function renderModuleWith(
      answers: {
        error?: SerializedError;
        evicted?: boolean;
        // How long the stubbed attempt takes before it returns.
        durationMs?: number;
      }[],
      opts?: { timeoutMs?: number },
    ) {
      let originalAttempt = RenderRunner.prototype.prerenderModuleAttempt;
      let prerenderer: Prerenderer | undefined;
      let attemptTimeouts: (number | undefined)[] = [];
      let realm = 'https://chunk-retry.example/';
      try {
        RenderRunner.prototype.prerenderModuleAttempt = async function (
          args: Parameters<RenderRunner['prerenderModuleAttempt']>[0],
        ) {
          let { error, evicted, durationMs } =
            answers[Math.min(attemptTimeouts.length, answers.length - 1)];
          attemptTimeouts.push(args.opts?.timeoutMs);
          if (durationMs) {
            await new Promise((r) => setTimeout(r, durationMs));
          }
          let nonce = `nonce-${attemptTimeouts.length}`;
          let response: ModuleRenderResponse = error
            ? moduleRouteError(args.url, nonce, {
                type: 'module-error',
                // Each attempt reports an error object of its own.
                error: structuredClone(error),
              })
            : {
                id: args.url,
                nonce,
                status: 'ready',
                isShimmed: false,
                lastModified: 0,
                createdAt: 0,
                deps: [],
                definitions: {},
              };
          return attemptResult(
            response,
            args,
            attemptTimeouts.length,
            evicted ?? false,
          );
        };
        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });
        let { response } = await prerenderer.prerenderModule({
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: `${realm}module.gts`,
          auth: 'test-auth',
          ...(opts ? { opts } : {}),
        });
        return { response, attemptTimeouts };
      } finally {
        RenderRunner.prototype.prerenderModuleAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    }

    let hostChunkError = hostChunkImportFailure(
      'https://host.example/assets/ai-abc123.js',
    );

    test('a module whose host chunk fails to import on the fresh tab too is marked as a network failure', async function (assert) {
      let { response, attemptTimeouts } = await renderModuleWith([
        { error: hostChunkError, evicted: true },
      ]);
      assert.strictEqual(attemptTimeouts.length, 2, 'one retry');
      assert.true(response.error?.error.gatewayFailure);
    });

    test('a dropped module fetch is retried, in the time left, when the console also names a failed host chunk', async function (assert) {
      let { response, attemptTimeouts } = await renderModuleWith(
        [
          {
            error: {
              ...hostChunkError,
              message:
                'fetch failed for https://chunk-retry.example/module.gts: Failed to fetch',
            },
            durationMs: 50,
          },
          {},
        ],
        { timeoutMs: 10_000 },
      );
      assert.strictEqual(attemptTimeouts.length, 2, 'one retry');
      assert.strictEqual(response.status, 'ready');
      let retryTimeout = attemptTimeouts[1] ?? Infinity;
      assert.true(
        retryTimeout < 10_000,
        `the retry has less than the whole limit (got ${attemptTimeouts[1]}ms)`,
      );
    });

    test("a module's own error is not a network failure when only the console names a failed host chunk", async function (assert) {
      let { response, attemptTimeouts } = await renderModuleWith([
        {
          error: {
            ...hostChunkError,
            message: 'SyntaxError: Unexpected token',
          },
        },
      ]);
      assert.strictEqual(attemptTimeouts.length, 1, 'no retry');
      assert.strictEqual(response.error?.error.gatewayFailure, undefined);
    });

    test('a dropped module fetch is marked but not retried when less time remains than the attempt took', async function (assert) {
      let { response, attemptTimeouts } = await renderModuleWith(
        [
          {
            error: {
              message: 'Failed to fetch',
              status: 500,
              additionalErrors: null,
            },
            durationMs: 150,
          },
          {},
        ],
        { timeoutMs: 200 },
      );
      assert.strictEqual(attemptTimeouts.length, 1, 'no retry');
      assert.true(response.error?.error.gatewayFailure);
    });

    test('card prerender retries on a fresh tab when the evicted tab failed to import a host chunk', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts: Array<RenderRouteOptions | undefined> = [];
      let realm = 'https://chunk-retry.example/';
      let cardURL = `${realm}card`;
      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderVisitAttempt = async function (
          args: Parameters<RenderRunner['prerenderVisitAttempt']>[0],
        ) {
          attempts.push(args.renderOptions);
          attemptCount++;
          let baseResponse: RenderResponse = {
            serialized: null,
            searchDoc: null,
            displayNames: null,
            deps: null,
            types: null,
            iconHTML: null,
            isolatedHTML: `${args.url}-render-${attemptCount}`,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            markdown: null,
          };
          let card: RenderResponse =
            attemptCount === 1
              ? {
                  ...baseResponse,
                  error: {
                    type: 'instance-error',
                    error: hostChunkImportFailure(
                      'https://host.example/assets/tool-field-def456.js',
                    ),
                  },
                }
              : baseResponse;
          return attemptResult(
            { card },
            args,
            attemptCount,
            attemptCount === 1,
          );
        };
        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });
        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: cardURL,
          auth: 'test-auth',
        });
        assert.strictEqual(attempts.length, 2, 'one retry on a fresh tab');
        assert.deepEqual(
          attempts[1],
          { cardRender: true },
          'the retry renders with the same options, not a cleared cache',
        );
        assert.notOk(result.response.error, 'the fresh tab result is returned');
        assert.strictEqual(
          result.response.isolatedHTML,
          `${cardURL}-render-2`,
          'the response came from the retry',
        );
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });
  });

  module('prerender - capture fetch failures', function () {
    let realm = 'https://capture-retry.example/';
    let cardURL = `${realm}card`;
    let ready: CapturePrerenderResponse = {
      status: 'ready',
      base64: 'cG5n',
      width: 800,
      height: 600,
    };

    // Runs one capture against a stubbed attempt that answers each call with
    // the next response in `responses`, and reports how many attempts ran.
    async function captureWith(
      responses: {
        response: CapturePrerenderResponse;
        evicted: boolean;
        timedOut?: boolean;
        // How long the stubbed attempt takes before it returns.
        durationMs?: number;
      }[],
      opts?: { timeoutMs?: number },
    ) {
      let originalAttempt = RenderRunner.prototype.runCaptureAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts = 0;
      let attemptTimeouts: (number | undefined)[] = [];
      try {
        RenderRunner.prototype.runCaptureAttempt = async function (
          args: Parameters<RenderRunner['runCaptureAttempt']>[0],
        ) {
          let { response, evicted, timedOut, durationMs } =
            responses[Math.min(attempts, responses.length - 1)];
          attempts++;
          attemptTimeouts.push(args.opts?.timeoutMs);
          if (durationMs) {
            await new Promise((r) => setTimeout(r, durationMs));
          }
          return {
            response,
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: `page-${attempts}`,
              affinityType: args.affinityType,
              affinityValue: args.affinityValue,
              reused: false,
              evicted,
              timedOut: timedOut ?? false,
            },
          };
        };
        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });
        let result = await prerenderer.prerenderCapture({
          realm,
          url: cardURL,
          auth: 'test-auth',
          format: 'isolated',
          ...(opts ? { opts } : {}),
        });
        return { result, attempts, attemptTimeouts };
      } finally {
        RenderRunner.prototype.runCaptureAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    }

    test('a capture whose evicted tab failed a fetch is retried on a fresh tab', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: { status: 'unusable', error: 'Failed to fetch' },
          evicted: true,
        },
        { response: ready, evicted: false },
      ]);
      assert.strictEqual(attempts, 2, 'one retry on a fresh tab');
      assert.strictEqual(
        result.response.status,
        'ready',
        'the fresh tab result is returned',
      );
    });

    test('a capture whose evicted tab failed to import a host chunk is retried on a fresh tab', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: {
            status: 'unusable',
            error:
              'unable to fetch https://localhost:4201/base/card-api: fetch failed for https://localhost:4201/base/card-api: Failed to fetch dynamically imported module: https://localhost:4200/assets/card-api-abc123.js',
          },
          evicted: true,
        },
        { response: ready, evicted: false },
      ]);
      assert.strictEqual(attempts, 2, 'one retry on a fresh tab');
      assert.strictEqual(result.response.status, 'ready');
    });

    test('a capture whose render caught a failed fetch is retried', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: { status: 'error', error: 'Failed to fetch' },
          evicted: false,
        },
        { response: ready, evicted: false },
      ]);
      assert.strictEqual(attempts, 2, 'one retry');
      assert.strictEqual(result.response.status, 'ready');
    });

    test('a capture retries a failed fetch only once', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: { status: 'unusable', error: 'Failed to fetch' },
          evicted: true,
        },
      ]);
      assert.strictEqual(attempts, 2, 'the fresh tab is the last attempt');
      assert.strictEqual(
        result.response.status,
        'unusable',
        "the fresh tab's failure is returned",
      );
    });

    test('a retry gets only the time the capture has left', async function (assert) {
      let { result, attempts, attemptTimeouts } = await captureWith(
        [
          {
            response: { status: 'unusable', error: 'Failed to fetch' },
            evicted: true,
            durationMs: 50,
          },
          { response: ready, evicted: false },
        ],
        { timeoutMs: 10_000 },
      );
      assert.strictEqual(attempts, 2, 'one retry');
      assert.strictEqual(
        attemptTimeouts[0],
        10_000,
        'the first attempt has the whole limit',
      );
      // The stubbed first attempt spends ~50ms (a timer may fire a
      // millisecond early), so the retry's limit is what is left of the
      // 10s: less than the whole, more than nothing.
      let retryTimeout = attemptTimeouts[1] ?? Infinity;
      assert.true(
        retryTimeout < 10_000,
        `the retry has less than the whole limit (got ${attemptTimeouts[1]}ms)`,
      );
      assert.true(
        retryTimeout > 0,
        `the retry still has time to render (got ${attemptTimeouts[1]}ms)`,
      );
      assert.strictEqual(result.response.status, 'ready');
    });

    test('a capture is not retried when less time remains than the failed attempt took', async function (assert) {
      let { result, attempts } = await captureWith(
        [
          {
            response: { status: 'unusable', error: 'Failed to fetch' },
            evicted: true,
            durationMs: 150,
          },
          { response: ready, evicted: false },
        ],
        { timeoutMs: 200 },
      );
      assert.strictEqual(attempts, 1, 'no retry');
      assert.strictEqual(
        result.response.status,
        'unusable',
        "the first attempt's failure is returned",
      );
    });

    test('an error for a fetch the server answered is returned without a retry', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: {
            status: 'error',
            error: `Failed to fetch realm info for ${realm}: 403`,
          },
          evicted: false,
        },
      ]);
      assert.strictEqual(attempts, 1, 'no retry: the answer will not change');
      assert.strictEqual(result.response.status, 'error');
    });

    test("a capture's own error is returned without a retry", async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: {
            status: 'error',
            error:
              'capture "default" target matched no element: [data-card-field="does-not-exist"]',
          },
          evicted: false,
        },
      ]);
      assert.strictEqual(attempts, 1, 'no retry');
      assert.strictEqual(result.response.status, 'error');
    });

    test('a capture that timed out is returned without a retry', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: { status: 'unusable', error: 'Failed to fetch' },
          evicted: true,
          timedOut: true,
        },
      ]);
      assert.strictEqual(attempts, 1, 'no retry: the time is spent');
      assert.strictEqual(result.response.status, 'unusable');
    });

    test('an unusable capture that names no failed fetch is returned without a retry', async function (assert) {
      let { result, attempts } = await captureWith([
        {
          response: {
            status: 'unusable',
            error: 'Cannot read properties of undefined',
          },
          evicted: true,
        },
      ]);
      assert.strictEqual(attempts, 1, 'no retry');
      assert.strictEqual(result.response.status, 'unusable');
    });
  });

  module('prerender - file retries', function () {
    test('file prerender retries with clear cache on retry signature', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts: Array<RenderRouteOptions | undefined> = [];
      let retryRealm = 'https://file-retry.example/';
      let fileURL = `${retryRealm}notes.txt`;

      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderVisitAttempt = async function (
          args: Parameters<RenderRunner['prerenderVisitAttempt']>[0],
        ) {
          let { affinityType, affinityValue, url, renderOptions } = args;
          attempts.push(renderOptions);
          attemptCount++;
          let fileExtract: FileExtractResponse =
            attemptCount === 1
              ? {
                  id: url,
                  nonce: `nonce-${attemptCount}`,
                  status: 'error',
                  searchDoc: null,
                  deps: [],
                  error: {
                    type: 'file-error',
                    error: {
                      message: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                      status: 500,
                      title: 'boom',
                      additionalErrors: null,
                      stack: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                    },
                  },
                }
              : {
                  id: url,
                  nonce: `nonce-${attemptCount}`,
                  status: 'ready',
                  searchDoc: { name: 'notes.txt' },
                  types: [],
                  deps: [],
                };

          return {
            response: { fileExtract },
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: `page-${attemptCount}`,
              affinityType,
              affinityValue,
              reused: attemptCount > 1,
              evicted: false,
              timedOut: false,
            },
          };
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });

        let result = await prerenderFileExtract(prerenderer, {
          affinityType: 'realm',
          affinityValue: retryRealm,
          realm: retryRealm,
          url: fileURL,
          auth: 'test-auth',
        });

        assert.strictEqual(
          attempts.length,
          2,
          'prerender retries once with clearCache',
        );
        assert.deepEqual(
          attempts[0],
          { fileExtract: true },
          'first attempt uses provided render options',
        );
        assert.deepEqual(
          attempts[1],
          { fileExtract: true, clearCache: true },
          'second attempt enables clearCache',
        );
        assert.strictEqual(
          result.response.status,
          'ready',
          'successful response returned after retry',
        );
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });
  });

  module('prerender - render scope', function () {
    // The prerenderer is the last hop before the page: `visit-file.ts`
    // computes the scope, it rides the request body through
    // `remote-prerenderer.ts` and `prerender-app.ts`, and this class hands it
    // to the render runner, which stamps it on the page. Every hop
    // destructures it by name, so a hop that drops it is silent — the render
    // still returns HTML, built from whatever instances the tab already held
    // from another job. The retry is covered because that is when a tab is
    // being reused; it re-enters the same lexical call site, so what this
    // pins is that nothing between the attempts strips the scope. The
    // post-`#restartBrowser` attempt is the genuinely separate literal and is
    // not exercised here.
    test('the scope reaches every visit attempt, retry included', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let prerenderer: Prerenderer | undefined;
      let scopes: Array<string | undefined> = [];
      let retryRealm = 'https://scope-retry.example/';
      let cardURL = `${retryRealm}card`;
      let scope = `${retryRealm}@815`;

      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderVisitAttempt = async function (
          args: Parameters<RenderRunner['prerenderVisitAttempt']>[0],
        ) {
          let { affinityType, affinityValue, url: attemptUrl } = args;
          scopes.push((args as { renderScope?: string }).renderScope);
          attemptCount++;
          let baseResponse: RenderResponse = {
            serialized: null,
            searchDoc: null,
            displayNames: null,
            deps: null,
            types: null,
            iconHTML: null,
            isolatedHTML: `${attemptUrl}-render-${attemptCount}`,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            markdown: null,
          };
          // First attempt fails with the signature the prerenderer retries on,
          // so the second call site is exercised too.
          let card: RenderResponse =
            attemptCount === 1
              ? {
                  ...baseResponse,
                  error: {
                    type: 'instance-error',
                    error: {
                      message: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                      status: 500,
                      title: 'boom',
                      additionalErrors: null,
                      stack: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                    },
                  },
                }
              : baseResponse;

          return {
            response: { card },
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: `page-${attemptCount}`,
              affinityType,
              affinityValue,
              reused: attemptCount > 1,
              evicted: false,
              timedOut: false,
            },
          };
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });

        await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: retryRealm,
          realm: retryRealm,
          url: cardURL,
          auth: 'test-auth',
          renderOptions: { cardRender: true },
          renderScope: scope,
        });

        assert.deepEqual(
          scopes,
          [scope, scope],
          'both the initial attempt and the retry carry the scope',
        );
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });

    test('a visit with no scope forwards none', async function (assert) {
      // An interactive render has no indexing job behind it. The page keys on
      // the job id in that case, which is narrower and so never unsound; a
      // forwarded empty string would instead pool every such visit together.
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let prerenderer: Prerenderer | undefined;
      let scopes: Array<string | undefined> = [];
      let realm = 'https://scope-absent.example/';

      try {
        RenderRunner.prototype.prerenderVisitAttempt = async function (
          args: Parameters<RenderRunner['prerenderVisitAttempt']>[0],
        ) {
          let { affinityType, affinityValue, url: attemptUrl } = args;
          scopes.push((args as { renderScope?: string }).renderScope);
          return {
            response: {
              card: {
                serialized: null,
                searchDoc: null,
                displayNames: null,
                deps: null,
                types: null,
                iconHTML: null,
                isolatedHTML: `${attemptUrl}-render`,
                headHTML: null,
                atomHTML: null,
                embeddedHTML: null,
                fittedHTML: null,
                markdown: null,
              } as RenderResponse,
            },
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: 'page-1',
              affinityType,
              affinityValue,
              reused: false,
              evicted: false,
              timedOut: false,
            },
          };
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });

        await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url: `${realm}card`,
          auth: 'test-auth',
          renderOptions: { cardRender: true },
        });

        assert.deepEqual(scopes, [undefined], 'no scope is invented');
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });
  });

  module('prerender - card retries', function () {
    test('card prerender retries with clear cache on retry signature', async function (assert) {
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let prerenderer: Prerenderer | undefined;
      let attempts: Array<RenderRouteOptions | undefined> = [];
      let retryRealm = 'https://card-retry.example/';
      let cardURL = `${retryRealm}card`;

      try {
        let attemptCount = 0;
        RenderRunner.prototype.prerenderVisitAttempt = async function (
          args: Parameters<RenderRunner['prerenderVisitAttempt']>[0],
        ) {
          let {
            affinityType,
            affinityValue,
            url: attemptUrl,
            renderOptions,
          } = args;
          attempts.push(renderOptions);
          attemptCount++;
          let baseResponse: RenderResponse = {
            serialized: null,
            searchDoc: null,
            displayNames: null,
            deps: null,
            types: null,
            iconHTML: null,
            isolatedHTML: `${attemptUrl}-render-${attemptCount}`,
            headHTML: null,
            atomHTML: null,
            embeddedHTML: null,
            fittedHTML: null,
            markdown: null,
          };
          let card: RenderResponse =
            attemptCount === 1
              ? {
                  ...baseResponse,
                  error: {
                    type: 'instance-error',
                    error: {
                      message: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                      status: 500,
                      title: 'boom',
                      additionalErrors: null,
                      stack: `Failed to execute 'removeChild' on 'Node': NotFoundError`,
                    },
                  },
                }
              : baseResponse;

          return {
            response: { card },
            timings: {
              launchMs: 0,
              renderMs: 1,
              waits: {
                semaphoreMs: 0,
                admissionMs: 0,
                tabQueueMs: 0,
                tabStartupMs: 0,
                tabProbeMs: 0,
              },
            },
            pool: {
              pageId: `page-${attemptCount}`,
              affinityType,
              affinityValue,
              reused: attemptCount > 1,
              evicted: false,
              timedOut: false,
            },
          };
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 1,
          serverURL: 'http://127.0.0.1:4225',
        });

        let result = await prerenderCard(prerenderer, {
          affinityType: 'realm',
          affinityValue: retryRealm,
          realm: retryRealm,
          url: cardURL,
          auth: 'test-auth',
        });

        assert.strictEqual(
          attempts.length,
          2,
          'prerender retries once with clearCache',
        );
        assert.deepEqual(
          attempts[0],
          { cardRender: true },
          'first attempt uses cardRender pass flag',
        );
        assert.deepEqual(
          attempts[1],
          { cardRender: true, clearCache: true },
          'second attempt enables clearCache',
        );
        assert.notOk(result.response.error, 'successful response returned');
        assert.strictEqual(
          result.response.isolatedHTML,
          `${cardURL}-render-2`,
          'final response came from retry attempt',
        );
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        await prerenderer?.stop();
      }
    });
  });

  module('prerender - concurrent restart coalescing', function () {
    test('concurrent failures trigger a single browser restart', async function (assert) {
      // Regression guard for the race where two visits failing in the same
      // tick each called #restartBrowser, both closeAll'd the pool
      // concurrently, and the second caller hit "Failed to find context with
      // id <X>" as its BrowserContext.close() landed after the first already
      // disposed the context.
      let originalAttempt = RenderRunner.prototype.prerenderVisitAttempt;
      let originalRestart = BrowserManager.prototype.restartBrowser;
      let prerenderer: Prerenderer | undefined;
      let restartCount = 0;
      let retryRealm = 'https://concurrent-restart.example/';
      let cardURL = `${retryRealm}card`;

      try {
        // Force every visit attempt to throw an unrecoverable error so the
        // prerenderer catch block calls #restartBrowser for each caller.
        RenderRunner.prototype.prerenderVisitAttempt = async function () {
          throw new Error('simulated unrecoverable prerender failure');
        };
        // Introduce a small delay inside restartBrowser so concurrent
        // callers actually overlap in time — without this the fast
        // synchronous-ish no-op restart would serialize naturally.
        BrowserManager.prototype.restartBrowser = async function (
          this: BrowserManager,
        ) {
          restartCount++;
          await new Promise((resolve) => setTimeout(resolve, 50));
          return await originalRestart.call(this);
        };

        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: 'http://127.0.0.1:4225',
        });

        // Fire three visits concurrently. Each will fail on its first
        // attempt, trigger #restartBrowser, and then retry once more (per
        // the prerenderVisit wrapper in prerenderer.ts). With the mutex
        // in place, all three callers coalesce onto a single in-flight
        // restart.
        let results = await Promise.allSettled([
          prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: retryRealm,
            realm: retryRealm,
            url: cardURL,
            auth: 'test-auth',
          }),
          prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: retryRealm,
            realm: retryRealm,
            url: `${cardURL}-2`,
            auth: 'test-auth',
          }),
          prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: retryRealm,
            realm: retryRealm,
            url: `${cardURL}-3`,
            auth: 'test-auth',
          }),
        ]);

        assert.strictEqual(
          results.filter((r) => r.status === 'rejected').length,
          3,
          'all three visits fail (no working render path available)',
        );
        assert.strictEqual(
          restartCount,
          1,
          'three concurrent failing visits coalesce into a single browser restart',
        );
      } finally {
        RenderRunner.prototype.prerenderVisitAttempt = originalAttempt;
        BrowserManager.prototype.restartBrowser = originalRestart;
        await prerenderer?.stop();
      }
    });
  });

  module(
    'prerender - card with many nested linksTo renders promptly',
    function (hooks) {
      let parentRealmURL = 'http://127.0.0.1:4470/test/';
      let childRealmURL = 'http://127.0.0.1:4471/test/';
      let prerenderServerURL = new URL(parentRealmURL).origin;
      let testUserId = '@user1:localhost';
      let permissions: RealmPermissions = {};
      let prerenderer: Prerenderer;
      let auth = () => testCreatePrerenderAuth(testUserId, permissions);

      hooks.before(async () => {
        prerenderer = getPrerendererForTesting({
          maxPages: 2,
          serverURL: prerenderServerURL,
        });
      });

      hooks.after(async () => {
        await prerenderer.stop();
      });

      hooks.afterEach(async () => {
        await Promise.all([
          prerenderer.disposeAffinity({
            affinityType: 'realm',
            affinityValue: parentRealmURL,
          }),
          prerenderer.disposeAffinity({
            affinityType: 'realm',
            affinityValue: childRealmURL,
          }),
        ]);
      });

      // Build a file system that mirrors the SystemCard scenario:
      // ParentCard --linksToMany--> ChildConfig --linksTo--> GrandchildDetail
      // where there are many ChildConfig instances each linking to a different
      // GrandchildDetail in a separate realm.
      let childCount = 10;

      let childRealmFileSystem: Record<string, any> = {
        'detail.gts': `
          import { CardDef, field, contains, Component } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          export class Detail extends CardDef {
            static displayName = 'Detail';
            @field info = contains(StringField);
            static isolated = class extends Component<typeof this> {
              <template><span data-test-detail>{{@model.info}}</span></template>
            };
            static fitted = class extends Component<typeof this> {
              <template><span data-test-detail-fitted>{{@model.info}}</span></template>
            };
          }
        `,
      };

      for (let i = 0; i < childCount; i++) {
        childRealmFileSystem[`Detail/detail-${i}.json`] = {
          data: {
            attributes: { info: `Detail ${i}` },
            meta: {
              adoptsFrom: {
                module: rri('../detail'),
                name: 'Detail',
              },
            },
          },
        };
      }

      let parentRealmFileSystem: Record<string, any> = {
        'child-config.gts': `
          import { CardDef, field, contains, linksTo, Component } from '@cardstack/base/card-api';
          import StringField from '@cardstack/base/string';
          import { Detail } from '${childRealmURL}detail';
          import { bxl, jq } from '@cardstack/bxl';
          export class ChildConfig extends CardDef {
            static displayName = 'Child Config';
            @field detail = linksTo(Detail);
            @field derivedInfo = contains(StringField, {
              computeVia: bxl(jq\`if .detail.info == null then null else .detail.info end\`),
            });
            static isolated = class extends Component<typeof this> {
              <template><div data-test-child><@fields.detail /><span>{{@model.derivedInfo}}</span></div></template>
            };
            static fitted = class extends Component<typeof this> {
              <template><span data-test-child-fitted>{{@model.derivedInfo}}</span></template>
            };
          }
        `,
        'parent-card.gts': `
          import { CardDef, field, linksToMany, Component } from '@cardstack/base/card-api';
          import { ChildConfig } from './child-config';
          export class ParentCard extends CardDef {
            static displayName = 'Parent Card';
            @field children = linksToMany(ChildConfig);
            static isolated = class extends Component<typeof this> {
              <template>
                <div data-test-parent>
                  <@fields.children />
                </div>
              </template>
            };
          }
        `,
      };

      // Create ChildConfig instances that each link to a Detail in the child realm
      for (let i = 0; i < childCount; i++) {
        parentRealmFileSystem[`ChildConfig/child-${i}.json`] = {
          data: {
            relationships: {
              detail: {
                links: { self: `${childRealmURL}Detail/detail-${i}` },
              },
            },
            meta: {
              adoptsFrom: {
                module: rri('../child-config'),
                name: 'ChildConfig',
              },
            },
          },
        };
      }

      // Create the parent card that links to all children
      let childRelationships: Record<string, any> = {};
      for (let i = 0; i < childCount; i++) {
        childRelationships[`children.${i}`] = {
          links: { self: `./ChildConfig/child-${i}` },
        };
      }
      parentRealmFileSystem['parent.json'] = {
        data: {
          relationships: childRelationships,
          meta: {
            adoptsFrom: {
              module: rri('./parent-card'),
              name: 'ParentCard',
            },
          },
        },
      };

      setupPermissionedRealmsCached(hooks, {
        mode: 'before',
        realms: [
          {
            realmURL: childRealmURL,
            permissions: {
              '*': ['read'],
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: childRealmFileSystem,
          },
          {
            realmURL: parentRealmURL,
            permissions: {
              '*': ['read'],
              [testUserId]: ['read', 'write', 'realm-owner'],
            },
            fileSystem: parentRealmFileSystem,
          },
        ],
        onRealmSetup() {
          permissions = {
            [parentRealmURL]: ['read', 'write', 'realm-owner'],
            [childRealmURL]: ['read', 'write', 'realm-owner'],
          };
        },
      });

      test(`card with ${childCount} linksToMany each with linksTo in another realm prerenders without timeout`, async function (assert) {
        // Throttle RAF by 1.5s per frame to simulate background-tab behavior.
        // Without the fix the 20-pass stability loop would need 20 × 1.5 = 30s
        // just for the loop, pushing the total well past the 30s assertion
        // threshold below. With the fix the loop bypasses RAF entirely so
        // total time stays low.
        let rafPatch = installThrottledRAFPatch(1_500);
        try {
          let cardURL = `${parentRealmURL}parent`;

          let startMs = Date.now();
          let result = await prerenderCard(prerenderer, {
            affinityType: 'realm',
            affinityValue: parentRealmURL,
            realm: parentRealmURL,
            url: cardURL,
            auth: auth(),
            opts: { timeoutMs: 45_000 },
          });
          let elapsedMs = Date.now() - startMs;

          assert.false(result.pool.timedOut, 'prerender did not time out');
          assert.notOk(
            result.response.error,
            `prerender did not produce an error${result.response.error ? ': ' + JSON.stringify(result.response.error.error?.message ?? result.response.error) : ''}`,
          );

          // With 1.5s RAF throttle the unpatched stability loop alone
          // would need ≥30s. Completing under 30s proves RAF was bypassed.
          assert.true(
            elapsedMs < 30_000,
            `prerender completed in ${elapsedMs}ms (expected < 30s with RAF bypassed)`,
          );

          // Verify the rendered HTML includes content from the nested linked cards
          let html = result.response.isolatedHTML ?? '';
          assert.ok(
            html.includes('data-test-parent'),
            'rendered HTML contains the parent card',
          );
        } finally {
          rafPatch.restore();
        }
      });
    },
  );

  // Composite "visit" prerender — fuses the three passes into one call.
  module('prerenderVisit - composite pass orchestration', function (hooks) {
    let realmURL = 'http://127.0.0.1:4458/test/';
    let prerenderServerURL = new URL(realmURL).origin;
    let testUserId = '@user1:localhost';
    let permissions: RealmPermissions = {
      [realmURL]: ['read', 'write', 'realm-owner'],
    };
    let prerenderer: Prerenderer;
    let auth = () => {
      let sessions = JSON.parse(
        testCreatePrerenderAuth(testUserId, permissions),
      ) as Record<string, string>;
      let token = sessions[realmURL];
      if (token) {
        sessions[new URL(realmURL).origin + '/'] = token;
      }
      return JSON.stringify(sessions);
    };

    hooks.before(async () => {
      prerenderer = getPrerendererForTesting({
        maxPages: 2,
        serverURL: prerenderServerURL,
      });
    });

    hooks.after(async () => {
      await prerenderer.stop();
    });

    hooks.afterEach(async () => {
      await prerenderer.disposeAffinity({
        affinityType: 'realm',
        affinityValue: realmURL,
      });
    });

    setupPermissionedRealmsCached(hooks, {
      realms: [
        {
          realmURL,
          permissions: {
            '*': ['read'],
            [testUserId]: ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            'person.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>{{@model.name}}</template>
                }
              }
            `,
            'pet.gts': `
              import { CardDef } from '@cardstack/base/card-api';
              const PetIcon = <template>
                <svg data-test-icon='pet' xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><circle cx='12' cy='12' r='10' /></svg>
              </template>;
              export class Pet extends CardDef {
                static displayName = "Pet";
                static icon = PetIcon;
              }
            `,
            'maple.json': {
              data: {
                attributes: { name: 'Maple' },
                meta: {
                  adoptsFrom: {
                    module: rri('./person'),
                    name: 'Person',
                  },
                },
              },
            },
            'willow.json': {
              data: {
                attributes: { name: 'Willow' },
                meta: {
                  adoptsFrom: {
                    module: rri('./person'),
                    name: 'Person',
                  },
                },
              },
            },
            'rex.json': {
              data: {
                attributes: {},
                meta: {
                  adoptsFrom: {
                    module: rri('./pet'),
                    name: 'Pet',
                  },
                },
              },
            },
            'owner.gts': `
              import { CardDef, StringField, field, contains, linksTo } from '@cardstack/base/card-api';
              import { Person } from './person';
              export class Owner extends CardDef {
                static displayName = "Owner";
                @field friend = linksTo(Person);
                @field friendName = contains(StringField, {
                  // @js-compute-fixture: throws when its link is broken, where a formula gives null
                  computeVia: function() {
                    return this.friend.name;
                  }
                });
              }
            `,
            'stray.json': {
              data: {
                attributes: {},
                relationships: {
                  friend: {
                    links: {
                      self: 'http://localhost:9000/link-to-nowhere',
                    },
                  },
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./owner'),
                    name: 'Owner',
                  },
                },
              },
            },
            // Reads its linked card in the fitted template only.
            'shelf.gts': `
              import { CardDef, field, linksTo, Component } from '@cardstack/base/card-api';
              import { Person } from './person';
              export class Shelf extends CardDef {
                static displayName = "Shelf";
                @field favorite = linksTo(Person);
                static isolated = class extends Component<typeof this> {
                  <template>A shelf</template>
                }
                static fitted = class extends Component<typeof this> {
                  <template>{{@model.favorite.name}}</template>
                }
              }
            `,
            'shelf.json': {
              data: {
                attributes: {},
                relationships: {
                  favorite: {
                    links: {
                      self: './maple',
                    },
                  },
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./shelf'),
                    name: 'Shelf',
                  },
                },
              },
            },
          },
        },
      ],
    });

    test('a prerender-html visit reports what only a format other than isolated reads', async function (assert) {
      let html = (
        await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}shelf.json`,
          auth: auth(),
          visitType: 'prerender-html',
          renderOptions: { cardRender: true },
        })
      ).response;

      assert.notOk(
        html.card?.error,
        `the visit completed without error: ${JSON.stringify(html.card?.error?.error ?? null)}`,
      );
      let isolatedHTML = html.card?.isolatedHTML;
      assert.strictEqual(
        typeof isolatedHTML,
        'string',
        'the isolated template renders',
      );
      assert.false(
        String(isolatedHTML).includes('Maple'),
        'the isolated template does not read the linked card',
      );
      assert.true(
        JSON.stringify(html.card?.fittedHTML ?? null).includes('Maple'),
        'the fitted template reads the linked card',
      );
      assert.true(
        (html.card?.deps ?? []).some((dep) => dep.endsWith('/maple.json')),
        `the deps name the linked card: ${JSON.stringify(html.card?.deps ?? null)}`,
      );
    });

    test('all three passes populate all sub-fields', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: {
          cardRender: true,
          fileExtract: true,
          fileRender: true,
        },
      });

      assert.ok(result.response.card, 'card sub-response populated');
      assert.ok(
        result.response.fileExtract,
        'fileExtract sub-response populated',
      );
      assert.ok(
        result.response.fileRender,
        'fileRender sub-response populated',
      );
      assert.notOk(result.response.pageUnusableError, 'no page-unusable error');
      assert.ok(
        result.response.card?.isolatedHTML?.includes('Maple'),
        'card isolated HTML rendered',
      );
      assert.strictEqual(
        result.response.fileExtract?.status,
        'ready',
        'file extract reports ready',
      );
    });

    test('a visit carrying the card source renders from it instead of fetching', async function (assert) {
      // The out-of-process half of the read collapse: the caller's bytes have
      // to survive the prerender-visit POST, the request boundary's validation
      // and the CDP hand-off to the page. Stashing source that differs from
      // what the realm holds is what makes the two distinguishable — 'Sequoia'
      // can only have reached the template through the stash.
      const cardFileURL = `${realmURL}maple.json`;
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: { cardRender: true },
        cardSource: {
          source: JSON.stringify({
            data: {
              attributes: { name: 'Sequoia' },
              meta: {
                adoptsFrom: { module: rri('./person'), name: 'Person' },
              },
            },
          }),
          realmURL,
          lastModified: Date.parse('2026-01-02T03:04:05Z'),
        },
      });

      assert.notOk(result.response.pageUnusableError, 'no page-unusable error');
      assert.ok(
        result.response.card?.isolatedHTML?.includes('Sequoia'),
        `the stashed source reached the render, got: ${result.response.card?.isolatedHTML}`,
      );
      // And the render says so itself. Without this the assertion above is the
      // only evidence, and a visit whose stash was dropped somewhere on the
      // wire would render the realm's copy and fail in a way that reads like a
      // content bug rather than a plumbing one.
      //
      // Read off `meta.diagnostics`, not the card sub-response: the settlement
      // step lifts the card's host-side diagnostics up here and deletes them
      // from the sub-response, and this is the blob the indexer persists into
      // `boxel_index.diagnostics`.
      assert.strictEqual(
        result.response.meta?.diagnostics?.cardSourceFrom,
        'stash',
        'the model build reports it took the stashed path',
      );
    });

    test('a visit with no card source fetches, and says so', async function (assert) {
      // The control for the test above, and the path an on-demand render of a
      // live card takes forever: same visit, no stash, the realm's own bytes.
      const cardFileURL = `${realmURL}maple.json`;
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: { cardRender: true },
      });

      assert.ok(
        result.response.card?.isolatedHTML?.includes('Maple'),
        `the realm's own source was rendered, got: ${result.response.card?.isolatedHTML}`,
      );
      assert.strictEqual(
        result.response.meta?.diagnostics?.cardSourceFrom,
        'fetch',
        'the model build reports it fetched for itself',
      );
    });

    test('cardRender-only visit leaves file sub-fields unset', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: { cardRender: true },
      });

      assert.ok(result.response.card, 'card sub-response populated');
      assert.notOk(result.response.fileExtract, 'fileExtract skipped');
      assert.notOk(result.response.fileRender, 'fileRender skipped');
    });

    test('client abort mid-render interrupts the in-flight visit and frees the affinity', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      let ac = new AbortController();
      let restartsBefore = prerenderer.getBrowserRestartCount();
      let start = Date.now();
      try {
        await prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: cardFileURL,
          auth: auth(),
          renderOptions: { cardRender: true },
          // The simulated delay holds the render step in-flight so the
          // abort lands mid-step; the matching timeout means the only
          // way this visit ends early is the abort being observed
          // inside the step, not at a pass boundary after the step has
          // burned its full budget.
          opts: { timeoutMs: 15_000, simulateTimeoutMs: 15_000 },
          signal: ac.signal,
          onTabAcquired: () => {
            setTimeout(() => ac.abort('client disconnected'), 250);
          },
        });
        assert.ok(false, 'visit should have been cancelled');
      } catch (e: any) {
        assert.strictEqual(
          e?.name,
          'PrerenderCancelledError',
          'visit rejects with the cancellation error',
        );
        assert.strictEqual(
          e?.state,
          'rendering',
          'tagged as a mid-render cancel',
        );
      }
      let elapsedMs = Date.now() - start;
      assert.ok(
        elapsedMs < 10_000,
        `cancelled promptly (${elapsedMs}ms) instead of waiting out the render step`,
      );

      // The cancel handler disposes the abandoned tab; the affinity
      // itself must stay usable — the next visit gets a fresh page and
      // renders normally.
      let followUp = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: { cardRender: true },
      });
      assert.ok(
        followUp.response.card?.isolatedHTML?.includes('Maple'),
        'follow-up visit on the same affinity renders normally',
      );
      assert.notOk(
        followUp.response.pageUnusableError,
        'follow-up visit is not poisoned by the cancelled render',
      );
      // A restart-lane detour would also render normally (restart →
      // retry succeeds), so the success assertions alone can't tell a
      // clean fresh-page acquisition from recovery. The counter can:
      // the awaited cancel disposal means the follow-up acquires a
      // page without a browser restart.
      assert.strictEqual(
        prerenderer.getBrowserRestartCount(),
        restartsBefore,
        'follow-up visit did not pay a browser restart',
      );
    });

    test('fileExtract-only visit returns only the extract', async function (assert) {
      const moduleURL = `${realmURL}person.gts`;
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: moduleURL,
        auth: auth(),
        renderOptions: { fileExtract: true },
      });

      assert.ok(result.response.fileExtract, 'fileExtract populated');
      assert.notOk(result.response.card, 'card skipped');
      assert.notOk(result.response.fileRender, 'fileRender skipped');
      assert.strictEqual(
        result.response.fileExtract?.status,
        'ready',
        'file extract reports ready',
      );
    });

    test('fileExtract + fileRender chains resource automatically', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      // Caller does NOT supply fileData; it should be derived from the extract
      // pass's resource within the composite. The caller does supply
      // fileDefCodeRef (like the indexer does) — that's the one piece the
      // composite can't infer on its own since it depends on file extension
      // and the caller's file-def resolution rules.
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: {
          fileExtract: true,
          fileRender: true,
          fileDefCodeRef: {
            module: baseRRI('json-file-def'),
            name: 'JsonFileDef',
          },
        },
      });

      assert.ok(result.response.fileExtract, 'fileExtract populated');
      assert.ok(
        result.response.fileRender,
        'fileRender populated via chained resource',
      );
      assert.notOk(
        result.response.fileRender?.error,
        `fileRender completed without error: ${JSON.stringify(result.response.fileRender?.error)}`,
      );
    });

    // The bifurcated visits split the fused visit's output along the
    // search-doc/HTML seam. The indexing job runs the index visit then the
    // prerender-html visit and merges the halves into the same writes a
    // fused visit produces — so the two halves must partition the fused
    // output exactly: no field produced by both, none produced by neither,
    // and every field byte-identical to its fused counterpart.
    test('index and prerender-html visits partition the fused output losslessly', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      const fileDefCodeRef = {
        module: baseRRI('json-file-def'),
        name: 'JsonFileDef',
      };
      let visitArgs = {
        affinityType: 'realm' as const,
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
      };
      const htmlFields = [
        'isolatedHTML',
        'headHTML',
        'atomHTML',
        'embeddedHTML',
        'fittedHTML',
        'markdown',
      ] as const;

      let fused = (
        await prerenderer.prerenderVisit({
          ...visitArgs,
          renderOptions: {
            cardRender: true,
            fileExtract: true,
            fileRender: true,
            fileDefCodeRef,
          },
        })
      ).response;
      let index = (
        await prerenderer.prerenderVisit({
          ...visitArgs,
          visitType: 'index',
          renderOptions: {
            cardRender: true,
            fileExtract: true,
            fileRender: true,
            fileDefCodeRef,
          },
        })
      ).response;
      assert.ok(
        index.fileExtract?.resource,
        'index visit extract produced a resource to chain into the prerender-html visit',
      );
      let html = (
        await prerenderer.prerenderVisit({
          ...visitArgs,
          visitType: 'prerender-html',
          renderOptions: {
            cardRender: true,
            fileRender: true,
            fileDefCodeRef,
          },
          fileData: {
            resource: index.fileExtract!.resource!,
            fileDefCodeRef,
          },
          types: index.fileExtract!.types ?? undefined,
          cardTypes: index.card!.types ?? undefined,
        })
      ).response;

      // The index visit produces only the search-doc side.
      assert.notOk(
        index.card?.error,
        `index visit card completed without error: ${JSON.stringify(index.card?.error?.error ?? null)}`,
      );
      assert.ok(index.card?.serialized, 'index visit serializes the card');
      assert.ok(index.card?.searchDoc, 'index visit builds the search doc');
      assert.ok(index.card?.types?.length, 'index visit reports types');
      assert.ok(index.card?.deps?.length, 'index visit reports deps');
      // The index visit's deps go to the index row, which keeps no scoped CSS;
      // the prerender-html visit reports the stylesheets its renders loaded.
      assert.deepEqual(
        index.card?.deps?.filter((dep) => dep.endsWith('.glimmer-scoped.css')),
        [],
        'index visit reports no scoped CSS deps',
      );
      assert.true(
        (html.card?.deps ?? []).some((dep) =>
          dep.endsWith('.glimmer-scoped.css'),
        ),
        'prerender-html visit reports scoped CSS deps',
      );
      assert.ok(index.card?.iconHTML, 'index visit renders the card icon');
      assert.ok(
        index.fileRender?.iconHTML,
        'index visit renders the file icon',
      );
      for (let field of htmlFields) {
        assert.strictEqual(
          index.card?.[field],
          null,
          `index visit leaves card ${field} null`,
        );
        assert.strictEqual(
          index.fileRender?.[field],
          null,
          `index visit leaves file ${field} null`,
        );
      }

      // The prerender-html visit produces only the HTML side.
      assert.notOk(
        html.card?.error,
        `prerender-html visit card completed without error: ${JSON.stringify(html.card?.error?.error ?? null)}`,
      );
      assert.notOk(html.fileExtract, 'prerender-html visit skips the extract');
      assert.strictEqual(
        html.card?.serialized,
        null,
        'prerender-html visit does not serialize the card',
      );
      assert.strictEqual(
        html.card?.searchDoc,
        null,
        'prerender-html visit does not build a search doc',
      );
      assert.strictEqual(
        html.card?.types,
        null,
        'prerender-html visit does not report types',
      );
      assert.strictEqual(
        html.card?.iconHTML,
        null,
        'prerender-html visit does not render the card icon',
      );
      assert.strictEqual(
        html.fileRender?.iconHTML,
        null,
        'prerender-html visit does not render the file icon',
      );
      assert.ok(
        html.card?.deps?.length,
        'prerender-html visit reports the deps its renders pulled in',
      );

      // Merging the two halves reproduces the fused output. The file's
      // isolated HTML is captured as raw innerHTML (card HTML goes through
      // the ember-id scrub, file isolated does not), so auto-generated
      // `id="emberNN"` values vary per render and are normalized away
      // before comparing.
      let scrubEmberIds = (value: unknown) =>
        typeof value === 'string'
          ? value.replace(/id="ember\d+"/g, 'id="ember"')
          : value;
      for (let field of htmlFields) {
        assert.deepEqual(
          html.card?.[field],
          fused.card?.[field],
          `card ${field} matches the fused visit`,
        );
        assert.deepEqual(
          scrubEmberIds(html.fileRender?.[field]),
          scrubEmberIds(fused.fileRender?.[field]),
          `file ${field} matches the fused visit`,
        );
      }
      assert.deepEqual(
        index.card?.iconHTML,
        fused.card?.iconHTML,
        'card icon matches the fused visit',
      );
      assert.deepEqual(
        index.fileRender?.iconHTML,
        fused.fileRender?.iconHTML,
        'file icon matches the fused visit',
      );
      assert.deepEqual(
        index.card?.serialized,
        fused.card?.serialized,
        'serialized doc matches the fused visit',
      );
      assert.deepEqual(
        index.card?.searchDoc,
        fused.card?.searchDoc,
        'search doc matches the fused visit',
      );
      assert.deepEqual(
        index.card?.displayNames,
        fused.card?.displayNames,
        'display names match the fused visit',
      );
      assert.deepEqual(
        index.card?.types,
        fused.card?.types,
        'types match the fused visit',
      );
      {
        let { deps: fusedDeps, nonce: _n1, ...fusedRest } = fused.fileExtract!;
        let { deps: indexDeps, nonce: _n2, ...indexRest } = index.fileExtract!;
        assert.deepEqual(
          indexRest,
          fusedRest,
          'file extract matches the fused visit',
        );
        let indexSet = new Set(indexDeps);
        let fusedSet = new Set(fusedDeps);
        // Named on failure, since each set is mostly scoped-CSS module ids
        // too long to compare by eye.
        let onlyIndex = [...indexSet].filter((dep) => !fusedSet.has(dep));
        let onlyFused = [...fusedSet].filter((dep) => !indexSet.has(dep));
        assert.deepEqual(
          { onlyIndex, onlyFused },
          { onlyIndex: [], onlyFused: [] },
          `file extract deps match the fused visit as a set: only in the index visit ${JSON.stringify(onlyIndex)}, only in the fused visit ${JSON.stringify(onlyFused)}`,
        );
      }
      assert.deepEqual(
        [
          ...new Set([...(index.card?.deps ?? []), ...(html.card?.deps ?? [])]),
        ].sort(),
        [...new Set(fused.card?.deps ?? [])].sort(),
        'union of the two visits card deps matches the fused deps as a set',
      );

      // Per-format render timings ride the prerender-html visit's meta —
      // one number per html-route step for the card and the file rendering
      // — while the index visit, which never runs the html route, reports
      // none.
      let renderFormatsMs = html.meta?.diagnostics?.renderFormatsMs;
      const formats = [
        'isolated',
        'head',
        'atom',
        'markdown',
        'fitted',
        'embedded',
      ] as const;
      for (let format of formats) {
        assert.strictEqual(
          typeof renderFormatsMs?.card?.[format],
          'number',
          `prerender-html visit records the card ${format} render timing`,
        );
        assert.strictEqual(
          typeof renderFormatsMs?.file?.[format],
          'number',
          `prerender-html visit records the file ${format} render timing`,
        );
      }
      assert.notOk(
        index.meta?.diagnostics?.renderFormatsMs,
        'index visit records no per-format render timings',
      );

      // Per-route index timings are the index-half sibling of
      // renderFormatsMs: they ride the index visit's meta — one number per
      // index-half route step — while the prerender-html visit, which runs
      // no index-half route here, reports none. The index visit of a card
      // instance fuses the extract into its render.meta transition, so
      // `card.meta` covers both halves (the extract's share itemized as
      // `fileExtractMs`) and no standalone `file.fileExtract` leg exists.
      // (No jobId is threaded, so the per-type icon memo is inactive and
      // each icon route actually runs.)
      let indexRoutesMs = index.meta?.diagnostics?.indexRoutesMs;
      assert.strictEqual(
        typeof indexRoutesMs?.card?.meta,
        'number',
        'index visit records the card render.meta route timing',
      );
      assert.strictEqual(
        typeof indexRoutesMs?.card?.icon,
        'number',
        'index visit records the card icon route timing',
      );
      assert.strictEqual(
        indexRoutesMs?.file?.fileExtract,
        undefined,
        'index visit runs no standalone file extract transition',
      );
      assert.strictEqual(
        typeof index.meta?.diagnostics?.fileExtractMs,
        'number',
        'index visit itemizes the extract share of the fused meta transition',
      );
      assert.strictEqual(
        typeof indexRoutesMs?.file?.icon,
        'number',
        'index visit records the file icon route timing',
      );
      assert.notOk(
        html.meta?.diagnostics?.indexRoutesMs,
        'prerender-html visit records no per-route index timings',
      );
      // The fused (union) visit runs meta last, after the html renders, so
      // its extract stays a standalone transition and records its own leg.
      let fusedIndexRoutesMs = fused.meta?.diagnostics?.indexRoutesMs;
      assert.strictEqual(
        typeof fusedIndexRoutesMs?.card?.meta,
        'number',
        'fused visit records the card render.meta route timing',
      );
      assert.strictEqual(
        typeof fusedIndexRoutesMs?.card?.icon,
        'number',
        'fused visit records the card icon route timing',
      );
      assert.strictEqual(
        typeof fusedIndexRoutesMs?.file?.fileExtract,
        'number',
        'fused visit records the standalone file extract route timing',
      );
    });

    test('a legacy host without the fused capability gets per-pass transitions with identical output', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      const fileDefCodeRef = {
        module: baseRRI('json-file-def'),
        name: 'JsonFileDef',
      };
      let visitArgs = {
        affinityType: 'realm' as const,
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        visitType: 'index' as const,
        renderOptions: {
          cardRender: true,
          fileExtract: true,
          fileRender: true,
          fileDefCodeRef,
        } as const,
      };
      let legacy = (
        await prerenderer.prerenderVisit({
          ...visitArgs,
          opts: { simulateLegacyHost: true },
        })
      ).response;
      let fused = (await prerenderer.prerenderVisit(visitArgs)).response;

      // The legacy path pays a standalone extract transition; the fused
      // path folds the extract into render.meta and itemizes its share.
      assert.strictEqual(
        typeof legacy.meta?.diagnostics?.indexRoutesMs?.file?.fileExtract,
        'number',
        'legacy host records a standalone file extract transition',
      );
      assert.strictEqual(
        legacy.meta?.diagnostics?.fileExtractMs,
        undefined,
        'legacy host has no fused extract share to itemize',
      );
      assert.strictEqual(
        fused.meta?.diagnostics?.indexRoutesMs?.file?.fileExtract,
        undefined,
        'fused host runs no standalone file extract transition',
      );
      assert.strictEqual(
        typeof fused.meta?.diagnostics?.fileExtractMs,
        'number',
        'fused host itemizes the extract share of the meta transition',
      );

      // Both strategies produce the same output.
      assert.deepEqual(
        fused.card?.serialized,
        legacy.card?.serialized,
        'serialized doc matches the legacy path',
      );
      assert.deepEqual(
        fused.card?.searchDoc,
        legacy.card?.searchDoc,
        'search doc matches the legacy path',
      );
      assert.deepEqual(
        fused.card?.types,
        legacy.card?.types,
        'types match the legacy path',
      );
      assert.deepEqual(
        fused.card?.displayNames,
        legacy.card?.displayNames,
        'display names match the legacy path',
      );
      assert.deepEqual(
        [...new Set(fused.card?.deps ?? [])].sort(),
        [...new Set(legacy.card?.deps ?? [])].sort(),
        'card deps match the legacy path as a set',
      );
      {
        let { deps: fusedDeps, nonce: _n1, ...fusedRest } = fused.fileExtract!;
        let {
          deps: legacyDeps,
          nonce: _n2,
          ...legacyRest
        } = legacy.fileExtract!;
        assert.deepEqual(
          fusedRest,
          legacyRest,
          'file extract matches the legacy path',
        );
        assert.deepEqual(
          [...new Set(fusedDeps)].sort(),
          [...new Set(legacyDeps)].sort(),
          'file extract deps match the legacy path as a set',
        );
      }
    });

    test('an eviction during the fused pass ends the visit without a fallback extract', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      // A render timeout is a wedged-page signal: the page gets evicted and
      // no further transition can run on it, so the fused visit ends with
      // the file half absent. The file row degrades to an error row for
      // this attempt and heals on the next index of the file — the pinned
      // trade-off for carrying the extract inside the meta transition.
      let { response, pool } = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        visitType: 'index',
        renderOptions: { cardRender: true, fileExtract: true },
        opts: { timeoutMs: 1, simulateTimeoutMs: 200 },
      });

      assert.true(pool.timedOut, 'the fused transition timed out');
      assert.true(pool.evicted, 'the timeout evicted the page');
      assert.ok(
        response.pageUnusableError,
        'the visit reports the page unusable',
      );
      assert.strictEqual(
        response.fileExtract,
        undefined,
        'no fallback extract runs on an evicted page',
      );
      assert.strictEqual(
        response.meta?.diagnostics?.indexRoutesMs?.file?.fileExtract,
        undefined,
        'no standalone extract transition was recorded',
      );
    });

    test('reuses a single pooled page for all three passes', async function (assert) {
      const cardFileURL = `${realmURL}maple.json`;
      // Warm the pool
      await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: {
          cardRender: true,
          fileExtract: true,
          fileRender: true,
        },
      });
      // Second call should reuse the warm page
      let result = await prerenderer.prerenderVisit({
        affinityType: 'realm',
        affinityValue: realmURL,
        realm: realmURL,
        url: cardFileURL,
        auth: auth(),
        renderOptions: {
          cardRender: true,
          fileExtract: true,
          fileRender: true,
        },
      });
      assert.true(result.pool.reused, 'second visit reused the pooled page');
    });

    // Icon HTML is a pure function of the card's type (the type's static
    // `icon` component), so an indexing job renders each type's icon once:
    // the first index visit for a type renders it and every later visit of
    // that type reuses the captured markup, skipping the icon route. The
    // memo is scoped to the visit's jobId; visits without one (on-demand
    // renders) always render the icon and never touch the memo.
    module('index-visit icon memo', function () {
      // Indexing renders a realm's cards under realm authority.
      let indexAuth = () => {
        let sessions = JSON.parse(
          testCreatePrerenderAuth(testUserId, permissions, {
            realmAuthority: true,
          }),
        ) as Record<string, string>;
        let token = sessions[realmURL];
        if (token) {
          sessions[new URL(realmURL).origin + '/'] = token;
        }
        return JSON.stringify(sessions);
      };
      let affinityKey = toAffinityKey({
        affinityType: 'realm',
        affinityValue: realmURL,
        auth: indexAuth(),
      });
      let indexVisit = (fileName: string, extra?: Record<string, unknown>) =>
        prerenderer.prerenderVisit({
          affinityType: 'realm',
          affinityValue: realmURL,
          realm: realmURL,
          url: `${realmURL}${fileName}`,
          auth: indexAuth(),
          visitType: 'index',
          renderOptions: {
            cardRender: true,
            fileExtract: true,
            fileRender: true,
            fileDefCodeRef: {
              module: baseRRI('json-file-def'),
              name: 'JsonFileDef',
            },
            ...((extra?.renderOptions as object) ?? {}),
          },
          ...(extra?.jobId ? { jobId: extra.jobId as string } : {}),
          ...(extra?.batchId ? { batchId: extra.batchId as string } : {}),
        });

      test('one job renders each type icon once and reuses it', async function (assert) {
        let jobId = 'icon-memo-reuse.1';
        let first = (await indexVisit('maple.json', { jobId })).response;
        assert.notOk(first.card?.error, 'first visit completes cleanly');
        assert.ok(
          first.card?.iconHTML?.startsWith('<svg'),
          `first visit renders the card icon: ${first.card?.iconHTML}`,
        );
        assert.ok(
          first.fileRender?.iconHTML,
          'first visit renders the file icon',
        );
        let memo = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(
          memo?.misses,
          2,
          'card + file icons each rendered once',
        );
        assert.strictEqual(memo?.hits, 0, 'nothing reused yet');
        assert.strictEqual(memo?.types.length, 2, 'two type keys memoized');

        let second = (await indexVisit('willow.json', { jobId })).response;
        assert.notOk(second.card?.error, 'second visit completes cleanly');
        assert.strictEqual(
          second.card?.iconHTML,
          first.card?.iconHTML,
          'same-type card icon is reused byte-identically',
        );
        assert.strictEqual(
          second.fileRender?.iconHTML,
          first.fileRender?.iconHTML,
          'same-type file icon is reused byte-identically',
        );
        memo = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(memo?.hits, 2, 'card + file icons each reused');
        assert.strictEqual(memo?.misses, 2, 'no additional renders');

        let third = (await indexVisit('rex.json', { jobId })).response;
        assert.notOk(third.card?.error, 'third visit completes cleanly');
        assert.ok(
          third.card?.iconHTML?.includes('data-test-icon'),
          `a different type renders its own icon: ${third.card?.iconHTML}`,
        );
        assert.notStrictEqual(
          third.card?.iconHTML,
          first.card?.iconHTML,
          'the two card types have distinct icons',
        );
        memo = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(memo?.misses, 3, 'the new card type rendered once');
        assert.strictEqual(memo?.hits, 3, 'its file icon was reused');
        assert.strictEqual(memo?.types.length, 3, 'three type keys memoized');
      });

      test('a different job renders icons afresh', async function (assert) {
        await indexVisit('maple.json', { jobId: 'icon-memo-job-a.1' });
        let memoA = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(memoA?.misses, 2, 'first job rendered its icons');

        let result = (
          await indexVisit('willow.json', { jobId: 'icon-memo-job-b.1' })
        ).response;
        assert.ok(result.card?.iconHTML, 'card icon rendered');
        let memoB = prerenderer.getIconMemo(affinityKey);
        assert.notStrictEqual(
          memoB?.jobKey,
          memoA?.jobKey,
          'the memo belongs to the new job',
        );
        assert.strictEqual(
          memoB?.misses,
          2,
          'the new job rendered the icons itself',
        );
        assert.strictEqual(memoB?.hits, 0, 'nothing carried over');
      });

      test('a visit without a jobId never touches the memo', async function (assert) {
        await indexVisit('maple.json', { jobId: 'icon-memo-anon.1' });
        let before = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(before?.misses, 2, 'job memo established');

        let result = (await indexVisit('willow.json')).response;
        assert.ok(
          result.card?.iconHTML?.startsWith('<svg'),
          'icon still renders without a jobId',
        );
        let after = prerenderer.getIconMemo(affinityKey);
        assert.deepEqual(
          after,
          before,
          'the jobless visit neither read nor wrote the memo',
        );
      });

      test('a meta error short-circuits the pass and skips the icon render', async function (assert) {
        // `stray.json`'s `friendName` computed reads a link whose target
        // never loads, so the meta entry errors on every visit. The pass
        // must stop there: driving the icon render against the error
        // route would wait out the full render timeout and evict the tab.
        let { response, pool } = await indexVisit('stray.json', {
          jobId: 'icon-memo-meta-error.1',
        });
        assert.ok(
          response.card?.error,
          `card error captured: ${JSON.stringify(
            response.card?.error?.error?.message ?? null,
          )}`,
        );
        assert.strictEqual(
          response.card?.iconHTML,
          null,
          'icon render is skipped once the meta entry has errored',
        );
        // The extract normally rides the fused meta transition, which the
        // card error lost — the fallback standalone extract transition must
        // still produce the file row (the card error is a route-level error;
        // the page stays fully operational).
        assert.strictEqual(
          response.fileExtract?.status,
          'ready',
          'the fallback extract still produces the file row',
        );
        assert.strictEqual(
          typeof response.meta?.diagnostics?.indexRoutesMs?.file?.fileExtract,
          'number',
          'the fallback extract records its standalone route timing',
        );
        assert.false(
          pool.timedOut,
          'the visit completes without a render timeout',
        );
        assert.false(pool.evicted, 'the page stays usable');
      });

      test('disposing the affinity drops the memo', async function (assert) {
        await indexVisit('maple.json', { jobId: 'icon-memo-dispose.1' });
        assert.ok(
          prerenderer.getIconMemo(affinityKey),
          'memo established by the visit',
        );
        await prerenderer.disposeAffinity({
          affinityType: 'realm',
          affinityValue: realmURL,
        });
        assert.strictEqual(
          prerenderer.getIconMemo(affinityKey),
          undefined,
          'affinity disposal drops the memo with the rest of the warm state',
        );
      });

      test('a clearCache visit bypasses the memo read and releaseBatch drops the memo', async function (assert) {
        let jobId = 'icon-memo-clear.1';
        let batchId = 'icon-memo-clear-batch';
        let first = (await indexVisit('maple.json', { jobId })).response;
        assert.ok(first.card?.iconHTML, 'card icon rendered');

        let second = (
          await indexVisit('willow.json', {
            jobId,
            batchId,
            renderOptions: { clearCache: true },
          })
        ).response;
        assert.ok(
          second.card?.iconHTML?.startsWith('<svg'),
          'clearCache visit renders the icon',
        );
        let memo = prerenderer.getIconMemo(affinityKey);
        assert.strictEqual(
          memo?.hits,
          0,
          'the clearCache visit did not read the memo',
        );
        assert.strictEqual(
          memo?.misses,
          4,
          'the clearCache visit re-rendered and re-stored both icons',
        );

        await prerenderer.releaseBatch({
          batchId,
          affinityType: 'realm',
          affinityValue: realmURL,
        });
        assert.strictEqual(
          prerenderer.getIconMemo(affinityKey),
          undefined,
          'releasing the owning batch drops the memo',
        );
      });

      test('concurrent jobs keep their own memos, and a release drops only its own batch', async function (assert) {
        // Index passes of one realm run one per writer lane, so two jobs'
        // visits interleave on one affinity. Neither may replace the
        // other's memo, and one finishing must not strip the other's memo
        // or its hold on the affinity.
        let jobA = 'icon-memo-concurrent-a.1';
        let jobB = 'icon-memo-concurrent-b.1';
        await indexVisit('maple.json', { jobId: jobA, batchId: 'batch-a' });
        await indexVisit('willow.json', { jobId: jobB, batchId: 'batch-b' });
        await indexVisit('willow.json', { jobId: jobA, batchId: 'batch-a' });

        let memoA = prerenderer.getIconMemo(affinityKey, jobA);
        assert.strictEqual(
          memoA?.misses,
          2,
          "job A rendered its icons once, although job B's visit came between",
        );
        assert.strictEqual(
          memoA?.hits,
          2,
          'job A reused them on its next visit of the same type',
        );
        let memoB = prerenderer.getIconMemo(affinityKey, jobB);
        assert.strictEqual(memoB?.misses, 2, 'job B rendered its own icons');
        assert.deepEqual(
          prerenderer
            .getBatchOwnership(affinityKey)
            .map(({ batchId }) => batchId)
            .sort(),
          ['batch-a', 'batch-b'],
          'both batches hold the affinity',
        );

        await prerenderer.releaseBatch({
          batchId: 'batch-b',
          affinityType: 'realm',
          affinityValue: realmURL,
        });
        assert.strictEqual(
          prerenderer.getIconMemo(affinityKey, jobB),
          undefined,
          "the releasing batch's memo is dropped",
        );
        assert.strictEqual(
          prerenderer.getIconMemo(affinityKey, jobA)?.hits,
          2,
          "the other job's memo survives its peer's release",
        );
        assert.deepEqual(
          prerenderer
            .getBatchOwnership(affinityKey)
            .map(({ batchId }) => batchId),
          ['batch-a'],
          'the other batch still holds the affinity',
        );
      });
    });
  });
});
