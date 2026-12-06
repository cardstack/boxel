import jsEscapeString from 'js-string-escape';

// Pure request helpers. Re-implemented locally so that importing `scoped-css`
// from the browser does not drag in `glimmer-scoped-css`'s CJS entry (which
// transitively requires `postcss` → `source-map-js`). The glimmer-scoped-css
// package emits URLs ending in `.glimmer-scoped.css` with the encoded CSS
// baked into the filename; decoding is just a base64-ish round-trip.
//
// Scoped-CSS requests come in two forms:
//
// - inline: `<fromFile>.<base64 payload>.glimmer-scoped.css` — the form
//   `glimmer-scoped-css` emits into transpiled module source. The whole
//   stylesheet rides in the URL, so it decodes with no lookup.
// - hashed: `<fromFile>.md5-<32 hex>.glimmer-scoped.css` — the form the index
//   writer persists into `deps` (see `scoped_css` table). The URL carries only
//   a content hash; the CSS bytes live in the `scoped_css` table and the realm
//   serves the request by hash lookup. `fromFile` plays no functional role in
//   this form — dependency invalidation matches deps by exact equality
//   against a module path, which a `.glimmer-scoped.css` dep never is — it
//   just names the styled module for a human reading `deps`. A hashed dep is
//   NOT the URL clients fetch: only the realm whose indexing interned the
//   stylesheet is guaranteed to hold the bytes, so responses rewrite hashed
//   deps to that realm's `_scoped-css/` serving space (see
//   `scopedCSSServingHref`).
const SCOPED_CSS_PATTERN = /^(.*)\.([^.]*)\.glimmer-scoped.css$/;
const HASHED_SCOPED_CSS_PATTERN =
  /^(.*)\.md5-([0-9a-f]{32})\.glimmer-scoped.css$/;

export function isScopedCSSRequest(request: string): boolean {
  return request.endsWith('.glimmer-scoped.css');
}

export function isHashedScopedCSSRequest(request: string): boolean {
  return HASHED_SCOPED_CSS_PATTERN.test(request);
}

export function encodeHashedScopedCSSRequest(
  fromFile: string,
  cssHash: string,
): string {
  return `${fromFile}.md5-${cssHash}.glimmer-scoped.css`;
}

// Path prefix under a realm where hashed scoped-CSS requests are served; the
// realm's dispatch admits only hashed-shaped GETs under it.
export const SCOPED_CSS_SERVING_PREFIX = '_scoped-css/';
// Exact path under a realm that serves batched hashed scoped-CSS lookups via POST.
export const SCOPED_CSS_BATCH_PATH = '_scoped-css';
export const SCOPED_CSS_HASH_PATTERN = /^[0-9a-f]{32}$/;

export function scopedCSSRealmURL(href: string): string | undefined {
  let idx = href.indexOf(SCOPED_CSS_SERVING_PREFIX);
  if (idx === -1) {
    return undefined;
  }
  return href.slice(0, idx);
}

// The URL clients load a hashed scoped-CSS dep from: rooted under
// `servingRealmURL` — the realm whose index row carries the dep. Interning is
// per-referencing-realm, so that realm's database is the one guaranteed to
// hold the stylesheet bytes; the module named by `fromFile` may live on a
// realm from a different server or database entirely (a base realm booted
// with indexing skipped has an empty `scoped_css` table). Only `fromFile`'s
// basename is kept: enough to keep the injector-registry pathname key
// distinct per module while letting the URL live under the serving realm.
// Non-hashed deps (the inline form loads locally with no fetch) pass through
// unchanged.
export function scopedCSSServingHref(
  dep: string,
  servingRealmURL: string,
): string {
  let hashed = HASHED_SCOPED_CSS_PATTERN.exec(dep);
  if (!hashed) {
    return dep;
  }
  let basename = hashed[1].split('/').pop() || 'style';
  return `${servingRealmURL}${SCOPED_CSS_SERVING_PREFIX}${encodeHashedScopedCSSRequest(
    basename,
    hashed[2],
  )}`;
}

export type ScopedCSSRequest =
  | { form: 'inline'; fromFile: string; css: string }
  | { form: 'hashed'; fromFile: string; cssHash: string };

