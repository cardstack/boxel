#!/usr/bin/env node
// Counts which `@cardstack/boxel-ui/*` exports, component knobs and listed
// component arguments realm code relies on. Prints counts only: no realm
// URLs, usernames or file paths, except catalog paths with --catalog-files.
// A few names in the output come from realm code, not boxel-ui (exports
// boxel-ui lacks, marked †, deep import paths, spec refs) and are printed as
// written; read them before posting the output anywhere.
//
// Against production, run it through `run.sh` (or `mise run
// measure-boxel-ui-usage`), which opens the tunnels and feeds it the
// database rows. Against checkouts on this machine:
//
//   node scripts/measure-boxel-ui-usage/measure.mts --local catalog=packages/catalog/contents
//
// Options:
//   --local <group>=<dir>  read a directory as one realm (repeatable);
//                          group is user, published or catalog
//   --fs-url <url>         walk realms on the EFS file browser at this URL
//   --registry <file>      realm_registry rows (url, kind, disk_id)
//   --cache <file>         module_transpile_cache rows (realm_url,
//                          canonical_path, body)
//   --spec-refs <file>     boxel_index rows (realm_url, ref module, ref name)
//   --boxel-ui-src <dir>   boxel-ui's src, for the inventory
//   --knob-snapshot <file> each knob's owning component, kept as components
//                          leave boxel-ui (default: knob-snapshot.json, with
//                          the default --boxel-ui-src only)
//   --inventory            print the inventory and exit
//   --catalog-files        list the catalog files behind each catalog count
//   --json                 print JSON instead of Markdown
//   --concurrency <n>      parallel requests to the file browser (default 8)
//
// Each database file is psql output: first the connection's sanity check
// (`claude_readonly_user|t`), then `COPY … TO STDOUT` text rows.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  analyzeModule,
  boxelUiPath,
  exportKey,
  mergeUsage,
  type ModuleUsage,
} from './analyze.mts';
import {
  ARGS_TO_DROP,
  buildInventory,
  type Inventory,
  KNOB_SNAPSHOT,
  readKnobSnapshot,
} from './inventory.mts';
import { readCopyRows } from './psql.mts';

const GROUPS = ['user', 'published', 'catalog'] as const;
type Group = (typeof GROUPS)[number];

const SOURCE_FILE = /\.(gts|gjs|ts|js|css)$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
// The most entries Caddy lists by default. It doesn't say when it stops there.
const MAX_LISTED_ENTRIES = 10_000;

// Whether a walk reads this realm-relative path: the walk skips dot
// directories and node_modules, and reads only source files.
function walkReads(path: string) {
  let segments = path.split('/');
  return (
    SOURCE_FILE.test(path) &&
    !segments.some((s) => s.startsWith('.') || s === 'node_modules')
  );
}

// label -> rows read from that stream
const streamRows = new Map<string, number>();

const DEFAULT_BOXEL_UI_SRC = join(
  import.meta.dirname,
  '..',
  '..',
  'packages',
  'boxel-ui',
  'src',
);

let { values: options } = parseArgs({
  options: {
    local: { type: 'string', multiple: true, default: [] },
    'fs-url': { type: 'string' },
    registry: { type: 'string' },
    cache: { type: 'string' },
    'spec-refs': { type: 'string' },
    'boxel-ui-src': { type: 'string', default: DEFAULT_BOXEL_UI_SRC },
    'knob-snapshot': { type: 'string' },
    inventory: { type: 'boolean', default: false },
    'catalog-files': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '8' },
  },
});

function progress(message: string) {
  process.stderr.write(`${message}\n`);
}

// ---------------------------------------------------------------------------
// Tallies

interface Tally {
  modules: number;
  // modules read only from a cache row whose file is gone from a fully
  // walked realm, most likely deleted or renamed
  stale: number;
  realms: Set<number>;
  files?: Set<string>;
}

// group -> category -> key -> variant -> tally
type Tallies = Map<Group, Map<string, Map<string, Map<string, Tally>>>>;

let tallies: Tallies = new Map(GROUPS.map((g) => [g, new Map()]));

function count(
  group: Group,
  category: string,
  key: string,
  variant: string,
  realm: number,
  file: string | undefined,
  stale = false,
) {
  let byCategory = tallies.get(group)!;
  let byKey = byCategory.get(category) ?? new Map();
  byCategory.set(category, byKey);
  let byVariant = byKey.get(key) ?? new Map();
  byKey.set(key, byVariant);
  let tally: Tally = byVariant.get(variant) ?? {
    modules: 0,
    stale: 0,
    realms: new Set(),
  };
  byVariant.set(variant, tally);
  tally.modules++;
  if (stale) {
    tally.stale++;
  }
  tally.realms.add(realm);
  if (group === 'catalog' && options['catalog-files'] && file) {
    (tally.files ??= new Set()).add(file);
  }
}

// Copies: for each component whose knobs a module sets, the realms behind each
// distinct module text and each distinct set of knob values. Only the number
// of groups and the size of the largest one are reported.
interface Copies {
  texts: Map<string, Set<number>>;
  settings: Map<string, Set<number>>;
}

let copies = new Map<Group, Map<string, Copies>>(
  GROUPS.map((g) => [g, new Map()]),
);

