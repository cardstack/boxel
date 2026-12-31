import { param, type Expression, type Querier } from '../expression.ts';
import {
  addExplicitParens,
  hasExecutableExtension,
  separatedByCommas,
  type DependencyIndexRow,
  type Diagnostics,
  type FileEntry,
  type FileErrorIndexEntry,
  type InstanceEntry,
  type InstanceErrorIndexEntry,
  type JobInfo,
  type LooseCardResource,
} from '../index.ts';
import { sanitizeForJsonb, type SerializedError } from '../error.ts';
import { performCardIndexing } from '../index-runner/card-indexer.ts';
import {
  errorKind,
  type BrowserIndexResult,
  type ComparedFileResult,
} from '../index-runner/compare-index-results.ts';
import { IndexRunnerDependencyManager } from '../index-runner/dependency-resolver.ts';
import { performFileIndexing } from '../index-runner/file-indexer.ts';
import {
  routeIndexVisitResult,
  type IndexVisitRenderResult,
} from '../index-runner/visit-file.ts';
import type { DefinitionCacheEntries } from '../definition-lookup.ts';
import type { IndexedModule } from '../node-definitions/node-definitions.ts';
import { isScopedCSSRequest } from '../scoped-css.ts';
import type { VirtualNetwork } from '../virtual-network.ts';

// The two producers' results as `boxel_index` rows, so that both are read into
// a comparison the same way: the browser's row as it was committed, and the
// Node producer's as the worker would write it.

export type RowType = 'instance' | 'file';

// The columns a comparison reads.
export interface IndexRow {
  type: RowType;
  pristine_doc: unknown;
  search_doc: unknown;
  types: string[] | null;
  display_names: string[] | null;
  deps: string[] | null;
  // Null in a pass that rendered HTML with the index visit.
  relationship_deps: string[] | null;
  source_content_hash: string | null;
  has_error: boolean;
  error_doc: SerializedError | null;
  diagnostics: Diagnostics | null;
}

export interface CommittedIndexRow extends IndexRow {
  url: string;
  generation: number;
  // The file's modified time, in seconds, that the row was built from. An error
  // row has that of the last good one.
  last_modified: number | null;
  resource_created_at: number | null;
  // When the pass that wrote the row committed. Null once the ledger has
  // pruned it.
  pass_committed_at: number | null;
}

export type CommittedRows = Partial<Record<RowType, CommittedIndexRow>>;

const coerceTypes = Object.freeze({
  pristine_doc: 'JSON',
  search_doc: 'JSON',
  types: 'JSON',
  display_names: 'JSON',
  deps: 'JSON',
  relationship_deps: 'JSON',
  error_doc: 'JSON',
  diagnostics: 'JSON',
  has_error: 'BOOLEAN',
  is_deleted: 'BOOLEAN',
} as const);

function isAnyOf(column: string, values: readonly string[]): Expression {
  return [
    `${column} IN`,
    ...addExplicitParens(
      separatedByCommas(values.map((value) => [param(value)])),
    ),
  ] as Expression;
}

const numberOrNull = (value: unknown) => (value == null ? null : Number(value));

// The live committed rows of the given files, by URL. A card's file has two.
export async function readCommittedRows(
  querier: Querier,
  realmURL: string,
  urls: readonly string[],
): Promise<Map<string, CommittedRows>> {
  let rows = (await querier(
    [
      `SELECT i.url, i.type, i.pristine_doc, i.search_doc, i.types,
              i.display_names, i.deps, i.relationship_deps,
              i.source_content_hash, i.has_error, i.error_doc, i.diagnostics,
              i.generation, i.last_modified, i.resource_created_at,
              c.committed_at AS pass_committed_at
       FROM boxel_index i
       LEFT JOIN realm_index_commits c
         ON c.realm_url = i.realm_url AND c.pass_id = i.diagnostics->>'passId'
       WHERE i.is_deleted IS NOT TRUE AND i.type IN ('instance', 'file')
         AND i.realm_url =`,
      param(realmURL),
      'AND',
      ...isAnyOf('i.url', urls),
    ] as Expression,
    coerceTypes,
  )) as unknown as CommittedIndexRow[];
  let byURL = new Map<string, CommittedRows>();
  for (let row of rows) {
    byURL.set(row.url, {
      ...byURL.get(row.url),
      [row.type]: {
        ...row,
        has_error: Boolean(row.has_error),
        generation: Number(row.generation),
        last_modified: numberOrNull(row.last_modified),
        resource_created_at: numberOrNull(row.resource_created_at),
        pass_committed_at: numberOrNull(row.pass_committed_at),
      },
    });
  }
  return byURL;
}

