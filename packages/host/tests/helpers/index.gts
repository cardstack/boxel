import type Owner from '@ember/owner';
import Service from '@ember/service';
import {
  type TestContext,
  getContext,
  getRootElement,
  visit,
  settled,
} from '@ember/test-helpers';
import { click, findAll, waitUntil, waitFor } from '@ember/test-helpers';
import GlimmerComponent from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { getService } from '@universal-ember/test-support';

import QUnit from 'qunit';
import { validate as uuidValidate } from 'uuid';

import type {
  AnonymousRateLimit,
  LinkShapePolicy,
} from '@cardstack/runtime-common';
import {
  CachingDefinitionLookup,
  cardDefComputedFields,
  ensureTrailingSlash,
  fetchEffectiveRealmPermissions,
  getCreatedTime,
  hasExecutableExtension,
  IndexWriter,
  insertPermissions,
  Loader,
  MatrixClient,
  Realm,
  simpleHash,
  testHostModeRealmURL,
  testRealmInfo,
  testRealmURL,
  testRRI,
  Worker,
  DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  type DefinitionLookup,
  type LooseSingleCardDocument,
  type Prerenderer,
  type RealmAction,
  type RealmAdapter,
  type ResponseWithNodeStream,
  ri,
  rri,
  type RealmInfo,
  type RealmHistory,
  type RealmPermissions,
  type RenderError,
  type RealmIdentifier,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import { indexVisitProducerNamed } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import { awaitPublishedHtmlReady } from '@cardstack/runtime-common/jobs/prerender-html';

import CardPrerender from '@cardstack/host/components/card-prerender';
import ENV from '@cardstack/host/config/environment';
import {
  render as renderIntoElement,
  teardown as teardownIsolatedRender,
} from '@cardstack/host/lib/isolated-render';
import SQLiteAdapter from '@cardstack/host/lib/sqlite-adapter';
import type QueueService from '@cardstack/host/services/queue';
import type { CardSaveSubscriber } from '@cardstack/host/services/store';
import UpdateRoomSkillsTool from '@cardstack/host/tools/update-room-skills';

import {
  coerceRenderError,
  normalizeRenderError,
} from '@cardstack/host/utils/render-error';

import { TestRealmAdapter } from './adapter';
import { tagTestModuleExports } from './identity-tags';
import { testRealmServerMatrixUsername, setupMockMatrix } from './mock-matrix';
import percySnapshot from './percy-snapshot';
import { setupAuthEndpoints } from './realm-server-mock';
import { setupRenderingTest } from './setup';
import { createJWT, testRealmSecretSeed } from './test-auth';
import { getTestRealmRegistry } from './test-realm-registry';
import visitOperatorMode from './visit-operator-mode';

import type { MockUtils } from './mock-matrix/_utils';
import type { CardStore, CardDef, FieldDef } from '@cardstack/base/card-api';

import type { SimpleElement } from '@simple-dom/interface';

export {
  visitOperatorMode,
  testHostModeRealmURL,
  testRealmURL,
  testRealmInfo,
  testRRI,
  percySnapshot,
};
export { createJWT, testRealmSecretSeed } from './test-auth';
export {
  registerRealmAuthSessionRoomEnsurer,
  resetCatalogRealmURL,
  setRealmArchived,
  setRealmAuthFailure,
  setRealmAuthNamesPolicy,
  setRealmEventRoom,
  setupAuthEndpoints,
  setupPublicReadableRealms,
  setCatalogRealmURL,
  withholdRealmSession,
} from './realm-server-mock';
export { setupOperatorModeStateCleanup } from './operator-mode-state';
export * from '@cardstack/runtime-common/helpers';
export * from './indexer';

// The live test realm-server's /test/ realm. Standard mode serves it at
// `https://localhost:4202/test/`; env mode at the per-environment
// `https://realm-test.<slug>.localhost/test/`. Sourced from the resolved
// URL the host config exports (set from `REALM_TEST_URL` by env-vars.sh)
// so a single test bundle works in both modes.
export const testModuleRealm = ri(
  ensureTrailingSlash(ENV.resolvedTestRealmURL),
);

/**
 * Build a `RealmResourceIdentifier` for a module in `testModuleRealm`.
 * Shorter than `` rri(`${testModuleRealm}${path}`) ``.
 */
export function testModuleRRI(path: string): RealmResourceIdentifier {
  return rri(`${testModuleRealm}${path}`);
}

export {
  catalogRealmURL,
  skillsRealmURL,
  skillFileURL,
  skillsIndexId,
} from '@cardstack/host/lib/utils';

const { sqlSchema } = ENV;

export const cardDefFieldCount = cardDefComputedFields?.length + 1; // standard computeds + `cardInfo`

type CardAPI = typeof import('@cardstack/base/card-api');
type ModuleHooks = {
  after: (callback: () => void | Promise<void>) => void;
};

// Matrix homeserver URL. Standard mode: `http://localhost:8008`; env
// mode: `https://matrix.<slug>.localhost`. ENV.matrixURL is the
// already-resolved value (set by `environment.js` from BOXEL_ENVIRONMENT
// or MATRIX_URL). The mock-matrix harness still routes requests to its
// in-process mock — this URL is what the host code reads as
// `ENV.matrixURL` and what the matrix-js-sdk gets as its default
// homeserver, so it has to match whichever stack is actually running.
const baseTestMatrix = {
  url: new URL(ENV.matrixURL),
  serverName: 'localhost',
  username: 'test_realm',
  password: 'password',
};

export { provide as provideConsumeContext } from 'ember-provide-consume-context/test-support';

/**
 * The absolute form of a root-relative fixture image path.
 *
 * Fixture images live in `public/test-fixtures/realm-images/` and realms name
 * them with a root-relative URL, which keeps a fixture independent of whatever
 * origin the test server happens to be on. `getComputedStyle` resolves `url()`
 * against the document base though, so a computed `background-image` comes
 * back carrying that origin and never equals the path as written. Assertions
 * on computed styles have to compare against this instead.
 */
export function fixtureImageURL(path: string) {
  return new URL(path, window.location.origin).href;
}

export function cleanWhiteSpace(text: string) {
  // this also normalizes non-breaking space characters which seem
  // to be appearing in date/time serialization in some envs

  return text
    .replace(/<!---->/g, '')
    .replace(/[\s]+/g, ' ')
    .trim();
}

export function getMonacoContent(
  editor: 'main' | 'firstAvailable' = 'main',
): string {
  if (editor === 'main') {
    let monacoService = getService('monaco-service');
    return monacoService.getMonacoContent()!;
  } else {
    return (window as any).monaco.editor.getModels()[0].getValue();
  }
}

export function setMonacoContent(content: string): string {
  return (window as any).monaco.editor.getModels()[0].setValue(content);
}

export function cleanupMonacoEditorModels() {
  // If there's no monaco, nothing to clean up
  if (!(window as any).monaco) return;
  let diffEditors = (window as any).monaco.editor.getDiffEditors();
  for (let editor of diffEditors) {
    editor.dispose();
  }

  let models = (window as any).monaco.editor.getModels();
  for (let model of models) {
    model.dispose();
  }
}

export async function getDbAdapter() {
  let dbAdapter = (globalThis as any).__sqliteAdapter as
    | SQLiteAdapter
    | undefined;
  if (!dbAdapter) {
    dbAdapter = new SQLiteAdapter(sqlSchema);
    (globalThis as any).__sqliteAdapter = dbAdapter;
  }
  return dbAdapter;
}

const realmCacheTeardownRegistrations = new WeakMap<ModuleHooks, Set<string>>();

export function setupRealmCacheTeardown(
  hooks: ModuleHooks,
  moduleCacheKey?: string,
): void {
  let resolvedModuleCacheKey = moduleCacheKey ?? getCurrentModuleCacheKey();
  let snapshotPrefix = snapshotPrefixForModule(resolvedModuleCacheKey);
  let registrations = realmCacheTeardownRegistrations.get(hooks);
  if (!registrations) {
    registrations = new Set<string>();
    realmCacheTeardownRegistrations.set(hooks, registrations);
  }
  if (registrations.has(snapshotPrefix)) {
    return;
  }
  registrations.add(snapshotPrefix);
  hooks.after(async () => {
    let dbAdapter = await getDbAdapter();
    await dbAdapter.deleteSnapshotsByPrefix(snapshotPrefix);
  });
}

export async function withCachedRealmSetup<T>(
  setupOrAdditionalKey: (() => Promise<T>) | string,
  maybeSetup?: () => Promise<T>,
): Promise<T> {
  let moduleCacheKey = getCurrentModuleCacheKey();
  let additionalKey: string | undefined;
  let setup: () => Promise<T>;

  if (typeof setupOrAdditionalKey === 'function') {
    setup = setupOrAdditionalKey;
  } else {
    if (!maybeSetup) {
      throw new Error(
        'withCachedRealmSetup(additionalKey, setup) requires a setup callback',
      );
    }
    additionalKey = setupOrAdditionalKey;
    setup = maybeSetup;
  }

  let snapshotName = snapshotNameForCacheKey(moduleCacheKey, additionalKey);
  let dbAdapter = await getDbAdapter();
  if (dbAdapter.hasSnapshot(snapshotName)) {
    await dbAdapter.importSnapshot(snapshotName);
    let result = await setup();
    // A restored index does not stop the realm indexing. Every fixture carries
    // the mtime the *current* adapter stamped it with, while the restored rows
    // carry the first test's, and `discover-invalidations` compares those for
    // equality — so `realm.start()` invalidates the lot and re-indexes. The work
    // is cheap, because the snapshot also restored the transpile and prerender
    // caches, but it is asynchronous: without draining it here, a test that
    // reads index-derived state races indexing still in flight. That is not
    // hypothetical — it is how `ai-assistant`'s code-mode test lost the cursor
    // position it clicks a definition to reach.
    //
    // Deliberately not solved by making the mtimes match. The mtime comparison
    // is what rebuilds the index when a module's fixtures diverge from the
    // snapshot under an unchanged cache key, which is this helper's only
    // protection against silently serving the wrong fixtures.
    await drainRealmIndexing();
    return result;
  }
  let result = await setup();
  await dbAdapter.exportSnapshot(snapshotName);
  return result;
}

// Settle any indexing the realms have in flight. Mirrors what
// `setupLocalIndexing`'s afterEach does between tests.
async function drainRealmIndexing(): Promise<void> {
  for (let { realm } of getTestRealmRegistry().values()) {
    await realm.incrementalIndexing();
    await realm.derivedFieldsSettled();
  }
}

function getCurrentModuleCacheKey(): string {
  let config = QUnit.config as QUnit['config'] & {
    currentModule?: { name?: string };
  };
  let moduleName =
    QUnit.config.current?.module?.name ?? config.currentModule?.name;
  if (moduleName?.trim()) {
    return moduleName;
  }
  throw new Error(
    'withCachedRealmSetup() was called without an explicit cacheKey, but no active QUnit module name was available',
  );
}

function snapshotNameForCacheKey(
  moduleCacheKey: string,
  additionalKey?: string,
): string {
  let trimmedModuleCacheKey = moduleCacheKey.trim();
  if (!trimmedModuleCacheKey) {
    throw new Error('snapshotNameForCacheKey() requires a non-empty cache key');
  }

  let trimmedAdditionalKey = additionalKey?.trim();
  let effectiveCacheKey = trimmedAdditionalKey
    ? `${trimmedModuleCacheKey}::${trimmedAdditionalKey}`
    : trimmedModuleCacheKey;

  let slug = (trimmedAdditionalKey ?? trimmedModuleCacheKey)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);

  if (!slug) {
    slug = 'module';
  }

  return `${snapshotPrefixForModule(trimmedModuleCacheKey)}${simpleHash(
    effectiveCacheKey,
  )}_${slug}`;
}

