#!/usr/bin/env node
// Counts card and field definitions that rely on JavaScript outside computed
// fields in a way the Node parser's subset rejects (spec 3.2), weighted by the
// instance rows that reach each one. Prints counts, catalog definition
// names, and the forms each category found, which can name a function, a
// serializer or an npm package from realm code: read the output before
// posting it anywhere.
//
// Against production, run it through `run.sh`, which opens the tunnels to the
// read-only database and EFS file browser and feeds it the database rows. It
// reads each module's authored source from the realm's files, never from
// module_transpile_cache, where decorators are already lowered.
//
// Against checkouts on this machine (no row weighting without --rows):
//
//   node scripts/count-js-definitions/count.mts \
//     --local https://app.boxel.ai/catalog/=../boxel-catalog --catalog https://app.boxel.ai/catalog/
//
// Options:
//   --local <realm url>=<dir>  read a directory as one realm (repeatable)
//   --catalog <realm url>      the catalog realm, for the catalog's share
//                              (repeatable; with --registry, the bootstrap
//                              realms named catalog and legacy-catalog)
//   --prefix <prefix>=<url>    a realm prefix such as @cardstack/catalog/
//                              (repeatable; with --registry, derived from the
//                              bootstrap realms' names)
//   --fs-url <url>             walk the realms in --registry on the EFS
//                              file browser at this URL
//   --registry <file>          realm_registry rows: url, kind, disk_id
//   --rows <file>              boxel_index instance rows grouped by
//                              realm_url and types: realm_url, types, count
//   --json                     print JSON instead of Markdown
//   --concurrency <n>          parallel requests to the file browser (default 8)
//
// Each database file is psql output: the connection's sanity row
// (`claude_readonly_user|t`), then `COPY … TO STDOUT` rows, then
// `count:complete`.
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import {
  type ModuleRecord,
  moduleRecord,
  type Realm,
  readSerializerRegistry,
  renderMarkdown,
  type RowGroup,
  survey,
} from './survey.mts';

const SOURCE_FILE = /\.(gts|gjs|ts|js)$/;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const EXPECTED_SANITY = 'claude_readonly_user|t';
export const COMPLETE_MARKER = 'count:complete';
const PREFIXED_REALMS = ['catalog', 'skills', 'openrouter', 'pretui'];

function progress(message: string) {
  process.stderr.write(`${message}\n`);
}

// Unescapes one field of COPY's text format; `\N` is null.
export function unescapeCopyField(field: string): string | null {
  if (field === '\\N') {
    return null;
  }
  return field.replace(
    /\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g,
    (_, esc: string) => {
      let named: Record<string, string> = {
        b: '\b',
        f: '\f',
        n: '\n',
        r: '\r',
        t: '\t',
        v: '\v',
      };
      if (esc[0] === 'x') {
        return String.fromCharCode(parseInt(esc.slice(1), 16));
      }
      if (/^[0-7]/.test(esc)) {
        return String.fromCharCode(parseInt(esc, 8));
      }
      return named[esc] ?? esc;
    },
  );
}

// Reads the psql output run.sh writes: the sanity row, COPY text rows, the
// completion marker. Refuses output missing either end, or with anything
// after the marker.
export async function readCopyRows(
  file: string,
  label: string,
): Promise<(string | null)[][]> {
  let text = '';
  for await (let chunk of createReadStream(file, { encoding: 'utf8' })) {
    text += chunk as string;
  }
  // COPY escapes newlines inside a field, so `\n` only ends a row
  let lines = text.split('\n').filter((l) => l !== '');
  if (lines[0]?.trim() !== EXPECTED_SANITY) {
    throw new Error(
      `${label}: the connection's sanity check didn't come back as ${EXPECTED_SANITY}; stopping`,
    );
  }
  if (
    lines.at(-1) !== COMPLETE_MARKER ||
    lines.indexOf(COMPLETE_MARKER) !== lines.length - 1
  ) {
    throw new Error(
      `${label}: the query didn't finish, or output follows its end; stopping`,
    );
  }
  return lines
    .slice(1, -1)
    .map((line) => line.split('\t').map(unescapeCopyField));
}

class Pool {
  #active = 0;
  #queue: (() => void)[] = [];
  #size: number;
  constructor(size: number) {
    this.#size = size;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#size) {
      await new Promise<void>((r) => this.#queue.push(r));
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

const walk = {
  'missing realm directories': 0,
  'unlistable directories': 0,
  'files over 2 MB skipped': 0,
  'requests failed after retries': 0,
};
async function fetchText(url: string, init?: RequestInit) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      let response = await fetch(url, init);
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (response.ok) {
        return await response.text();
      }
      await response.body?.cancel();
    } catch {
      // retried below
    }
    await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
  }
  walk['requests failed after retries']++;
  return undefined;
}

