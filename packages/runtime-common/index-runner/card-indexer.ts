import { merge } from 'lodash-es';

import {
  jobIdentity,
  modulesConsumedInMeta,
  type CardResource,
  type ErrorEntry,
  type InstanceEntry,
  type InstanceErrorIndexEntry,
  type JobInfo,
  type LocalPath,
  type LooseCardResource,
  type RenderResponse,
  type Diagnostics,
} from '../index.ts';
import {
  CardError,
  coerceErrorMessage,
  isCardError,
  serializableError,
} from '../error.ts';
import { unresolveResourceInstanceURLs } from '../url.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import type { IndexRunnerDependencyManager } from './dependency-resolver.ts';
import { uniqueDeps } from './dependency-collections.ts';

export interface CardIndexerOptions {
  path: LocalPath;
  lastModified: number;
  resourceCreatedAt: number;
  resource: LooseCardResource;
  fileURL: string;
  instanceURL: URL;
  realmURL: URL;
  jobInfo: JobInfo;
  // Merged card result from the file's index + prerender-html visits.
  // Always supplied by the visit-file indexer.
  precomputedRenderResult: RenderResponse;
  // Timing / diagnostic payload attached to the visit
  // responses; persisted onto `boxel_index.diagnostics`.
  diagnostics?: Diagnostics;
  dependencyResolver: IndexRunnerDependencyManager;
  virtualNetwork: VirtualNetwork;
  updateEntry(
    instanceURL: URL,
    entry: InstanceEntry | InstanceErrorIndexEntry,
  ): Promise<void>;
  logWarn(message: string): void;
}