// The prefix is keyed by the top-level module. QUnit names a nested module
// "Parent > Child", and a snapshot made inside it must still fall under the
// prefix that the top-level module's teardown deletes; otherwise it is never
// deleted and stays in memory for the rest of the run.
function snapshotPrefixForModule(moduleCacheKey: string): string {
  let topLevelModuleName = moduleCacheKey.split(' > ')[0]!.trim();
  if (!topLevelModuleName) {
    throw new Error('snapshotPrefixForModule() requires a non-empty cache key');
  }
  return `snapshot_${simpleHash(topLevelModuleName)}_`;
}

// Delays every save the callback triggers by `delayMs` before it reaches the
// realm, for as long as the callback runs.
//
// Of the three holds here, this is the one to reach for when the callback
// awaits a DOM helper. `withHeldSave` and `withSavesHeldOpen` keep a save in flight, and a
// save in flight holds a test waiter open, so `click`, `fillIn`, `typeIn` and
// the rest — all of which settle — would wait on a release the callback has
// not reached. A slow save still completes, so settling still resolves; it
// just takes `delayMs` longer. What it buys in exchange is weaker: a window
// wide enough that a save is unlikely to have landed, rather than one where a
// save provably cannot have.
//
// The original is held in a closure rather than on the store, so nesting works
// and a callback that throws still restores it.
export async function withSlowSave(
  delayMs: number,
  cb: () => Promise<void>,
): Promise<void> {
  let store = getService('store');
  let originalPersist = (store as any).persistAndUpdate as (
    instance: CardDef,
    opts?: unknown,
  ) => Promise<unknown>;
  (store as any).persistAndUpdate = async (
    instance: CardDef,
    opts?: unknown,
  ) => {
    await delay(delayMs);
    return await originalPersist.call(store, instance, opts);
  };
  try {
    await cb();
  } finally {
    (store as any).persistAndUpdate = originalPersist;
  }
}

// Holds every save the callback triggers until the callback returns, then
// releases them and waits for them to land. The callback therefore runs inside a
// window where a mutation has been applied locally and no save can have reached
// the realm, and the caller has the persisted result the moment this helper
// resolves — neither side times a realm write against a wall clock.
//
// A held save holds a test waiter open, so the callback cannot await anything
// that settles — which is every DOM helper. It can still fire a click without
// awaiting it and then wait on the DOM with `waitFor` / `waitUntil`, which poll
// and never settle. A callback that must await a click or fill belongs on
// `withSlowSave` instead, and trades the guarantee for a window.
//
// `onSaveIssued` fires as a save enters `persistAndUpdate` and is held, so a
// caller can tell a save that is waiting on the hold from one never issued.
export async function withHeldSave(
  cb: () => Promise<void>,
  opts: { onSaveIssued?: (instance: CardDef) => void } = {},
): Promise<void> {
  let { onSaveIssued } = opts;
  let store = getService('store');
  let originalPersist = (store as any).persistAndUpdate as (
    instance: CardDef,
    opts?: unknown,
  ) => Promise<unknown>;
  let release: (() => void) | undefined;
  let released = new Promise<void>((resolve) => (release = resolve));
  let heldSaves: Promise<unknown>[] = [];
  (store as any).persistAndUpdate = (instance: CardDef, opts?: unknown) => {
    onSaveIssued?.(instance);
    let heldSave = released.then(() =>
      originalPersist.call(store, instance, opts),
    );
    heldSaves.push(heldSave);
    return heldSave;
  };
  try {
    await cb();
  } finally {
    (store as any).persistAndUpdate = originalPersist;
    release?.();
    await Promise.allSettled(heldSaves);
  }
}

// Lets every save the callback triggers serialize and reach the realm at the
// moment it is issued, then holds it open — still in flight — until the
// callback calls `release`. The autosave queue drains one save at a time and
// gates the next drain on the one in flight, so every mutation made while a
// save is held coalesces into the single save that follows it.
//
// This is the counterpart to `withHeldSave`, which holds entry into
// `persistAndUpdate`: holding entry changes what a save observes, because the
// document is serialized when the save runs rather than when it was issued.
// Holding the save open leaves that alone, which is what a caller asserting on
// the document a leading-edge save carries needs.
//
// Nothing here consults a clock: the callback releases the hold once the state
// it wants coalesced is in place, so the size of the coalescing window is the
// caller's to state rather than the runner's to decide. What a callback may do
// before it releases is therefore bounded: a held save keeps a test waiter
// open, so anything that ends in `settled()` blocks until the release. Among
// the DOM helpers that is nearly all of them — `click`, `fillIn`, `typeIn`,
// `triggerKeyEvent` and `focus` each settle before they resolve, and `typeIn`
// also settles inside `__focus__` ahead of its first character when the
// browser window does not hold focus. `waitUntil` polls on a timer and settles
// at no point, which is the way through.
//
// `onSaveIssued` fires as a save enters `persistAndUpdate`, ahead of the
// document it serializes. A caller wanting to know what state a save carried
// reads it there: the store's own `onSave` subscriber fires on the far side of
// the realm round trip, by which point the state has moved on.
export async function withSavesHeldOpen(
  cb: (release: () => void) => Promise<void>,
  opts: { onSaveIssued?: (instance: CardDef) => void } = {},
): Promise<void> {
  let store = getService('store');
  let originalPersist = (store as any).persistAndUpdate as (
    instance: CardDef,
    opts?: unknown,
  ) => Promise<unknown>;
  let release: (() => void) | undefined;
  let released = new Promise<void>((resolve) => (release = resolve));
  let heldSaves: Promise<unknown>[] = [];
  (store as any).persistAndUpdate = async (
    instance: CardDef,
    persistOpts?: unknown,
  ) => {
    opts.onSaveIssued?.(instance);
    let heldSave = (async () => {
      let result = await originalPersist.call(store, instance, persistOpts);
      await released;
      return result;
    })();
    heldSaves.push(heldSave);
    return await heldSave;
  };
  try {
    await cb(() => release?.());
  } finally {
    (store as any).persistAndUpdate = originalPersist;
    release?.();
    await Promise.allSettled(heldSaves);
  }
}

export async function waitForSyntaxHighlighting(
  textContent: string,
  color: string,
) {
  let codeTokens;
  let finalHighlightedToken: Element | undefined;

  await waitUntil(
    () => {
      codeTokens = findAll('.view-line span span');
      finalHighlightedToken = codeTokens.find(
        (t) => t.innerHTML === textContent,
      );
      return finalHighlightedToken;
    },
    {
      timeout: 10000, // need to wait for monaco to load
      timeoutMessage: `timed out waiting for \`${textContent}\` token`,
    },
  );

  await waitUntil(
    () =>
      window
        .getComputedStyle(finalHighlightedToken!)
        .getPropertyValue('color') === color,
    {
      timeout: 2000,
      timeoutMessage: 'timed out waiting for syntax highlighting',
    },
  );
}
export async function showSearchResult(realmName: string, id: string) {
  await waitFor(`[data-test-realm="${realmName}"] [data-test-item-button]`);
  while (
    document.querySelector(
      `[data-test-realm="${realmName}"] [data-test-show-more-cards]`,
    ) &&
    !document.querySelector(
      `[data-test-realm="${realmName}"] [data-test-item-button="${id}"]`,
    )
  ) {
    await click(`[data-test-realm="${realmName}"] [data-test-show-more-cards]`);
  }
}
export interface Dir {
  [name: string]: string | Dir;
}

export interface CardDocFiles {
  [filename: string]: LooseSingleCardDocument;
}

export interface TestContextWithSave extends TestContext {
  onSave: (subscriber: CardSaveSubscriber) => void;
  unregisterOnSave: () => void;
}

export async function capturePrerenderResult(
  capture: 'textContent' | 'innerHTML' | 'outerHTML',
  expectedStatus: 'ready' | 'error' = 'ready',
): Promise<{ status: 'ready' | 'error'; value: string }> {
  await waitUntil(() => {
    let container = document.querySelector(
      '[data-prerender]',
    ) as HTMLElement | null;
    let errorElement = document.querySelector(
      '[data-prerender-error]',
    ) as HTMLElement | null;
    let errorText = (errorElement?.textContent ?? errorElement?.innerHTML ?? '')
      .trim()
      .trim();
    if (expectedStatus === 'error') {
      if (container) {
        let status = container.dataset.prerenderStatus ?? '';
        if (status === 'error' || status === 'unusable') {
          return true;
        }
      }
      return errorText.length > 0;
    }
    if (errorText.length > 0) {
      return true;
    }
    if (!container) {
      return false;
    }
    return (container.dataset.prerenderStatus ?? '') === expectedStatus;
  });
  let container = document.querySelector(
    '[data-prerender]',
  ) as HTMLElement | null;
  let errorElement = document.querySelector(
    '[data-prerender-error]',
  ) as HTMLElement | null;
  let errorText = (
    errorElement?.textContent ??
    errorElement?.innerHTML ??
    ''
  ).trim();
  if (errorText.length > 0) {
    let value = normalizeCapturedErrorText(errorText);
    if (expectedStatus === 'ready') {
      warnUnexpectedPrerenderError(errorElement!, value);
    }
    return { status: 'error', value };
  }
  if (!container) {
    throw new Error(
      'capturePrerenderResult: missing [data-prerender] container after wait',
    );
  }
  let status = container.dataset.prerenderStatus as
    | 'ready'
    | 'error'
    | 'unusable'
    | undefined;
  if (status === 'error' || status === 'unusable') {
    let value = normalizeCapturedErrorText(
      container.innerHTML!.replace(/}[^}]*$/, '}'),
    );
    if (expectedStatus === 'ready') {
      warnUnexpectedPrerenderError(container, value);
    }
    return { status: 'error', value };
  }
  return { status: 'ready', value: container.children[0][capture]! };
}

