// Server-side zero-Chromium `<schema>` BXL prerenderer decorator.
//
// Wraps the worker's `Prerenderer` so that `visitType: 'index'` visits for
// pure `<schema>` cards execute completely in Node via `@cardstack/bxl`
// (zero headless Chromium, zero author JS execution), while transparently
// falling back to the wrapped Chromium prerenderer for legacy `@field` cards,
// `prerender-html` visits, `prerenderModule`, `runCommand`, and `prerenderCapture`.

import { createHash } from 'node:crypto';
import type {
  Prerenderer,
  PrerenderVisitArgs,
  RealmResourceIdentifier,
  RenderVisitResponse,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import { logger } from '../../runtime-common/log.ts';
import {
  compileClassSchema,
  parseModuleSchema,
  resolveClassAncestors,
  type CompiledClassSchema,
  type ParsedModuleSchema,
  type ParsedSchemaFn,
} from '../../runtime-common/schema-compiler/index.ts';
import { BoundedSchemaCache, SchemaBxlIndexer } from './schema-bxl-indexer.ts';

const log = logger('boxel:schema-indexer');

const BASE_CARD_DEF_TYPE = 'https://cardstack.com/base/card-api/CardDef';
const BASE_DEF_TYPE = 'https://cardstack.com/base/card-api/BaseDef';
const BASE_FIELD_DEF_TYPE = 'https://cardstack.com/base/card-api/FieldDef';
const BASE_FILE_DEF_TYPE = 'https://cardstack.com/base/file-api/FileDef';

const BUILTIN_BASE_CLASSES = new Set([
  'CardDef',
  'FieldDef',
  'FileDef',
  'BaseDef',
]);

export interface SchemaIndexerEvent {
  outcome: 'bxl-fast-path' | 'fallback';
  reason?: string;
  cardUrl: string;
  className?: string;
  durationMs: number;
}

export interface SchemaBxlPrerendererOptions {
  virtualNetwork?: VirtualNetwork;
  enabled?: boolean;
  /** Custom text fetcher (defaults to `virtualNetwork.fetch` or global `fetch`). */
  fetchText?: (
    url: string,
    auth: string,
    accept: string,
  ) => Promise<string | null>;
  /** Optional observer for telemetry / tests. */
  onEvent?: (event: SchemaIndexerEvent) => void;
}

interface ResolvedSchemaTarget {
  compiled: CompiledClassSchema;
  types: string[];
  displayNames: string[];
  moduleDeps: string[];
}

function normalizeModuleUrl(specifier: string, fromUrl: string): string {
  let clean = specifier.replace(/\.gts$/, '');
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    return clean;
  }
  if (clean.startsWith('@cardstack/base/')) {
    return clean.replace(/^@cardstack\/base\//, 'https://cardstack.com/base/');
  }
  let base = fromUrl.endsWith('.gts') ? fromUrl : `${fromUrl}.gts`;
  return new URL(clean, base).href.replace(/\.gts$/, '');
}

function defaultFetchText(
  virtualNetwork?: VirtualNetwork,
): NonNullable<SchemaBxlPrerendererOptions['fetchText']> {
  return async (url, auth, accept) => {
    let fetchFn = virtualNetwork
      ? virtualNetwork.fetch.bind(virtualNetwork)
      : globalThis.fetch.bind(globalThis);
    let headers: Record<string, string> = { Accept: accept };
    if (auth) {
      headers['Authorization'] = auth.startsWith('Bearer ')
        ? auth
        : `Bearer ${auth}`;
    }
    let res = await fetchFn(url, { headers });
    if (!res.ok) return null;
    return res.text();
  };
}

function extractDisplayName(source: string, className: string): string {
  let re = new RegExp(
    `class\\s+${className}\\b[\\s\\S]{0,600}?static\\s+displayName\\s*=\\s*['"]([^'"]+)['"]`,
  );
  let m = source.match(re);
  return m ? m[1] : className;
}

export function createSchemaBxlPrerenderer(
  inner: Prerenderer,
  options: SchemaBxlPrerendererOptions = {},
): Prerenderer {
  let enabled =
    options.enabled ?? process.env.BOXEL_SCHEMA_BXL_INDEXER !== 'false';
  let fetchText = options.fetchText ?? defaultFetchText(options.virtualNetwork);
  let indexer = new SchemaBxlIndexer();

  // Scoped caches keyed by `renderScope` so a bulk index pass never re-fetches
  // the same `.gts` module or linked card JSON twice, while a new pass or
  // commit-time validation round (`renderScope` change) sees fresh bytes.
  let moduleCache = new BoundedSchemaCache<{
    parsed: ParsedModuleSchema;
    source: string;
  }>(1024);
  let compiledCache = new BoundedSchemaCache<ResolvedSchemaTarget>(1024);
  let linkDocCache = new BoundedSchemaCache<Record<string, unknown>>(2048);

  let emit = (event: SchemaIndexerEvent) => {
    options.onEvent?.(event);
    if (event.outcome === 'bxl-fast-path') {
      log.info(
        `schema-bxl-indexer outcome=bxl-fast-path class=${event.className} url=${event.cardUrl} durationMs=${event.durationMs}`,
      );
    } else {
      log.debug(
        `schema-bxl-indexer outcome=fallback reason=${event.reason} url=${event.cardUrl} durationMs=${event.durationMs}`,
      );
    }
  };

  async function loadModule(
    moduleUrl: string,
    scope: string,
    auth: string,
  ): Promise<{ parsed: ParsedModuleSchema; source: string } | null> {
    let cacheKey = `${scope}|${moduleUrl}`;
    let cached = moduleCache.get(cacheKey);
    if (cached) return cached;

    let fetchUrl = moduleUrl.endsWith('.gts') ? moduleUrl : `${moduleUrl}.gts`;
    let source = await fetchText(
      fetchUrl,
      auth,
      'application/vnd.card+source, text/plain',
    );
    if (source === null) return null;

    let parsed = parseModuleSchema(moduleUrl, source);
    let entry = { parsed, source };
    moduleCache.set(cacheKey, entry);
    return entry;
  }

  async function resolveAndCompileTarget(
    moduleUrl: string,
    exportName: string,
    scope: string,
    auth: string,
  ): Promise<ResolvedSchemaTarget | null> {
    let targetCacheKey = `${scope}|${moduleUrl}#${exportName}`;
    let cached = compiledCache.get(targetCacheKey);
    if (cached) return cached;

    let parsedByMod = new Map<string, ParsedModuleSchema>();
    let sourceByMod = new Map<string, string>();
    let fnEnvByMod = new Map<string, Map<string, ParsedSchemaFn>>();
    let visitedMods = new Set<string>();

    // Recursively load the target module plus any local/external `.gts` modules
    // referenced by `imports` or `reexports` (skipping `@cardstack/base/*`).
    let queue: string[] = [moduleUrl];
    while (queue.length > 0) {
      let curUrl = queue.shift()!;
      if (visitedMods.has(curUrl)) continue;
      visitedMods.add(curUrl);
      if (
        curUrl.startsWith('https://cardstack.com/base/') ||
        curUrl.startsWith('@cardstack/base/')
      ) {
        continue;
      }

      let loaded = await loadModule(curUrl, scope, auth);
      if (!loaded) continue;
      parsedByMod.set(curUrl, loaded.parsed);
      sourceByMod.set(curUrl, loaded.source);

      for (let imp of loaded.parsed.imports) {
        if (
          imp.specifier.startsWith('@cardstack/base/') ||
          imp.specifier.startsWith('https://cardstack.com/base/') ||
          imp.specifier.startsWith('@cardstack/boxel-') ||
          imp.specifier.startsWith('@glimmer/')
        ) {
          continue;
        }
        if (
          imp.specifier.startsWith('.') ||
          imp.specifier.startsWith('http://') ||
          imp.specifier.startsWith('https://')
        ) {
          let depUrl = normalizeModuleUrl(imp.specifier, curUrl);
          if (!visitedMods.has(depUrl)) queue.push(depUrl);
        }
      }
      for (let re of loaded.parsed.reexports) {
        if (
          re.specifier.startsWith('.') ||
          re.specifier.startsWith('http://') ||
          re.specifier.startsWith('https://')
        ) {
          let depUrl = normalizeModuleUrl(re.specifier, curUrl);
          if (!visitedMods.has(depUrl)) queue.push(depUrl);
        }
      }
    }

    let rootMod = parsedByMod.get(moduleUrl);
    if (!rootMod) return null;

    let rootCls =
      rootMod.classes.find(
        (c) => c.exportName === exportName || c.className === exportName,
      ) ?? null;
    if (!rootCls) {
      // Not a `<schema>` class (e.g. legacy `@field` card) -> fall back to Chromium
      return null;
    }

    let resolveModule = (fromModId: string, specifier: string) => {
      if (
        specifier.startsWith('@cardstack/base/') ||
        specifier.startsWith('https://cardstack.com/base/')
      ) {
        return undefined;
      }
      let depUrl = normalizeModuleUrl(specifier, fromModId);
      let mod = parsedByMod.get(depUrl);
      return mod ? { modId: depUrl, mod } : undefined;
    };

    // Build per-module fn environments
    for (let [modUrl, mod] of parsedByMod.entries()) {
      let fnEnv = new Map<string, ParsedSchemaFn>();
      for (let fn of mod.functions) {
        fnEnv.set(fn.name, fn);
      }
      for (let imp of mod.imports) {
        let target = resolveModule(modUrl, imp.specifier);
        if (!target) continue;
        for (let fn of target.mod.functions) {
          if (fn.exported && fn.name === imp.importedName) {
            fnEnv.set(imp.localName, fn);
          }
        }
        for (let fn of target.mod.functions) {
          if (!fnEnv.has(fn.name)) fnEnv.set(fn.name, fn);
        }
      }
      fnEnvByMod.set(modUrl, fnEnv);
    }

    let ancestors = resolveClassAncestors(
      moduleUrl,
      rootCls,
      parsedByMod,
      fnEnvByMod,
      resolveModule,
    );

    // Verify the inheritance chain terminates cleanly at a built-in base class
    // (`CardDef`, `FieldDef`, `FileDef`, `BaseDef`). If the top-most ancestor
    // extends a non-`<schema>` legacy class, fall back to Chromium so we never
    // miss inherited legacy JS `computeVia` fields.
    let topCls = ancestors.length > 0 ? ancestors[0].cls : rootCls;
    if (topCls.baseClass && !BUILTIN_BASE_CLASSES.has(topCls.baseClass)) {
      return null;
    }

    let compiled = compileClassSchema(
      rootMod,
      rootCls,
      fnEnvByMod.get(moduleUrl) ?? new Map(),
      ancestors,
    );

    // Build canonical ancestor `types` and `displayNames` (child -> ancestors -> CardDef -> BaseDef)
    let types: string[] = [];
    let displayNames: string[] = [];
    let chain = [
      { mod: rootMod, cls: rootCls },
      ...[...ancestors].reverse().map((a) => ({ mod: a.mod, cls: a.cls })),
    ];
    for (let item of chain) {
      let exported = item.cls.exportName ?? item.cls.className;
      types.push(`${item.mod.moduleId}/${exported}`);
      let src = sourceByMod.get(item.mod.moduleId) ?? '';
      displayNames.push(extractDisplayName(src, item.cls.className));
    }
    if (topCls.baseClass === 'FieldDef') {
      types.push(BASE_FIELD_DEF_TYPE, BASE_DEF_TYPE);
      displayNames.push('Field', 'Base');
    } else if (topCls.baseClass === 'FileDef') {
      types.push(BASE_FILE_DEF_TYPE, BASE_CARD_DEF_TYPE, BASE_DEF_TYPE);
      displayNames.push('File', 'Card', 'Base');
    } else {
      types.push(BASE_CARD_DEF_TYPE, BASE_DEF_TYPE);
      displayNames.push('Card', 'Base');
    }

    let moduleDeps = Array.from(parsedByMod.keys()).map((u) =>
      u.endsWith('.gts') ? u : `${u}.gts`,
    );

    let result: ResolvedSchemaTarget = {
      compiled,
      types,
      displayNames,
      moduleDeps,
    };
    compiledCache.set(targetCacheKey, result);
    return result;
  }

  async function tryIndexCardWithBxl(
    args: PrerenderVisitArgs,
  ): Promise<RenderVisitResponse | null> {
    let t0 = performance.now();
    let scope = args.renderScope ?? args.jobId ?? 'default';

    // Only intercept pure data-plane `index` visits for card instances (never
    // `prerender-html` or file-render visits).
    if (args.visitType !== 'index') {
      return null;
    }
    if (args.renderOptions?.cardRender || args.renderOptions?.fileRender) {
      return null;
    }

    let rawSource = args.cardSource?.source;
    if (!rawSource) {
      if (!args.url.endsWith('.json')) return null;
      rawSource =
        (await fetchText(
          args.url,
          args.auth,
          'application/vnd.card+source, application/json',
        )) ?? undefined;
      if (!rawSource) return null;
    }

    let cardJson: Record<string, any>;
    try {
      cardJson = JSON.parse(rawSource);
    } catch {
      return null;
    }

    let adoptsFrom = cardJson?.data?.meta?.adoptsFrom;
    if (
      !adoptsFrom ||
      typeof adoptsFrom.module !== 'string' ||
      typeof adoptsFrom.name !== 'string'
    ) {
      return null;
    }

    let moduleUrl = normalizeModuleUrl(adoptsFrom.module, args.url);
    let resolved: ResolvedSchemaTarget | null;
    try {
      resolved = await resolveAndCompileTarget(
        moduleUrl,
        adoptsFrom.name,
        scope,
        args.auth,
      );
    } catch (err) {
      emit({
        outcome: 'fallback',
        reason: `compile-error:${(err as Error)?.message ?? 'unknown'}`,
        cardUrl: args.url,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
      });
      return null;
    }

    if (!resolved) {
      emit({
        outcome: 'fallback',
        reason: 'non-schema-card',
        cardUrl: args.url,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
      });
      return null;
    }

    // Pre-fetch linked card documents required by static `allLinkDependencies`
    let linkedDocs = new Map<string, Record<string, unknown>>();
    let rels: Record<string, any> = cardJson?.data?.relationships ?? {};
    let linkUrlsToFetch = new Set<string>();

    if (resolved.compiled.allLinkDependencies.length > 0) {
      let neededRoots = new Set(
        resolved.compiled.allLinkDependencies.map((d) => d.split('.')[0]),
      );
      for (let [relKey, relVal] of Object.entries(rels)) {
        let root = relKey.split('.')[0];
        if (!neededRoots.has(root)) continue;
        let selfLink = relVal?.links?.self;
        if (typeof selfLink === 'string') {
          let resolvedHref = new URL(selfLink, args.url).href;
          linkUrlsToFetch.add(resolvedHref);
        }
      }

      await Promise.all(
        Array.from(linkUrlsToFetch).map(async (href) => {
          let linkKey = `${scope}|${href}`;
          let cachedDoc = linkDocCache.get(linkKey);
          if (cachedDoc) {
            linkedDocs.set(href, cachedDoc);
            return;
          }
          let text = await fetchText(
            href,
            args.auth,
            'application/vnd.card+json, application/vnd.card+source, application/json',
          );
          if (!text) return;
          try {
            let parsed = JSON.parse(text);
            let doc: Record<string, unknown> = {
              id: parsed?.data?.id ?? href.replace(/\.json$/, ''),
              ...(parsed?.data?.attributes ?? {}),
            };
            linkDocCache.set(linkKey, doc);
            linkedDocs.set(href, doc);
          } catch {
            // Broken/unreadable link is left absent (BXL null-propagates safely)
          }
        }),
      );
    }

    // Normalize relative relationship links so `evaluateCardDocument` can look
    // them up in `linkedDocs` by resolved href.
    let normalizedRels: Record<string, any> = {};
    for (let [k, v] of Object.entries(rels)) {
      if (v && typeof v === 'object' && typeof v.links?.self === 'string') {
        let resolvedHref = new URL(v.links.self, args.url).href;
        normalizedRels[k] = {
          ...v,
          links: { ...v.links, self: resolvedHref },
        };
      } else {
        normalizedRels[k] = v;
      }
    }

    let instanceId = args.url.replace(/\.json$/, '');
    let evalInput = {
      ...cardJson,
      data: {
        ...cardJson.data,
        id: cardJson.data?.id ?? instanceId,
        relationships: normalizedRels,
      },
    };

    let { searchDoc, relationshipDeps } = indexer.evaluateCardDocument(
      resolved.compiled,
      evalInput,
      linkedDocs,
      args.realm,
      args.url,
    );

    // Build serialized attributes combining stored attributes + evaluated defaults & computed fields
    let serializedAttrs: Record<string, unknown> = {
      ...(cardJson.data?.attributes ?? {}),
    };
    for (let d of resolved.compiled.defaults) {
      if (
        serializedAttrs[d.name] === undefined &&
        searchDoc[d.name] !== undefined
      ) {
        serializedAttrs[d.name] = searchDoc[d.name];
      }
    }
    for (let c of resolved.compiled.computedFields) {
      if (searchDoc[c.name] !== undefined) {
        serializedAttrs[c.name] = searchDoc[c.name];
      }
    }

    let sourceContentHash = createHash('sha256')
      .update(rawSource)
      .digest('hex');

    let deps = Array.from(
      new Set([...resolved.moduleDeps, ...relationshipDeps]),
    );

    let durationMs = Math.round((performance.now() - t0) * 100) / 100;
    emit({
      outcome: 'bxl-fast-path',
      cardUrl: args.url,
      className: resolved.compiled.className,
      durationMs,
    });

    return {
      card: {
        serialized: {
          data: {
            id: instanceId as RealmResourceIdentifier,
            type: 'card',
            attributes: serializedAttrs,
            ...(Object.keys(rels).length > 0 ? { relationships: rels } : {}),
            meta: cardJson.data.meta,
          },
        },
        searchDoc,
        displayNames: resolved.displayNames,
        types: resolved.types,
        deps,
        sourceContentHash,
        isolatedHTML: null,
        headHTML: null,
        atomHTML: null,
        embeddedHTML: null,
        fittedHTML: null,
        iconHTML: null,
        markdown: null,
      },
    };
  }

  return {
    prerenderModule: (args) => inner.prerenderModule(args),
    runCommand: (args) => inner.runCommand(args),
    ...(inner.releaseBatch
      ? { releaseBatch: (args) => inner.releaseBatch!(args) }
      : {}),
    ...(inner.prerenderCapture
      ? { prerenderCapture: (args) => inner.prerenderCapture!(args) }
      : {}),
    async prerenderVisit(
      args: PrerenderVisitArgs,
    ): Promise<RenderVisitResponse> {
      if (enabled) {
        let fastResult = await tryIndexCardWithBxl(args);
        if (fastResult) {
          return fastResult;
        }
      }
      return inner.prerenderVisit(args);
    },
  };
}
