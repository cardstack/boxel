import { execFile } from 'child_process';
import { readdir, readFile, realpath, stat, writeFile } from 'fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'path';

import {
  convertRealm,
  type RealmModule,
} from '@cardstack/runtime-common/codemod/convert-realm';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import {
  executableExtensions,
  hasExecutableExtension,
} from '@cardstack/runtime-common/executable-extensions';
import { ignore, type Ignore } from '@cardstack/runtime-common/ignore';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import {
  isAbsoluteIdentifier,
  resolveRRIReference,
  rri,
} from '@cardstack/runtime-common/realm-identifiers';

// Runs the codemod over a realm's files on this machine.
// `scripts/codemod-bxl.ts` is the command over it.

// A realm whose files are on this machine. A realm can have several addresses.
export interface LocalRealm {
  // The realm's URL or registered prefix.
  address: string;
  directory: string;
}

export interface ChangedFile {
  path: string;
  // The text the codemod read, and what it makes of it.
  authored: string;
  source: string;
}

export interface DirectoryConversion {
  // The realm's root: the directory, or the nearest one above it that holds a
  // realm.
  root: string;
  report: RealmReport;
  changed: ChangedFile[];
  // Directories inside the converted one that are realms themselves, which are
  // left alone.
  otherRealms: string[];
}

// A message for the person who ran the command, with no stack worth printing.
export class CodemodRefusal extends Error {}

const SYNC_MANIFEST = '.boxel-sync.json';
const REALM_MARKERS = ['realm.json', SYNC_MANIFEST];
const IGNORE_FILES = ['.gitignore', '.boxelignore'];

// Converts the modules in `directory` as part of the realm it is in, and
// writes nothing. `realms` says where the other realms its modules import are.
export async function convertDirectory(
  directory: string,
  realms: LocalRealm[],
): Promise<DirectoryConversion> {
  directory = await realDirectory(directory);
  let root = await realmRootOf(directory);
  let known = await Promise.all(
    realms.map(async ({ address, directory }) => ({
      address: realmAddress(address),
      directory: await realDirectory(directory),
    })),
  );
  // Used only when nothing on this machine says where the realm is served. The
  // path keeps `../` from leading back into the realm.
  let placeholder = `https://realm.invalid/${encodeURIComponent(basename(root))}/`;
  known.push({
    address: (await syncedRealm(root)) ?? placeholder,
    directory: root,
  });
  // The first of a realm's addresses names its modules, whichever one an import
  // uses.
  let addressOf = (dir: string) =>
    known.find((realm) => realm.directory === dir)!.address;
  let realm = addressOf(root);

  let { paths, otherRealms } = await modulesIn(directory, root);
  if (paths.length === 0) {
    throw new CodemodRefusal(
      [
        `${directory} has no modules to convert. Ignored files are left alone.`,
        ...otherRealms.map(
          (other) => `${other} is a realm of its own. Convert it by itself.`,
        ),
      ].join('\n'),
    );
  }

  // Each module by URL, as it was first read, which is the text the codemod
  // converts however often it asks for the module.
  let read = new Map<string, { path: string; source: string }>();
  let lookupModule = async (
    identifier: string,
  ): Promise<RealmModule | 'missing' | 'unmapped'> => {
    let [mapped] = known
      .filter(({ address }) => identifier.startsWith(address))
      .sort((a, b) => b.address.length - a.address.length);
    if (!mapped) {
      return 'unmapped';
    }
    let path = join(
      mapped.directory,
      localPath(identifier.slice(mapped.address.length)),
    );
    if (!isInside(path, mapped.directory)) {
      return 'missing';
    }
    let found = await readModule(path);
    if (!found) {
      return 'missing';
    }
    let realm = addressOf(mapped.directory);
    let moduleURL = urlOf(realm, mapped.directory, found.path);
    let first = read.get(moduleURL) ?? found;
    read.set(moduleURL, first);
    return { moduleURL, realm, source: first.source };
  };

  let { files, report } = await convertRealm({
    realm,
    modules: paths.map((path) => urlOf(realm, root, path)),
    lookupModule,
  });
  return {
    root,
    report,
    changed: files.map(({ moduleURL, source }) => {
      let { path, source: authored } = read.get(moduleURL)!;
      return { path, authored, source };
    }),
    otherRealms,
  };
}