// A capture that waited for `ready` and read an error says where the error
// came from. The queries above search the whole document. Everything the app
// renders sits inside its root element; a marker outside it was appended to
// the page by the render route's own fallback for a failure before any render
// template mounted — this test's, or an earlier test's that nothing removed.
function warnUnexpectedPrerenderError(element: HTMLElement, value: string) {
  let placement = getRootElement().contains(element)
    ? 'inside the app root element'
    : 'OUTSIDE the app root element (appended by the render route fallback)';
  let marker = element.closest<HTMLElement>('[data-prerender]');
  console.warn(
    `capturePrerenderResult waited for 'ready' but read an error from ` +
      `<${element.tagName.toLowerCase()}> ${placement}; ` +
      `data-prerender-id=${marker?.dataset.prerenderId ?? 'none'} ` +
      `data-prerender-status=${marker?.dataset.prerenderStatus ?? 'none'}: ` +
      value,
  );
}

export interface WaitForLoadedImageOptions {
  timeout?: number;
  timeoutMessage?: string;
}

export async function waitForLoadedImage(
  selector: string,
  options: WaitForLoadedImageOptions = {},
): Promise<HTMLImageElement> {
  let {
    timeout = 5000,
    timeoutMessage = 'Image failed to load - naturalWidth remained 0. This likely indicates an authentication issue preventing the browser from fetching the image.',
  } = options;

  try {
    await waitUntil(
      () => {
        let currentImg = findLatestMatchingImage(selector);
        return Boolean(currentImg && currentImg.complete);
      },
      {
        timeout,
        timeoutMessage,
      },
    );
  } catch (originalError) {
    let currentImg = findLatestMatchingImage(selector);
    if (currentImg) {
      throw new Error(
        await buildImageLoadErrorMessage(
          selector,
          currentImg,
          timeoutMessage,
          originalError,
        ),
      );
    }
    throw originalError;
  }

  let loadedImg = findLatestMatchingImage(selector);
  if (!loadedImg) {
    throw new Error(
      `waitForLoadedImage: missing image element matching selector ${selector} after wait`,
    );
  }
  if (loadedImg.naturalWidth === 0) {
    throw new Error(
      await buildImageLoadErrorMessage(selector, loadedImg, timeoutMessage),
    );
  }
  return loadedImg;
}

function findLatestMatchingImage(selector: string): HTMLImageElement | null {
  let candidates = Array.from(document.querySelectorAll(selector)).filter(
    (element): element is HTMLImageElement =>
      element instanceof HTMLImageElement,
  );
  for (let i = candidates.length - 1; i >= 0; i--) {
    let candidate = candidates[i];
    if (candidate.isConnected) {
      return candidate;
    }
  }
  return null;
}

async function buildImageLoadErrorMessage(
  selector: string,
  img: HTMLImageElement,
  baseMessage: string,
  originalError?: unknown,
): Promise<string> {
  let srcAttr = img.getAttribute('src') ?? '';
  let currentSrc = img.currentSrc ?? '';
  let targetURL = currentSrc || img.src || srcAttr;
  let probe = await probeImageURL(targetURL);
  let imgDecodeProbe = await probeImgDecode(img);
  let extra =
    originalError instanceof Error && originalError.message
      ? `waitUntil=${originalError.message}`
      : originalError
        ? `waitUntil=${String(originalError)}`
        : 'waitUntil=none';

  return [
    baseMessage,
    `selector=${selector}`,
    `srcAttr=${srcAttr || '<empty>'}`,
    `currentSrc=${currentSrc || '<empty>'}`,
    `complete=${String(img.complete)}`,
    `naturalWidth=${String(img.naturalWidth)}`,
    `naturalHeight=${String(img.naturalHeight)}`,
    imgDecodeProbe,
    probe,
    extra,
  ].join(' | ');
}

async function probeImageURL(url: string): Promise<string> {
  if (!url) {
    return 'fetchProbe=skipped (missing URL)';
  }
  try {
    let response = await fetch(url, { cache: 'no-store' });
    let contentType = response.headers.get('content-type') ?? '<missing>';
    let contentLength = response.headers.get('content-length') ?? '<missing>';
    let swClientId =
      response.headers.get('x-test-realm-sw-client-id') ?? '<missing>';
    let swClientURL =
      response.headers.get('x-test-realm-sw-client-url') ?? '<missing>';
    let swClientFocused =
      response.headers.get('x-test-realm-sw-client-focused') ?? '<missing>';
    let swClientVisibility =
      response.headers.get('x-test-realm-sw-client-visibility') ?? '<missing>';
    let responseBuffer = await response.clone().arrayBuffer();
    let bytes = new Uint8Array(responseBuffer);
    let checksum = checksum32(bytes);
    let magic = bytesToHexPrefix(bytes, 16);
    let inferredKind = inferImageKind(bytes, contentType);
    let bitmapProbe = await probeCreateImageBitmap(responseBuffer, contentType);
    let virtualNetworkProbe = await probeVirtualNetworkImageURL(url, checksum);

    return [
      `fetchProbe=${response.status} ${response.statusText || ''}`.trim(),
      `contentType=${contentType}`,
      `contentLength=${contentLength}`,
      `swClientId=${swClientId}`,
      `swClientFocused=${swClientFocused}`,
      `swClientVisibility=${swClientVisibility}`,
      `swClientURL=${swClientURL}`,
      `bodyBytes=${String(bytes.byteLength)}`,
      `checksum=${checksum}`,
      `magic=${magic}`,
      `inferredKind=${inferredKind}`,
      bitmapProbe,
      virtualNetworkProbe,
    ].join(' | ');
  } catch (error) {
    let reason = normalizeErrorMessage(error);
    return `fetchProbe=error (${reason})`;
  }
}

async function probeVirtualNetworkImageURL(
  url: string,
  browserFetchChecksum: string,
): Promise<string> {
  try {
    let network = getService('network') as {
      virtualNetwork: { fetch: typeof fetch };
    };
    let response = await network.virtualNetwork.fetch(url);
    let contentType = response.headers.get('content-type') ?? '<missing>';
    let buffer = await response.arrayBuffer();
    let bytes = new Uint8Array(buffer);
    let checksum = checksum32(bytes);
    let magic = bytesToHexPrefix(bytes, 16);
    let inferredKind = inferImageKind(bytes, contentType);
    let matchesBrowserFetch = checksum === browserFetchChecksum ? 'yes' : 'no';

    return [
      `virtualProbe=${response.status} ${response.statusText || ''}`.trim(),
      `virtualContentType=${contentType}`,
      `virtualBodyBytes=${String(bytes.byteLength)}`,
      `virtualChecksum=${checksum}`,
      `virtualMagic=${magic}`,
      `virtualInferredKind=${inferredKind}`,
      `virtualMatchesFetch=${matchesBrowserFetch}`,
    ].join(' | ');
  } catch (error) {
    return `virtualProbe=error (${normalizeErrorMessage(error)})`;
  }
}

async function probeImgDecode(img: HTMLImageElement): Promise<string> {
  if (typeof img.decode !== 'function') {
    return 'imgDecode=unsupported';
  }
  try {
    await img.decode();
    return 'imgDecode=ok';
  } catch (error) {
    return `imgDecode=error (${normalizeErrorMessage(error)})`;
  }
}

async function probeCreateImageBitmap(
  bytes: ArrayBuffer,
  contentType: string,
): Promise<string> {
  if (typeof createImageBitmap !== 'function') {
    return 'bitmapDecode=unsupported';
  }
  try {
    let blob = new Blob([bytes], {
      type:
        contentType === '<missing>' ? 'application/octet-stream' : contentType,
    });
    let bitmap = await createImageBitmap(blob);
    let dimensions = `${bitmap.width}x${bitmap.height}`;
    bitmap.close();
    return `bitmapDecode=ok(${dimensions})`;
  } catch (error) {
    return `bitmapDecode=error (${normalizeErrorMessage(error)})`;
  }
}

function bytesToHexPrefix(bytes: Uint8Array, count: number): string {
  let prefix = bytes.slice(0, count);
  if (!prefix.length) {
    return '<empty>';
  }
  return Array.from(prefix)
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
}

function inferImageKind(bytes: Uint8Array, contentType: string): string {
  let loweredContentType = contentType.toLowerCase();
  if (loweredContentType.includes('svg')) {
    return 'svg';
  }
  if (isJpegBytes(bytes)) {
    return 'jpeg';
  }
  if (isPngBytes(bytes)) {
    return 'png';
  }
  if (isGifBytes(bytes)) {
    return 'gif';
  }
  if (isWebpBytes(bytes)) {
    return 'webp';
  }
  if (isAvifBytes(bytes)) {
    return 'avif';
  }
  if (looksLikeSvgText(bytes)) {
    return 'svg-text';
  }
  return 'unknown';
}

function isJpegBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function isPngBytes(bytes: Uint8Array): boolean {
  let signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return signature.every((byte, index) => bytes[index] === byte);
}

function isGifBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x39 || bytes[4] === 0x37) &&
    bytes[5] === 0x61
  );
}

function isWebpBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function isAvifBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) {
    return false;
  }
  let hasFtyp =
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70;
  if (!hasFtyp) {
    return false;
  }
  let brand = String.fromCharCode(
    bytes[8] ?? 0,
    bytes[9] ?? 0,
    bytes[10] ?? 0,
    bytes[11] ?? 0,
  ).toLowerCase();
  return brand.startsWith('avi');
}

function looksLikeSvgText(bytes: Uint8Array): boolean {
  let sample = new TextDecoder().decode(bytes.slice(0, 256)).toLowerCase();
  return sample.includes('<svg');
}

function normalizeErrorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error ?? 'unknown');
}

function checksum32(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function normalizeCapturedErrorText(errorText: string): string {
  let normalized = formatCapturedRenderError(errorText);
  return normalized ?? errorText;
}

function formatCapturedRenderError(errorText: string): string | undefined {
  let renderError = coerceRenderError(errorText);
  if (!renderError) {
    return undefined;
  }
  let normalized = flattenNestedRenderError(normalizeRenderError(renderError));
  return JSON.stringify(normalized, null, 2);
}

function flattenNestedRenderError(renderError: RenderError): RenderError {
  let cloned = JSON.parse(JSON.stringify(renderError)) as RenderError;
  let nested =
    extractNestedErrorPayload(cloned.error.message) ??
    extractNestedErrorPayload(cloned.error.title);
  if (!nested) {
    return cloned;
  }
  cloned.error = {
    ...cloned.error,
    ...nested,
  };
  return cloned;
}

function extractNestedErrorPayload(
  value: unknown,
): Record<string, unknown> | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  let trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return undefined;
  }
  try {
    let nested = JSON.parse(trimmed);
    if (nested && typeof nested === 'object' && 'message' in nested) {
      return nested as Record<string, unknown>;
    }
  } catch (_err) {
    return undefined;
  }
  return undefined;
}

