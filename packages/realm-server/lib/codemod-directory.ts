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
  // The realm's root: the nearest directory that holds a realm, at or above the
  // one converted.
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
  let known = await locate(realms);
  // Used only when nothing on this machine says where the realm is served. The
  // path keeps `../` from leading back into the realm.
  let placeholder = `https://realm.invalid/${encodeURIComponent(basename(root))}/`;
  known.push({
    address: (await syncedRealm(root)) ?? placeholder,
    directory: root,
  });
  let realm = addressOf(root, known);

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

  let { lookupModule, read } = localModules(known);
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

// The realms with their addresses and directories as `localModules` takes them.
export async function locate(realms: LocalRealm[]): Promise<LocalRealm[]> {
  return await Promise.all(
    realms.map(async ({ address, directory }) => ({
      address: realmAddress(address),
      directory: await realDirectory(directory),
    })),
  );
}

// The first of a realm's addresses names its modules, whichever one an import
// uses.
function addressOf(directory: string, known: LocalRealm[]): string {
  return known.find((realm) => realm.directory === directory)!.address;
}

// Reads the modules of realms on this machine.
export function localModules(known: LocalRealm[]) {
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
    let realm = addressOf(mapped.directory, known);
    let moduleURL = urlOf(realm, mapped.directory, found.path);
    let first = read.get(moduleURL) ?? found;
    read.set(moduleURL, first);
    return { moduleURL, realm, source: first.source };
  };
  return { lookupModule, read };
}

// Writes what `convertDirectory` changed: every file or none, since a file can
// import a helper added to another.
export async function writeConversion(
  { root, changed }: DirectoryConversion,
  { allowDirty }: { allowDirty: boolean },
): Promise<void> {
  if (!allowDirty) {
    let uncommitted = await uncommittedOf(changed.map(({ path }) => path));
    if (uncommitted.length > 0) {
      throw new CodemodRefusal(
        [
          'Nothing was written, because git has no commit of these files as they are:',
          ...uncommitted.map((path) => `  ${relative(root, path)}`),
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
  for (let [i, { path, source }] of changed.entries()) {
    try {
      await writeFile(path, source);
    } catch (error) {
      let lost = await restore(changed.slice(0, i + 1));
      throw new CodemodRefusal(
        [
          `${relative(root, path)} could not be written: ${(error as Error).message}`,
          ...(lost.length === 0
            ? ['Every file is as it was. Fix that, and run it again.']
            : [
                'These files could not be put back as they were:',
                ...lost.map(({ path }) => `  ${relative(root, path)}`),
              ]),
        ].join('\n'),
      );
    }
  }
}

// Puts back the text the codemod read, and returns the files it couldn't.
async function restore(files: ChangedFile[]): Promise<ChangedFile[]> {
  let lost: ChangedFile[] = [];
  for (let file of files) {
    try {
      // A file that was never opened for writing still has its text.
      if ((await textOf(file.path)) !== file.authored) {
        await writeFile(file.path, file.authored);
      }
    } catch {
      lost.push(file);
    }
  }
  return lost;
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
      throw new CodemodRefusal(
        `${directory} is not in a realm: neither it nor a directory above it has a ${REALM_MARKERS.join(' or ')}.`,
      );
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
  let gitIgnored = await gitIgnoredIn(directory);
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
          // Tools keep their own files in these: `.git`, and the copies of a
          // synced workspace the Boxel CLI keeps in `.boxel-history`.
          !entry.name.startsWith('.') &&
          !isIgnored(`${path}/`, here) &&
          !gitIgnored(path)
        ) {
          await walk(path, here);
        }
      } else if (
        // Not a symbolic link, whose file may be outside the directory.
        entry.isFile() &&
        hasExecutableExtension(entry.name) &&
        !isIgnored(path, here) &&
        !gitIgnored(path)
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

// Which paths in a directory git ignores. None are when the directory isn't in
// a checkout, or is in one that ignores all of it.
async function gitIgnoredIn(
  directory: string,
): Promise<(path: string) => boolean> {
  let top = await git(directory, ['rev-parse', '--show-toplevel']);
  if (top === undefined) {
    return () => false;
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
  // An entry is two letters of status, a space, and the path of a file or a
  // whole directory from the top of the checkout.
  let ignored = (status ?? '')
    .split('\0')
    .filter((entry) => entry.startsWith('!!'))
    .map((entry) => join(top.trimEnd(), entry.slice(3)));
  if (ignored.some((path) => isInside(directory, path))) {
    return () => false;
  }
  return (path) => ignored.some((entry) => isInside(path, entry));
}

// The files whose text git couldn't give back, because the last commit of the
// checkout each is in doesn't hold it. Outside a checkout there is no commit to
// compare with, and none are listed. It compares the files themselves because
// `git status` says nothing of an edit to an ignored file, one in a checkout
// inside this one, or one marked `skip-worktree` or `assume-unchanged`.
async function uncommittedOf(paths: string[]): Promise<string[]> {
  let uncommitted: string[] = [];
  for (let dir of new Set(paths.map((path) => dirname(path)))) {
    if ((await git(dir, ['rev-parse', '--show-toplevel'])) === undefined) {
      continue;
    }
    let names = paths
      .filter((path) => dirname(path) === dir)
      .map((path) => basename(path));
    let tree = await git(dir, ['ls-tree', '-z', 'HEAD', '--', ...names]);
    // An entry is `<mode> blob <hash>`, a tab, and the name.
    let committed = new Map(
      (tree ?? '')
        .split('\0')
        .filter(Boolean)
        .map((entry) => {
          let [about, name] = entry.split('\t', 2);
          return [name, about.split(' ')[2]];
        }),
    );
    let hashes = (await git(dir, ['hash-object', '--', ...names]))!.split('\n');
    uncommitted.push(
      ...names
        .filter((name, i) => committed.get(name) !== hashes[i])
        .map((name) => join(dir, name)),
    );
  }
  return uncommitted;
}

// What a git command prints, or undefined outside a checkout or, for a command
// that reads the last commit, in one that has none.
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
        } else if (
          stderr.includes('not a git repository') ||
          stderr.includes('Not a valid object name HEAD')
        ) {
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
    let bytes = await bytesOf(path + extension);
    if (bytes !== undefined) {
      return {
        path: path + extension,
        source: decode(bytes, path + extension),
      };
    }
  }
  return undefined;
}

// A module's text, which gives the same bytes when it is written back.
export function decode(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new CodemodRefusal(
      `${path} is not valid UTF-8. Save it as UTF-8, and run it again.`,
    );
  }
}

async function textOf(path: string): Promise<string | undefined> {
  return (await bytesOf(path))?.toString('utf8');
}

async function bytesOf(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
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

export function localPath(urlPath: string): string {
  let [path] = urlPath.split(/[?#]/, 1);
  try {
    return decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding, so it is a name with a `%` in it.
    return path;
  }
}