// Writes what `convertDirectory` changed: every file, or none when one can't
// be written safely, since a file can import a helper added to another.
export async function writeConversion(
  { root, changed }: DirectoryConversion,
  { allowDirty }: { allowDirty: boolean },
): Promise<void> {
  if (!allowDirty) {
    let git = await gitStatus(root);
    let dirty = changed.filter(({ path }) => git?.isUncommitted(path));
    if (dirty.length > 0) {
      throw new CodemodRefusal(
        [
          'Nothing was written, because these files have changes git has no commit of:',
          ...dirty.map(({ path }) => `  ${relative(root, path)}`),
          'Commit or stash them, or pass --allow-dirty to convert them as they are.',
        ].join('\n'),
      );
    }
  }
  let current = await Promise.all(
    changed.map(({ path }) => readModule(path, [''])),
  );
  let edited = changed.filter(
    ({ authored }, i) => current[i]?.source !== authored,
  );
  if (edited.length > 0) {
    throw new CodemodRefusal(
      [
        'Nothing was written, because these files changed while the codemod ran:',
        ...edited.map(({ path }) => `  ${relative(root, path)}`),
        'Run it again.',
      ].join('\n'),
    );
  }
  for (let { path, source } of changed) {
    await writeFile(path, source);
  }
}

function realmAddress(address: string): string {
  if (!isAbsoluteIdentifier(address)) {
    throw new CodemodRefusal(
      `${address} is not a realm's URL or prefix, such as https://localhost:4201/experiments/ or @cardstack/catalog/.`,
    );
  }
  return ensureTrailingSlash(address);
}

async function realDirectory(directory: string): Promise<string> {
  let isDirectory = await stat(directory).then(
    (found) => found.isDirectory(),
    () => false,
  );
  if (!isDirectory) {
    throw new CodemodRefusal(`${directory} is not a directory.`);
  }
  return await realpath(directory);
}

async function realmRootOf(directory: string): Promise<string> {
  for (let dir = directory; ; dir = dirname(dir)) {
    let markers = await Promise.all(
      REALM_MARKERS.map((marker) => textOf(join(dir, marker))),
    );
    if (markers.some((marker) => marker !== undefined)) {
      return dir;
    }
    if (dir === dirname(dir)) {
      return directory;
    }
  }
}

// The realm a workspace synced with the Boxel CLI came from.
async function syncedRealm(root: string): Promise<string | undefined> {
  let manifest = await textOf(join(root, SYNC_MANIFEST));
  if (manifest === undefined) {
    return undefined;
  }
  try {
    let { realmUrl } = JSON.parse(manifest);
    return typeof realmUrl === 'string' && isAbsoluteIdentifier(realmUrl)
      ? ensureTrailingSlash(realmUrl)
      : undefined;
  } catch {
    // The CLI treats a manifest it can't read as absent too.
    return undefined;
  }
}

// The modules in `directory` that the realm at `root` and git don't ignore.
async function modulesIn(
  directory: string,
  root: string,
): Promise<{ paths: string[]; otherRealms: string[] }> {
  let git = await gitStatus(directory);
  let paths: string[] = [];
  let otherRealms: string[] = [];
  let walk = async (dir: string, above: IgnoreRules[]): Promise<void> => {
    let entries = await readdir(dir, { withFileTypes: true });
    if (
      dir !== directory &&
      entries.some(({ name }) => REALM_MARKERS.includes(name))
    ) {
      otherRealms.push(dir);
      return;
    }
    let here = [...above, await ignoreRulesIn(dir)];
    for (let entry of entries) {
      let path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name !== 'node_modules' &&
          entry.name !== '.git' &&
          !isIgnored(`${path}/`, here) &&
          !git?.isIgnored(path)
        ) {
          await walk(path, here);
        }
      } else if (
        // Not a symbolic link, whose file may be outside the directory.
        entry.isFile() &&
        hasExecutableExtension(entry.name) &&
        !isIgnored(path, here) &&
        !git?.isIgnored(path)
      ) {
        paths.push(path);
      }
    }
  };
  // The rules of the directories above it, from the realm's root down.
  let above: IgnoreRules[] = [];
  for (let dir = directory; dir !== root; ) {
    dir = dirname(dir);
    above.unshift(await ignoreRulesIn(dir));
  }
  await walk(directory, above);
  return { paths, otherRealms: otherRealms.sort() };
}