export function captureModuleResult(): {
  status: 'ready' | 'error';
  model: any;
  raw: string;
} {
  let container = document.querySelector(
    '[data-prerender-module]',
  ) as HTMLElement | null;
  if (!container) {
    throw new Error(
      'captureModuleResult: missing [data-prerender-module] container after wait',
    );
  }
  let status = (container.dataset.prerenderModuleStatus ?? 'ready') as
    | 'ready'
    | 'error';
  let pre = container.querySelector('pre');
  if (!pre) {
    throw new Error(
      'captureModuleResult: missing <pre> element inside [data-prerender-module]',
    );
  }
  let raw = pre.textContent ?? '';
  let model = raw ? JSON.parse(raw) : null;
  return { status, model, raw };
}

type RenderingContextWithPrerender = TestContext & {
  owner: Owner;
  __cardPrerenderElement?: HTMLElement;
  __hasMountedCardPrerender?: boolean;
};

export async function makeRenderer() {
  let context = getContext() as RenderingContextWithPrerender;
  let owner = context.owner;
  if (!owner) {
    throw new Error('makeRenderer: missing test owner');
  }

  let element = context.__cardPrerenderElement;
  if (!element) {
    element = document.createElement('div');
    element.dataset.testCardPrerenderRoot = 'true';
    document.body.appendChild(element);
    context.__cardPrerenderElement = element;
  }

  if (context.__hasMountedCardPrerender) {
    // Rendering tests can set up multiple realms in one test context. Reusing a
    // single CardPrerender instance for the whole test avoids tearing down an
    // in-flight prerender between realm setups, which would cancel the same
    // background work we are intentionally emulating from the server.
    return;
  }

  renderIntoElement(
    class CardPrerenderHost extends GlimmerComponent {
      <template><CardPrerender /></template>
    },
    element as unknown as SimpleElement,
    owner,
  );
  context.__hasMountedCardPrerender = true;
}

class MockLocalIndexer extends Service {
  @tracked renderError: string | undefined;
  @tracked prerenderStatus: 'ready' | 'loading' | 'unusable' | undefined;
  url = new URL(testRealmURL);
  #adapter: RealmAdapter | undefined;
  #indexWriter: IndexWriter | undefined;
  #prerenderer: Prerenderer | undefined;
  setup(prerenderer: Prerenderer) {
    if (this.#prerenderer === prerenderer) {
      return;
    }
    this.#prerenderer = prerenderer;
  }
  teardown(prerenderer?: Prerenderer) {
    if (prerenderer && this.#prerenderer !== prerenderer) {
      return;
    }
    this.#prerenderer = undefined;
  }
  async configureRunner(adapter: RealmAdapter, indexWriter: IndexWriter) {
    this.#adapter = adapter;
    this.#indexWriter = indexWriter;
  }
  get adapter() {
    if (!this.#adapter) {
      throw new Error(`adapter has not been set on MockLocalIndexer`);
    }
    return this.#adapter;
  }
  get indexWriter() {
    if (!this.#indexWriter) {
      throw new Error(`indexWriter not registered with MockLocalIndexer`);
    }
    return this.#indexWriter;
  }
  get prerenderer() {
    if (!this.#prerenderer) {
      throw new Error(`prerenderer not registered with MockLocalIndexer`);
    }
    return this.#prerenderer;
  }
  setPrerenderStatus(status: 'ready' | 'loading' | 'unusable') {
    this.prerenderStatus = status;
  }
  setRenderError(error: string) {
    this.renderError = error;
  }
}

export function setupLocalIndexing(hooks: NestedHooks) {
  hooks.beforeEach(async function () {
    let dbAdapter = await getDbAdapter();
    await dbAdapter.reset();
    this.owner.register('service:local-indexer', MockLocalIndexer);
  });

  hooks.afterEach(async function () {
    // This is here to allow card prerender component (which renders cards as part
    // of the indexer process) to come to a graceful stop before we tear a test
    // down (this should prevent tests from finishing before the prerender is still doing work).
    // Without this, we have been experiencing test failures related to a destroyed owner, e.g.
    // "Cannot call .factoryFor('template:index-card_error') after the owner has been destroyed"
    await settled();
    let store = getService('store');
    await store.flushSaves();
    await store.loaded();
    // Drain any indexing kicked off async by waitForIndex:false writes
    // (e.g. +source POSTs). Without this drain, async indexing from the
    // current test can settle into the next test and produce ghost state
    // / flaky reads from the index.
    for (let entry of getTestRealmRegistry().values()) {
      await entry.realm.incrementalIndexing();
      await entry.realm.derivedFieldsSettled();
    }
    let context = this as RenderingContextWithPrerender;
    if (context.__cardPrerenderElement) {
      teardownIsolatedRender(
        context.__cardPrerenderElement as unknown as SimpleElement,
      );
      context.__cardPrerenderElement.remove();
    }
    context.__cardPrerenderElement = undefined;
    context.__hasMountedCardPrerender = undefined;
    // In large suites, preserved references can accumulate across tests and
    // keep GC pressure high enough to cause late test timeouts.
    store.resetCache();
    let renderStore = getService('render-store');
    renderStore.resetCache();
    let loaderService = getService('loader-service');
    loaderService.resetLoader({
      clearFetchCache: true,
      reason: 'test teardown',
    });
    // The test-realm registry is cleared by setupApplicationTest /
    // setupRenderingTest once the owner is destroyed, not here: the app is
    // still live for the rest of teardown and its fetches must keep reaching
    // the in-process realms.
  });
}

export function setupOnSave(hooks: NestedHooks) {
  hooks.beforeEach<TestContextWithSave>(function () {
    let store = getService('store');
    this.onSave = store._onSave.bind(store);
    this.unregisterOnSave = store._unregisterSaveSubscriber.bind(store);
  });
}

export interface RealmContents {
  [key: string]:
    | CardDef
    | FieldDef
    | LooseSingleCardDocument
    | RealmInfo
    | Record<string, unknown>
    | string
    | Uint8Array;
}

export const SYSTEM_CARD_FIXTURE_CONTENTS: RealmContents = {
  'ModelConfiguration/test-gpt.json': {
    data: {
      type: 'card',
      attributes: {
        cardInfo: {
          cardTitle: 'OpenAI: GPT-5',
          cardDescription:
            'Test fixture model configuration referencing GPT-5.',
          cardThumbnailURL: null,
          notes: null,
        },
        modelId: 'openai/gpt-5',
        toolsSupported: true,
        reasoningEffort: 'minimal',
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/system-card',
          name: 'ModelConfiguration',
        },
      },
    },
  },
  'ModelConfiguration/test-claude-sonnet-46.json': {
    data: {
      type: 'card',
      attributes: {
        cardInfo: {
          cardTitle: 'Anthropic: Claude Sonnet 4.6',
          cardDescription:
            'Test fixture model configuration referencing Claude Sonnet 4.6.',
          cardThumbnailURL: null,
          notes: null,
        },
        modelId: 'anthropic/claude-sonnet-4.6',
        toolsSupported: true,
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/system-card',
          name: 'ModelConfiguration',
        },
      },
    },
  },
  'ModelConfiguration/test-claude-sonnet-45.json': {
    data: {
      type: 'card',
      attributes: {
        cardInfo: {
          cardTitle: 'Anthropic: Claude Sonnet 4.5',
          cardDescription:
            'Test fixture model configuration referencing Claude Sonnet 4.5.',
          cardThumbnailURL: null,
          notes: null,
        },
        modelId: 'anthropic/claude-sonnet-4.5',
        toolsSupported: true,
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/system-card',
          name: 'ModelConfiguration',
        },
      },
    },
  },
  'ModelConfiguration/test-claude-37-sonnet.json': {
    data: {
      type: 'card',
      attributes: {
        cardInfo: {
          cardTitle: 'Anthropic: Claude 3.7 Sonnet',
          cardDescription:
            'Test fixture model configuration referencing Claude 3.7 Sonnet.',
          cardThumbnailURL: null,
          notes: null,
        },
        modelId: 'anthropic/claude-3.7-sonnet',
        toolsSupported: true,
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/system-card',
          name: 'ModelConfiguration',
        },
      },
    },
  },
  'SystemCard/default.json': {
    data: {
      type: 'card',
      attributes: {},
      relationships: {
        defaultModelConfiguration: {
          links: {
            self: '../ModelConfiguration/test-claude-sonnet-46',
          },
        },
        'modelConfigurations.0': {
          links: {
            self: '../ModelConfiguration/test-gpt',
          },
        },
        'modelConfigurations.1': {
          links: {
            self: '../ModelConfiguration/test-claude-sonnet-46',
          },
        },
        'modelConfigurations.2': {
          links: {
            self: '../ModelConfiguration/test-claude-sonnet-45',
          },
        },
        'modelConfigurations.3': {
          links: {
            self: '../ModelConfiguration/test-claude-37-sonnet',
          },
        },
      },
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/system-card',
          name: 'SystemCard',
        },
      },
    },
  },
};
export async function setupAcceptanceTestRealm({
  contents = {},
  realmURL,
  permissions,
  mockMatrixUtils,
  startMatrix = true,
  fileSizeLimitBytes,
  audioSizeLimitBytes,
  videoSizeLimitBytes,
  history,
}: {
  contents: RealmContents;
  realmURL?: string;
  permissions?: RealmPermissions;
  mockMatrixUtils: MockUtils;
  startMatrix?: boolean;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
  // A canned history for the realm to answer its history operations from
  // (see `history-fixture.ts`). The in-browser realm records none of its own.
  history?: RealmHistory;
}) {
  let resolvedRealmURL = ensureTrailingSlash(realmURL ?? testRealmURL);
  setupAuthEndpoints({
    [resolvedRealmURL]: deriveTestUserPermissions(permissions),
  });
  let result = await setupTestRealm({
    contents,
    realmURL: resolvedRealmURL,
    isAcceptanceTest: true,
    permissions,
    mockMatrixUtils,
    startMatrix,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    history,
  });
  return result;
}

// The test realm serves a module given as its exports by shimming them, so
// the classes among them are tagged as the realm would compile them, under
// the module's URL.
function tagRealmContentClasses(contents: RealmContents, realmURL: string) {
  for (let [path, value] of Object.entries(contents)) {
    if (
      hasExecutableExtension(path) &&
      value &&
      typeof value === 'object' &&
      !(value instanceof Uint8Array)
    ) {
      tagTestModuleExports(new URL(path, realmURL).href, value);
    }
  }
}

