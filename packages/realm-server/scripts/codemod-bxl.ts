// Converts the computed fields of a realm's files on this machine from
// JavaScript to BXL, or reports what that would change. Run it through
// `mise run codemod:bxl`. The `bxl-codemod` skill says when to, and how to read
// the report.

import { relative, resolve } from 'path';
import { parseArgs } from 'util';

import { realmReportMarkdown } from '@cardstack/runtime-common/codemod/realm-report';
import {
  CodemodRefusal,
  convertDirectory,
  writeConversion,
  type LocalRealm,
} from '../lib/codemod-directory.ts';

const USAGE = `usage: mise run codemod:bxl -- <directory> [options]

  --write                    Rewrite the files. Without it nothing is written.
  --map <realm>=<directory>  Where the files of another realm are, by its URL or
                             prefix, such as @cardstack/catalog/=../boxel-catalog.
                             Repeat it for each realm the modules import.
  --allow-dirty              Write over changes that aren't committed to git.
  --json                     Print the report as JSON.`;

// The realms whose source this repo holds.
const PACKAGES = resolve(import.meta.dirname, '../..');
const REPO_REALMS: LocalRealm[] = [
  { address: '@cardstack/base/', directory: `${PACKAGES}/base` },
  {
    address: '@cardstack/openrouter/',
    directory: `${PACKAGES}/openrouter-realm`,
  },
  { address: '@cardstack/pretui/', directory: `${PACKAGES}/pretui` },
];

function readArgs() {
  try {
    let { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        write: { type: 'boolean', default: false },
        map: { type: 'string', multiple: true, default: [] },
        'allow-dirty': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
    if (positionals.length !== 1) {
      throw new Error('Give one directory.');
    }
    return { ...values, directory: fromCaller(positionals[0]) };
  } catch (error) {
    throw new CodemodRefusal(`${(error as Error).message}\n\n${USAGE}`);
  }
}

// mise runs the task in this package, and says where it was called from.
function fromCaller(path: string): string {
  return resolve(process.env.MISE_ORIGINAL_CWD ?? process.cwd(), path);
}

function readMapping(mapping: string): LocalRealm {
  let at = mapping.indexOf('=');
  if (at < 1 || at === mapping.length - 1) {
    throw new CodemodRefusal(
      `--map takes <realm>=<directory>, not ${mapping}.\n\n${USAGE}`,
    );
  }
  return {
    address: mapping.slice(0, at),
    directory: fromCaller(mapping.slice(at + 1)),
  };
}

async function main() {
  let args = readArgs();
  let mapped = args.map.map(readMapping);
  let conversion = await convertDirectory(args.directory, [
    ...mapped,
    ...REPO_REALMS,
  ]);
  let { root, report, changed, otherRealms } = conversion;
  if (args.write) {
    await writeConversion(conversion, { allowDirty: args['allow-dirty'] });
  }
  console.log(
    args.json ? JSON.stringify(report, null, 2) : realmReportMarkdown(report),
  );

  // The rest goes to stderr, so the report can go to a file by itself.
  for (let other of otherRealms) {
    console.error(
      `Left alone: ${other} is a realm of its own. Convert it by itself.`,
    );
  }
  if (report.unreadImports.some(({ why }) => why === 'unmapped')) {
    console.error(
      'Some imports are from realms the codemod has no directory for. The report lists them. Pass --map <realm>=<directory> for each.',
    );
  }
  let count = `${changed.length} ${changed.length === 1 ? 'file' : 'files'}`;
  if (changed.length === 0) {
    console.error(`Nothing to change in ${root}.`);
  } else {
    console.error(
      args.write
        ? `Wrote ${count} in ${root}:`
        : `Dry run: nothing was written. --write would change ${count} in ${root}:`,
    );
    for (let { path } of changed) {
      console.error(`  ${relative(root, path)}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof CodemodRefusal ? error.message : error);
  process.exitCode = 1;
});
