import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@cardstack/runtime-common';
import {
  CODEMOD_VERSION_INPUTS,
  INDEXER_VERSION_INPUTS,
  INDEXER_VERSION_PACKAGES,
  setCodemodVersion,
  setIndexerVersion,
} from '@cardstack/runtime-common/indexer-version';
import { transpilerPackageEntries } from './transpiler-identity.ts';

const log = logger('indexer-version');

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// The `indexer_version` of the code in this checkout or image: a hash of every
// file under `INDEXER_VERSION_INPUTS`, by repo-relative path and contents, and
// of the installed `INDEXER_VERSION_PACKAGES`. It reads nothing that differs
// between two images built from one commit, so the realm server and the
// worker of one build compute the same value.
export function computeIndexerVersion(
  opts: {
    repoRoot?: string;
    inputs?: readonly string[];
    packages?: typeof INDEXER_VERSION_PACKAGES;
  } = {},
): string {
  let repoRoot = opts.repoRoot ?? REPO_ROOT;
  let inputs = opts.inputs ?? INDEXER_VERSION_INPUTS;
  let packages = opts.packages ?? INDEXER_VERSION_PACKAGES;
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
  for (let { from, names } of packages) {
    for (let entry of transpilerPackageEntries(join(repoRoot, from), names)) {
      hash.update(`package ${entry}\0`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

// The codemod's version: `indexerVersion`, which covers the translator, then a
// hash of the codemod's own files.
export function computeCodemodVersion(
  indexerVersion: string,
  repoRoot?: string,
): string {
  let own = computeIndexerVersion({
    repoRoot,
    inputs: CODEMOD_VERSION_INPUTS,
    packages: [],
  });
  return `${indexerVersion}-${own}`;
}

// Computes the version, makes it what `indexerVersion()` answers in this
// process, and the codemod's what `codemodVersion()` does, and logs it, so an operator can read it from a running process.
// A failure is logged rather than thrown: nothing routes on the version yet,
// and a reader that needs it throws when it asks.
export function initIndexerVersion(): void {
  try {
    let version = computeIndexerVersion();
    setIndexerVersion(version);
    setCodemodVersion(computeCodemodVersion(version));
    log.info(`indexer_version=${version}`);
  } catch (e) {
    log.error(`Could not compute indexer_version: ${String(e)}`);
  }
}

// Every file under `path` (or `path` itself), sorted, leaving out
// `node_modules` and dotfiles such as editor and Finder droppings. A symlink
// is an error: the walk doesn't follow it, so an edit through it would leave
// the hash unchanged.
function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) {
    return [path];
  }
  let files: string[] = [];
  for (let entry of readdirSync(path, {
    recursive: true,
    withFileTypes: true,
  })) {
    let file = join(entry.parentPath, entry.name);
    let hashed = relative(path, file)
      .split(sep)
      .every((part) => part !== 'node_modules' && !part.startsWith('.'));
    if (!hashed) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      throw new Error(`indexer_version can't hash the symlink ${file}`);
    }
    if (entry.isFile()) {
      files.push(file);
    }
  }
  return files.sort();
}
