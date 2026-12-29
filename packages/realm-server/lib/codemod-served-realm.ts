import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import {
  convertRealm,
  type RealmModule,
} from '@cardstack/runtime-common/codemod/convert-realm';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { hasExecutableExtension } from '@cardstack/runtime-common/executable-extensions';
import { isLoopbackHostname } from '@cardstack/runtime-common/is-https-loopback';
import { limiter } from '@cardstack/runtime-common/limiter';
import {
  ensureTrailingSlash,
  RealmPaths,
} from '@cardstack/runtime-common/paths';
import type { PrefixRealmNetwork } from '@cardstack/runtime-common/prefix-realm-network';
import { isPrefixForm } from '@cardstack/runtime-common/realm-identifiers';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import {
  CodemodRefusal,
  decode,
  localModules,
  locate,
  type LocalRealm,
} from './codemod-directory.ts';

// Runs the codemod over a realm that a realm server on this machine serves,
// through the realm's API. `scripts/codemod-bxl.ts` is the command over it.

// The signed-in user has no way into the realm a request is for.
export class NoRealmAccess extends CodemodRefusal {}

export interface RealmServerAccess {
  // Sends a request as the signed-in user. Rejects with `NoRealmAccess`, or
  // with another `CodemodRefusal` when the request fails.
  fetch(url: string, init?: RequestInit): Promise<Response>;
  // Where the realm server serves each realm that has a prefix.
  network: PrefixRealmNetwork;
}

export interface ServedRealmConversion {
  report: RealmReport;
  // The files that changed, or that would without `write`, by path in the realm.
  changed: string[];
  // The files left alone because they changed after they were read.
  editedMeanwhile: string[];
  // The directory that holds the changed files as they were, when any were
  // written.
  backup?: string;
}

const MAX_CONCURRENT_READS = 10;

// How often the realm is converted again because its files keep changing.
const MAX_ATTEMPTS = 5;

// The realm's URL with its trailing slash. Refuses one that isn't on this
// machine.
export function servedRealmURL(url: string): string {
  if (!URL.canParse(url)) {
    throw new CodemodRefusal(`${url} is not a valid URL.`);
  }
  let { origin, pathname, hostname } = new URL(url);
  if (!isLoopbackHostname(hostname)) {
    throw new CodemodRefusal(
      `${url} is not on this machine. The platform converts deployed realms. To convert a copy you have synced, give its directory.`,
    );
  }
  return ensureTrailingSlash(`${origin}${pathname}`);
}

// Converts the realm's modules and, with `write`, writes them back as one
// commit. `realms` says where on this machine the other realms its modules
// import are. One that isn't there is read from the realm server.
export async function convertServedRealm(
  url: string,
  {
    realms,
    write,
    server,
  }: { realms: LocalRealm[]; write: boolean; server: RealmServerAccess },
): Promise<ServedRealmConversion> {
  let realmURL = servedRealmURL(url);
  let paths = new RealmPaths(new URL(realmURL));
  // In the form `ServedModules` looks a module up by, whichever one was given.
  let known = (await locate(realms)).map(({ address, directory }) => ({
    address: server.network.unresolveURL(address),
    directory,
  }));
  let edited = new Set<string>();
  let backup: string | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let modules = new ServedModules(paths, known, server);
    // The codemod reads an edited file that another imports, and leaves it as
    // it is. So nothing it writes needs a change to that file.
    let listed = (await modules.list()).filter((url) => !edited.has(url));
    let { files, report } = await convertRealm({
      realm: server.network.unresolveURL(realmURL),
      modules: listed.map((url) => server.network.unresolveURL(url)),
      lookupModule: (identifier) => modules.lookup(identifier),
    });
    let changed = files.map(({ moduleURL, source }) => {
      let url = server.network.toURL(moduleURL);
      return {
        url: url.href,
        path: paths.local(url),
        authored: modules.sourceOf(url.href),
        source,
      };
    });
    if (write && changed.length > 0) {
      let editedNow = await modules.editedSinceRead();
      if (editedNow.length > 0) {
        editedNow.forEach((url) => edited.add(url));
        continue;
      }
      backup = await backUp(changed);
      await writeFiles(realmURL, changed, backup, server);
    }
    return {
      report,
      changed: changed.map(({ path }) => path),
      editedMeanwhile: [...edited]
        .map((url) => new URL(url))
        .filter((url) => paths.inRealm(url))
        .map((url) => paths.local(url))
        .sort(),
      backup,
    };
  }
  throw new CodemodRefusal(
    `Nothing was written, because files kept changing while the codemod ran. Run it again when nothing else is writing to ${realmURL}.`,
  );
}

