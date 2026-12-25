// Records a local realm's card index rows, or compares the rows it has now
// with the recorded ones. Run it through `mise run index-rows`. The
// `indexing-diagnostics` skill (Mode U) says when to, and how to read the
// output.

import '../setup-logger.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir, userInfo } from 'os';
import { join } from 'path';
import { PgAdapter } from '@cardstack/postgres';
import { ensureTrailingSlash } from '@cardstack/runtime-common';
import {
  compareIndexRows,
  describeComparison,
  isUnchanged,
  readIndexRows,
  type RecordedIndexRows,
} from '../lib/index-rows-comparison.ts';

const USAGE = 'usage: mise run index-rows <record|compare> <realm URL>';

// One recording per database and realm, outside the checkout, so rows recorded
// from one worktree can be compared from another.
function recordingPath(realmURL: string): string {
  let dir = join(tmpdir(), `boxel-index-rows-${userInfo().username}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let name = `${process.env.PGDATABASE}-${realmURL}`.replace(/[^\w.-]+/g, '_');
  return join(dir, `${name}.json`);
}

async function main() {
  let [command, realm, ...rest] = process.argv.slice(2);
  if (
    (command !== 'record' && command !== 'compare') ||
    !realm ||
    rest.length > 0
  ) {
    throw new Error(USAGE);
  }
  let realmURL = ensureTrailingSlash(realm);
  let file = recordingPath(realmURL);
  if (command === 'compare' && !existsSync(file)) {
    throw new Error(
      `No rows are recorded for ${realmURL}. Run \`mise run index-rows record ${realmURL}\` before the change.`,
    );
  }
  let dbAdapter = new PgAdapter({ autoMigrate: false });
  let rows: RecordedIndexRows;
  try {
    rows = await readIndexRows(dbAdapter, realmURL);
  } finally {
    await dbAdapter.close();
  }
  if (command === 'record') {
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });
    console.log(
      `Recorded ${Object.keys(rows.cards).length} cards of ${realmURL} in ${file}\nThe file holds the cards' contents. Keep it on this machine.`,
    );
    return;
  }
  let recorded = JSON.parse(readFileSync(file, 'utf8')) as RecordedIndexRows;
  let comparison = compareIndexRows(recorded, rows);
  console.log(`${realmURL}, against the rows recorded ${recorded.recordedAt}`);
  console.log(describeComparison(comparison));
  if (!isUnchanged(comparison)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
