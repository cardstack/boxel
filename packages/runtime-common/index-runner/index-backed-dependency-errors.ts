import type { DependencyIndexRow, SearchIndexErrorEntry } from '../index.ts';
import type {
  DefinitionCacheEntries,
  DefinitionCacheEntry,
} from '../definition-lookup.ts';
import { isTransientRenderError, type SerializedError } from '../error.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import { baseRealm } from '../constants.ts';
import { PAST_LIMIT_STATUS } from '../node-definitions/build-entry.ts';
import { canonicalURL, type CanonicalURLMemo } from './dependency-url.ts';
import {
  canTraverseRelationshipDependency,
  normalizeDependencyForLookup,
  normalizeStoredDependency,
} from './dependency-normalization.ts';

// How long one card's search for broken modules may wait for Node entries, and
// how much of that one step may take, so that a slow module leaves time for
// those behind the others.
const NODE_ENTRIES_WAIT_MS = 5_000;
const NODE_ENTRIES_STEP_MS = 2_000;

interface IndexBackedDependencyErrorOptions {
  realmURL: URL;
  virtualNetwork: VirtualNetwork;
  readDefinitionCacheEntries(
    moduleIds: string[],
  ): Promise<DefinitionCacheEntries>;
  // See `DefinitionLookup.nodeEntriesFor`.
  readNodeEntries?(
    moduleIds: string[],
    deadline: number,
  ): Promise<DefinitionCacheEntry[]>;
  getDependencyRows(urls: string[]): Promise<DependencyIndexRow[]>;
  getInvalidations(): string[];
  canonicalURLMemo: CanonicalURLMemo;
}

