import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import QUnit from 'qunit';
import {
  hasExecutableExtension,
  param,
  query,
  RealmPaths,
  rri,
  type Realm,
} from '@cardstack/runtime-common';
import { PACKAGES_FAKE_ORIGIN } from '@cardstack/runtime-common/host-package-names';
import type { ResolvedDefinition } from '@cardstack/runtime-common/definition-resolver/types';
import { compareVisits } from '@cardstack/runtime-common/helpers/row-parity';
import {
  describeDifference,
  errorKind,
  type AllowedDifferenceCode,
  type IndexResultDifference,
} from '@cardstack/runtime-common/index-runner/compare-index-results';
import type {
  IndexVisitFileRead,
  IndexVisitRenderResult,
} from '@cardstack/runtime-common/index-runner/visit-file';
import {
  staticImportGraph,
  type CardSource,
} from '@cardstack/runtime-common/node-indexer/index-deps';
import type { PgAdapter } from '@cardstack/postgres';
import { IndexVisits, type NodeVisitResult } from './index-visits.ts';

// Runs the row-parity comparison over the files of an indexing test's realm:
// both index visit producers visit each file, and what they give must agree.

// What the Node producer is known to get differently from the browser for a
// file.
export interface KnownGap {
  why: string;
  // Each difference as the comparison describes it, in the order it gives
  // them, with which indexer has a dep and the error each gave. For a card
  // whose definition the Node producer refuses, or a file whose extract it
  // can't make in full, that is the line for the refusal.
  differences: string[];
}

// For a card whose file has the name of its type's module, such as
// `home.json` beside `home.gts`. `module` is the module's URL without its
// extension.
export function sharesNameWithModule(module: string): KnownGap {
  return {
    why: 'the browser takes the module for the card itself and leaves it out of the deps, by which an edit to a module finds the cards to index again; Node has the dep',
    differences: [`deps (whole column) ${module}, only in Node`],
  };
}

export interface RealmRowParityOptions {
  // The files to compare, by path in the realm. Defaults to every file the
  // realm's index has a live row for.
  files?: string[];
  // By path in the realm. A gap whose differences change or go away fails the
  // test, so that the list only ever holds what is still different.
  knownGaps?: Record<string, KnownGap>;
  // The allowed differences each file is expected to have, by path in the
  // realm. `narrower-index-edge` isn't listed: `isRenderEdgeOnly` says
  // which modules may have it.
  expectedCodes?: Record<string, AllowedDifferenceCode[]>;
  // Whether Node keeps a module that is in the browser's deps to its render
  // edge alone by design, such as one that only templates use. Every other
  // module but the npm packages, which declare no types, must be in Node's deps
  // too. It must not ask the definition resolver: Node's deps come from it, so
  // a module that it misses would go unnoticed.
  isRenderEdgeOnly?: (file: string, dep: string) => boolean;
  // The links of each file, by path in the realm, that lead to a server that
  // never answers. Any other read that fails says nothing about the file, and
  // fails the test.
  unansweredLinks?: Record<string, string[]>;
}

interface IndexedRealm {
  realm: Realm;
  dbAdapter: PgAdapter;
}

// Adds a test that compares the realm the module's hooks set up.
export function testRowParity(
  indexedRealm: () => IndexedRealm,
  {
    write = {},
    ...options
  }: RealmRowParityOptions & {
    // Files to write to the realm first, for a fixture that has no cards.
    write?: Record<string, string>;
  } = {},
): void {
  QUnit.test(
    'both indexers give the same rows for the fixture',
    async function (assert) {
      assert.timeout(300_000);
      let { realm } = indexedRealm();
      for (let [file, content] of Object.entries(write)) {
        await realm.write(file, content);
      }
      await realm.indexing();
      await assertRealmRowParity(assert, indexedRealm(), options);
    },
  );
}