export async function setupIntegrationTestRealm({
  contents = {},
  realmURL,
  permissions,
  mockMatrixUtils,
  skipBootIndex,
  linkShapePolicy,
  anonymousRateLimit,
  enforcePermissions,
  startMatrix = true,
  fileSizeLimitBytes,
  audioSizeLimitBytes,
  videoSizeLimitBytes,
  history,
}: {
  contents: RealmContents;
  realmURL?: string;
  permissions?: RealmPermissions;
  mockMatrixUtils: MockUtils;
  // A canned history for the realm to answer its history operations from
  // (see `history-fixture.ts`). The in-browser realm records none of its own.
  history?: RealmHistory;
  // Mount and serve without a from-scratch boot index. A realm's boot index
  // costs ~676ms regardless of how little it has to index, so a test that
  // never reads the search index — one that renders a card it constructed, or
  // exercises a component — need not pay for one. Definitions still resolve,
  // lazily through the prerenderer on first lookup.
  //
  // Not the default: a test that queries, or that reads a card by id through
  // the store, needs the index populated and fails without it.
  skipBootIndex?: true;
  // Serve card reads the way a realm configured for links-only live reads
  // does: relationships carry their links, but the targets behind them are
  // not side-loaded into `included`, so the reader resolves each one itself.
  linkShapePolicy?: LinkShapePolicy;
  // The rate limit a policy grant counts callers who aren't signed in against
  // where it sets none, as a realm server configures it. The realm reports it
  // in its info. Unset, the platform's default.
  anonymousRateLimit?: AnonymousRateLimit;
  // Judge the host's requests by the realm's ACL, as a deployed realm does.
  //
  // By default the realm answers every request as its own internal dispatch,
  // so `permissions` decide nothing about what the host is served: no ACL
  // check runs, and so no policy gate, no refusal, and no capability check
  // or explain that turns on who is asking. With this set, a request the host
  // sends is judged against the session it carries, and that session is the
  // signed-in user's, carrying what the realm computes for them from the
  // permissions it stores. A user `permissions` gives nothing is a signed-in
  // caller the ACL declines, which is who a realm's policy exists for.
  //
  // The realm's own work is still its own: the indexer's requests and the
  // in-browser render that indexes a card are dispatched as the realm's,
  // which is the authority they run under in a deployed realm. A request the
  // test sends while a render is under way is taken for the realm's too; see
  // `permissionCheckingHandler` for which renders those are and how a test
  // keeps its assertions clear of them.
  //
  // A 401 or 403 the host is answered with raises its auth-error signal, which
  // the in-browser renderer reads too, and the renderer then fails the next
  // render it runs. The realm renders to read the definitions its policy names,
  // so a refusal of that kind can make the realm refuse what its policy grants.
  // Setup signs the host in with the session its permissions call for before
  // the host sends the realm anything, the matrix boot's requests included,
  // so none of the host's own requests is refused for want of a session. A
  // signed-in user the realm's permissions refuse is still refused: the matrix
  // boot reads the default system card from the realm at `testRealmURL`, so a
  // realm there that won't let the user read it answers that read with a 403.
  // A test that provokes a refusal on purpose, or sets up such a realm, has to
  // allow for it.
  enforcePermissions?: true;
  startMatrix?: boolean;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
}) {
  let resolvedRealmURL = ensureTrailingSlash(realmURL ?? testRealmURL);
  if (!enforcePermissions) {
    setupAuthEndpoints({
      [resolvedRealmURL]: deriveTestUserPermissions(permissions),
    });
  }
  let result = await setupTestRealm({
    contents,
    realmURL: resolvedRealmURL,
    isAcceptanceTest: false,
    permissions: permissions as RealmPermissions,
    mockMatrixUtils,
    skipBootIndex,
    linkShapePolicy,
    anonymousRateLimit,
    enforcePermissions,
    startMatrix,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    history,
  });
  return result;
}

export async function withoutLoaderMonitoring<T>(cb: () => Promise<T>) {
  (globalThis as any).__disableLoaderMonitoring = true;
  try {
    return (await cb()) as T;
  } finally {
    (globalThis as any).__disableLoaderMonitoring = undefined;
  }
}

export const createPrerenderAuth = (
  _userId: string,
  _permissions: RealmPermissions,
) => {
  // Host tests prerender via the in-app card-prerender component, so we don't need real JWT auth.
  return JSON.stringify({});
};

const UNINDEXED_READ_EXEMPT_ACCEPT = 'application/vnd.card+source';

// Wraps a realm's request handler so a read of an instance the boot index
// would have provided fails loudly rather than returning nothing.
//
// This sits in front of every request a test makes, module imports included,
// so the miss path has to stay cheap: string slicing and one set lookup, no
// URL construction and no header read until something already matched.
export function guardIndexReads(
  handler: (request: Request) => Promise<ResponseWithNodeStream | null>,
  realmURL: string,
  contents: RealmContents,
): (request: Request) => Promise<ResponseWithNodeStream | null> {
  let seeded = new Set(
    Object.keys(contents ?? {})
      .filter((path) => path.endsWith('.json'))
      .map((path) => new URL(path, realmURL).href.slice(0, -'.json'.length)),
  );

  return async (request: Request) => {
    let path = request.url;
    let cut = path.indexOf('?');
    if (cut === -1) {
      cut = path.indexOf('#');
    }
    if (cut !== -1) {
      path = path.slice(0, cut);
    }
    if (path.endsWith('.json')) {
      path = path.slice(0, -'.json'.length);
    }

    let isSearch = path.endsWith('/_search');
    if (isSearch || seeded.has(path)) {
      let accept = request.headers.get('accept') ?? '';
      if (!accept.includes(UNINDEXED_READ_EXEMPT_ACCEPT)) {
        throw new Error(
          isSearch
            ? `this realm was created with skipBootIndex, so its index is empty and this search cannot match its seeded instances. Drop skipBootIndex from this test's setup.`
            : `this realm was created with skipBootIndex, so ${path} was never indexed and reading it would return nothing. Drop skipBootIndex from this test's setup.`,
        );
      }
    }
    return handler(request);
  };
}

async function setupTestRealm({
  contents,
  realmURL,
  isAcceptanceTest,
  permissions = { '*': ['read', 'write'] },
  mockMatrixUtils,
  skipBootIndex,
  linkShapePolicy,
  anonymousRateLimit,
  enforcePermissions,
  startMatrix = true,
  fileSizeLimitBytes,
  audioSizeLimitBytes,
  videoSizeLimitBytes,
  history,
}: {
  contents: RealmContents;
  realmURL?: string;
  isAcceptanceTest?: boolean;
  permissions?: RealmPermissions;
  mockMatrixUtils: MockUtils;
  skipBootIndex?: true;
  linkShapePolicy?: LinkShapePolicy;
  anonymousRateLimit?: AnonymousRateLimit;
  enforcePermissions?: true;
  startMatrix?: boolean;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
  history?: RealmHistory;
}) {
  let owner = (getContext() as TestContext).owner;
  let { virtualNetwork } = getService('network');
  let { queue } = getService('queue') as QueueService;

  realmURL = realmURL ?? testRealmURL;
  tagRealmContentClasses(contents, realmURL);

  if (isAcceptanceTest) {
    await visit('/acceptance-test-setup');
  } else {
    // We use a rendered component to facilitate our indexing (this emulates
    // the work that the prerenderer is doing), which means that the
    // `setupRenderingTest(hooks)` from ember-qunit must be used in your tests.
    await makeRenderer();
  }

  let localIndexer = owner.lookup(
    'service:local-indexer',
  ) as unknown as MockLocalIndexer;
  let realm: Realm;

  let adapter = new TestRealmAdapter(
    contents,
    new URL(realmURL),
    mockMatrixUtils,
    owner,
  );
  let dbAdapter = await getDbAdapter();
  let definitionLookup = owner.lookup('definition-lookup:main') as
    | DefinitionLookup
    | undefined;
  if (!definitionLookup) {
    owner.register(
      'definition-lookup:main',
      new CachingDefinitionLookup(
        dbAdapter,
        localIndexer.prerenderer,
        virtualNetwork,
        createPrerenderAuth,
      ),
      {
        instantiate: false,
      },
    );
    definitionLookup = owner.lookup(
      'definition-lookup:main',
    ) as DefinitionLookup;
  }

  await insertPermissions(dbAdapter, new URL(realmURL), permissions);
  // Before accepting a session the realm asks whether its user's sessions were
  // revoked, which it reads from the realm server's `users` table. The
  // browser's schema leaves that table out with the rest of the realm server's
  // account tables, so only the column the check reads is made. Every realm
  // needs it, not only one that sets `enforcePermissions`: a realm asks the
  // question of any session it verifies, and the read probe a card+json `HEAD`
  // makes verifies one in any realm not everyone may read.
  await dbAdapter.execute(
    `CREATE TABLE IF NOT EXISTS users (matrix_user_id TEXT PRIMARY KEY, sessions_revoked_at INTEGER)`,
  );
  let sessionFor: ((user: string) => Promise<RealmAction[]>) | undefined;
  if (enforcePermissions) {
    // The sessions the signed-in user is handed for this realm carry what the
    // realm will compute for them, read back from where the realm reads it,
    // since it refuses a session whose permissions differ from its own.
    sessionFor = async (user: string) =>
      await fetchEffectiveRealmPermissions(
        dbAdapter,
        new URL(realmURL),
        user,
        baseTestMatrix.serverName,
      );
    setupAuthEndpoints({ [realmURL]: await sessionFor(TEST_MATRIX_USER) });
    if (mockMatrixUtils.loggedInAs) {
      mockMatrixUtils.setRealmSessionPermissions(
        realmURL,
        await sessionFor(mockMatrixUtils.loggedInAs),
      );
    }
  }
  let worker = new Worker({
    indexWriter: new IndexWriter(dbAdapter),
    queue,
    dbAdapter,
    queuePublisher: queue,
    virtualNetwork,
    matrixURL: baseTestMatrix.url,
    matrixServerName: baseTestMatrix.serverName,
    secretSeed: testRealmSecretSeed,
    realmServerMatrixUsername: testRealmServerMatrixUsername,
    prerenderer: localIndexer.prerenderer,
    createIndexVisitProducer: indexVisitProducerNamed(ENV.indexVisitProducer),
    createPrerenderAuth,
  });

  realm = new Realm(
    {
      url: realmURL,
      canonicalName: ri(virtualNetwork.unresolveURL(realmURL)),
      adapter,
      secretSeed: testRealmSecretSeed,
      virtualNetwork,
      dbAdapter,
      queue,
      matrixClient: new MatrixClient({
        matrixURL: baseTestMatrix.url,
        serverName: baseTestMatrix.serverName,
        username: testRealmServerMatrixUsername,
        seed: testRealmSecretSeed,
      }),
      realmServerURL: ensureTrailingSlash(ENV.realmServerURL),
      definitionLookup,
      cardSizeLimitBytes: Number(
        process.env.CARD_SIZE_LIMIT_BYTES ?? DEFAULT_CARD_SIZE_LIMIT_BYTES,
      ),
      fileSizeLimitBytes:
        fileSizeLimitBytes ??
        Number(
          process.env.FILE_SIZE_LIMIT_BYTES ?? DEFAULT_FILE_SIZE_LIMIT_BYTES,
        ),
      audioSizeLimitBytes:
        audioSizeLimitBytes ??
        Number(
          process.env.AUDIO_SIZE_LIMIT_BYTES ?? DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
        ),
      videoSizeLimitBytes:
        videoSizeLimitBytes ??
        Number(
          process.env.VIDEO_SIZE_LIMIT_BYTES ?? DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
        ),
      ...(history ? { history } : {}),
    },
    // Realm reads its behavioural options from this second argument. Spreading
    // one into the first argument type-checks — object spreads bypass
    // excess-property checking — and is then dropped by a destructuring that
    // never names it, so the option silently does nothing.
    {
      ...(skipBootIndex ? { skipBootIndex } : {}),
      ...(linkShapePolicy ? { linkShapePolicy } : {}),
      ...(anonymousRateLimit ? { anonymousRateLimit } : {}),
    },
  );

  // Register the realm early so realm-server mock _info lookups can resolve
  // without falling back to real network fetches.
  getTestRealmRegistry().set(realm.url, {
    realm,
    adapter,
    ...(sessionFor ? { sessionPermissionsFor: sessionFor } : {}),
  });

  // we use this to run cards that were added to the test filesystem
  adapter.setLoader(
    new Loader(realm.__fetchForTesting, virtualNetwork.resolveImport, {
      virtualNetwork,
    }),
  );

  // TODO this is the only use of Realm.maybeHandle left--can we get rid of it?
  let handler = enforcePermissions
    ? permissionCheckingHandler(realm)
    : realm.maybeHandle;

  // A realm that skipped its boot index serves its seeded instances from an
  // index that was never built, so a read for one comes back empty instead of
  // failing. That surfaces as a missing card or an empty result set far from
  // its cause, so reject it here instead, where the option is visible.
  //
  // The mounted handler is the realm's request surface and the only route a
  // test takes to it; the realm's own lookups go through its query engine
  // directly and are unaffected. Instances written during a test are indexed
  // incrementally, so only the seeded ones are refused.
  virtualNetwork.mount(
    skipBootIndex ? guardIndexReads(handler, realmURL, contents) : handler,
  );
  await adapter.ready;
  await worker.run();
  await realm.start();
  if (enforcePermissions) {
    if (mockMatrixUtils.loggedInAs) {
      mockMatrixUtils.setRealmNamesPolicy(
        realmURL,
        (await realm.getRealmPolicy()) !== undefined,
      );
    }
    await settleRealmRenders();
  }
  if (startMatrix) {
    if (enforcePermissions) {
      // The host signs in to this realm now, with the session its permissions
      // call for, rather than on its first request. A session it holds from
      // before the realm was set up carries the default realm's permissions,
      // and without one its first request is anonymous; the realm refuses
      // either with a 401. The host recovers from that by signing in, but the
      // in-browser renderer shares the host's auth-error signal and fails its
      // next render on it, and the realm renders to read the definitions its
      // policy names.
      //
      // It signs in before the matrix boot, because the boot sends requests
      // of its own: it reads the default system card, which lives in the
      // realm at `testRealmURL`, so a realm set up there is asked for it
      // before anything else.
      //
      // A session that can't be minted is reported as an auth error rather
      // than thrown, and that would fail the renderer's next render far from
      // here, so setup stops on it instead.
      if (!(await getService('realm').reauthenticate(realmURL))) {
        throw new Error(
          `setup could not sign the host in to ${realmURL} before the matrix boot`,
        );
      }
    }
    await mockMatrixUtils.start();
  }

  let realmServer = getService('realm-server');
  if (!realmServer.availableRealmIdentifiers.includes(ri(realmURL))) {
    await realmServer.setAvailableRealmIdentifiers([ri(realmURL)]);
  }

  return { realm, adapter };
}