interface ServedFile {
  url: string;
  // The URL of the realm that serves it.
  realmURL: string;
  source: string;
}

// The modules one conversion reads, each with the text it had when it was
// first read.
class ServedModules {
  #paths: RealmPaths;
  #server: RealmServerAccess;
  #local: ReturnType<typeof localModules>;
  #read = new Map<string, ServedFile>();
  // When each of the realm's files was last modified, before any was read.
  #listed: Record<string, number> = {};
  #limit = limiter(MAX_CONCURRENT_READS);

  constructor(
    paths: RealmPaths,
    known: LocalRealm[],
    server: RealmServerAccess,
  ) {
    this.#paths = paths;
    this.#server = server;
    this.#local = localModules(known);
  }

  // The URLs of the realm's modules, but for those it ignores.
  async list(): Promise<string[]> {
    this.#listed = await this.#mtimes();
    return Object.keys(this.#listed).filter((url) =>
      hasExecutableExtension(url),
    );
  }

  async #mtimes(): Promise<Record<string, number>> {
    let realmURL = this.#paths.url;
    let url = this.#paths.fileURL('_mtimes').href;
    let response = await this.#server.fetch(url, {
      headers: { Accept: SupportedMimeType.Mtimes },
    });
    if (!response.ok) {
      throw await failure(`${realmURL} could not be read`, response);
    }
    let { data } = (await response.json()) as {
      data: { id: string; attributes: { mtimes: Record<string, number> } };
    };
    // A tunnel or a proxy can put a deployed realm at an address here.
    if (new RealmPaths(new URL(data.id)).url !== realmURL) {
      throw new CodemodRefusal(
        `The realm at ${realmURL} says its URL is ${data.id}. Give a realm's own URL.`,
      );
    }
    return data.attributes.mtimes;
  }

  async lookup(
    identifier: string,
  ): Promise<RealmModule | 'missing' | 'unmapped' | 'non-realm'> {
    let { network } = this.#server;
    let url =
      !isPrefixForm(identifier) || network.realmForReference(identifier)
        ? network.toURLHref(identifier)
        : undefined;
    if (!url || !this.#paths.inRealm(new URL(url))) {
      let found = await this.#local.lookupModule(
        network.unresolveURL(identifier),
      );
      if (
        found !== 'unmapped' ||
        !url ||
        !isLoopbackHostname(new URL(url).hostname)
      ) {
        return found;
      }
    }
    let file = await this.#limit(() => this.#fetch(url));
    if (typeof file === 'string') {
      return file;
    }
    let first = this.#read.get(file.url) ?? file;
    this.#read.set(file.url, first);
    return {
      moduleURL: network.unresolveURL(first.url),
      realm: network.unresolveURL(first.realmURL),
      source: first.source,
    };
  }

  // The text of a file that was read.
  sourceOf(url: string): string {
    return this.#read.get(url)!.source;
  }

  // The files whose text isn't what the conversion read, or that are gone.
  //
  // Reading them all again takes seconds in a large realm. The modified times
  // take one request, so they catch an edit to a file already read again. They
  // are in whole seconds, too coarse to find every edit by themselves.
  async editedSinceRead(): Promise<string[]> {
    let edited = await Promise.all(
      [...this.#read.values()].map(({ url, source }) =>
        this.#limit(async () => {
          let now = await this.#fetch(url);
          return typeof now === 'string' || now.source !== source ? [url] : [];
        }),
      ),
    );
    if (edited.flat().length > 0) {
      return edited.flat();
    }
    let now = await this.#mtimes();
    return [...this.#read.keys()].filter(
      (url) => now[url] !== this.#listed[url],
    );
  }

  async #fetch(
    url: string,
  ): Promise<ServedFile | 'missing' | 'unmapped' | 'non-realm'> {
    let isOwn = this.#paths.inRealm(new URL(url));
    // The realm's cache can be behind an edit made on disk.
    let request = new URL(url);
    request.search = 'noCache';
    let response: Response;
    try {
      response = await this.#server.fetch(request.href, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
    } catch (error) {
      // Mapping the realm to a directory is the way to have it read.
      if (!isOwn && error instanceof NoRealmAccess) {
        return 'unmapped';
      }
      throw refusal(`${url} could not be read`, error);
    }
    if (!isOwn && [401, 403].includes(response.status)) {
      return 'unmapped';
    }
    if (
      response.status === 404 ||
      (!isOwn && response.status < 500 && !response.ok)
    ) {
      return 'missing';
    }
    if (!response.ok) {
      throw await failure(`${url} could not be read`, response);
    }
    let realmURL = response.headers.get('x-boxel-realm-url');
    if (!realmURL) {
      return 'non-realm';
    }
    let served = new URL(response.url);
    served.search = '';
    if (!hasExecutableExtension(served.pathname)) {
      return 'missing';
    }
    if (response.redirected) {
      // To the name with its extension, without `noCache`.
      return await this.#fetch(served.href);
    }
    let bytes = new Uint8Array(await response.arrayBuffer());
    return { url: served.href, realmURL, source: decode(bytes, served.href) };
  }
}