// Compares the realm as it is now, with its index settled.
export async function assertRealmRowParity(
  assert: Assert,
  indexedRealm: IndexedRealm,
  {
    files: givenFiles,
    knownGaps = {},
    expectedCodes = {},
    isRenderEdgeOnly = () => false,
    unansweredLinks = {},
  }: RealmRowParityOptions = {},
): Promise<void> {
  let { realm } = indexedRealm;
  let visits = await IndexVisits.of(indexedRealm);
  let indexedFiles = await indexedFilesOf(indexedRealm);
  let files = givenFiles ?? indexedFiles;
  let unknown = [knownGaps, expectedCodes, unansweredLinks]
    .flatMap((byFile) => Object.keys(byFile))
    .filter((file) => !files.includes(file));
  if (files.length === 0 || unknown.length > 0) {
    throw new Error(
      `row parity: compares no ${unknown.join(', ') || 'files'} of ${realm.url}`,
    );
  }
  let realmFiles = [...new Set([...indexedFiles, ...files])];

  // Both producers are given the same read of each file.
  let reads = new Map<string, IndexVisitFileRead>();
  for (let file of realmFiles) {
    reads.set(file, await visits.read(file));
  }
  let browser = await visits.browserProducer();
  // The first visit in a tab records the platform modules that load for it, and
  // the next ones don't.
  await visits.visit(browser, files[0], { fileRead: reads.get(files[0])! });
  let browserVisits = new Map<string, IndexVisitRenderResult>();
  for (let file of files) {
    browserVisits.set(
      file,
      await visits.visit(browser, file, { fileRead: reads.get(file)! }),
    );
  }

  let { virtualNetwork } = realm;
  let paths = new RealmPaths(new URL(realm.url));
  let canonicalURL = (file: string): string =>
    virtualNetwork.unresolveURL(paths.fileURL(file).href);
  let definitions = visits.definitions.definitionsFor(visits.ownerUserId);
  let cards = new Map<string, CardSource>();
  for (let [file, { parsedCardResource: resource }] of reads) {
    if (resource) {
      cards.set(canonicalURL(file), {
        id: rri(canonicalURL(file).replace(/\.json$/, '')),
        resource,
        async lookupDefinition(codeRef): Promise<ResolvedDefinition> {
          let read = await definitions.lookup(codeRef);
          if ('error' in read) {
            throw new Error(read.error.message);
          }
          return read.definition;
        },
      });
    }
  }
  let graph = visits.moduleGraph();
  let importGraph = await staticImportGraph(
    [...cards.values()],
    realmFiles.map(canonicalURL),
    graph,
  );
  let notModules = new Set(
    realmFiles
      .filter((file) => !hasExecutableExtension(file))
      .map(canonicalURL),
  );

  await visits.withLinks(async (links) => {
    // One producer visits them all, so that what it keeps from one visit to
    // the next is compared too.
    let producer = visits.nodeProducer();
    for (let file of files) {
      let browserVisit = browserVisits.get(file)!;
      let nodeVisit = await visits.visitInNode(producer, file, links, {
        fileRead: reads.get(file)!,
      });
      dump(file, { browser: browserVisit, node: nodeVisit });
      let { rejected, fileRejected } = nodeVisit;
      let { differences } = compareVisits(
        rejected ? withoutCard(browserVisit) : browserVisit,
        rejected ? withoutCard(nodeVisit) : nodeVisit,
        {
          staticImportGraph: importGraph,
          isModule: (dep) => !notModules.has(dep),
          isSchemaModule: (dep) =>
            !dep.startsWith(PACKAGES_FAKE_ORIGIN) &&
            !isRenderEdgeOnly(file, dep),
          unresolveURL: (url) => virtualNetwork.unresolveURL(url),
        },
      );
      let codes = new Set(
        differences.flatMap(({ code }) =>
          code && code !== 'narrower-index-edge' ? [code] : [],
        ),
      );
      let gap = knownGaps[file];
      assert.deepEqual(
        {
          differences: [
            ...refusal('card', rejected),
            ...refusal('file extract', fileRejected),
            ...differences
              .filter(({ code }) => !code)
              .map((difference) =>
                lineFor(difference, browserVisit, nodeVisit),
              ),
          ],
          allowed: [...codes].sort(),
        },
        {
          differences: gap?.differences ?? [],
          allowed: [...(expectedCodes[file] ?? [])].sort(),
        },
        `${file}: ${gap ? `a known gap: ${gap.why}` : 'both indexers agree'}`,
      );
      // None of these says anything about the file, and each leaves a result
      // that can't be compared, but for a link that no indexer can follow.
      let { timedOut, supersededReads = [], failedReads = [] } = nodeVisit;
      assert.deepEqual(
        { timedOut, supersededReads, failedReads },
        {
          timedOut: undefined,
          supersededReads: [],
          failedReads: unansweredLinks[file] ?? [],
        },
        `${file}: the Node visit read everything it needed`,
      );
    }
  });
}

// Writes what each indexer gave for a file under the directory that
// `ROW_PARITY_DUMP` names. A difference is reported by its path alone, and this
// is where to read the two values.
function dump(
  file: string,
  visits: Record<'browser' | 'node', IndexVisitRenderResult>,
): void {
  let dir = process.env.ROW_PARITY_DUMP;
  if (!dir) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  for (let [indexer, visit] of Object.entries(visits)) {
    writeFileSync(
      join(dir, `${file.replaceAll('/', '__')}.${indexer}.json`),
      JSON.stringify(visit, null, 2),
    );
  }
}

function refusal(
  what: string,
  refused: { reasons: string[] } | undefined,
): string[] {
  return refused ? [`${what} refused: ${refused.reasons.join(', ')}`] : [];
}

// The visit's file half, which a refused definition doesn't affect.
function withoutCard<T extends IndexVisitRenderResult | NodeVisitResult>(
  visit: T,
): T {
  return { ...visit, card: undefined, pageUnusableError: undefined };
}

// A difference as text that also pins which indexer has a dep and what error
// each gave, so that a listed gap can't turn into another one unnoticed.
function lineFor(
  difference: IndexResultDifference,
  browser: IndexVisitRenderResult,
  node: IndexVisitRenderResult,
): string {
  let line = describeDifference(difference);
  let [inBrowser, inNode] = [browser, node].map((visit) =>
    resultOf(visit, difference.row),
  );
  switch (difference.column) {
    case 'deps':
    case 'relationship_deps':
      return `${line}, only in ${inBrowser.deps.includes(difference.url!) ? 'the browser' : 'Node'}`;
    case 'error_doc':
      return `${line}, browser: ${inBrowser.error}, Node: ${inNode.error}`;
    default:
      return line;
  }
}

function resultOf(
  { card, pageUnusableError, fileExtract }: IndexVisitRenderResult,
  row: IndexResultDifference['row'],
): { deps: string[]; error: string } {
  let error =
    row === 'file'
      ? fileExtract?.error
      : (card?.error ?? (card ? undefined : pageUnusableError));
  let deps =
    row === 'file' ? fileExtract?.deps : error ? error.error.deps : card?.deps;
  return {
    deps: deps ?? [],
    error: error
      ? Object.values(errorKind(error.type, error.error)).join(' ')
      : 'none',
  };
}

async function indexedFilesOf({
  realm,
  dbAdapter,
}: IndexedRealm): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT DISTINCT url FROM boxel_index
     WHERE is_deleted IS NOT TRUE AND realm_url =`,
    param(realm.url),
    `ORDER BY url`,
  ])) as { url: string }[];
  let paths = new RealmPaths(new URL(realm.url));
  return rows.map(({ url }) => paths.local(new URL(url)));
}