function encodePath(path: string) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function walkRemote(
  pool: Pool,
  fsUrl: string,
  realm: Realm,
  diskPath: string,
  out: ModuleRecord[],
  dir = '',
): Promise<void> {
  let listing = await pool.run(() =>
    fetchText(`${fsUrl}/${encodePath(`${diskPath}${dir}`)}`, {
      headers: { Accept: 'application/json' },
    }),
  );
  if (listing === undefined) {
    if (dir === '') {
      walk['missing realm directories']++;
    }
    return;
  }
  let entries: { name: string; size: number; is_dir: boolean }[];
  try {
    entries = JSON.parse(listing) ?? [];
  } catch {
    // a directory with an index.html is served as that page, not a listing
    walk['unlistable directories']++;
    return;
  }
  let work: Promise<void>[] = [];
  for (let entry of entries) {
    let name = entry.name.replace(/\/$/, '');
    if (name.startsWith('.') || name === 'node_modules') {
      continue;
    }
    let path = `${dir}${name}`;
    if (entry.is_dir) {
      work.push(walkRemote(pool, fsUrl, realm, diskPath, out, `${path}/`));
    } else if (SOURCE_FILE.test(name) && entry.size > MAX_FILE_BYTES) {
      walk['files over 2 MB skipped']++;
    } else if (SOURCE_FILE.test(name)) {
      work.push(
        pool.run(async () => {
          let text = await fetchText(
            `${fsUrl}/${encodePath(`${diskPath}${path}`)}`,
          );
          if (text !== undefined) {
            out.push(moduleRecord(realm.url + path, realm, text));
          }
        }),
      );
    }
  }
  for (let result of await Promise.allSettled(work)) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

function walkLocal(dir: string, realm: Realm, out: ModuleRecord[], root = dir) {
  for (let name of readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules') {
      continue;
    }
    let path = join(dir, name);
    let stat = statSync(path);
    if (stat.isDirectory()) {
      walkLocal(path, realm, out, root);
    } else if (SOURCE_FILE.test(name) && stat.size <= MAX_FILE_BYTES) {
      let rel = relative(root, path).split('\\').join('/');
      out.push(
        moduleRecord(realm.url + rel, realm, readFileSync(path, 'utf8')),
      );
    }
  }
}

function withSlash(url: string) {
  return url.endsWith('/') ? url : `${url}/`;
}

async function main() {
  let { values: options } = parseArgs({
    options: {
      local: { type: 'string', multiple: true, default: [] },
      catalog: { type: 'string', multiple: true, default: [] },
      prefix: { type: 'string', multiple: true, default: [] },
      'fs-url': { type: 'string' },
      registry: { type: 'string' },
      rows: { type: 'string' },
      json: { type: 'boolean', default: false },
      concurrency: { type: 'string', default: '8' },
    },
  });
  let catalogUrls = new Set(options.catalog.map(withSlash));
  let prefixes = new Map<string, string>();
  for (let p of options.prefix) {
    let [prefix, url] = p.split('=');
    prefixes.set(prefix, withSlash(url));
  }
  let realms: Realm[] = [];
  let modules: ModuleRecord[] = [];

  for (let entry of options.local) {
    let at = entry.indexOf('=');
    let url = withSlash(entry.slice(0, at));
    let realm = { url, catalog: catalogUrls.has(url) };
    realms.push(realm);
    walkLocal(entry.slice(at + 1), realm, modules);
  }

  // read while the realms are walked, so the query isn't held open behind them
  let rowsRead: Promise<RowGroup[]> = options.rows
    ? readCopyRows(options.rows, 'instance rows').then((lines) =>
        lines.map(([realmUrl, types, count]) => ({
          realmUrl: realmUrl ?? '',
          types: types ? (JSON.parse(types) as string[]) : [],
          count: Number(count),
        })),
      )
    : Promise.resolve([]);

  if (options.registry) {
    if (!options['fs-url']) {
      throw new Error('--registry needs --fs-url');
    }
    let fsUrl = options['fs-url'].replace(/\/$/, '');
    let pool = new Pool(Number(options.concurrency));
    let walks: Promise<void>[] = [];
    for (let [url, kind, diskId] of await readCopyRows(
      options.registry,
      'realm registry',
    )) {
      if (!url || !kind || !diskId) {
        continue;
      }
      let diskPath: string;
      let name = basename(diskId);
      if (kind === 'source') {
        diskPath = `realms/${diskId}/`;
      } else if (kind === 'published') {
        diskPath = `realms/_published/${diskId}/`;
      } else if (name === 'base') {
        // platform code, not user JavaScript (spec 3.1)
        continue;
      } else {
        diskPath = withSlash(diskId.replace(/^\/persistent\//, ''));
        if (
          PREFIXED_REALMS.includes(name) &&
          !prefixes.has(`@cardstack/${name}/`)
        ) {
          prefixes.set(`@cardstack/${name}/`, withSlash(url));
        }
        if (name === 'catalog' || name === 'legacy-catalog') {
          catalogUrls.add(withSlash(url));
        }
      }
      let realm = {
        url: withSlash(url),
        catalog: false,
        published: kind === 'published',
      };
      realms.push(realm);
      walks.push(walkRemote(pool, fsUrl, realm, diskPath, modules));
    }
    for (let realm of realms) {
      realm.catalog = catalogUrls.has(realm.url);
    }
    let done = 0;
    let ticker = setInterval(
      () =>
        progress(
          `walked ${done}/${walks.length} realms, ${modules.length} modules`,
        ),
      30_000,
    );
    await Promise.all(walks.map((w) => w.then(() => done++)));
    clearInterval(ticker);
  }
  for (let catalog of catalogUrls) {
    if (![...prefixes.keys()].includes('@cardstack/catalog/')) {
      prefixes.set('@cardstack/catalog/', catalog);
    }
  }

  let rows = await rowsRead;
  progress(
    `${realms.length} realms, ${modules.length} modules, ${rows.length} row groups`,
  );
  let { report } = survey({
    realms,
    modules,
    prefixes,
    serializers: readSerializerRegistry(),
    rows,
  });
  if (options.registry) {
    report.walk = walk;
  }
  process.stdout.write(
    options.json
      ? JSON.stringify(report, null, 2) + '\n'
      : renderMarkdown(report),
  );
}

if (import.meta.main) {
  await main();
}
