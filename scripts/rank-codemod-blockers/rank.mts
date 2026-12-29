#!/usr/bin/env node
// Dry-runs the BXL codemod over every realm of a server, and ranks what keeps
// its cards off the Node indexer by the index rows it holds back. The bxl-codemod
// skill says how to read the output. The work is in realm-server's
// lib/codemod-ranking.ts, which has the tests.
//
// Run it through `run.sh`, which feeds it production. It reads each module's
// authored source from the realms' files into memory, writes nothing, and
// prints counts beside names from realm code: realms, modules, classes, fields
// and methods. Those are private, so don't post the output anywhere public.
//
// Options:
//   --fs-url <url>       the EFS file browser to read the realms from
//   --registry <file>    realm_registry rows: url, kind, disk_id
//   --rows <file>        boxel_index instance rows grouped by realm and type:
//                        realm_url, the type's internal key, count
//   --top <n>            the most names, places and realms to list
//                        (default 50; --json lists all)
//   --json               print JSON instead of Markdown
//   --concurrency <n>    parallel requests to the file browser (default 8)
//
// Each database file is psql output that ends with `rank:complete`, as
// measure-boxel-ui-usage's psql.mts reads it.
import { parseArgs } from 'node:util';

import {
  rankCodemodBlockers,
  type RankedRealm,
  rankingMarkdown,
  type RowGroup,
} from '../../packages/realm-server/lib/codemod-ranking.ts';
import { hasExecutableExtension } from '../../packages/runtime-common/executable-extensions.ts';
import {
  baseRealmAliasURL,
  PREFIX_REALM_PREFIXES,
} from '../../packages/runtime-common/realm-prefixes.ts';
import { readCopyRows } from '../measure-boxel-ui-usage/psql.mts';
import {
  RealmFiles,
  type RegisteredRealm,
  registeredRealm,
} from '../prod-realm-files.mts';

const COMPLETE_MARKER = 'rank:complete';

let started = Date.now();
function progress(message: string) {
  let seconds = Math.round((Date.now() - started) / 1000);
  process.stderr.write(`${seconds}s ${message}\n`);
}

function rankedRealm({ url, kind, name }: RegisteredRealm): RankedRealm {
  let realm = { realm: url, aliases: [], modules: new Map<string, string>() };
  if (kind !== 'bootstrap') {
    return { ...realm, kind: kind === 'published' ? 'published' : 'other' };
  }
  let prefix = PREFIX_REALM_PREFIXES.find((p) => p === `@cardstack/${name}/`);
  return {
    ...realm,
    ...(prefix && {
      realm: prefix,
      aliases: name === 'base' ? [url, baseRealmAliasURL] : [url],
    }),
    kind:
      name === 'base'
        ? 'platform'
        : name === 'catalog' || name === 'legacy-catalog'
          ? 'catalog'
          : 'other',
  };
}

let { values: options } = parseArgs({
  options: {
    'fs-url': { type: 'string' },
    registry: { type: 'string' },
    rows: { type: 'string' },
    top: { type: 'string', default: '50' },
    json: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '8' },
  },
});
let { 'fs-url': fsUrl, registry, rows } = options;
if (!fsUrl || !registry || !rows) {
  throw new Error('--fs-url, --registry and --rows are all needed: use run.sh');
}

let rowGroups: RowGroup[] = [];
let rowsRead = readCopyRows(
  rows,
  'rows',
  ([realm, type, count]) =>
    rowGroups.push({ realm: realm!, type, rows: Number(count) }),
  COMPLETE_MARKER,
);
let registered: RegisteredRealm[] = [];
await readCopyRows(
  registry,
  'registry',
  (fields) => {
    let realm = registeredRealm(fields);
    if (realm) {
      registered.push(realm);
    }
  },
  COMPLETE_MARKER,
);

let files = new RealmFiles(fsUrl, Number(options.concurrency));
let modulesRead = 0;
let ticker = setInterval(() => progress(`${modulesRead} modules read`), 30_000);
let realms = await Promise.all(
  registered.map(async (entry) => {
    let realm = rankedRealm(entry);
    await files.read(entry.diskPath, (path, text) => {
      if (hasExecutableExtension(path)) {
        realm.modules.set(path, text);
        modulesRead++;
      }
    });
    return realm;
  }),
);
await rowsRead;
clearInterval(ticker);
progress(`${modulesRead} modules read from ${realms.length} realms`);

let ranking = await rankCodemodBlockers(realms, rowGroups, progress);
process.stdout.write(
  options.json
    ? `${JSON.stringify({ ...ranking, gaps: files.gaps }, null, 2)}\n`
    : `${rankingMarkdown(ranking, files.gaps, Number(options.top))}\n`,
);
