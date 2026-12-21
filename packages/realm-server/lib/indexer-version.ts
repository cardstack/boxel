import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@cardstack/runtime-common';
import {
  INDEXER_VERSION_DEPENDENCIES_OF,
  INDEXER_VERSION_INPUTS,
  setIndexerVersion,
} from '@cardstack/runtime-common/indexer-version';
import { transpilerPackageEntries } from './transpiler-identity.ts';

const log = logger('indexer-version');

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// The `indexer_version` of the code in this checkout or image: a hash of every
// file under `INDEXER_VERSION_INPUTS`, by repo-relative path and contents, and
// of the installed npm dependencies of `INDEXER_VERSION_DEPENDENCIES_OF`. It
// reads nothing that differs between two images built from one commit, so
// the realm server and the worker of one build compute the same value.
export function computeIndexerVersion(
  opts: {
    repoRoot?: string;
    inputs?: readonly string[];
    dependenciesOf?: readonly string[];
  } = {},
): string {
  let repoRoot = opts.repoRoot ?? REPO_ROOT;
  let inputs = opts.inputs ?? INDEXER_VERSION_INPUTS;
  let dependenciesOf = opts.dependenciesOf ?? INDEXER_VERSION_DEPENDENCIES_OF;
  let hash = createHash('sha256');
  for (let input of [...inputs].sort()) {
    hash.update(`input ${input}\0`);
    let path = join(repoRoot, input);
    if (!existsSync(path)) {
      hash.update('absent\0');
      continue;
    }
    for (let file of filesUnder(path)) {
      let contents = readFileSync(file);
      let name = relative(repoRoot, file).split(sep).join('/');
      hash.update(`file ${name} ${contents.length}\0`);
      hash.update(contents);
    }
  }
  for (let pkg of [...dependenciesOf].sort()) {
    let dir = join(repoRoot, pkg);
    let manifest = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    let names = Object.keys(manifest.dependencies ?? {}).sort();
    for (let entry of transpilerPackageEntries(dir, names)) {
      hash.update(`dependency ${pkg} ${entry}\0`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

// Computes the version, makes it what `indexerVersion()` answers in this
// process, and logs it, so an operator can read it from a running process.
// A failure is logged rather than thrown: nothing routes on the version yet,
// and a reader that needs it throws when it asks.
export function initIndexerVersion(): void {
  try {
    let version = computeIndexerVersion();
    setIndexerVersion(version);
    log.info(`indexer_version=${version}`);
  } catch (e) {
    log.error(`Could not compute indexer_version: ${String(e)}`);
  }
}

// Every file under `path` (or `path` itself), sorted, leaving out
// `node_modules` and dotfiles such as editor and Finder droppings.
function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) {
    return [path];
  }
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) =>
      relative(path, file)
        .split(sep)
        .every((part) => part !== 'node_modules' && !part.startsWith('.')),
    )
    .sort();
}