// Saves the files' text from before the conversion in a new directory, laid out
// as in the realm. A realm on this machine may have no history to go back to.
async function backUp(
  files: { path: string; authored: string }[],
): Promise<string> {
  let directory = await mkdtemp(join(tmpdir(), 'codemod-bxl-'));
  for (let { path, authored } of files) {
    let file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, authored);
  }
  return directory;
}

// Writes the files in one request, which the realm makes one commit of.
//
// The realm can't be asked to check that a batch's files are still what they
// were, so an edit that lands between the last check and this is overwritten.
async function writeFiles(
  realmURL: string,
  files: { url: string; source: string }[],
  backup: string,
  server: RealmServerAccess,
): Promise<void> {
  let failed = `${realmURL} failed while it wrote, and may have written some of the files. Run the codemod again. The files as they were are in ${backup}`;
  let response: Response;
  try {
    response = await server.fetch(`${realmURL}_atomic`, {
      method: 'POST',
      headers: {
        Accept: SupportedMimeType.JSONAPI,
        'Content-Type': SupportedMimeType.JSONAPI,
      },
      body: JSON.stringify({
        'atomic:operations': files.map(({ url, source }) => ({
          op: 'update',
          href: url,
          data: { type: 'source', attributes: { content: source }, meta: {} },
        })),
      }),
    });
  } catch (error) {
    throw refusal(failed, error);
  }
  if (response.status >= 500) {
    throw await failure(failed, response);
  }
  if (!response.ok) {
    await rm(backup, { recursive: true });
    throw await failure(
      `Nothing was written, because ${realmURL} refused it`,
      response,
    );
  }
}

function refusal(what: string, error: unknown): unknown {
  return error instanceof CodemodRefusal
    ? new CodemodRefusal(`${what}: ${error.message}`)
    : error;
}

async function failure(
  what: string,
  response: Response,
): Promise<CodemodRefusal> {
  let body = (await response.text()).slice(0, 500);
  return new CodemodRefusal(`${what}: HTTP ${response.status} ${body}`.trim());
}