export async function performCardIndexing({
  path,
  lastModified,
  resourceCreatedAt,
  resource,
  fileURL: _fileURL,
  instanceURL,
  realmURL,
  jobInfo,
  precomputedRenderResult,
  diagnostics,
  dependencyResolver,
  virtualNetwork,
  updateEntry,
  logWarn,
}: CardIndexerOptions): Promise<void> {
  // Post-render bookkeeping for this row starts now — dependency resolution and
  // entry construction between the render completing and the row write. Stamped
  // onto the diagnostics blob just before each write (which ends the
  // bookkeeping window and starts the write the row can't time itself).
  let bookkeepingStart = Date.now();
  let withBookkeeping = (
    d: Diagnostics | undefined,
  ): Diagnostics | undefined =>
    d
      ? {
          ...d,
          indexVisitClientMs: {
            ...(d.indexVisitClientMs ?? {}),
            bookkeeping: Date.now() - bookkeepingStart,
          },
        }
      : d;
  let uncaughtError: Error | undefined;
  let renderResult: RenderResponse = precomputedRenderResult;

  try {
    // we tack on data that can only be determined via access to underlying filesystem/DB
    let serialized = renderResult?.serialized;
    if (serialized) {
      merge(serialized, {
        data: {
          meta: {
            lastModified,
            resourceCreatedAt,
            realmURL: realmURL.href,
          },
        },
      });
      // Convert instance URLs (id, relationship links/data) from resolved HTTP
      // URLs to registered prefix form (e.g. @cardstack/catalog/...) so that
      // stored card data is portable across environments.
      unresolveResourceInstanceURLs(serialized.data, virtualNetwork);
    }
  } catch (err: unknown) {
    uncaughtError = uncaughtError ?? (err as Error);
  }

  if (!renderResult || ('error' in renderResult && renderResult.error)) {
    let renderError: InstanceErrorIndexEntry;

    /**
     * Normalize any combination of an optional ErrorEntry and thrown value
     * into a well-formed ErrorEntry. Handles the common case of a provided
     * entry with an error, rejects malformed entries missing error payloads,
     * and synthesizes an ErrorEntry from either a CardError or generic Error.
     */
    // The synthesized fallback message names the instance URL so the
    // persisted error doc is at least diagnosable by URL when an
    // upstream caller produced an entry with no usable message text.
    let missingMessageFallback = `Render error for ${instanceURL.href} produced no error message (upstream entry-construction site dropped the underlying render error text)`;
    let normalizeToErrorEntry = (
      entry: ErrorEntry | undefined,
      err: unknown,
    ): InstanceErrorIndexEntry => {
      if (entry?.error) {
        let normalizedError = { ...entry.error };
        normalizedError.additionalErrors =
          normalizedError.additionalErrors ?? null;
        normalizedError.status = normalizedError.status ?? 500;
        normalizedError.message = coerceErrorMessage(
          normalizedError,
          coerceErrorMessage(err, missingMessageFallback),
        );
        return {
          ...entry,
          type: 'instance-error',
          error: normalizedError,
        };
      }
      if (entry && !entry.error) {
        throw new CardError('ErrorEntry missing error payload', {
          status: 500,
        });
      }
      if (isCardError(err)) {
        let serialized = serializableError(err);
        serialized.message = coerceErrorMessage(
          serialized,
          missingMessageFallback,
        );
        return { type: 'instance-error', error: serialized };
      }
      let fallback = new CardError(
        coerceErrorMessage(err, missingMessageFallback),
        { status: 500 },
      );
      fallback.stack = (err as Error)?.stack;
      return { type: 'instance-error', error: serializableError(fallback) };
    };

    renderError = normalizeToErrorEntry(renderResult?.error, uncaughtError);
    let runtimeErrorDeps = renderResult?.deps ?? [];
    let metaModuleDeps = modulesConsumedInMeta(resource.meta).map((m) =>
      dependencyResolver.canonicalURL(m, instanceURL.href),
    );
    let errorIdDep =
      renderError.error.id &&
      renderError.error.id.replace(/\.json$/, '') !== instanceURL.href
        ? [
            dependencyResolver.canonicalURL(
              renderError.error.id,
              instanceURL.href,
            ),
          ]
        : undefined;

    let queryFieldPaths = dependencyResolver.extractQueryFieldRelationshipPaths(
      resource,
      (renderResult?.serialized?.data as CardResource | undefined) ?? null,
    );
    let relationshipDeps = new Set<string>([
      ...dependencyResolver.extractDirectRelationshipDeps(
        resource,
        instanceURL,
      ),
      ...dependencyResolver.extractSerializedRelationshipDeps(
        renderResult?.serialized ?? null,
        instanceURL,
      ),
      ...dependencyResolver.extractSearchDocRelationshipDeps(
        renderError.searchData ?? null,
        instanceURL,
        queryFieldPaths,
      ),
    ]);
    // Runtime deps are authoritative. Relationship deps from source/search-doc
    // remain as a direct-edge fallback for short-circuit error paths. A render
    // that fails before it has a model names the file of the card it was asked
    // for, which a row never lists as its own dependency.
    let ownFile = `${instanceURL.href}.json`;
    let ownFiles = [
      ownFile,
      dependencyResolver.canonicalURL(ownFile, instanceURL.href),
    ];
    renderError.error.deps = uniqueDeps(
      renderError.error.deps,
      runtimeErrorDeps,
      metaModuleDeps,
      errorIdDep,
      relationshipDeps,
    ).filter((dep) => !ownFiles.includes(dep));

    if (renderError.cardType) {
      renderError.searchData = {
        ...(renderError.searchData ?? {}),
        _cardType: renderError.searchData?._cardType ?? renderError.cardType,
      };
    }

    // Index-backed error propagation augments runtime-seeded deps with
    // existing dependency errors (module cache + index rows).
    renderError = await dependencyResolver.appendIndexBackedDependencyErrors(
      renderError,
      instanceURL,
    );

    logWarn(
      `${jobIdentity(jobInfo)} encountered error indexing card instance ${path}: ${renderError.error.message}`,
    );
    await updateEntry(instanceURL, {
      ...renderError,
      diagnostics: withBookkeeping(diagnostics),
    });
    return;
  }

  let {
    serialized,
    searchDoc,
    displayNames,
    deps: runtimeDeps,
    types,
    isolatedHTML,
    headHTML,
    atomHTML,
    embeddedHTML,
    fittedHTML,
    iconHTML,
    markdown,
    sourceContentHash,
  } = renderResult;

  let deps = new Set(runtimeDeps ?? []);

  // Runtime deps are the source of truth. Use index-backed lookup only to
  // detect whether any dependency currently has an errored row.
  let dependencyError =
    await dependencyResolver.indexBackedDependencyErrorForEntry(
      deps,
      instanceURL,
    );
  if (dependencyError) {
    let normalizedDependencyError = {
      ...dependencyError,
      message: coerceErrorMessage(
        dependencyError,
        `Indexing failed because a dependency of ${instanceURL.href} is in error state`,
      ),
    };
    await updateEntry(instanceURL, {
      type: 'instance-error',
      error: normalizedDependencyError,
      searchData: searchDoc ?? undefined,
      types: types ?? undefined,
      cardType:
        typeof searchDoc?._cardType === 'string'
          ? searchDoc._cardType
          : undefined,
      diagnostics: withBookkeeping(diagnostics),
    });
    return;
  }

  await updateEntry(instanceURL, {
    type: 'instance',
    resource: serialized!.data as CardResource,
    searchData: searchDoc!,
    isolatedHtml: isolatedHTML ?? undefined,
    headHtml: headHTML ?? undefined,
    atomHtml: atomHTML ?? undefined,
    embeddedHtml: embeddedHTML ?? undefined,
    fittedHtml: fittedHTML ?? undefined,
    iconHTML: iconHTML ?? undefined,
    markdown: markdown ?? undefined,
    lastModified,
    resourceCreatedAt,
    types: types!,
    displayNames: displayNames ?? [],
    deps,
    relationshipDeps: dependencyResolver.extractSerializedRelationshipDeps(
      serialized ?? null,
      instanceURL,
    ),
    // Written on the same entry as `resource`, because it describes the bytes
    // `resource` was serialized from. The render fingerprinted the source it
    // read; pairing the two on one row is what lets the card+json GET report a
    // `meta.version` that names the document it ships with.
    sourceContentHash: sourceContentHash ?? undefined,
    diagnostics: withBookkeeping(diagnostics),
  });
}
