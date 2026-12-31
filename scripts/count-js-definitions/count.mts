#!/usr/bin/env node
// Counts card and field definitions that rely on JavaScript outside computed
// fields in a way the Node parser's subset rejects (ADR 066), weighted by the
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
// `count:complete`, read by measure-boxel-ui-usage's psql reader.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';

import { readCopyRows as readPsqlRows } from '../measure-boxel-ui-usage/psql.mts';
import {
  MAX_FILE_BYTES,
  RealmFiles,
  registeredRealm,
  SOURCE_FILE,
  withSlash,
} from '../prod-realm-files.mts';
import {
  type ModuleRecord,
  moduleRecord,
  type Realm,
  readSerializerRegistry,
  renderMarkdown,
  type RowGroup,
  survey,
} from './survey.mts';

export const COMPLETE_MARKER = 'count:complete';
const PREFIXED_REALMS = ['catalog', 'skills', 'openrouter', 'pretui'];

function progress(message: string) {
  process.stderr.write(`${message}\n`);
}

// Reads the psql output run.sh writes: the sanity row, COPY text rows, the
// completion marker. psql.mts refuses output missing either end, or with
// anything after the marker.
export async function readCopyRows(
  file: string,
  label: string,
): Promise<(string | null)[][]> {
  let rows: (string | null)[][] = [];
  await readPsqlRows(
    file,
    label,
    (fields) => rows.push(fields),
    COMPLETE_MARKER,
  );
  return rows;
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
  let walk: Record<string, number> | undefined;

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
    let files = new RealmFiles(options['fs-url'], Number(options.concurrency));
    let walks: Promise<void>[] = [];
    for (let row of await readCopyRows(options.registry, 'realm registry')) {
      let registered = registeredRealm(row);
      if (!registered) {
        continue;
      }
      let { url, kind, name, diskPath } = registered;
      if (kind === 'bootstrap') {
        if (name === 'base') {
          // platform code, not user JavaScript (ADR 064)
          continue;
        }
        if (
          PREFIXED_REALMS.includes(name) &&
          !prefixes.has(`@cardstack/${name}/`)
        ) {
          prefixes.set(`@cardstack/${name}/`, url);
        }
        if (name === 'catalog' || name === 'legacy-catalog') {
          catalogUrls.add(url);
        }
      }
      let realm = { url, catalog: false, published: kind === 'published' };
      realms.push(realm);
      walks.push(
        files.read(diskPath, (path, text) => {
          modules.push(moduleRecord(url + path, realm, text));
        }),
      );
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
    walk = files.gaps;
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
  if (walk) {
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