export function parseScopedCSSRequest(request: string): ScopedCSSRequest {
  let hashed = HASHED_SCOPED_CSS_PATTERN.exec(request);
  if (hashed) {
    return { form: 'hashed', fromFile: hashed[1], cssHash: hashed[2] };
  }
  let m = SCOPED_CSS_PATTERN.exec(request);
  if (!m) {
    throw new Error(`not a scoped CSS request: ${request}`);
  }
  let binString = atob(decodeURIComponent(m[2]));
  let css = new TextDecoder().decode(
    Uint8Array.from(binString, (c) => c.codePointAt(0)!),
  );
  return { form: 'inline', fromFile: m[1], css };
}

export function decodeScopedCSSRequest(request: string): {
  fromFile: string;
  css: string;
} {
  let parsed = parseScopedCSSRequest(request);
  if (parsed.form !== 'inline') {
    throw new Error(
      `scoped CSS request carries a content hash, not inline CSS: ${request}`,
    );
  }
  return { fromFile: parsed.fromFile, css: parsed.css };
}

const SCOPED_CSS_ATTR = 'data-boxel-scoped-css';
const SCOPED_CSS_REGISTRY_KEY = '__boxelScopedCSSRegistry';
const SCOPED_CSS_CONTENT_REGISTRY_KEY = '__boxelScopedCSSByContent';
const SCOPED_CSS_HASH_REGISTRY_KEY = '__boxelScopedCSSHashes';
const BUNDLED_BASE_SCOPED_CSS_HASHES_KEY = '__boxelBundledBaseScopedCSSHashes';

function getGlobalMap(key: string): Map<string, HTMLStyleElement> {
  let globals = globalThis as Record<string, unknown>;
  let map = globals[key];
  if (!(map instanceof Map)) {
    map = new Map<string, HTMLStyleElement>();
    globals[key] = map;
  }
  return map as Map<string, HTMLStyleElement>;
}

// Returns true when `cssHash` is already present in the document — either
// compiled into the host bundle (registered by `bundled-base-scoped-css`) or
// already injected into `document.head`.
export function isScopedCSSHashLoaded(cssHash: string): boolean {
  let bundled = (globalThis as Record<string, unknown>)[
    BUNDLED_BASE_SCOPED_CSS_HASHES_KEY
  ];
  if (bundled instanceof Set && bundled.has(cssHash)) {
    return true;
  }
  if (typeof document === 'undefined') {
    return false;
  }
  let hashRegistry = (globalThis as Record<string, unknown>)[
    SCOPED_CSS_HASH_REGISTRY_KEY
  ];
  if (hashRegistry instanceof Map) {
    let existing = hashRegistry.get(cssHash);
    if (existing && document.head.contains(existing)) {
      return true;
    }
  }
  return false;
}

// Injects a batch of scoped stylesheets into `document.head` in a single
// DocumentFragment append, deduplicating by pathname key, content hash, and
// stylesheet body so hashed and inline forms never create duplicate `<style>`
// nodes and Blink recalculates styles once for the whole batch.
export function injectScopedCSSBatch(
  entries: { key: string; cssHash?: string; css: string }[],
): void {
  if (typeof document === 'undefined' || entries.length === 0) {
    return;
  }
  let registry = getGlobalMap(SCOPED_CSS_REGISTRY_KEY);
  let byContent = getGlobalMap(SCOPED_CSS_CONTENT_REGISTRY_KEY);
  let byHash = getGlobalMap(SCOPED_CSS_HASH_REGISTRY_KEY);
  let fragment = document.createDocumentFragment();
  let appended = 0;

  for (let { key, cssHash, css } of entries) {
    let existingByKey = registry.get(key);
    if (existingByKey && document.head.contains(existingByKey)) {
      if (cssHash) {
        byHash.set(cssHash, existingByKey);
      }
      byContent.set(css, existingByKey);
      continue;
    }
    if (cssHash) {
      let existingByHash = byHash.get(cssHash);
      if (existingByHash && document.head.contains(existingByHash)) {
        registry.set(key, existingByHash);
        byContent.set(css, existingByHash);
        continue;
      }
    }
    let existingByContent = byContent.get(css);
    if (existingByContent && document.head.contains(existingByContent)) {
      registry.set(key, existingByContent);
      if (cssHash) {
        byHash.set(cssHash, existingByContent);
      }
      continue;
    }
    let styleNode = document.createElement('style');
    styleNode.setAttribute(SCOPED_CSS_ATTR, key);
    styleNode.appendChild(document.createTextNode(css));
    fragment.appendChild(styleNode);
    registry.set(key, styleNode);
    byContent.set(css, styleNode);
    if (cssHash) {
      byHash.set(cssHash, styleNode);
    }
    appended++;
  }

  if (appended > 0) {
    document.head.appendChild(fragment);
  }
}