const TEST_MATRIX_USER = '@testuser:localhost';

// The realm's request surface for a test that has it judge the host's
// requests by its ACL (see `enforcePermissions`).
//
// The realm's own work carries the realm's authority in a deployed realm, so
// it is dispatched as the realm's own here: the indexer sends every request
// assuming the realm's owner, and the in-browser render that indexes a card
// runs inside the render context. A render reads the source of every card it
// indexes, the realm's policy card included, so judged as the signed-in user
// the realm could not index what its ACL keeps from them.
//
// In a deployed realm the render runs in a tab of its own. Here it shares the
// app with the test, and the render context is the only thing that marks its
// requests, so a request the test sends while a render is under way is taken
// for the realm's as well. `settleRealmRenders` waits out the renders the
// realm queues after indexing. It cannot wait out one the realm runs while it
// answers a request, to read a definition it has not cached, so a request the
// test sends while another is still being answered can be taken for the
// realm's too. A test sends the requests whose answers it asserts one at a
// time, and pairs each admission it asserts with a refusal under the same
// session, which a request taken for the realm's own would not get.
function permissionCheckingHandler(
  realm: Realm,
): (request: Request) => Promise<ResponseWithNodeStream | null> {
  return async (request: Request) => {
    let realmsOwn =
      request.headers.has('X-Boxel-Assume-User') ||
      (globalThis as { __boxelRenderContext?: boolean })
        .__boxelRenderContext === true;
    return realmsOwn
      ? await realm.maybeHandle(request)
      : await realm.handle(request);
  };
}

// Waits until no test realm owes a render: each one's indexing has finished
// and every card it indexed has its HTML rendered. A realm renders after an
// index pass as a job of its own, so a render can still be under way after
// setup returns or a write has been answered.
//
// A suite that sets `enforcePermissions` needs that before it asks the realm
// anything its ACL decides, since a request sent while any realm's render is
// under way is answered as the realm's own (see `permissionCheckingHandler`):
// the render context that marks a render's requests is the app's, not one
// realm's. Setting up a realm that checks permissions settles every realm set
// up before it; a test that writes, or sets up another realm afterwards,
// calls this before it asks.
export async function settleRealmRenders(): Promise<void> {
  let dbAdapter = await getDbAdapter();
  for (let { realm } of getTestRealmRegistry().values()) {
    await realm.incrementalIndexing();
    await realm.derivedFieldsSettled();
    await realm.indexing();
    let rendered = await awaitPublishedHtmlReady(dbAdapter, realm.url, {
      timeoutMs: 30_000,
      pollIntervalMs: 25,
    });
    if (!rendered) {
      throw new Error(
        `${realm.url} still owes renders of what it indexed after 30 seconds`,
      );
    }
  }
}

function deriveTestUserPermissions(
  permissions?: RealmPermissions,
): RealmAction[] {
  if (!permissions) {
    return ['read', 'write'];
  }
  let forTestUser = permissions[TEST_MATRIX_USER];
  if (forTestUser) {
    return forTestUser as RealmAction[];
  }
  let wildcard = permissions['*'];
  if (wildcard) {
    return wildcard as RealmAction[];
  }
  let firstEntry = Object.values(permissions)[0];
  if (firstEntry) {
    return firstEntry as RealmAction[];
  }
  return ['read', 'write'];
}

export function setupUserSubscription() {
  const userResponseBody = {
    data: {
      type: 'user',
      id: 1,
      attributes: {
        matrixUserId: '@testuser:localhost',
        stripeCustomerId: 'stripe-id-1',
        creditsAvailableInPlanAllowance: 1000,
        creditsIncludedInPlanAllowance: 1000,
        extraCreditsAvailableInBalance: 100,
      },
      relationships: {
        subscription: {
          data: {
            type: 'subscription',
            id: 1,
          },
        },
      },
    },
    included: [
      {
        type: 'subscription',
        id: 1,
        attributes: {
          startedAt: '2024-10-15T03:42:11.000Z',
          endedAt: '2025-10-15T03:42:11.000Z',
          status: 'active',
        },
        relationships: {
          plan: {
            data: {
              type: 'plan',
              id: 1,
            },
          },
        },
      },
      {
        type: 'plan',
        id: 1,
        attributes: {
          name: 'Free',
          monthlyPrice: 0,
          creditsIncluded: 1000,
        },
      },
    ],
  };

  getService('network').mount(
    async (req: Request) => {
      if (req.url.includes('_user')) {
        return new Response(JSON.stringify(userResponseBody));
      }
      return null;
    },
    { prepend: true },
  );
}

export async function saveCard(
  instance: CardDef,
  id: string,
  loader: Loader,
  store?: CardStore,
  realmURL?: RealmIdentifier,
) {
  let api = await loader.import<CardAPI>('@cardstack/base/card-api');
  let doc = api.serializeCard(instance, {});
  doc.data.id = id;
  if (realmURL) {
    doc.data.meta = {
      ...(doc.data.meta ?? {}),
      realmURL,
    };
  }
  await api.updateFromSerialized(instance, doc, store);
  await persistDocumentToTestRealm(id, doc);
  return doc;
}

async function persistDocumentToTestRealm(
  id: string,
  doc: LooseSingleCardDocument,
) {
  if (!id) {
    return;
  }
  let url = new URL(id);
  let registry = getTestRealmRegistry();
  let matching = [...registry.values()].find(({ realm }) =>
    realm.paths.inRealm(rri(url.href)),
  );
  if (!matching) {
    return;
  }
  let owner = matching.adapter.owner as
    | (Owner & { isDestroying?: boolean; isDestroyed?: boolean })
    | undefined;
  if (owner?.isDestroying || owner?.isDestroyed) {
    getTestRealmRegistry().delete(matching.realm.url);
    return;
  }
  let localPath: string;
  try {
    localPath = matching.realm.paths.local(url);
  } catch {
    return;
  }
  if (!localPath.endsWith('.json')) {
    localPath = `${localPath}.json`;
  }
  await matching.adapter.write(localPath, JSON.stringify(doc, null, 2));
  await matching.realm.realmIndexUpdater.update(
    [matching.realm.paths.fileURL(localPath)],
    {
      async onInvalidation() {},
    },
  );
}

export function setupCardLogs(
  hooks: NestedHooks,
  apiThunk: () => Promise<CardAPI>,
) {
  hooks.afterEach(async function () {
    let api = await apiThunk();
    await api.flushLogs();
  });
}