// The generations of the given files' live rows, by URL and type.
export async function readGenerations(
  querier: Querier,
  realmURL: string,
  urls: readonly string[],
): Promise<Map<string, number>> {
  if (urls.length === 0) {
    return new Map();
  }
  let rows = (await querier([
    `SELECT url, type, generation FROM boxel_index
     WHERE is_deleted IS NOT TRUE AND realm_url =`,
    param(realmURL),
    'AND',
    ...isAnyOf('url', urls),
  ] as Expression)) as unknown as {
    url: string;
    type: string;
    generation: number;
  }[];
  return new Map(
    rows.map(({ url, type, generation }) => [
      `${type} ${url}`,
      Number(generation),
    ]),
  );
}

// The files that modules were last indexed from, by the URL given, which has no
// extension. One that no realm here has indexed is left out, and so is one that
// two files could be.
export async function readIndexedModules(
  querier: Querier,
  modules: readonly string[],
): Promise<Map<string, IndexedModule>> {
  if (modules.length === 0) {
    return new Map();
  }
  let rows = (await querier([
    `SELECT url, file_alias, search_doc->>'contentHash' AS hash FROM boxel_index
     WHERE is_deleted IS NOT TRUE AND type = 'file' AND`,
    ...isAnyOf('file_alias', modules),
  ] as Expression)) as {
    url: string;
    file_alias: string;
    hash: string | null;
  }[];
  let found = new Map<string, IndexedModule>();
  let ambiguous = new Set<string>();
  for (let { url, file_alias, hash } of rows) {
    // `person.json` has the alias `person.gts` has.
    if (!hasExecutableExtension(url)) {
      continue;
    }
    if (!hash || found.has(file_alias)) {
      ambiguous.add(file_alias);
    } else {
      found.set(file_alias, { url, contentHash: hash });
    }
  }
  for (let module of ambiguous) {
    found.delete(module);
  }
  return found;
}

// Reads what the worker's bookkeeping looks up while it makes an entry from the
// committed index alone.
export function committedDependencies({
  querier,
  realmURL,
  virtualNetwork,
  readDefinitionCacheEntries,
}: {
  querier: Querier;
  realmURL: string;
  virtualNetwork: VirtualNetwork;
  readDefinitionCacheEntries(
    moduleURLs: string[],
  ): Promise<DefinitionCacheEntries>;
}): IndexRunnerDependencyManager {
  return new IndexRunnerDependencyManager({
    realmURL: new URL(realmURL),
    virtualNetwork,
    readDefinitionCacheEntries: async (moduleURLs) =>
      moduleURLs.length > 0 ? await readDefinitionCacheEntries(moduleURLs) : {},
    async getDependencyRows(urls) {
      if (urls.length === 0) {
        return [];
      }
      let rows = (await querier(
        [
          `SELECT url, type, deps, has_error, is_deleted, error_doc
           FROM boxel_index WHERE type IN ('instance', 'file') AND realm_url =`,
          param(realmURL),
          'AND',
          ...isAnyOf('url', urls),
        ] as Expression,
        coerceTypes,
      )) as unknown as (Pick<
        IndexRow,
        'type' | 'deps' | 'has_error' | 'error_doc'
      > & { url: string; is_deleted: boolean | null })[];
      return rows.map(
        (row): DependencyIndexRow => ({
          url: row.url,
          type: row.type,
          deps: row.deps,
          hasError: Boolean(row.has_error),
          isDeleted: Boolean(row.is_deleted),
          errorDoc: row.error_doc,
        }),
      );
    },
    // Only a pass orders its visits.
    getOrderingDependencyRows: async () => [],
    getInvalidations: () => [],
  });
}

// The rows the worker would write for a visit's result. It writes none here.
export async function rowsOfVisit(
  url: URL,
  result: IndexVisitRenderResult,
  {
    realmURL,
    jobInfo,
    virtualNetwork,
    dependencyResolver,
  }: {
    realmURL: URL;
    jobInfo: JobInfo;
    virtualNetwork: VirtualNetwork;
    dependencyResolver: IndexRunnerDependencyManager;
  },
): Promise<Partial<Record<RowType, IndexRow>>> {
  let rows: Partial<Record<RowType, IndexRow>> = {};
  let shared = {
    realmURL,
    jobInfo,
    dependencyResolver,
    fileURL: url.href,
    // What it would warn of is in the row.
    logWarn() {},
  };
  await routeIndexVisitResult(result, {
    indexCardWithResult: async ({ renderResult, ...args }) =>
      await performCardIndexing({
        ...args,
        ...shared,
        virtualNetwork,
        instanceURL: new URL(url.href.replace(/\.json$/, '')),
        resource: args.resource as LooseCardResource,
        precomputedRenderResult: renderResult,
        updateEntry: async (_url, entry) => {
          rows.instance = rowOfEntry('instance', entry, virtualNetwork);
        },
      }),
    indexFileWithResults: async ({ extractResult, renderResult, ...args }) => {
      await performFileIndexing({
        ...args,
        ...shared,
        precomputedExtractResult: extractResult,
        precomputedRenderResult: renderResult,
        updateEntry: async (_url, entry) => {
          rows.file = rowOfEntry('file', entry, virtualNetwork);
        },
      });
    },
  });
  return rows;
}

