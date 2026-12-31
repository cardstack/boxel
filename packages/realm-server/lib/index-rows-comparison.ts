import {
  param,
  query,
  type DBAdapter,
  type Diagnostics,
  type SerializedError,
} from '@cardstack/runtime-common';
import {
  compareIndexResults,
  describeDifference,
  errorKind,
  type BrowserIndexResult,
  type ComparedCardError,
  type IndexResultDifference,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import {
  INDEX_WRITING_JOB_TYPES,
  indexingConcurrencyGroup,
} from '@cardstack/runtime-common/jobs/indexing';
import { verdictCoversRow } from '@cardstack/runtime-common/index-writer';
import { laneFamilyPredicate } from '@cardstack/runtime-common/jobs/lane-family';

// Compares a realm's committed card rows with the rows it had earlier, so a
// change to its definitions can show that its cards still index the same.
// `scripts/compare-index-rows.ts` is the command over it.

// A realm's card rows by the URL of the card's file. It holds the cards'
// contents, so it never leaves the developer's machine.
export interface RecordedIndexRows {
  realmURL: string;
  recordedAt: string;
  cards: Record<string, RecordedCard>;
  // The `deps` entries of those rows that name a card or a file. The others
  // name modules.
  cardAndFileDeps: string[];
}

interface RecordedCard {
  // The row as `compareIndexResults` reads one.
  result: BrowserIndexResult;
  // The message of a row in error, which `result` leaves out.
  errorMessage?: string;
  // Whether the card's last index visit failed for the environment's reasons,
  // such as a timeout. The row then says nothing about the current
  // definitions: the index keeps what an earlier visit gave.
  visitFailed: boolean;
}

interface CardDifferences {
  url: string;
  differences: IndexResultDifference[];
}

export interface IndexRowsComparison {
  // Cards with a row on both sides, and how many of them an index visit has
  // written again since the recording.
  compared: number;
  reindexed: number;
  // Of the compared cards, those with no difference but in the modules loaded.
  same: number;
  missing: string[];
  added: string[];
  newlyInError: { url: string; error: ComparedCardError['error'] }[];
  noLongerInError: string[];
  // Cards whose own file changed, or whose row doesn't say which bytes it was
  // built from. Their rows can't be compared.
  sourceChanged: string[];
  // Cards whose last index visit, on either side, failed for the environment's
  // reasons. Their rows can't be compared either, and don't count as
  // re-indexed.
  visitFailed: string[];
  changed: CardDifferences[];
  // Differences in the shapes that reading JavaScript's `undefined` as `null`
  // produces (ADR 069 §1.4). No browser row says whether such a read happened,
  // so a person confirms each.
  undefinedShaped: CardDifferences[];
  // Modules that cards started or stopped loading. An edit to a definition's
  // imports does this without changing what a card indexes as.
  modules: { module: string; change: 'added' | 'dropped'; cards: number }[];
}

interface CardRow {
  url: string;
  pristine_doc: { meta?: Record<string, unknown> } | null;
  search_doc: Record<string, unknown> | null;
  types: string[] | null;
  display_names: string[] | null;
  deps: string[] | null;
  relationship_deps: string[] | null;
  source_content_hash: string | null;
  has_error: boolean;
  error_doc: SerializedError | null;
  diagnostics: Diagnostics | null;
}

// Reads the realm's committed card rows. It refuses while an index pass is
// queued or running, since the rows would then be behind the realm's files.
export async function readIndexRows(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<RecordedIndexRows> {
  let jobs = (await query(dbAdapter, [
    `SELECT id, job_type FROM jobs WHERE status = 'unfulfilled' AND`,
    ...laneFamilyPredicate(indexingConcurrencyGroup(realmURL)),
    `ORDER BY id`,
  ])) as { id: number; job_type: string }[];
  let pending = jobs.filter((job) =>
    INDEX_WRITING_JOB_TYPES.includes(job.job_type),
  );
  if (pending.length > 0) {
    throw new Error(
      `${realmURL} is still being indexed (${pending
        .map((job) => `${job.job_type} job ${job.id}`)
        .join(', ')}). Try again once that finishes.`,
    );
  }
  let rows = (await query(dbAdapter, [
    `SELECT url, pristine_doc, search_doc, types, display_names, deps,
            relationship_deps, source_content_hash, has_error, error_doc,
            diagnostics
     FROM boxel_index
     WHERE type = 'instance' AND is_deleted IS NOT TRUE AND realm_url =`,
    param(realmURL),
    `ORDER BY url`,
  ])) as unknown as CardRow[];
  if (rows.length === 0) {
    throw new Error(`No cards are indexed for ${realmURL}`);
  }
  return {
    realmURL,
    recordedAt: new Date().toISOString(),
    cards: Object.fromEntries(
      rows.map((row) => [
        row.url,
        {
          result: toResult(row),
          ...(row.has_error ? { errorMessage: row.error_doc?.message } : {}),
          visitFailed: verdictCoversRow(
            row.diagnostics ?? undefined,
            'instance',
          ),
        },
      ]),
    ),
    cardAndFileDeps: await cardAndFileDeps(dbAdapter, rows),
  };
}

// The rows' deps that name a card or a file. A module is spelled without its
// extension, but its last segment can still hold a dot, as a package's version
// does, so the index says which a dep is: it holds a row for each card and file
// of every realm on the server, and a module's row is under its URL with the
// extension. A card spelled without its `.json` counts as a card, so an indexer
// that starts doing that shows as a difference and not as a module. A link's
// target is a card or file with or without a row, since the link can be broken.
async function cardAndFileDeps(
  dbAdapter: DBAdapter,
  rows: CardRow[],
): Promise<string[]> {
  // The index keys a row by URL, and a dep in a realm with a prefix is spelled
  // with the prefix, as the ids of the realm's cards are.
  let prefixed = (await query(dbAdapter, [
    `SELECT DISTINCT ON (realm_url) realm_url, url, pristine_doc->>'id' AS id
     FROM boxel_index
     WHERE type = 'instance' AND pristine_doc->>'id' LIKE '@%'
     ORDER BY realm_url, url`,
  ])) as { realm_url: string; url: string; id: string }[];
  let prefixes = prefixed.map(({ realm_url, url, id }) => {
    let path = url.slice(realm_url.length).replace(/\.json$/, '');
    return { prefix: id.slice(0, -path.length), realmURL: realm_url };
  });
  let toURL = (dep: string) => {
    let match = prefixes.find(({ prefix }) => dep.startsWith(prefix));
    return match ? match.realmURL + dep.slice(match.prefix.length) : dep;
  };
  let deps = [...new Set(rows.flatMap((row) => row.deps ?? []))];
  let indexed = (await query(dbAdapter, [
    `SELECT DISTINCT url FROM boxel_index
     WHERE type IN ('instance', 'file') AND url IN (
       SELECT jsonb_array_elements_text(`,
    param(
      JSON.stringify(deps.flatMap((dep) => [toURL(dep), `${toURL(dep)}.json`])),
    ),
    `::jsonb))`,
  ])) as { url: string }[];
  let targets = new Set([
    ...indexed.map(({ url }) => url),
    ...rows.flatMap((row) => row.relationship_deps ?? []).map(toURL),
  ]);
  return deps.filter(
    (dep) =>
      dep.endsWith('.json') ||
      targets.has(toURL(dep)) ||
      targets.has(`${toURL(dep)}.json`),
  );
}

function toResult(row: CardRow): BrowserIndexResult {
  let shared = {
    sourceContentHash: row.source_content_hash,
    deps: row.deps ?? [],
    types: row.types,
    indexedAt: row.diagnostics?.indexedAt,
  };
  if (row.has_error) {
    return {
      kind: 'error',
      ...shared,
      error: errorKind(
        'instance-error',
        row.error_doc ?? ({ status: 500 } as SerializedError),
      ),
    };
  }
  // The file's times, which a checkout or a save moves on its own.
  let {
    lastModified: _lastModified,
    resourceCreatedAt: _resourceCreatedAt,
    ...meta
  } = row.pristine_doc?.meta ?? {};
  return {
    kind: 'card',
    ...shared,
    serialized: { data: { ...row.pristine_doc, meta } },
    searchDoc: row.search_doc,
    displayNames: row.display_names,
    relationshipLinks: row.relationship_deps ?? [],
    brokenLinks: row.diagnostics?.brokenLinks ?? [],
  };
}

export function compareIndexRows(
  before: RecordedIndexRows,
  after: RecordedIndexRows,
): IndexRowsComparison {
  if (before.realmURL !== after.realmURL) {
    throw new Error(
      `The recorded rows are for ${before.realmURL}, not ${after.realmURL}`,
    );
  }
  let result: IndexRowsComparison = {
    compared: 0,
    reindexed: 0,
    same: 0,
    missing: [],
    added: Object.keys(after.cards).filter((url) => !before.cards[url]),
    newlyInError: [],
    noLongerInError: [],
    sourceChanged: [],
    visitFailed: [],
    changed: [],
    undefinedShaped: [],
    modules: [],
  };
  let notModules = new Set([
    ...before.cardAndFileDeps,
    ...after.cardAndFileDeps,
  ]);
  let isModule = (dep: string) => !notModules.has(dep);
  let modules = new Map<string, IndexRowsComparison['modules'][number]>();
  for (let [url, recorded] of Object.entries(before.cards)) {
    let current = after.cards[url];
    if (!current) {
      result.missing.push(url);
      continue;
    }
    result.compared++;
    if (recorded.visitFailed || current.visitFailed) {
      result.visitFailed.push(url);
      continue;
    }
    let was = recorded.result;
    let is = current.result;
    if (is.indexedAt !== was.indexedAt) {
      result.reindexed++;
    }
    if (was.kind === 'card' && is.kind === 'error') {
      result.newlyInError.push({ url, error: is.error });
      continue;
    }
    if (was.kind === 'error' && is.kind === 'card') {
      result.noLongerInError.push(url);
      continue;
    }
    let { verdict, differences } = compareRows(was, is, isModule);
    if (verdict === 'superseded') {
      result.sourceChanged.push(url);
      continue;
    }
    if (recorded.errorMessage !== current.errorMessage) {
      differences.push({ column: 'error_doc', path: 'message' });
    }
    let changed: IndexResultDifference[] = [];
    let undefinedShaped: IndexResultDifference[] = [];
    for (let difference of differences) {
      let { column, url: dep, code } = difference;
      if (column === 'deps' && dep && isModule(dep)) {
        let change = is.deps.includes(dep)
          ? ('added' as const)
          : ('dropped' as const);
        let key = `${change} ${dep}`;
        let entry = modules.get(key) ?? { module: dep, change, cards: 0 };
        entry.cards++;
        modules.set(key, entry);
      } else if (code === 'undefined-read') {
        undefinedShaped.push(difference);
      } else {
        changed.push(difference);
      }
    }
    if (changed.length > 0) {
      result.changed.push({ url, differences: changed });
    }
    if (undefinedShaped.length > 0) {
      result.undefinedShaped.push({ url, differences: undefinedShaped });
    }
    if (changed.length === 0 && undefinedShaped.length === 0) {
      result.same++;
    }
  }
  result.modules = [...modules.values()].sort(
    (a, b) =>
      a.change.localeCompare(b.change) || a.module.localeCompare(b.module),
  );
  return result;
}

// Compares one card's two rows. Both came from the browser indexer, which
// doesn't report `undefinedReads` or `unexpandedLinks`, so a second comparison
// names every field that differs as both: `compareIndexResults` then codes
// `undefined-read` and `loaded-link-spelling` on exactly the differences that
// have one of their shapes. In a search doc that shape is `{ id }` on both
// sides, the ids differing only by a `.json`, so data that isn't a link and
// changes that way is taken for one. The rows can't rule it out: a link inside
// an expanded card is in neither the row's links nor its deps.
function compareRows(
  was: BrowserIndexResult,
  is: BrowserIndexResult,
  isModule: (dep: string) => boolean,
) {
  let options = {
    // Nothing here knows which modules a definition reaches, so no module
    // difference is allowed as one that doesn't matter.
    staticImportGraph: new Set<string>(),
    isSchemaModule: () => true,
    isModule,
  };
  let { differences } = compareIndexResults(was, is, options);
  let undefinedReads = differences
    .filter((d) => !d.code)
    .flatMap(({ column, path }) => {
      let field = path.replace(/\[\d+\]/g, '');
      if (column === 'search_doc') {
        return [field];
      }
      return column === 'pristine_doc' && field.startsWith('data.attributes.')
        ? [field.slice('data.attributes.'.length)]
        : [];
    });
  let unexpandedLinks = differences
    .filter((d) => !d.code && d.column === 'search_doc')
    .flatMap(({ path }) =>
      path.endsWith('.id') ? [path.slice(0, -'.id'.length)] : [],
    );
  let { verdict, differences: coded } = compareIndexResults(
    was,
    { ...is, undefinedReads, unexpandedLinks },
    options,
  );
  // The browser spells a link by its target's id when the tab had loaded the
  // target, and as the card's file has it otherwise, so either row can hold
  // either spelling of one link.
  let respelled = new Set(
    [
      ...coded,
      ...compareIndexResults(is, { ...was, unexpandedLinks }, options)
        .differences,
    ]
      .filter((d) => d.code === 'loaded-link-spelling')
      .map((d) => `${d.column} ${d.path}`),
  );
  return {
    verdict,
    differences: coded.filter((d) => !respelled.has(`${d.column} ${d.path}`)),
  };
}

// Whether the comparison shows that no card changed. Module changes don't
// count against it. A card that wasn't indexed again does: its row is the
// recorded one, whether or not the change affects the card.
export function isUnchanged(comparison: IndexRowsComparison): boolean {
  return (
    comparison.reindexed === comparison.compared &&
    comparison.same === comparison.compared &&
    comparison.missing.length === 0 &&
    comparison.added.length === 0
  );
}

// The comparison as text: URLs, paths and codes, never a value from a card.
export function describeComparison(comparison: IndexRowsComparison): string {
  let { compared, reindexed, same } = comparison;
  let notReindexed = compared - reindexed - comparison.visitFailed.length;
  let list = (heading: string, lines: string[]) =>
    lines.length > 0 ? [``, `${heading}:`, ...lines.map((l) => `  ${l}`)] : [];
  let cards = (entries: CardDifferences[]) =>
    entries.flatMap(({ url, differences }) => [
      url,
      ...differences.map((d) => `  ${describeDifference(d)}`),
    ]);
  return [
    `${compared} cards compared, ${reindexed} of them re-indexed since the recording: ${same} the same`,
    ...(notReindexed > 0
      ? [
          `Not re-indexed since the recording: ${notReindexed}. This shows nothing about those cards. Reindex the whole realm, then compare again.`,
        ]
      : []),
    ...list(`Missing (${comparison.missing.length})`, comparison.missing),
    ...list(`New (${comparison.added.length})`, comparison.added),
    ...list(
      `Newly in error (${comparison.newlyInError.length})`,
      comparison.newlyInError.map(
        ({ url, error }) =>
          `${url} [${[error.status, error.code].filter(Boolean).join(' ')}]`,
      ),
    ),
    ...list(
      `No longer in error (${comparison.noLongerInError.length})`,
      comparison.noLongerInError,
    ),
    ...list(
      `Not compared, the card's own file changed (${comparison.sourceChanged.length})`,
      comparison.sourceChanged,
    ),
    ...list(
      `Not compared, the card's last index visit failed for the environment's reasons (${comparison.visitFailed.length})`,
      comparison.visitFailed,
    ),
    ...list(
      `Different (${comparison.changed.length})`,
      cards(comparison.changed),
    ),
    ...list(
      `To confirm, differences shaped like JavaScript's undefined read as null, ADR 069 §1.4 (${comparison.undefinedShaped.length})`,
      cards(comparison.undefinedShaped),
    ),
    ...list(
      `Modules cards started or stopped loading (${comparison.modules.length})`,
      comparison.modules.map(
        ({ module, change, cards }) => `${change} ${module} (${cards} cards)`,
      ),
    ),
  ].join('\n');
}