function addCopy(
  group: Group,
  folder: string,
  realm: number,
  text: string,
  setting: string,
) {
  let byFolder = copies.get(group)!;
  let entry = byFolder.get(folder) ?? { texts: new Map(), settings: new Map() };
  byFolder.set(folder, entry);
  for (let [map, key] of [
    [entry.texts, text],
    [entry.settings, setting],
  ] as const) {
    let set = map.get(key) ?? new Set();
    map.set(key, set);
    set.add(realm);
  }
}

function copySummary(map: Map<string, Set<number>> | undefined) {
  if (!map?.size) {
    return undefined;
  }
  return {
    distinct: map.size,
    largestRealms: Math.max(...[...map.values()].map((r) => r.size)),
  };
}

function tally(group: Group, category: string, key: string, variant: string) {
  return tallies.get(group)!.get(category)?.get(key)?.get(variant);
}

const RUNTIME_KINDS = new Set(['value', 'reexport', 'namespace', 'all']);

function countModule(
  inventory: Inventory,
  group: Group,
  realm: number,
  file: string,
  usage: ModuleUsage,
  stale: boolean,
) {
  let add = (category: string, key: string, variant: string) =>
    count(group, category, key, variant, realm, file, stale);
  for (let path of usage.paths) {
    add('path', path || '(package root)', 'modules');
  }
  for (let [key, kinds] of usage.exports) {
    let runtime = [...kinds].some((k) => RUNTIME_KINDS.has(k));
    add('export', key, runtime ? 'runtime' : 'type-only');
  }
  let folders = new Set<string>();
  for (let [knob, uses] of usage.knobs) {
    for (let use of uses) {
      add('knob', knob, use);
    }
    if (uses.has('set')) {
      for (let folder of inventory.knobs.get(knob) ?? []) {
        folders.add(folder);
      }
    }
  }
  for (let folder of folders) {
    add('component', folder, 'set');
    let setting = [...usage.knobValues]
      .filter(([knob]) => inventory.knobs.get(knob)?.includes(folder))
      .map(([knob, values]) => `${knob}: ${[...values].sort().join(' | ')}`)
      .sort()
      .join('; ');
    addCopy(group, folder, realm, usage.contentHash, setting);
  }
  for (let [arg, values] of usage.args) {
    add('arg', arg, 'any');
    for (let value of values) {
      add('arg', arg, value);
    }
  }
}

function usesBoxelUi(usage: ModuleUsage) {
  return usage.paths.size > 0 || usage.knobs.size > 0;
}

// What a module's file and its cached copy can both show: runtime exports
// (the compiler erases types), knob uses and listed arguments.
function comparableUses(usage: ModuleUsage): Set<string> {
  return new Set([
    ...[...usage.exports]
      .filter(([, kinds]) => [...kinds].some((k) => RUNTIME_KINDS.has(k)))
      .map(([key]) => `export ${key}`),
    ...[...usage.knobs].flatMap(([knob, uses]) =>
      [...uses].map((use) => `knob ${knob} ${use}`),
    ),
    ...[...usage.args.keys()].map((arg) => `arg ${arg}`),
  ]);
}

// ---------------------------------------------------------------------------
// Realms

interface Realm {
  id: number;
  group: Group;
  url?: string;
  diskPath?: string;
  // relative path -> usage, from files
  files: Map<string, ModuleUsage>;
  // relative path -> usage, from the transpile cache
  cached: Map<string, ModuleUsage>;
  walked: boolean;
  // directories the file browser wouldn't list
  unlistable: number;
  // a directory or file the walk couldn't read, a directory listing that may
  // be cut off, or a file it skipped or couldn't analyze, so a module missing
  // from `files` may still be there
  incomplete: boolean;
}

let realms: Realm[] = [];
let realmsByUrl = new Map<string, Realm>();
let excludedRealmUrls = new Set<string>();
let stats = {
  fetchErrors: 0,
  walkErrors: 0,
  analyzeErrors: 0,
  errorKinds: new Map<string, number>(),
  skippedLarge: 0,
  missingRealmDirs: 0,
  cacheRowsUnregistered: 0,
  cacheRowsExcluded: 0,
  specRowsUnregistered: 0,
  specRowsExcluded: 0,
  cacheRowsOutsideRealm: 0,
  bootstrap: new Map<string, string>(),
};

function normalizeRealmUrl(url: string) {
  return url.endsWith('/') ? url : `${url}/`;
}

function addRealm(group: Group, url?: string, diskPath?: string): Realm {
  let realm: Realm = {
    id: realms.length,
    group,
    url,
    diskPath,
    files: new Map(),
    cached: new Map(),
    walked: false,
    unlistable: 0,
    incomplete: false,
  };
  realms.push(realm);
  if (url) {
    realmsByUrl.set(normalizeRealmUrl(url), realm);
  }
  return realm;
}