export function setupCardTest(hooks: NestedHooks): {
  mockMatrixUtils: MockUtils;
} {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  setupCardLogs(hooks, async () =>
    (getService('loader-service') as any).loader.import(
      '@cardstack/base/card-api',
    ),
  );
  return {
    mockMatrixUtils: setupMockMatrix(hooks, {
      loggedInAs: '@testuser:localhost',
      activeRealms: [testRealmURL],
      autostart: true,
    }),
  };
}

export function delay(delayAmountMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayAmountMs);
  });
}

// Create minimal valid PNG bytes for testing (1x1 pixel by default)
export function makeMinimalPng(width = 1, height = 1): Uint8Array {
  let signature = [137, 80, 78, 71, 13, 10, 26, 10];
  let ihdrData = new Uint8Array(13);
  let ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type (RGB)
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  let ihdrChunk = buildPngChunk('IHDR', ihdrData);
  let idatData = new Uint8Array([
    0x08, 0xd7, 0x01, 0x00, 0x00, 0xff, 0xff, 0x00, 0x01, 0x00, 0x01,
  ]);
  let idatChunk = buildPngChunk('IDAT', idatData);
  let iendChunk = buildPngChunk('IEND', new Uint8Array(0));
  let totalLength =
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  let png = new Uint8Array(totalLength);
  let offset = 0;
  png.set(signature, offset);
  offset += signature.length;
  png.set(ihdrChunk, offset);
  offset += ihdrChunk.length;
  png.set(idatChunk, offset);
  offset += idatChunk.length;
  png.set(iendChunk, offset);
  return png;
}

function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  let chunk = new Uint8Array(4 + 4 + data.length + 4);
  let view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  let crc = crc32Png(chunk.slice(4, 8 + data.length));
  view.setUint32(8 + data.length, crc);
  return chunk;
}