function resetScopedCSSRegistry() {
  for (let key of [
    SCOPED_CSS_REGISTRY_KEY,
    SCOPED_CSS_CONTENT_REGISTRY_KEY,
    SCOPED_CSS_HASH_REGISTRY_KEY,
  ]) {
    let registry = (globalThis as Record<string, unknown>)[key];
    if (registry instanceof Map) {
      registry.clear();
    }
  }
}

// A copy of a hashed stylesheet that failed to load.
export interface ScopedCSSCopyFailure {
  href: string;
  error: unknown;
}

// Thrown when no copy of a hashed stylesheet loads; `failures` holds every
// copy's error.
export class HashedScopedCSSLoadError extends Error {
  readonly failures: ScopedCSSCopyFailure[];

  constructor(failures: ScopedCSSCopyFailure[]) {
    super(
      `no copy of the stylesheet loaded: ${failures.map((f) => f.href).join(', ')}`,
    );
    this.name = 'HashedScopedCSSLoadError';
    this.failures = failures;
  }
}

// Hashed-stylesheet imports by content hash. Each realm serves a hashed
// stylesheet under its own path, so the injector registry, keyed by path,
// would inject the same CSS once per realm. Each import resolves to the copy
// that loaded and the copies that failed before it, or rejects with a
// HashedScopedCSSLoadError naming every copy it tried.
type HashedScopedCSSImport = Promise<{
  href: string;
  failures: ScopedCSSCopyFailure[];
}>;
const hashedScopedCSSImports = new Map<string, HashedScopedCSSImport>();

export function scopedCSSContentHash(request: string): string | undefined {
  return HASHED_SCOPED_CSS_PATTERN.exec(request)?.[2];
}

// Imports one stylesheet from the first of `hrefs` (the realms' copies of it)
// that loads, once per content hash: a later call imports the copy that
// loaded, which the loader serves from its cache. That import still runs, so
// it records the stylesheet as a dependency of whatever is rendering. A failed
// import is forgotten. A call that joined a failed import tries only the
// copies it didn't; a call whose re-import of the loaded copy fails tries
// every other copy. Resolves to the copies this call saw fail before one
// loaded.
export async function importHashedScopedCSS(
  cssHash: string,
  hrefs: string[],
  importModule: (href: string) => Promise<unknown>,
): Promise<ScopedCSSCopyFailure[]> {
  let existing = hashedScopedCSSImports.get(cssHash);
  if (!existing) {
    let started = startHashedScopedCSSImport(cssHash, hrefs, importModule);
    return (await started).failures;
  }
  let loadedHref: string;
  try {
    loadedHref = (await existing).href;
  } catch (err) {
    if (!(err instanceof HashedScopedCSSLoadError)) {
      throw err;
    }
    forgetHashedScopedCSSImport(cssHash, existing);
    let failed = new Set(err.failures.map((f) => f.href));
    return await importRemainingCopies(
      cssHash,
      err.failures.filter((f) => hrefs.includes(f.href)),
      hrefs.filter((href) => !failed.has(href)),
      importModule,
    );
  }
  try {
    await importModule(loadedHref);
    return [];
  } catch (error) {
    forgetHashedScopedCSSImport(cssHash, existing);
    return await importRemainingCopies(
      cssHash,
      [{ href: loadedHref, error }],
      hrefs.filter((href) => href !== loadedHref),
      importModule,
    );
  }
}

async function importRemainingCopies(
  cssHash: string,
  failures: ScopedCSSCopyFailure[],
  remaining: string[],
  importModule: (href: string) => Promise<unknown>,
): Promise<ScopedCSSCopyFailure[]> {
  if (remaining.length === 0) {
    throw new HashedScopedCSSLoadError(failures);
  }
  try {
    return [
      ...failures,
      ...(await importHashedScopedCSS(cssHash, remaining, importModule)),
    ];
  } catch (err) {
    if (!(err instanceof HashedScopedCSSLoadError)) {
      throw err;
    }
    throw new HashedScopedCSSLoadError([...failures, ...err.failures]);
  }
}

