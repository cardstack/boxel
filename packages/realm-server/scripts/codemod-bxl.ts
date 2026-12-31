// Converts the computed fields of a realm on this machine, in a directory or
// served by a local realm server, from JavaScript to BXL, or reports what that
// would change. Run it through `mise run codemod:bxl`. The `bxl-codemod` skill
// says when to, and how to read the report.

import { relative, resolve } from 'path';
import { parseArgs } from 'util';

import {
  realmReportMarkdown,
  type RealmReport,
} from '@cardstack/runtime-common/codemod/realm-report';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import { prefixRealmNetworkFor } from '@cardstack/runtime-common/prefix-realm-network';
import {
  CodemodRefusal,
  convertDirectory,
  writeConversion,
  type LocalRealm,
} from '../lib/codemod-directory.ts';
import {
  convertServedRealm,
  NoRealmAccess,
  servedRealmURL,
  type RealmServerAccess,
} from '../lib/codemod-served-realm.ts';

const USAGE = `usage: mise run codemod:bxl -- <directory or realm URL> [options]

  A realm URL is for a realm that a realm server on this machine serves. It is
  read and written as the Boxel CLI's active profile, or the one BOXEL_PROFILE
  names.

  --write                    Rewrite the files. Without it nothing is written.
  --map <realm>=<directory>  Where the files of another realm are, by its URL or
                             prefix, such as @cardstack/catalog/=../boxel-catalog.
                             Repeat it for each realm the modules import.
  --allow-dirty              Write over changes that aren't committed to git.
                             For a directory only.
  --profile <id>             The Boxel CLI profile to use. For a realm URL only.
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
        profile: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
    if (positionals.length !== 1) {
      throw new Error('Give one directory or realm URL.');
    }
    let [target] = positionals;
    let isURL = /^https?:/i.test(target);
    if (isURL && values['allow-dirty']) {
      throw new Error('--allow-dirty is for a directory, not a realm URL.');
    }
    if (!isURL && values.profile !== undefined) {
      throw new Error('--profile is for a realm URL, not a directory.');
    }
    if (values.profile === '') {
      throw new Error('--profile was given an empty value.');
    }
    return { ...values, target: isURL ? target : fromCaller(target), isURL };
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

// Signs in to the realm server that serves a realm as the Boxel CLI does. The
// CLI's modules are loaded only here, since a directory needs none of them.
async function signIn(
  realmURL: string,
  profileId = process.env.BOXEL_PROFILE,
): Promise<RealmServerAccess> {
  let [{ getProfileManager, NO_ACTIVE_PROFILE_ERROR }, { describeFetchError }] =
    await Promise.all([
      import('../../boxel-cli/src/lib/profile-manager.ts'),
      import('../../boxel-cli/src/lib/describe-fetch-error.ts'),
    ]);
  let profiles = getProfileManager();
  if (profileId) {
    try {
      profiles.selectProfile(profileId);
    } catch (error) {
      throw new CodemodRefusal((error as Error).message);
    }
  }
  let active = profiles.getActiveProfile();
  if (!active) {
    throw new CodemodRefusal(NO_ACTIVE_PROFILE_ERROR);
  }
  let serverURL = ensureTrailingSlash(active.profile.realmServerUrl);
  if (!realmURL.startsWith(serverURL)) {
    throw new CodemodRefusal(
      `The Boxel CLI's profile ${active.id} is for ${serverURL}, which doesn't serve ${realmURL}. Name one for that realm's server with --profile. \`boxel profile list\` shows them.`,
    );
  }
  // Neither message holds a token.
  let orRefuse = async <T>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } catch (error) {
      let message = describeFetchError(error);
      // `fetch` rejects with a `TypeError` when a request fails. The CLI throws
      // the rest itself, when it has no token for the realm.
      throw error instanceof TypeError
        ? new CodemodRefusal(message)
        : new NoRealmAccess(message);
    }
  };
  return {
    fetch: (url, init) => orRefuse(profiles.authedRealmFetch(url, init)),
    network: await orRefuse(prefixRealmNetworkFor(serverURL)),
  };
}

interface Outcome {
  report: RealmReport;
  // The realm's root directory or URL.
  root: string;
  changed: string[];
  notes: string[];
  // Where the files are as they were before the write, when git can't tell.
  backup?: string;
}

async function convertFiles(
  directory: string,
  realms: LocalRealm[],
  { write, allowDirty }: { write: boolean; allowDirty: boolean },
): Promise<Outcome> {
  let conversion = await convertDirectory(directory, realms);
  if (write) {
    await writeConversion(conversion, { allowDirty });
  }
  let { root, report, changed, otherRealms } = conversion;
  return {
    report,
    root,
    changed: changed.map(({ path }) => relative(root, path)),
    notes: otherRealms.map(
      (other) =>
        `Left alone: ${other} is a realm of its own. Convert it by itself.`,
    ),
  };
}

async function convertServed(
  url: string,
  realms: LocalRealm[],
  { write, profile }: { write: boolean; profile?: string },
): Promise<Outcome> {
  let root = servedRealmURL(url);
  let { report, changed, editedMeanwhile, backup } = await convertServedRealm(
    root,
    { realms, write, server: await signIn(root, profile) },
  );
  return {
    report,
    root,
    changed,
    notes: editedMeanwhile.map(
      (path) =>
        `Left alone: ${path} changed while the codemod ran. Run it again to convert it.`,
    ),
    backup,
  };
}

async function main() {
  let args = readArgs();
  let realms = [...args.map.map(readMapping), ...REPO_REALMS];
  let { report, root, changed, notes, backup } = args.isURL
    ? await convertServed(args.target, realms, args)
    : await convertFiles(args.target, realms, {
        write: args.write,
        allowDirty: args['allow-dirty'],
      });
  console.log(
    args.json ? JSON.stringify(report, null, 2) : realmReportMarkdown(report),
  );

  // The rest goes to stderr, so the report can go to a file by itself.
  for (let note of notes) {
    console.error(note);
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
    for (let path of changed) {
      console.error(`  ${path}`);
    }
    if (backup) {
      console.error(`The files as they were are in ${backup}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof CodemodRefusal ? error.message : error);
  process.exitCode = 1;
});