function crc32Png(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i]!;
    for (let j = 0; j < 8; j++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- Created-at test utilities ---
// Returns created_at (epoch seconds) from realm_file_meta for a given local file path like 'Pet/mango.json'.
export async function getFileCreatedAt(
  realm: Realm,
  localPath: string,
): Promise<number | undefined> {
  let db = await getDbAdapter();
  return getCreatedTime(db, realm.url, localPath);
}

function changedEntry(
  listings: { path: string; lastModified?: number }[],
  entry: { path: string; lastModified?: number },
) {
  return listings.some(
    (item) =>
      item.path === entry.path && item.lastModified != entry.lastModified,
  );
}

function hasEntry(
  listings: { path: string; lastModified?: number }[],
  entry: { path: string; lastModified?: number },
) {
  return listings.some((item) => item.path === entry.path);
}

export function diff(
  prevEntries: { path: string; lastModified?: number }[],
  currEntries: { path: string; lastModified?: number }[],
) {
  let changed = prevEntries.filter((entry) => changedEntry(currEntries, entry));
  let added = currEntries.filter((entry) => !hasEntry(prevEntries, entry));
  let removed = prevEntries.filter((entry) => !hasEntry(currEntries, entry));

  return {
    added: added.map((e) => e.path),
    removed: removed.map((e) => e.path),
    changed: changed.map((e) => e.path),
  };
}

export async function elementIsVisible(element: Element) {
  return new Promise((resolve) => {
    let intersectionObserver = new IntersectionObserver(function (entries) {
      intersectionObserver.unobserve(element);

      resolve(entries[0].isIntersecting);
    });

    intersectionObserver.observe(element);
  });
}

type RealmServerEndpoint = {
  route: string;
  getResponse: (req: Request) => Promise<Response>;
};
export function setupRealmServerEndpoints(
  hooks: NestedHooks,
  endpoints?: RealmServerEndpoint[],
) {
  let defaultEndpoints: RealmServerEndpoint[] = [
    {
      route: '_realm-auth',
      getResponse: async function (_req: Request) {
        return new Response(JSON.stringify({}), { status: 200 });
      },
    },
    {
      route: '_server-session',
      getResponse: async function (req: Request) {
        let data = await req.json();
        if (!data.access_token) {
          return new Response(
            JSON.stringify({
              errors: [`Request body missing 'access_token' property`],
            }),
            { status: 400 },
          );
        }
        return new Response(null, {
          status: 201,
          headers: {
            Authorization: createJWT(
              {
                user: '@testuser:localhost',
                sessionRoom: 'boxel-session-room-id',
              },
              '1d',
              testRealmSecretSeed,
            ),
          },
        });
      },
    },
    {
      route: '_user',
      getResponse: async function (_req: Request) {
        return new Response(
          JSON.stringify({
            data: {
              type: 'user',
              id: 1,
              attributes: {
                matrixUserId: '@testuser:localhost',
                stripeCustomerId: 'stripe-id-1',
                creditsAvailableInPlanAllowance: null,
                creditsIncludedInPlanAllowance: null,
                extraCreditsAvailableInBalance: null,
              },
              relationships: {
                subscription: null,
              },
            },
            included: null,
          }),
        );
      },
    },
    {
      route: '_stripe-links',
      getResponse: async function (_req: Request) {
        return new Response(
          JSON.stringify({
            data: [
              {
                type: 'customer-portal-link',
                id: '1',
                attributes: {
                  url: 'https://customer-portal-link',
                },
              },
              {
                type: 'starter-plan-payment-link',
                id: 'starter-plan-payment-link',
                attributes: {
                  url: 'https://buy.stripe.com/starter-plan-payment-link',
                },
              },
              {
                type: 'creator-plan-payment-link',
                id: 'creator-plan-payment-link',
                attributes: {
                  url: 'https://buy.stripe.com/creator-plan-payment-link',
                },
              },
              {
                type: 'power-user-plan-payment-link',
                id: 'power-user-plan-payment-link',
                attributes: {
                  url: 'https://buy.stripe.com/power-user-plan-payment-link',
                },
              },
              {
                type: 'extra-credits-payment-link',
                id: 'plink_1QP4pEPUHhctoJxaEp1D3my!',
                attributes: {
                  url: 'https://extra-credits-payment-link-1250',
                  metadata: {
                    creditReloadAmount: 1250,
                    price: 5,
                  },
                },
              },
              {
                type: 'extra-credits-payment-link',
                id: 'plink_1QP4pEPUHhctoJxaEp1D3myP',
                attributes: {
                  url: 'https://extra-credits-payment-link-15000',
                  metadata: {
                    creditReloadAmount: 15000,
                    price: 30,
                  },
                },
              },
              {
                type: 'extra-credits-payment-link',
                id: 'plink_1QP4pEPUHhctoJxaEp1D3my!',
                attributes: {
                  url: 'https://extra-credits-payment-link-80000',
                  metadata: {
                    creditReloadAmount: 80000,
                    price: 100,
                  },
                },
              },
            ],
          }),
        );
      },
    },
  ];

  let handleRealmServerRequest = async (req: Request) => {
    let pathname = new URL(req.url).pathname;
    let endpoint = endpoints?.find((e) => pathname === `/${e.route}`);
    if (endpoint) {
      return await endpoint.getResponse(req);
    }

    endpoint = defaultEndpoints.find((e) => pathname === `/${e.route}`);
    if (endpoint) {
      return await endpoint.getResponse(req);
    }

    return null;
  };

  hooks.beforeEach(function () {
    getService('network').mount(handleRealmServerRequest, { prepend: true });
  });
}

export async function assertMessages(
  assert: Assert,
  messages: {
    from: string;
    message?: string;
    cards?: { id: string; cardTitle?: string; realmIconUrl?: string }[];
    files?: { name: string; sourceUrl: string }[];
  }[],
) {
  assert.dom('[data-test-message-idx]').exists({ count: messages.length });
  for (let [index, { from, message, cards, files }] of messages.entries()) {
    assert
      .dom(
        `[data-test-message-idx="${index}"][data-test-boxel-message-from="${from}"]`,
      )
      .exists({ count: 1 });
    if (message != null) {
      assert
        .dom(`[data-test-message-idx="${index}"] .content`)
        .containsText(message);
    }
    if (cards?.length) {
      assert
        .dom(`[data-test-message-idx="${index}"] [data-test-message-items]`)
        .exists({ count: 1 });
      assert
        .dom(`[data-test-message-idx="${index}"] [data-test-attached-card]`)
        .exists({ count: cards.length });
      cards.map((card) => {
        if (card.cardTitle) {
          if (message != null && card.cardTitle.includes(message)) {
            throw new Error(
              `This is not a good test since the message '${message}' overlaps with the asserted card text '${card.cardTitle}'`,
            );
          }
          assert
            .dom(
              `[data-test-message-idx="${index}"] [data-test-attached-card="${card.id}"]`,
            )
            .containsText(card.cardTitle);
        }

        if (card.realmIconUrl) {
          assert
            .dom(
              `[data-test-message-idx="${index}"] [data-test-attached-card="${card.id}"] [data-test-realm-icon-url="${card.realmIconUrl}"]`,
            )
            .exists({ count: 1 });
        }
      });
    }

    if (files?.length) {
      assert
        .dom(`[data-test-message-idx="${index}"] [data-test-message-items]`)
        .exists({ count: 1 });
      assert
        .dom(`[data-test-message-idx="${index}"] [data-test-attached-file]`)
        .exists({ count: files.length });
      files.map((file) => {
        assert
          .dom(
            `[data-test-message-idx="${index}"] [data-test-attached-file="${file.sourceUrl}"]`,
          )
          .containsText(file.name);
      });
    }

    if (!files?.length && !cards?.length) {
      assert
        .dom(`[data-test-message-idx="${index}"] [data-test-message-items]`)
        .doesNotExist();
    }
  }
}

export const cardInfo = Object.freeze({
  name: null,
  summary: null,
  cardThumbnailURL: null,
  notes: null,
});

// The link fields `CardInfoField` declares. A composite field serializes its
// never-authored links only under `includeUnrenderedFields`, so these appear
// in an exact-document assertion exactly when that option is set — and, since
// every CardDef contains a `cardInfo`, they appear for every card.
export const cardInfoLinks = Object.freeze({
  'cardInfo.cardThumbnail': { links: { self: null } },
  'cardInfo.theme': { links: { self: null } },
});

// UI interaction helpers for acceptance tests

/**
 * Verifies that a specific submode is active in the submode switcher
 */
export async function verifySubmode(assert: Assert, submode: string) {
  await waitFor(`[data-test-submode-switcher=${submode}]`);
  assert.dom(`[data-test-submode-switcher=${submode}]`).exists();
}

/**
 * Toggles the file browser tree panel open/closed
 */
export async function toggleFileTree() {
  await waitFor('[data-test-file-browser-toggle]');
  await click('[data-test-file-browser-toggle]');
}

// File tree navigation and verification helpers for acceptance tests

/**
 * Opens a directory path in the file tree by clicking through the folder hierarchy
 */
export async function openDir(assert: Assert, path: string) {
  const isFilePath = !path.endsWith('/');
  const pathToProcess = isFilePath
    ? path.substring(0, path.lastIndexOf('/'))
    : path;

  const pathSegments = pathToProcess
    .split('/')
    .filter((segment) => segment.length > 0);

  let currentPath = '';

  for (const segment of pathSegments) {
    currentPath = currentPath ? `${currentPath}${segment}/` : `${segment}/`;

    let selector = `[data-test-directory="${currentPath}"] .icon`;
    let element = document.querySelector(selector);

    if ((element as HTMLElement)?.classList.contains('closed')) {
      await click(`[data-test-directory="${currentPath}"]`);
    }

    assert.dom(selector).hasClass('open');
  }

  let finalSelector = `[data-test-directory="${pathToProcess}"] .icon`;
  let finalElement = document.querySelector(finalSelector);
  let dirName = finalElement?.getAttribute('data-test-directory');
  return dirName;
}

/**
 * Verifies a folder with UUID pattern exists in the file tree and validates the UUID
 */
export async function verifyFolderWithUUIDInFileTree(
  assert: Assert,
  dirNamePrefix: string, // name without UUID
) {
  await waitFor(`[data-test-directory^="${dirNamePrefix}-"]`);
  const element = document.querySelector(
    `[data-test-directory^="${dirNamePrefix}-"]`,
  );
  const dirName = element?.getAttribute('data-test-directory');
  const uuid = dirName?.replace(`${dirNamePrefix}-`, '').replace('/', '') || '';
  const { validate: uuidValidate } = await import('uuid');
  assert.ok(uuidValidate(uuid), 'uuid is a valid uuid');
  return dirName;
}

/**
 * Verifies a file exists in the file tree
 */
export async function verifyFileInFileTree(assert: Assert, fileName: string) {
  const fileSelector = `[data-test-file="${fileName}"]`;
  await waitFor(fileSelector);
  assert.dom(fileSelector).exists();
}

/**
 * Verifies a JSON file with UUID pattern exists in a folder and validates the UUID
 * TODO: this api is not very good because it looks for the first file in the directory and users may not assume that
 */

export async function verifyJSONWithUUIDInFolder(
  assert: Assert,
  dirPath: string,
) {
  const fileSelector = `[data-test-file^="${dirPath}"]`;
  await waitFor(fileSelector);
  assert.dom(fileSelector).exists();
  const element = document.querySelector(fileSelector);
  const filePath = element?.getAttribute('data-test-file');
  let parts = filePath?.split('/');
  if (parts) {
    let fileName = parts[parts.length - 1];
    let uuid = fileName.replace(`.json`, '');
    assert.ok(uuidValidate(uuid), 'uuid is a valid uuid');
    return filePath;
  } else {
    throw new Error(
      'file name shape not as expected when checking for [uuid].[extension]',
    );
  }
}

export async function addSkillToAiAssistant(
  skillCardId: string,
  roomId?: string,
) {
  // The room element can lag the click that opened or created the room: room
  // creation resolves through async matrix operations, so `[data-test-room]`
  // may not carry the id yet in the runloop the caller reached. Waiting for it
  // rather than reading a single snapshot is what removes the intermittent
  // "Expected an active AI assistant room" failure; a genuine absence still
  // surfaces the same message when the wait times out.
  let resolvedRoomId = roomId;
  if (!resolvedRoomId) {
    resolvedRoomId = (await waitUntil(
      () =>
        document
          .querySelector('[data-test-room]')
          ?.getAttribute('data-test-room'),
      {
        timeout: 5000,
        timeoutMessage: `Expected an active AI assistant room before adding skill "${skillCardId}"`,
      },
    )) as string;
  }

  if (!resolvedRoomId) {
    throw new Error(
      `Expected an active AI assistant room before adding skill "${skillCardId}"`,
    );
  }

  let command = new UpdateRoomSkillsTool(
    getService('tool-service').toolContext,
  );
  await command.execute({
    roomId: resolvedRoomId,
    skillCardIdsToActivate: [skillCardId],
  });

  // Allow the matrix-service's debounced room-state drain (~100ms) and the
  // mock client's setTimeout(0) listener fan-out to flush before we poll, so
  // waitUntil sees a consistent snapshot rather than racing the runloop.
  await settled();

  let matrixService = getService('matrix-service') as {
    getRoomData(roomId: string): {
      skillsConfig: {
        enabledSkillCards?: Array<{ sourceUrl?: string }>;
        disabledSkillCards?: Array<{ sourceUrl?: string }>;
        toolDefinitionFileDefs?: Array<{ sourceUrl?: string }>;
      };
    } | null;
  };

  try {
    await waitUntil(
      () =>
        Boolean(
          matrixService
            .getRoomData(resolvedRoomId)
            ?.skillsConfig.enabledSkillCards?.some(
              (fileDef) => fileDef.sourceUrl === skillCardId,
            ),
        ),
      {
        timeout: 5000,
        timeoutMessage: `Timed out waiting for room skill state for "${skillCardId}"`,
      },
    );
  } catch (err) {
    // Re-throw with a richer message so the failure report attributes the
    // flake without us writing to console.* (which can interleave across
    // parallel runs and trip console-error guards in some setups). The
    // snapshot describes what the matrix-service believed the room contained
    // at the moment of timeout.
    let snapshot = matrixService.getRoomData(resolvedRoomId)?.skillsConfig;
    let diagnostic = {
      roomId: resolvedRoomId,
      skillCardId,
      skillsConfigPresent: Boolean(snapshot),
      enabledSkillCards:
        snapshot?.enabledSkillCards?.map((f) => f.sourceUrl) ?? null,
      disabledSkillCards:
        snapshot?.disabledSkillCards?.map((f) => f.sourceUrl) ?? null,
      toolDefinitionsCount: snapshot?.toolDefinitionFileDefs?.length ?? null,
    };
    let originalMessage = err instanceof Error ? err.message : String(err);
    let enriched = new Error(
      `${originalMessage} | diagnostics: ${JSON.stringify(diagnostic)}`,
    );
    // Preserve the original failure for any tooling that walks .cause without
    // relying on the es2022 Error constructor option (host targets es2020).
    (enriched as Error & { cause?: unknown }).cause =
      err instanceof Error ? err : undefined;
    throw enriched;
  }
}

// Waits for a freshly-created AI assistant room to finish loading its
// default skills, so that simulateRemoteMessage can resolve a command name
// (e.g. show-card_566f) against the room's skill commands. Without this the
// room's processRoomTask can still be mid-loadSkills when the simulated
// timeline event is processed, in which case message-builder finds no
// matching codeRef and the command is reported as "No command for the name
// X was found" instead of executing/validating.
export async function waitForNewRoomSkillsLoaded(roomId: string) {
  await settled();

  let matrixService = getService('matrix-service') as {
    getRoomData(roomId: string): {
      skillsConfig: {
        enabledSkillCards?: Array<{ sourceUrl?: string }>;
        disabledSkillCards?: Array<{ sourceUrl?: string }>;
        toolDefinitionFileDefs?: Array<{ sourceUrl?: string }>;
      };
    } | null;
    roomResources: Map<
      string,
      {
        skills?: Array<{ cardId: string }>;
        tools?: Array<unknown>;
      }
    >;
  };

  try {
    await waitUntil(
      () => {
        let roomData = matrixService.getRoomData(roomId);
        let enabled = roomData?.skillsConfig?.enabledSkillCards ?? [];
        if (enabled.length === 0) {
          return false;
        }
        let roomResource = matrixService.roomResources.get(roomId);
        // commands is computed from loaded skill instances in the store, so
        // a non-empty list proves that loadSkills finished and the skill
        // card's @field commands is populated — i.e. message-builder will be
        // able to resolve the request's functionName.
        return Boolean(roomResource && (roomResource.tools?.length ?? 0) > 0);
      },
      {
        timeout: 5000,
        timeoutMessage: `Timed out waiting for new AI room ${roomId} skills/commands to load`,
      },
    );
  } catch (err) {
    let roomData = matrixService.getRoomData(roomId);
    let roomResource = matrixService.roomResources.get(roomId);
    let diagnostic = {
      roomId,
      hasRoomData: Boolean(roomData),
      hasRoomResource: Boolean(roomResource),
      enabledSkillCards:
        roomData?.skillsConfig?.enabledSkillCards?.map((f) => f.sourceUrl) ??
        null,
      disabledSkillCards:
        roomData?.skillsConfig?.disabledSkillCards?.map((f) => f.sourceUrl) ??
        null,
      toolDefinitionsCount:
        roomData?.skillsConfig?.toolDefinitionFileDefs?.length ?? null,
      roomResourceSkillIds: roomResource?.skills?.map((s) => s.cardId) ?? null,
      roomResourceCommandCount: roomResource?.tools?.length ?? null,
    };
    let originalMessage = err instanceof Error ? err.message : String(err);
    let enriched = new Error(
      `${originalMessage} | diagnostics: ${JSON.stringify(diagnostic)}`,
    );
    (enriched as Error & { cause?: unknown }).cause =
      err instanceof Error ? err : undefined;
    throw enriched;
  }
}

// Builds the JSON string for a /realm.json RealmConfig card from a flat
// config object ({ name, iconURL, backgroundURL, ... }). The card stores
// `name` under cardInfo.name (matching the CardDef slot); other fields
// land on attributes directly. Omit a key to leave that field unset.
export function realmConfigCardJSON(
  config: {
    name?: string;
    iconURL?: string;
    backgroundURL?: string;
    includePrerenderedDefaultRealmIndex?: boolean;
    // The URL of the card whose policy governs the realm.
    policy?: string;
    // The realm's own settings, which a card operation reads with
    // `realmConfig("key")`.
    config?: Record<string, unknown>;
    // Code refs to the realm's extensions (ADR 050).
    realmExtensionModules?: { module: string; name: string }[];
  } = {},
): string {
  let attrs: Record<string, unknown> = {};
  if (config.name !== undefined) {
    attrs.cardInfo = { name: config.name };
  }
  if (config.iconURL !== undefined) {
    attrs.iconURL = config.iconURL;
  }
  if (config.backgroundURL !== undefined) {
    attrs.backgroundURL = config.backgroundURL;
  }
  if (config.includePrerenderedDefaultRealmIndex !== undefined) {
    attrs.includePrerenderedDefaultRealmIndex =
      config.includePrerenderedDefaultRealmIndex;
  }
  if (config.policy !== undefined) {
    attrs.policy = config.policy;
  }
  if (config.config !== undefined) {
    attrs.config = config.config;
  }
  if (config.realmExtensionModules !== undefined) {
    attrs.realmExtensionModules = config.realmExtensionModules;
  }
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: attrs,
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/realm-config',
          name: 'RealmConfig',
        },
      },
    },
  });
}