export class IndexBackedDependencyErrors {
  #realmURL: URL;
  #virtualNetwork: VirtualNetwork;
  #readDefinitionCacheEntries: (
    moduleIds: string[],
  ) => Promise<DefinitionCacheEntries>;
  #readNodeEntries: IndexBackedDependencyErrorOptions['readNodeEntries'];
  #getDependencyRows: (urls: string[]) => Promise<DependencyIndexRow[]>;
  #getInvalidations: () => string[];
  #canonicalURLMemo: CanonicalURLMemo;
  #relationshipDependencyRows = new Map<string, DependencyIndexRow[]>();

  constructor({
    realmURL,
    virtualNetwork,
    readDefinitionCacheEntries,
    readNodeEntries,
    getDependencyRows,
    getInvalidations,
    canonicalURLMemo,
  }: IndexBackedDependencyErrorOptions) {
    this.#realmURL = realmURL;
    this.#virtualNetwork = virtualNetwork;
    this.#readDefinitionCacheEntries = readDefinitionCacheEntries;
    this.#readNodeEntries = readNodeEntries;
    this.#getDependencyRows = getDependencyRows;
    this.#getInvalidations = getInvalidations;
    this.#canonicalURLMemo = canonicalURLMemo;
  }

  reset(): void {
    this.#relationshipDependencyRows.clear();
    this.#pendingInvalidations = new Set();
    this.#pendingInvalidationsSeen = 0;
  }

  // The pass's invalidations, normalized as stored dependencies. A pass's
  // invalidation list only grows, and keeps its order as it does (a
  // from-scratch pass adds each URL as its visit writes it), so the set is
  // extended with the new entries rather than rebuilt for every card: rebuilt
  // per card, a realm's whole list was normalized once for each card with a
  // relationship, which for a 79,136-file realm took seconds per card. A list
  // that is somehow shorter than what was seen is rebuilt from the start.
  #pendingInvalidations = new Set<string>();
  #pendingInvalidationsSeen = 0;
  #normalizedPendingInvalidations(): Set<string> {
    let all = this.#getInvalidations();
    if (all.length < this.#pendingInvalidationsSeen) {
      this.#pendingInvalidations = new Set();
      this.#pendingInvalidationsSeen = 0;
    }
    for (let i = this.#pendingInvalidationsSeen; i < all.length; i++) {
      this.#pendingInvalidations.add(
        normalizeStoredDependency(
          all[i],
          this.#realmURL,
          this.#virtualNetwork,
          this.#canonicalURLMemo,
        ),
      );
    }
    this.#pendingInvalidationsSeen = all.length;
    return this.#pendingInvalidations;
  }

  invalidateRelationshipDependencyRowCache(url: URL): void {
    let canonical = canonicalURL(
      url.href,
      this.#realmURL.href,
      this.#virtualNetwork,
      this.#canonicalURLMemo,
    );
    this.#relationshipDependencyRows.delete(canonical);
  }

  async indexBackedDependencyErrorForEntry(
    deps: Iterable<string>,
    relativeTo: URL,
  ): Promise<SerializedError | undefined> {
    let depList = [...new Set(deps)];
    if (depList.length === 0) {
      return undefined;
    }
    let directErrors = await this.collectDirectRelationshipErrors(
      depList,
      relativeTo,
    );
    if (directErrors.length === 0) {
      return undefined;
    }
    let transitiveErrors = await this.collectRelationshipErrors(
      depList,
      relativeTo,
    );
    let dependencyErrors = [...directErrors, ...transitiveErrors];

    let [first, ...rest] = dependencyErrors;
    let additionalErrors = Array.isArray(first.additionalErrors)
      ? [...first.additionalErrors]
      : [];
    let seen = new Set(additionalErrors.map((error) => this.errorKey(error)));
    for (let error of rest) {
      let key = this.errorKey(error);
      if (!seen.has(key)) {
        additionalErrors.push(error);
        seen.add(key);
      }
    }

    return {
      ...first,
      deps: [...new Set([...(first.deps ?? []), ...depList])],
      additionalErrors: additionalErrors.length > 0 ? additionalErrors : null,
    };
  }

  async appendIndexBackedDependencyErrors<T extends SearchIndexErrorEntry>(
    entry: T,
    entryURL: URL,
  ): Promise<T> {
    let deps = entry.error.deps ?? [];
    if (deps.length === 0) {
      return entry;
    }
    let [moduleErrors, relationshipErrors] = await Promise.all([
      this.collectModuleErrors(deps, entryURL),
      this.collectRelationshipErrors(deps, entryURL),
    ]);
    let dependencyErrors = [...moduleErrors, ...relationshipErrors];
    if (dependencyErrors.length === 0) {
      return entry;
    }

    let existing = Array.isArray(entry.error.additionalErrors)
      ? [...entry.error.additionalErrors]
      : [];
    let seen = new Set(existing.map((error) => this.errorKey(error)));
    seen.add(this.errorKey(entry.error));
    let added = false;
    for (let error of dependencyErrors) {
      let key = this.errorKey(error);
      if (!seen.has(key)) {
        existing.push(error);
        seen.add(key);
        added = true;
      }
    }
    if (!added) {
      return entry;
    }
    return {
      ...entry,
      error: {
        ...entry.error,
        additionalErrors: existing,
      },
    } as T;
  }

  private async getRelationshipDependencyRows(
    urls: string[],
  ): Promise<Map<string, DependencyIndexRow[]>> {
    let grouped = new Map<string, DependencyIndexRow[]>();
    if (urls.length === 0) {
      return grouped;
    }

    let uncached = [...new Set(urls)].filter(
      (url) => !this.#relationshipDependencyRows.has(url),
    );
    if (uncached.length > 0) {
      let rows = await this.#getDependencyRows(uncached);
      let rowsByUrl = new Map<string, DependencyIndexRow[]>();
      for (let row of rows) {
        let existing = rowsByUrl.get(row.url);
        if (existing) {
          existing.push(row);
        } else {
          rowsByUrl.set(row.url, [row]);
        }
      }

      for (let url of uncached) {
        this.#relationshipDependencyRows.set(url, rowsByUrl.get(url) ?? []);
      }
    }

    for (let url of urls) {
      grouped.set(url, this.#relationshipDependencyRows.get(url) ?? []);
    }

    return grouped;
  }

  private selectRelationshipDependencyRow(
    url: string,
    rows: DependencyIndexRow[],
  ): DependencyIndexRow | undefined {
    if (rows.length === 0) {
      return undefined;
    }
    if (url.endsWith('.json')) {
      return rows.find((row) => row.type === 'instance') ?? rows[0];
    }
    return (
      rows.find((row) => row.type === 'file') ??
      rows.find((row) => row.type === 'instance') ??
      rows[0]
    );
  }

  private errorKey(error: SerializedError): string {
    return JSON.stringify({
      id: error.id ?? null,
      message: error.message ?? null,
      status: error.status ?? null,
    });
  }

  // The errors of the modules among `deps`, and what those without an error
  // reach that can still be broken. A tab builds an entry only once everything
  // the module imports has loaded, so there is nothing behind it to look for.
  // The Node builder reads no further than the module's own definitions need,
  // so a module can have a good Node entry while the type it links to is
  // broken. `behindNode` has the modules a Node entry led to. Those with no
  // entry in this realm are read, or built, in Node: they can be another
  // realm's, or have had no reader yet. So is one with a Node error, which can
  // be out of date: a fix in another realm leaves it in place.
  private async readModulesFromCache(
    deps: string[],
    behindNode: Set<string>,
    deadline: number,
  ): Promise<{ errors: SerializedError[]; reached: string[] }> {
    let read = await this.#readDefinitionCacheEntries(deps);
    let entries = Object.entries(read).filter(
      ([, { builder, error, resolvedRealmURL }]) =>
        !this.#readNodeEntries ||
        builder !== 'node' ||
        !error ||
        // Only an edit of its own changes one, and `readNodeEntries` leaves
        // them out.
        resolvedRealmURL === baseRealm.url,
    );
    // Entries are there under URLs, and `deps` can be in prefix form.
    let found = new Set(entries.map(([url]) => this.#normalized(url)));
    let outdated = new Set(
      Object.keys(read)
        .map((url) => this.#normalized(url))
        .filter((dep) => !found.has(dep)),
    );
    let missing = deps.filter(
      (dep) => !found.has(dep) && (behindNode.has(dep) || outdated.has(dep)),
    );
    let nodeEntries =
      missing.length > 0
        ? ((await this.#readNodeEntries?.(missing, deadline)) ?? [])
        : [];
    let errors: SerializedError[] = [];
    let reached: string[] = [];
    // An entry is there under its URL and its alias.
    for (let entry of new Set([
      ...entries.map(([, entry]) => entry),
      ...nodeEntries,
    ])) {
      if (entry.builder === 'node') {
        reached.push(...entry.deps);
      }
      // Past a limit of Node's parser, a module isn't known to be broken.
      if (
        !entry.error?.error ||
        (entry.builder === 'node' &&
          entry.error.error.status === PAST_LIMIT_STATUS)
      ) {
        continue;
      }
      let normalized = {
        ...entry.error.error,
        // Those of a Node entry are of modules in its `deps`, which are looked
        // at themselves.
        additionalErrors:
          entry.builder === 'node'
            ? null
            : (entry.error.error.additionalErrors ?? null),
      };
      errors.push(normalized);
    }
    return { errors, reached };
  }

  #normalized(url: string): string {
    return normalizeDependencyForLookup(
      url,
      this.#realmURL,
      this.#virtualNetwork,
      this.#canonicalURLMemo,
    );
  }

  private async collectModuleErrors(
    deps: string[],
    relativeTo: URL,
  ): Promise<SerializedError[]> {
    let pending = new Set<string>();
    let visited = new Set<string>();
    let behindNode = new Set<string>();
    let deadline = Date.now() + NODE_ENTRIES_WAIT_MS;
    let enqueue = (dep: string, base: URL, isBehindNode = false) => {
      let normalized = normalizeDependencyForLookup(
        dep,
        base,
        this.#virtualNetwork,
        this.#canonicalURLMemo,
      );
      if (!normalized || normalized.endsWith('.json')) {
        return;
      }
      if (isBehindNode && !behindNode.has(normalized)) {
        // One read before, as the card's own dep, may have had no entry.
        behindNode.add(normalized);
        visited.delete(normalized);
      }
      if (visited.has(normalized)) {
        return;
      }
      visited.add(normalized);
      pending.add(normalized);
    };

    for (let dep of deps) {
      enqueue(dep, relativeTo);
    }

    let collected: SerializedError[] = [];
    let seenErrors = new Set<string>();

    while (pending.size > 0) {
      let batchDeps = [...pending];
      pending.clear();
      let { errors, reached } = await this.readModulesFromCache(
        batchDeps,
        behindNode,
        Math.min(deadline, Date.now() + NODE_ENTRIES_STEP_MS),
      );
      for (let dep of reached) {
        enqueue(dep, relativeTo, true);
      }
      for (let error of errors) {
        let key = this.errorKey(error);
        if (!seenErrors.has(key)) {
          collected.push(error);
          seenErrors.add(key);
        }
        let base = relativeTo;
        if (error.id) {
          try {
            base = this.#virtualNetwork.toURL(error.id);
          } catch (_err) {
            base = relativeTo;
          }
        }
        for (let dep of error.deps ?? []) {
          enqueue(dep, base);
        }
      }
    }

    return collected;
  }

  private async collectRelationshipErrors(
    deps: string[],
    relativeTo: URL,
  ): Promise<SerializedError[]> {
    let pending = new Set<string>();
    let visited = new Set<string>();
    let enqueue = (dep: string, base: URL) => {
      let normalized = normalizeStoredDependency(
        dep,
        base,
        this.#virtualNetwork,
        this.#canonicalURLMemo,
      );
      if (
        !canTraverseRelationshipDependency(
          normalized,
          this.#realmURL,
          this.#virtualNetwork,
        )
      ) {
        return;
      }
      if (visited.has(normalized)) {
        return;
      }
      visited.add(normalized);
      pending.add(normalized);
    };

    for (let dep of deps) {
      enqueue(dep, relativeTo);
    }

    let collected: SerializedError[] = [];
    let seenErrors = new Set<string>();
    while (pending.size > 0) {
      let batchDeps = [...pending];
      pending.clear();
      let rowsByUrl = await this.getRelationshipDependencyRows(batchDeps);

      for (let dep of batchDeps) {
        let selected = this.selectRelationshipDependencyRow(
          dep,
          rowsByUrl.get(dep) ?? [],
        );
        if (!selected) {
          continue;
        }

        // Instance→instance error doc propagation terminates here. A broken
        // linksTo target is surfaced inline at the broken slot by the
        // placeholder render (via the Relationship API), so dragging the
        // upstream instance's error_doc into the consumer's additionalErrors
        // would duplicate diagnostics rather than add to them. Module-deps
        // reachable through this instance still resolve below.
        // A dependency whose render did not finish (a timeout, an aborted
        // prerender request) is not broken, so its error is not passed on,
        // with or without a good row of its own (`noGoodRowToKeep`): the
        // consumer's own render succeeded, and the dependency's row shows its
        // failure itself.
        if (
          selected.hasError &&
          selected.errorDoc &&
          selected.type !== 'instance' &&
          !isTransientRenderError(selected.errorDoc)
        ) {
          let normalized = {
            ...selected.errorDoc,
            additionalErrors: selected.errorDoc.additionalErrors ?? null,
          };
          let key = this.errorKey(normalized);
          if (!seenErrors.has(key)) {
            seenErrors.add(key);
            collected.push(normalized);
          }
        }

        for (let nestedDep of selected.deps ?? []) {
          enqueue(nestedDep, new URL(dep));
        }
      }
    }

    return collected;
  }

  private async collectDirectRelationshipErrors(
    deps: string[],
    relativeTo: URL,
  ): Promise<SerializedError[]> {
    let urls = [...new Set(deps)]
      .map((dep) =>
        normalizeStoredDependency(
          dep,
          relativeTo,
          this.#virtualNetwork,
          this.#canonicalURLMemo,
        ),
      )
      .filter((dep) =>
        canTraverseRelationshipDependency(
          dep,
          this.#realmURL,
          this.#virtualNetwork,
        ),
      );
    if (urls.length === 0) {
      return [];
    }

    let rowsByUrl = await this.getRelationshipDependencyRows(urls);
    let collected: SerializedError[] = [];
    let seenErrors = new Set<string>();
    let pendingInvalidations = this.#normalizedPendingInvalidations();
    for (let dep of urls) {
      if (pendingInvalidations.has(dep)) {
        // This dependency is actively being reindexed in this batch; avoid
        // propagating stale error rows.
        continue;
      }
      let selected = this.selectRelationshipDependencyRow(
        dep,
        rowsByUrl.get(dep) ?? [],
      );
      if (!selected?.hasError || !selected.errorDoc) {
        continue;
      }
      // Instance→instance error doc propagation terminates here. The consumer
      // stays indexable through the broken-link placeholder render; the
      // referenced instance's error_doc reaches AI / humans via the
      // placeholder's own `getRelationshipMembershipState(...)` read — its
      // `membership[i].reference` / `.errorDoc`.
      if (selected.type === 'instance') {
        continue;
      }
      // A transient failure of the dependency (its render timed out, its
      // prerender request aborted) says nothing about it, so the consumer
      // does not inherit it as its own error, even when the dependency had no
      // good row to keep (`noGoodRowToKeep`) and shows as errored itself.
      if (isTransientRenderError(selected.errorDoc)) {
        continue;
      }
      let normalized = {
        ...selected.errorDoc,
        additionalErrors: selected.errorDoc.additionalErrors ?? null,
      };
      let key = this.errorKey(normalized);
      if (!seenErrors.has(key)) {
        seenErrors.add(key);
        collected.push(normalized);
      }
    }
    return collected;
  }
}