// Bootstrap realms count by their directory: the catalog ones are reported
// as catalog, the submission realm holds user listings, and the rest are
// built from repos (a repo search covers them) or experimental.
function bootstrapGroup(name: string): Group | undefined {
  if (name === 'catalog' || name === 'legacy-catalog') {
    return 'catalog';
  }
  if (name === 'submissions') {
    return 'user';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// psql output

async function readStream(
  file: string,
  label: string,
  onRow: (fields: (string | null)[]) => void,
) {
  let rows = await readCopyRows(file, label, onRow);
  progress(`${label}: ${rows} rows`);
  streamRows.set(label, rows);
}

// ---------------------------------------------------------------------------
// The EFS file browser (Caddy, JSON listings)

class Pool {
  #active = 0;
  #queue: (() => void)[] = [];
  #limit: number;
  constructor(limit: number) {
    this.#limit = limit;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#limit) {
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    }
    this.#active++;
    try {
      return await fn();
    } finally {
      this.#active--;
      this.#queue.shift()?.();
    }
  }
}

interface Listing {
  name: string;
  size: number;
  is_dir: boolean;
}

// Fetches a body, retrying a failed request or a body cut off mid-transfer.
async function fetchText(
  url: string,
  init?: RequestInit,
  onMissing?: () => void,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      let response = await fetch(url, init);
      if (response.status === 404) {
        await response.body?.cancel();
        onMissing?.();
        return undefined;
      }
      if (response.ok) {
        return await response.text();
      }
      await response.body?.cancel();
      if (attempt === 3) {
        noteError({ name: `http/${response.status}` });
      }
    } catch (error) {
      if (attempt === 3) {
        noteError(error);
      }
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  stats.fetchErrors++;
  return undefined;
}

// Records an error by kind only; messages can quote paths or content.
function noteError(error: unknown) {
  let e = error as { name?: string; cause?: { code?: string } };
  let kind = `${e?.name ?? typeof error}${e?.cause?.code ? `/${e.cause.code}` : ''}`;
  stats.errorKinds.set(kind, (stats.errorKinds.get(kind) ?? 0) + 1);
}

function encodePath(path: string) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function walkRemote(
  inventory: Inventory,
  pool: Pool,
  fsUrl: string,
  realm: Realm,
  dir = '',
): Promise<void> {
  let listing = await pool.run(() =>
    fetchText(
      `${fsUrl}/${encodePath(`${realm.diskPath}${dir}`)}`,
      { headers: { Accept: 'application/json' } },
      () => {
        if (dir === '') {
          stats.missingRealmDirs++;
        }
      },
    ),
  );
  if (listing === undefined) {
    realm.incomplete = true;
    return;
  }
  // The file browser serves a directory's index.html in place of its
  // listing, so such a directory can't be walked.
  let entries: Listing[];
  try {
    // an empty directory lists as `null`
    entries = (JSON.parse(listing) as Listing[] | null) ?? [];
  } catch {
    realm.unlistable++;
    realm.incomplete = true;
    return;
  }
  realm.walked = true;
  if (entries.length >= MAX_LISTED_ENTRIES) {
    realm.incomplete = true;
  }
  let work: Promise<void>[] = [];
  for (let entry of entries) {
    let name = entry.name.replace(/\/$/, '');
    if (name.startsWith('.') || name === 'node_modules') {
      continue;
    }
    let path = `${dir}${name}`;
    if (entry.is_dir) {
      work.push(walkRemote(inventory, pool, fsUrl, realm, `${path}/`));
      continue;
    }
    if (!SOURCE_FILE.test(name)) {
      continue;
    }
    if (entry.size > MAX_FILE_BYTES) {
      stats.skippedLarge++;
      realm.incomplete = true;
      continue;
    }
    work.push(
      pool.run(async () => {
        let text = await fetchText(
          `${fsUrl}/${encodePath(`${realm.diskPath}${path}`)}`,
        );
        if (text === undefined) {
          realm.incomplete = true;
          return;
        }
        try {
          realm.files.set(path, analyzeModule(text, path, inventory, 'source'));
        } catch (error) {
          noteError(error);
          stats.analyzeErrors++;
          realm.incomplete = true;
        }
      }),
    );
  }
  // Wait for every subdirectory and file, even when one fails, so nothing
  // is still landing after the counts are taken.
  for (let result of await Promise.allSettled(work)) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

function walkLocal(
  inventory: Inventory,
  realm: Realm,
  root: string,
  dir = root,
) {
  realm.walked = true;
  for (let entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') {
      continue;
    }
    let full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkLocal(inventory, realm, root, full);
    } else if (SOURCE_FILE.test(entry.name)) {
      let path = relative(root, full);
      try {
        if (statSync(full).size > MAX_FILE_BYTES) {
          stats.skippedLarge++;
          realm.incomplete = true;
          continue;
        }
        realm.files.set(
          path,
          analyzeModule(readFileSync(full, 'utf8'), path, inventory, 'source'),
        );
      } catch (error) {
        noteError(error);
        stats.analyzeErrors++;
        realm.incomplete = true;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Report

function cell(t: Tally | undefined) {
  if (!t || t.modules === 0) {
    return '–';
  }
  let base = `${t.modules} (${t.realms.size})`;
  return t.stale ? `${base}, ${t.stale} stale` : base;
}

function realmCount(
  group: Group,
  category: string,
  key: string,
  variant: string,
) {
  return tally(group, category, key, variant)?.realms.size ?? 0;
}

function table(header: string[], rows: string[][]): string {
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

function keysOf(category: string): Set<string> {
  let keys = new Set<string>();
  for (let group of GROUPS) {
    for (let key of tallies.get(group)!.get(category)?.keys() ?? []) {
      keys.add(key);
    }
  }
  return keys;
}

function catalogFiles(category: string, key: string, variant: string): string {
  let files = tally('catalog', category, key, variant)?.files;
  return files ? [...files].sort().join(', ') : '';
}

function byUserThenPublished(category: string, variant: string) {
  return (a: string, b: string) =>
    realmCount('user', category, b, variant) -
      realmCount('user', category, a, variant) ||
    realmCount('published', category, b, variant) -
      realmCount('published', category, a, variant) ||
    a.localeCompare(b);
}

// What the run read and what it couldn't, so a partial run shows in the report.
function runSummary(): [string, string][] {
  return [
    // in a fixed order, not the order the streams finished
    ...[...streamRows]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([label, rows]) => [`${label} rows`, String(rows)] as [string, string],
      ),
    ['file fetches that failed after retries', String(stats.fetchErrors)],
    ['realms whose walk failed partway', String(stats.walkErrors)],
    ["realms whose directory wasn't found", String(stats.missingRealmDirs)],
    ['modules that failed analysis', String(stats.analyzeErrors)],
    [
      'error kinds',
      [...stats.errorKinds].map(([k, n]) => `${k}=${n}`).join(', ') || 'none',
    ],
    [`files over ${MAX_FILE_BYTES} bytes skipped`, String(stats.skippedLarge)],
    ['cache rows from excluded realms', String(stats.cacheRowsExcluded)],
    [
      'cache rows from realms not in the registry',
      String(stats.cacheRowsUnregistered),
    ],
    [
      "cache rows whose path isn't under their realm",
      String(stats.cacheRowsOutsideRealm),
    ],
    ['spec rows from excluded realms', String(stats.specRowsExcluded)],
    [
      'spec rows from realms not in the registry',
      String(stats.specRowsUnregistered),
    ],
  ];
}

function report(inventory: Inventory, coverage: string[][]): string {
  let out: string[] = [];
  let withFiles = options['catalog-files'];
  out.push('# boxel-ui usage in realm code', '');
  out.push(
    "Each cell is `modules (realms)`. User realms include the submissions realm; catalog is catalog and legacy-catalog. A module counts what its file or its cached compiled form shows; the compiled form has no type-only imports. `, n stale` says how many of a cell's modules come only from a cached module whose file is gone from a realm the walk read in full: most likely deleted or renamed, so a count made only of those is likely stale. A file content-tag can't split counts its boxel-ui imports, each value import as a runtime one since its uses can't be read, and its knobs, along with what its cached module shows, most likely compiled from an earlier version of it. In such a file a knob set or read in a JS comment counts too, the arguments it passes are read only from its cached module, and some `import('…')`s are missed, such as one after a `//` on the same line.",
    '',
  );
  out.push('## Coverage', '', table(['', ...GROUPS], coverage), '');
  out.push(table(['run', ''], runSummary()), '');

  // paths
  let paths = [...keysOf('path')].sort(byUserThenPublished('path', 'modules'));
  out.push('## Import paths', '');
  out.push(
    table(
      ['path', ...GROUPS, ...(withFiles ? ['catalog files'] : [])],
      paths.map((p) => [
        `\`${p}\``,
        ...GROUPS.map((g) => cell(tally(g, 'path', p, 'modules'))),
        ...(withFiles ? [catalogFiles('path', p, 'modules')] : []),
      ]),
    ),
    '',
  );

  // exports
  let inventoryKeys = new Set<string>();
  for (let [entry, names] of inventory.exports) {
    for (let name of names.keys()) {
      inventoryKeys.add(`${entry}#${name}`);
    }
  }
  let usedExports = [...keysOf('export')].sort(
    byUserThenPublished('export', 'runtime'),
  );
  // entry export -> the deep module it shares with another name
  let sharedModuleOf = new Map<string, string>();
  for (let [deep, keys] of inventory.sharedDeep) {
    for (let key of keys) {
      sharedModuleOf.set(key, deep);
    }
  }
  let exportLabel = (key: string) => {
    let names = inventory.sharedDeep.get(key);
    if (names) {
      return `\`${key}\` (the module behind ${names.map((n) => `\`${n}\``).join(', ')})`;
    }
    let mark =
      inventoryKeys.has(key) || key.endsWith('#*')
        ? sharedModuleOf.has(key)
          ? ' §'
          : ''
        : ' †';
    return `\`${key}\`${mark}`;
  };
  let deepUsed = (deep: string) =>
    (['user', 'published'] as const).some(
      (g) =>
        tally(g, 'export', deep, 'runtime') ||
        tally(g, 'export', deep, 'type-only'),
    );
  out.push('## Exports', '');
  out.push(
    "Runtime counts value imports, re-exports, namespace member use and `export *`; type-only counts modules that import the name only as a type. A name not in the current inventory is marked †. A name marked § is one module exported under more than one name: an import from its deep path uses none of the names, so it counts on the module's own row, not toward any of them.",
    '',
  );
  out.push(
    table(
      [
        'export',
        ...GROUPS.flatMap((g) => [`${g} runtime`, `${g} type-only`]),
        ...(withFiles ? ['catalog files'] : []),
      ],
      usedExports.map((key) => [
        exportLabel(key),
        ...GROUPS.flatMap((g) => [
          cell(tally(g, 'export', key, 'runtime')),
          cell(tally(g, 'export', key, 'type-only')),
        ]),
        ...(withFiles
          ? [
              [
                catalogFiles('export', key, 'runtime'),
                catalogFiles('export', key, 'type-only'),
              ]
                .filter(Boolean)
                .join(', '),
            ]
          : []),
      ]),
    ),
    '',
  );
  let unused = [...inventoryKeys].filter(
    (key) =>
      !tally('user', 'export', key, 'runtime') &&
      !tally('user', 'export', key, 'type-only') &&
      !tally('published', 'export', key, 'runtime') &&
      !tally('published', 'export', key, 'type-only'),
  );
  // A deep module some module uses whole (`import * as`, `export *`, a
  // dynamic import) reaches the entry exports it backs, and only those.
  let withoutIndex = (path: string) => path.replace(/\/index$/, '');
  let wholeDeep = new Set(
    (['user', 'published'] as const)
      .flatMap((g) =>
        [...(tallies.get(g)!.get('export')?.keys() ?? [])].filter(
          (key) => key.endsWith('#*') && tally(g, 'export', key, 'runtime'),
        ),
      )
      .map((key) => withoutIndex(key.slice(0, -2)))
      .filter((path) => !inventory.exports.has(path)),
  );
  let deepModulesOf = new Map<string, string[]>();
  for (let [source, keys] of [
    ...[...inventory.deepToEntry].map(([s, k]) => [s, [k]] as const),
    ...inventory.sharedDeep,
  ]) {
    let path = withoutIndex(source.slice(0, source.lastIndexOf('#')));
    for (let key of keys) {
      deepModulesOf.set(key, [...(deepModulesOf.get(key) ?? []), path]);
    }
  }
  out.push(
    `### Exports no user or published module imports (${unused.length})`,
    '',
    ...[...inventory.exports.keys()].map((entry) => {
      let names = unused
        .filter((k) => k.startsWith(`${entry}#`))
        .sort()
        .map((k) => {
          let deep = sharedModuleOf.get(k);
          let name = k.slice(entry.length + 1);
          let usedWhole = deepModulesOf
            .get(k)
            ?.find((path) => wholeDeep.has(path));
          return deep && deepUsed(deep)
            ? `${name} (§ its module is imported as \`${deep}\`)`
            : usedWhole
              ? `${name} (its module \`${usedWhole}\` is used whole)`
              : name;
        });
      // `export *`, a dynamic import or a namespace used as a whole can
      // reach any of the entry's exports
      let whole = (['user', 'published'] as const).some((g) =>
        tally(g, 'export', `${entry}#*`, 'runtime'),
      );
      return `- \`${entry}\`: ${names.length ? names.join(', ') : 'none'}${
        whole && names.length
          ? ' (but some module uses the whole entry, so any of these may be reached)'
          : ''
      }`;
    }),
    '',
  );

  // knobs, by component
  let folders = new Map<string, string[]>();
  for (let [knob, owners] of inventory.knobs) {
    for (let folder of owners) {
      folders.set(folder, [...(folders.get(folder) ?? []), knob]);
    }
  }
  out.push('## Knobs by component', '');
  out.push(
    "A component's knobs are the `--boxel-*` names its folder uses that the shared stylesheets don't declare, plus those the stylesheets declare under a component's name, such as `--boxel-button-border-color`. A module counts when it sets any of them.",
    '',
  );
  out.push(
    table(
      ['component', 'knobs', ...GROUPS.map((g) => `${g} set`)],
      [...folders.keys()]
        .sort(byUserThenPublished('component', 'set'))
        .map((folder) => [
          folder,
          String(folders.get(folder)!.length),
          ...GROUPS.map((g) => cell(tally(g, 'component', folder, 'set'))),
        ]),
    ),
    '',
  );

  out.push('## Copies among modules that set knobs', '');
  out.push(
    'For each component, how many distinct template texts (whitespace aside; the whole module text when it has no template) and distinct sets of knob values lie behind the modules that set its knobs, and how many realms share the most common one. Many realms behind one text or one setting point to a copied template.',
    '',
  );
  let copyCell = (summary: ReturnType<typeof copySummary>) =>
    summary ? `${summary.distinct} (${summary.largestRealms})` : '–';
  out.push(
    table(
      ['component', ...GROUPS.flatMap((g) => [`${g} texts`, `${g} settings`])],
      [...folders.keys()]
        .filter((folder) => GROUPS.some((g) => copies.get(g)!.has(folder)))
        .sort(byUserThenPublished('component', 'set'))
        .map((folder) => [
          folder,
          ...GROUPS.flatMap((g) => {
            let entry = copies.get(g)!.get(folder);
            return [
              copyCell(copySummary(entry?.texts)),
              copyCell(copySummary(entry?.settings)),
            ];
          }),
        ]),
    ),
    '',
    'Each cell is `distinct (realms sharing the most common one)`.',
    '',
  );

  let usedKnobs = [...keysOf('knob')].sort(byUserThenPublished('knob', 'set'));
  out.push('## Knobs', '');
  out.push(
    'Set counts declarations (`--x: …`, `cssVar`/`setCssVar` hash keys in templates, quoted names in JS); read counts `var(--x)`.',
    '',
  );
  out.push(
    table(
      [
        'knob',
        'component',
        ...GROUPS.flatMap((g) => [`${g} set`, `${g} read`]),
        ...(withFiles ? ['catalog files'] : []),
      ],
      usedKnobs.map((knob) => [
        `\`${knob}\``,
        (inventory.knobs.get(knob) ?? []).join(', '),
        ...GROUPS.flatMap((g) => [
          cell(tally(g, 'knob', knob, 'set')),
          cell(tally(g, 'knob', knob, 'read')),
        ]),
        ...(withFiles
          ? [
              [
                catalogFiles('knob', knob, 'set'),
                catalogFiles('knob', knob, 'read'),
              ]
                .filter(Boolean)
                .join(', '),
            ]
          : []),
      ]),
    ),
    '',
  );
  let unsetKnobs = [...inventory.knobs.keys()].filter(
    (k) =>
      !tally('user', 'knob', k, 'set') && !tally('published', 'knob', k, 'set'),
  );
  out.push(
    `### Knobs no user or published module sets (${unsetKnobs.length} of ${inventory.knobs.size})`,
    '',
    ...[...folders.keys()].sort().map((folder) => {
      let names = folders.get(folder)!.filter((k) => unsetKnobs.includes(k));
      return `- ${folder}: ${names.length ? names.map((n) => `\`${n}\``).join(', ') : 'none'}`;
    }),
    '',
  );

  // arguments
  out.push('## Arguments', '');
  out.push(
    'Counted where a template passes the argument, as an angle-bracket element, to the boxel-ui export or a name it was imported as; `{{#let}}` aliases, the `component` helper and curly invocations are not followed. `empty` is a bare argument, and `compiled` means only the wire format was there to read: the argument is named somewhere in a module that imports the export, not necessarily passed to it.',
    '',
  );
  let argVariants = [
    'any',
    'true',
    'false',
    'empty',
    'text',
    'dynamic',
    'compiled',
  ];
  out.push(
    table(
      [
        'argument',
        'passed as',
        ...GROUPS,
        ...(withFiles ? ['catalog files'] : []),
      ],
      ARGS_TO_DROP.flatMap((target) => {
        let key = `${target.entry}#${target.name} ${target.arg}`;
        return argVariants.map((variant) => [
          variant === 'any' ? `\`${target.name} ${target.arg}\`` : '',
          variant === 'any' ? 'any value' : variant,
          ...GROUPS.map((g) => cell(tally(g, 'arg', key, variant))),
          ...(withFiles ? [catalogFiles('arg', key, variant)] : []),
        ]);
      }),
    ),
    '',
  );

  // spec refs
  let specKeys = [...keysOf('spec')].sort(
    byUserThenPublished('spec', 'instances'),
  );
  out.push('## Instances whose `ref` points at boxel-ui', '');
  out.push(
    'Instances (mostly Spec cards) whose `ref.module` names a boxel-ui module.',
    '',
  );
  out.push(
    specKeys.length
      ? table(
          ['ref', ...GROUPS],
          specKeys.map((key) => [
            exportLabel(key),
            ...GROUPS.map((g) => cell(tally(g, 'spec', key, 'instances'))),
          ]),
        )
      : 'None found, or no index rows were read.',
    '',
  );
  return out.join('\n');
}

function jsonReport(inventory: Inventory, coverage: string[][]) {
  let result: Record<string, unknown> = {
    coverage,
    run: Object.fromEntries(runSummary()),
  };
  for (let group of GROUPS) {
    let byCategory: Record<string, unknown> = {};
    for (let [category, keys] of tallies.get(group)!) {
      let byKey: Record<string, unknown> = {};
      for (let [key, variants] of keys) {
        let byVariant: Record<string, unknown> = {};
        for (let [variant, t] of variants) {
          byVariant[variant] = {
            modules: t.modules,
            ...(t.stale ? { staleModules: t.stale } : {}),
            realms: t.realms.size,
            ...(t.files ? { files: [...t.files].sort() } : {}),
          };
        }
        byKey[key] = byVariant;
      }
      byCategory[category] = byKey;
    }
    result[group] = byCategory;
  }
  result.copies = Object.fromEntries(
    GROUPS.map((g) => [
      g,
      Object.fromEntries(
        [...copies.get(g)!].map(([folder, entry]) => [
          folder,
          {
            texts: copySummary(entry.texts),
            settings: copySummary(entry.settings),
          },
        ]),
      ),
    ]),
  );
  result.inventory = {
    exports: Object.fromEntries(
      [...inventory.exports].map(([entry, names]) => [
        entry,
        [...names.keys()],
      ]),
    ),
    knobs: Object.fromEntries(inventory.knobs),
  };
  return JSON.stringify(result, null, 2);
}

// ---------------------------------------------------------------------------

async function main() {
  let snapshot =
    options['knob-snapshot'] ??
    (resolve(options['boxel-ui-src']!) === resolve(DEFAULT_BOXEL_UI_SRC)
      ? KNOB_SNAPSHOT
      : undefined);
  let inventory = buildInventory(options['boxel-ui-src']!, {
    knobSnapshot: snapshot ? readKnobSnapshot(snapshot) : undefined,
  });
  if (options.inventory) {
    console.log(
      JSON.stringify(
        {
          exports: Object.fromEntries(
            [...inventory.exports].map(([entry, names]) => [
              entry,
              Object.fromEntries(
                [...names].map(([n, i]) => [n, i.typeOnly ? 'type' : 'value']),
              ),
            ]),
          ),
          knobs: Object.fromEntries(inventory.knobs),
        },
        null,
        2,
      ),
    );
    return;
  }

  // Start reading every database stream at once, so no query sits open
  // while the file walk runs.
  let registryDone: Promise<void> = Promise.resolve();
  // Bodies are analyzed once every stream ends: analysis inside the row
  // callback would slow the read, keeping the query's snapshot open. Until
  // then they're kept as UTF-8 buffers, outside the JS heap and its limit.
  let cacheRows: ({ realmUrl: string; path: string; body: Buffer } | null)[] =
    [];
  let cacheBytes = 0;
  // A field split from a row can keep the whole row, body included, alive in
  // the JS heap, so what's kept from a row is copied.
  let realmUrlCopies = new Map<string, string>();
  let copyOf = (text: string) => Buffer.from(text, 'utf8').toString('utf8');
  let specRows: { realmUrl: string; module: string; name: string }[] = [];
  let reads: Promise<void>[] = [];
  if (options.registry) {
    registryDone = readStream(
      options.registry,
      'realm registry',
      ([url, kind, diskId]) => {
        if (!url || !kind || !diskId) {
          return;
        }
        if (kind === 'source') {
          addRealm('user', url, `realms/${diskId}/`);
        } else if (kind === 'published') {
          addRealm('published', url, `realms/_published/${diskId}/`);
        } else {
          let name = basename(diskId);
          let group = bootstrapGroup(name);
          stats.bootstrap.set(name, group ?? 'excluded');
          if (group) {
            addRealm(
              group,
              url,
              `${diskId.replace(/^\/persistent\//, '').replace(/\/?$/, '/')}`,
            );
          } else {
            excludedRealmUrls.add(normalizeRealmUrl(url));
          }
        }
      },
    );
    reads.push(registryDone);
  }
  if (options.cache) {
    reads.push(
      readStream(
        options.cache,
        'transpile cache',
        ([realmUrl, canonicalPath, body]) => {
          if (!realmUrl || !canonicalPath || body == null) {
            return;
          }
          let base = normalizeRealmUrl(realmUrl);
          if (!canonicalPath.startsWith(base)) {
            stats.cacheRowsOutsideRealm++;
            return;
          }
          let bytes = Buffer.from(body, 'utf8');
          cacheBytes += bytes.length;
          let realmCopy = realmUrlCopies.get(base);
          if (realmCopy === undefined) {
            realmCopy = copyOf(base);
            realmUrlCopies.set(realmCopy, realmCopy);
          }
          cacheRows.push({
            realmUrl: realmCopy,
            path: copyOf(canonicalPath.slice(base.length)),
            body: bytes,
          });
        },
      ),
    );
  }
  if (options['spec-refs']) {
    reads.push(
      readStream(
        options['spec-refs'],
        'spec refs',
        ([realmUrl, module, name]) => {
          if (realmUrl && module) {
            specRows.push({
              realmUrl: normalizeRealmUrl(realmUrl),
              module,
              name: name ?? '',
            });
          }
        },
      ),
    );
  }
  let allReads = Promise.all(reads);
  // during the walk, freeing each body once it's analyzed
  let cacheAnalyzed = allReads.then(async () => {
    progress(
      `analyzing ${cacheRows.length} cache rows (${Math.round(cacheBytes / 1e6)} MB)`,
    );
    for (let i = 0; i < cacheRows.length; i++) {
      // let the walk's requests and timers run between batches
      if (i % 200 === 199) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      let row = cacheRows[i]!;
      cacheRows[i] = null;
      let realm = realmsByUrl.get(row.realmUrl);
      if (!realm) {
        if (excludedRealmUrls.has(row.realmUrl)) {
          stats.cacheRowsExcluded++;
        } else {
          stats.cacheRowsUnregistered++;
        }
        continue;
      }
      try {
        let path = decodeURIComponent(row.path);
        realm.cached.set(
          path,
          analyzeModule(row.body.toString('utf8'), path, inventory, 'compiled'),
        );
      } catch (error) {
        noteError(error);
        stats.analyzeErrors++;
      }
    }
    cacheRows = [];
  });
  cacheAnalyzed.catch(() => {});
  // the walk can take hours, so a failed stream stops it at once
  let readFailure = allReads.then(() => new Promise<never>(() => {}));
  readFailure.catch(() => {});

  for (let spec of options.local!) {
    let at = spec.indexOf('=');
    let group = spec.slice(0, at) as Group;
    let dir = at < 0 ? '' : spec.slice(at + 1);
    if (!GROUPS.includes(group) || !dir) {
      throw new Error(
        `--local takes <group>=<dir>, group one of ${GROUPS.join(', ')}`,
      );
    }
    walkLocal(inventory, addRealm(group), dir);
  }

  if (options['fs-url']) {
    await registryDone;
    let fsUrl = options['fs-url'].replace(/\/$/, '');
    // A tunnel can bind its port and still fail to forward; without this
    // check every realm would fail and the report would be cache-only.
    let root = await fetchText(`${fsUrl}/`, {
      headers: { Accept: 'application/json' },
    });
    let rootListing: unknown;
    try {
      rootListing = root === undefined ? undefined : JSON.parse(root);
    } catch {
      // not a listing
    }
    if (!Array.isArray(rootListing)) {
      throw new Error(
        `the file browser at ${fsUrl}/ didn't answer with a directory listing; stopping`,
      );
    }
    let concurrency = Number(options.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error('--concurrency takes a positive integer');
    }
    let pool = new Pool(concurrency);
    let remote = realms.filter((r) => r.diskPath);
    let done = 0;
    let timer = setInterval(
      () => progress(`walked ${done} of ${remote.length} realms`),
      30_000,
    );
    try {
      await Promise.race([
        Promise.all(
          remote.map((realm) =>
            walkRemote(inventory, pool, fsUrl, realm)
              .catch((error) => {
                noteError(error);
                stats.walkErrors++;
                realm.incomplete = true;
              })
              .then(() => {
                done++;
              }),
          ),
        ),
        readFailure,
      ]);
    } finally {
      clearInterval(timer);
    }
    progress(`walked ${done} of ${remote.length} realms`);
  }

  await cacheAnalyzed;

  // coverage and counts
  // every row, in this order, zero or not
  let coverage = new Map<string, Record<Group, number>>(
    [
      'realms',
      'realms read from disk',
      "realms with directories the file browser wouldn't list",
      '…directories',
      'modules read from files',
      'boxel-ui-touching modules only in the cache',
      '…whose file is gone from a fully walked realm (likely stale)',
      'modules in both',
      '…whose file shows uses its cached module lacks',
      '…whose cached module shows uses its file lacks',
      'modules that failed to parse',
      "…files content-tag couldn't split, read with their cached module",
      "…files content-tag couldn't split, read from their boxel-ui imports and knobs alone",
      'modules using boxel-ui',
      'realms using boxel-ui',
    ].map((label) => [label, { user: 0, published: 0, catalog: 0 }]),
  );
  let bump = (label: string, group: Group, amount = 1) => {
    let row = coverage.get(label);
    if (!row) {
      throw new Error(`no coverage row ${label}`);
    }
    row[group] += amount;
  };
  for (let realm of realms) {
    bump('realms', realm.group);
    if (realm.walked) {
      bump('realms read from disk', realm.group);
    }
    if (realm.unlistable) {
      bump(
        "realms with directories the file browser wouldn't list",
        realm.group,
      );
      bump('…directories', realm.group, realm.unlistable);
    }
    let modules = new Map<string, ModuleUsage>(realm.files);
    let stalePaths = new Set<string>();
    let cacheOnly = 0;
    for (let [path, usage] of realm.cached) {
      let file = realm.files.get(path);
      if (!file) {
        modules.set(path, usage);
        if (usesBoxelUi(usage)) {
          cacheOnly++;
          if (realm.walked && !realm.incomplete && walkReads(path)) {
            stalePaths.add(path);
          }
        }
      } else if (file.importsOnly && usesBoxelUi(usage)) {
        // The cached module was most likely compiled from an earlier version
        // of the file, which content-tag could split, so its hash is the one
        // that can match a copy's.
        modules.set(path, {
          ...mergeUsage(file, usage),
          contentHash: usage.contentHash,
        });
        bump(
          "…files content-tag couldn't split, read with their cached module",
          realm.group,
        );
      } else if (
        !file.importsOnly &&
        (usesBoxelUi(file) || usesBoxelUi(usage))
      ) {
        bump('modules in both', realm.group);
        modules.set(path, mergeUsage(file, usage));
        let inFile = comparableUses(file);
        let inCache = comparableUses(usage);
        if ([...inFile].some((k) => !inCache.has(k))) {
          bump('…whose file shows uses its cached module lacks', realm.group);
        }
        if ([...inCache].some((k) => !inFile.has(k))) {
          bump('…whose cached module shows uses its file lacks', realm.group);
        }
      }
    }
    bump('modules read from files', realm.group, realm.files.size);
    bump('boxel-ui-touching modules only in the cache', realm.group, cacheOnly);
    bump(
      '…whose file is gone from a fully walked realm (likely stale)',
      realm.group,
      stalePaths.size,
    );
    for (let [path, file] of realm.files) {
      let cached = realm.cached.get(path);
      if (
        file.importsOnly &&
        !(cached && usesBoxelUi(cached)) &&
        usesBoxelUi(file)
      ) {
        bump(
          "…files content-tag couldn't split, read from their boxel-ui imports and knobs alone",
          realm.group,
        );
      }
    }
    let usingRealm = false;
    for (let [path, usage] of modules) {
      if (usage.parseFailed) {
        bump('modules that failed to parse', realm.group);
      }
      if (!usesBoxelUi(usage)) {
        continue;
      }
      usingRealm = true;
      bump('modules using boxel-ui', realm.group);
      countModule(
        inventory,
        realm.group,
        realm.id,
        path,
        usage,
        stalePaths.has(path),
      );
    }
    if (usingRealm) {
      bump('realms using boxel-ui', realm.group);
    }
  }

  for (let row of specRows) {
    let realm = realmsByUrl.get(row.realmUrl);
    let path = boxelUiPath(row.module);
    if (!realm || path === undefined) {
      if (!realm) {
        if (excludedRealmUrls.has(row.realmUrl)) {
          stats.specRowsExcluded++;
        } else {
          stats.specRowsUnregistered++;
        }
      }
      continue;
    }
    count(
      realm.group,
      'spec',
      exportKey(inventory, path, row.name),
      'instances',
      realm.id,
      undefined,
    );
  }

  let coverageRows = [...coverage].map(([label, row]) => [
    label,
    ...GROUPS.map((g) => String(row[g])),
  ]);
  if (stats.bootstrap.size) {
    progress(
      `bootstrap realms: ${[...stats.bootstrap].map(([n, g]) => `${n}=${g}`).join(', ')}`,
    );
  }
  console.log(
    options.json
      ? jsonReport(inventory, coverageRows)
      : report(inventory, coverageRows),
  );
}

await main();