function startHashedScopedCSSImport(
  cssHash: string,
  hrefs: string[],
  importModule: (href: string) => Promise<unknown>,
): HashedScopedCSSImport {
  let loaded: HashedScopedCSSImport = (async () => {
    let failures: ScopedCSSCopyFailure[] = [];
    for (let href of hrefs) {
      try {
        await importModule(href);
        return { href, failures };
      } catch (error) {
        failures.push({ href, error });
      }
    }
    throw new HashedScopedCSSLoadError(failures);
  })();
  hashedScopedCSSImports.set(cssHash, loaded);
  loaded.catch(() => forgetHashedScopedCSSImport(cssHash, loaded));
  return loaded;
}

function forgetHashedScopedCSSImport(
  cssHash: string,
  entry: HashedScopedCSSImport,
) {
  if (hashedScopedCSSImports.get(cssHash) === entry) {
    hashedScopedCSSImports.delete(cssHash);
  }
}

export function clearInjectedScopedCSS() {
  hashedScopedCSSImports.clear();
  if (typeof document === 'undefined') {
    return;
  }
  for (let styleNode of Array.from(
    document.querySelectorAll(`style[${SCOPED_CSS_ATTR}]`),
  )) {
    styleNode.remove();
  }
  resetScopedCSSRegistry();
}

// The JS module body that injects a scoped stylesheet into `document.head`
// (once per stylesheet body or pathname, tracked in global registries). Served
// for both request forms: built locally for inline requests, and by the realm's
// hashed-request route after it looks the CSS up by hash.
export function scopedCSSInjectorSource(pathname: string, css: string): string {
  let escapedPathname = jsEscapeString(pathname);
  let escapedCss = jsEscapeString(css);
  let cssHash = scopedCSSContentHash(pathname);
  let hashRegistration = cssHash
    ? `
          let byHash = globalThis.${SCOPED_CSS_HASH_REGISTRY_KEY};
          if (!(byHash instanceof Map)) {
            byHash = new Map();
            globalThis.${SCOPED_CSS_HASH_REGISTRY_KEY} = byHash;
          }
          byHash.set('${cssHash}', styleNode);`
    : '';
  return `
          let registry = globalThis.${SCOPED_CSS_REGISTRY_KEY};
          if (!(registry instanceof Map)) {
            registry = new Map();
            globalThis.${SCOPED_CSS_REGISTRY_KEY} = registry;
          }
          let byContent = globalThis.${SCOPED_CSS_CONTENT_REGISTRY_KEY};
          if (!(byContent instanceof Map)) {
            byContent = new Map();
            globalThis.${SCOPED_CSS_CONTENT_REGISTRY_KEY} = byContent;
          }
          let key = '${escapedPathname}';
          let cssText = '${escapedCss}';
          let existingStyleNode = registry.get(key) || byContent.get(cssText);
          if (!existingStyleNode || !document.head.contains(existingStyleNode)) {
            let styleNode = document.createElement('style');
            let styleText = document.createTextNode(cssText);
            styleNode.setAttribute('${SCOPED_CSS_ATTR}', key);
            styleNode.appendChild(styleText);
            document.head.appendChild(styleNode);
            registry.set(key, styleNode);
            byContent.set(cssText, styleNode);${hashRegistration}
          } else {
            registry.set(key, existingStyleNode);
            byContent.set(cssText, existingStyleNode);${cssHash ? `\n            let byHash = globalThis.${SCOPED_CSS_HASH_REGISTRY_KEY};\n            if (!(byHash instanceof Map)) { byHash = new Map(); globalThis.${SCOPED_CSS_HASH_REGISTRY_KEY} = byHash; }\n            byHash.set('${cssHash}', existingStyleNode);` : ''}
          }
        `;
}

export async function maybeHandleScopedCSSRequest(req: Request) {
  let { pathname } = new URL(req.url);

  if (isScopedCSSRequest(pathname)) {
    if (typeof (globalThis as any).document == 'undefined') {
      // when run inside Node
      return Promise.resolve(new Response('', { status: 200 }));
    } else if (isHashedScopedCSSRequest(pathname)) {
      // The CSS bytes aren't in the URL — fall through to the network so the
      // realm can serve the injector module from its `scoped_css` table.
      return Promise.resolve(null);
    } else {
      let decodedCSS = decodeScopedCSSRequest(pathname).css;
      return Promise.resolve(
        new Response(scopedCSSInjectorSource(pathname, decodedCSS)),
      );
    }
  } else {
    return Promise.resolve(null);
  }
}