// An entry's row as Postgres would give it back, without what the writer keeps
// from an earlier row or stamps on every row (`#prepareIndexRow` in
// `index-writer.ts`).
function rowOfEntry(
  type: RowType,
  entry:
    | InstanceEntry
    | InstanceErrorIndexEntry
    | FileEntry
    | FileErrorIndexEntry,
  virtualNetwork: VirtualNetwork,
): IndexRow {
  let row: IndexRow;
  if (entry.type === 'instance' || entry.type === 'file') {
    row = {
      type,
      pristine_doc: entry.resource ?? null,
      search_doc: entry.searchData ?? null,
      types: entry.types ?? null,
      display_names: entry.displayNames ?? null,
      deps: [...entry.deps],
      relationship_deps:
        'relationshipDeps' in entry && entry.relationshipDeps
          ? virtualNetwork.unresolveURLs([...entry.relationshipDeps])
          : null,
      source_content_hash:
        ('sourceContentHash' in entry ? entry.sourceContentHash : null) ?? null,
      has_error: false,
      error_doc: null,
      diagnostics: entry.diagnostics ?? null,
    };
  } else {
    row = {
      type,
      pristine_doc: null,
      search_doc: entry.searchData ?? null,
      types: entry.types ?? null,
      display_names: null,
      deps: entry.error.deps ?? null,
      relationship_deps: null,
      source_content_hash: null,
      has_error: true,
      error_doc: entry.error,
      diagnostics: entry.diagnostics ?? null,
    };
  }
  row.deps = row.deps && comparedDeps(row.deps, virtualNetwork);
  return JSON.parse(JSON.stringify(sanitizeForJsonb(row)));
}

// The deps a row keeps, each in the prefix form of its realm when it has one.
// The writer spells a row's `deps` this way, but not its error's.
function comparedDeps(
  deps: readonly string[],
  virtualNetwork: VirtualNetwork,
): string[] {
  return virtualNetwork
    .unresolveURLs([...deps])
    .filter((dep) => !isScopedCSSRequest(dep));
}

// A card's row as compared.
export function cardResultOf(
  row: IndexRow,
  virtualNetwork: VirtualNetwork,
): BrowserIndexResult {
  if (row.has_error) {
    return {
      kind: 'error',
      // An error row keeps the hash, document and types of the last good one,
      // which say nothing about the file the error came from.
      sourceContentHash: null,
      error: errorKind('instance-error', errorOf(row)),
      deps: comparedDeps(errorOf(row).deps ?? [], virtualNetwork),
    };
  }
  return {
    kind: 'card',
    sourceContentHash: row.source_content_hash,
    serialized: { data: row.pristine_doc },
    searchDoc: row.search_doc,
    types: row.types,
    displayNames: row.display_names,
    deps: comparedDeps(row.deps ?? [], virtualNetwork),
    ...(row.relationship_deps
      ? { relationshipLinks: row.relationship_deps }
      : {}),
    brokenLinks: row.diagnostics?.brokenLinks ?? [],
  };
}

// A file's row as compared.
export function fileResultOf(
  row: IndexRow,
  virtualNetwork: VirtualNetwork,
): ComparedFileResult {
  let { frontmatterParseError, toolSchemaErrors } = row.diagnostics ?? {};
  let frontmatterDiagnostics = {
    ...(frontmatterParseError ? { frontmatterParseError } : {}),
    ...(toolSchemaErrors ? { toolSchemaErrors } : {}),
  };
  if (row.has_error) {
    // Only the error's kind is compared.
    return {
      status: 'error',
      error: errorKind('file-error', errorOf(row)),
      searchDoc: null,
      resource: null,
      types: null,
      displayNames: null,
      deps: [],
    };
  }
  return {
    status: 'ready',
    searchDoc: row.search_doc,
    resource: row.pristine_doc,
    types: row.types,
    displayNames: row.display_names,
    deps: comparedDeps(row.deps ?? [], virtualNetwork),
    frontmatterDiagnostics,
  };
}

function errorOf(row: IndexRow): SerializedError {
  return (
    row.error_doc ?? {
      message: 'the row has no error document',
      status: 500,
      additionalErrors: null,
    }
  );
}