// The rules a directory's own ignore files hold, for the paths in it.
interface IgnoreRules {
  dir: string;
  rules: Ignore;
}

async function ignoreRulesIn(dir: string): Promise<IgnoreRules> {
  let rules = ignore();
  for (let name of IGNORE_FILES) {
    rules.add((await textOf(join(dir, name))) ?? '');
  }
  return { dir, rules };
}

// Whether the last rule that matches a path ignores it, where a deeper
// directory's rules come after those above it, as in git.
function isIgnored(path: string, inDirs: IgnoreRules[]): boolean {
  let result = false;
  for (let { dir, rules } of inDirs) {
    let local = path.slice(dir.length + 1).replaceAll(sep, '/');
    let { ignored, unignored } = rules.test(local);
    result = ignored || (result && !unignored);
  }
  return result;
}

interface GitStatus {
  isIgnored(path: string): boolean;
  // Whether writing the path would lose text git has no commit of.
  isUncommitted(path: string): boolean;
}

// What git says about the paths in a directory, or undefined when it isn't in a
// checkout, or is in one that ignores the whole directory.
async function gitStatus(directory: string): Promise<GitStatus | undefined> {
  let top = await git(directory, ['rev-parse', '--show-toplevel']);
  if (top === undefined) {
    return undefined;
  }
  let status = await git(directory, [
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=all',
    '--ignored=matching',
    '--',
    '.',
  ]);
  let entries = (status ?? '')
    .split('\0')
    .filter(Boolean)
    // Two letters of status, a space, and a path from the top of the checkout.
    .map((entry) => ({
      ignored: entry.startsWith('!!'),
      path: join(top.trimEnd(), entry.slice(3)),
    }));
  let ignored = entries.filter((e) => e.ignored).map(({ path }) => path);
  let uncommitted = entries.filter((e) => !e.ignored).map(({ path }) => path);
  if (ignored.some((path) => isInside(directory, path))) {
    return undefined;
  }
  // An entry can be a directory: an ignored one, or a checkout of its own.
  let covers = (paths: string[], path: string) =>
    paths.some((entry) => isInside(path, entry));
  return {
    isIgnored: (path) => covers(ignored, path),
    isUncommitted: (path) => covers(uncommitted, path),
  };
}

// What a git command prints, or undefined outside a checkout.
function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, LC_ALL: 'C' },
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
        } else if (stderr.includes('not a git repository')) {
          resolve(undefined);
        } else {
          reject(
            new CodemodRefusal(
              `git ${args[0]} failed in ${cwd}: ${(stderr || error.message).trim()}`,
            ),
          );
        }
      },
    );
  });
}

function isInside(path: string, directory: string): boolean {
  let local = relative(directory, path);
  return local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

// The module at a path that may lack its extension.
async function readModule(
  path: string,
  extensions = hasExecutableExtension(path) ? [''] : executableExtensions,
): Promise<{ path: string; source: string } | undefined> {
  for (let extension of extensions) {
    let source = await textOf(path + extension);
    if (source !== undefined) {
      return { path: path + extension, source };
    }
  }
  return undefined;
}

async function textOf(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    let { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      return undefined;
    }
    throw error;
  }
}

// The URL of a file, spelled as resolving a relative import spells it.
function urlOf(address: string, directory: string, path: string): string {
  let local = relative(directory, path).split(sep).map(encodeSegment).join('/');
  return resolveRRIReference(`./${local}`, rri(address));
}

function encodeSegment(segment: string): string {
  return encodeURI(segment).replace(/[?#]/g, encodeURIComponent);
}

function localPath(urlPath: string): string {
  let [path] = urlPath.split(/[?#]/, 1);
  try {
    return decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding, so it is a name with a `%` in it.
    return path;
  }
}
