import {
  convertRealm,
  type RealmModule,
} from '@cardstack/runtime-common/codemod/convert-realm';
import type { RealmReport } from '@cardstack/runtime-common/codemod/realm-report';
import { hasExecutableExtension } from '@cardstack/runtime-common/executable-extensions';
import { isLoopbackHostname } from '@cardstack/runtime-common/is-https-loopback';
import { limiter } from '@cardstack/runtime-common/limiter';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import type { PrefixRealmNetwork } from '@cardstack/runtime-common/prefix-realm-network';
import { isPrefixForm } from '@cardstack/runtime-common/realm-identifiers';
import { SupportedMimeType } from '@cardstack/runtime-common/supported-mime-type';
import {
  CodemodRefusal,
  decode,
  localModules,
  localPath,
  locate,
  type LocalRealm,
} from './codemod-directory.ts';

// Runs the codemod over a realm that a realm server on this machine serves,
// through the realm's API. `scripts/codemod-bxl.ts` is the command over it.

export interface RealmServerAccess {
  // Sends a request as the signed-in user.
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
  let known = await locate(realms);
  let edited = new Set<string>();
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let modules = new ServedModules(realmURL, known, server);
    // The codemod reads an edited file that another imports, and leaves it as
    // it is. So nothing it writes needs a change to that file.
    let listed = (await modules.list()).filter((url) => !edited.has(url));
    let { files, report } = await convertRealm({
      realm: server.network.unresolveURL(realmURL),
      modules: listed.map((url) => server.network.unresolveURL(url)),
      lookupModule: (identifier) => modules.lookup(identifier),
    });
    let changed = files.map(({ moduleURL, source }) => ({
      url: server.network.toURLHref(moduleURL),
      source,
    }));
    if (write && changed.length > 0) {
      let editedNow = await modules.editedSinceRead();
      if (editedNow.length > 0) {
        editedNow.forEach((url) => edited.add(url));
        continue;
      }
      await writeFiles(realmURL, changed, server);
    }
    let pathOf = (url: string) => localPath(url.slice(realmURL.length));
    return {
      report,
      changed: changed.map(({ url }) => pathOf(url)),
      editedMeanwhile: [...edited]
        .filter((url) => url.startsWith(realmURL))
        .map(pathOf)
        .sort(),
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
  #realmURL: string;
  #server: RealmServerAccess;
  #local: ReturnType<typeof localModules>;
  #read = new Map<string, ServedFile>();
  #limit = limiter(MAX_CONCURRENT_READS);

  constructor(
    realmURL: string,
    known: LocalRealm[],
    server: RealmServerAccess,
  ) {
    this.#realmURL = realmURL;
    this.#server = server;
    this.#local = localModules(known);
  }

  // The URLs of the realm's modules, but for those it ignores.
  async list(): Promise<string[]> {
    let url = `${this.#realmURL}_mtimes`;
    let response = await this.#server.fetch(url, {
      headers: { Accept: SupportedMimeType.Mtimes },
    });
    if (!response.ok) {
      throw await failure(`${this.#realmURL} could not be read`, response);
    }
    let { data } = (await response.json()) as {
      data: { id: string; attributes: { mtimes: Record<string, number> } };
    };
    // A tunnel or a proxy can put a deployed realm at an address here.
    if (data.id !== this.#realmURL) {
      throw new CodemodRefusal(
        `The realm at ${this.#realmURL} says its URL is ${data.id}. Give a realm's own URL.`,
      );
    }
    return Object.keys(data.attributes.mtimes).filter((url) =>
      hasExecutableExtension(url),
    );
  }

  async lookup(
    identifier: string,
  ): Promise<RealmModule | 'missing' | 'unmapped' | 'non-realm'> {
    let { network } = this.#server;
    let url =
      !isPrefixForm(identifier) || network.realmForReference(identifier)
        ? network.toURLHref(identifier)
        : undefined;
    if (!url?.startsWith(this.#realmURL)) {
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

  // The files whose text isn't what the conversion read, or that are gone.
  async editedSinceRead(): Promise<string[]> {
    let edited = await Promise.all(
      [...this.#read.values()].map(({ url, source }) =>
        this.#limit(async () => {
          let now = await this.#fetch(url);
          return typeof now === 'string' || now.source !== source ? [url] : [];
        }),
      ),
    );
    return edited.flat();
  }

  async #fetch(url: string): Promise<ServedFile | 'missing' | 'non-realm'> {
    let isOwn = url.startsWith(this.#realmURL);
    // The realm's cache can be behind an edit made on disk.
    let request = new URL(url);
    request.search = 'noCache';
    let response: Response;
    try {
      response = await this.#server.fetch(request.href, {
        headers: { Accept: SupportedMimeType.CardSource },
      });
    } catch (error) {
      if (isOwn) {
        throw error;
      }
      // The user can't read the realm it is in.
      return 'missing';
    }
    if (response.status === 404 || (!isOwn && !response.ok)) {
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

// Writes the files in one request, which the realm makes one commit of.
//
// The realm can't be asked to check that a batch's files are still what they
// were, so an edit that lands between the last read and this is overwritten.
async function writeFiles(
  realmURL: string,
  files: { url: string; source: string }[],
  server: RealmServerAccess,
): Promise<void> {
  let response = await server.fetch(`${realmURL}_atomic`, {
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
  if (!response.ok) {
    throw await failure(
      response.status < 500
        ? `Nothing was written, because ${realmURL} refused it`
        : `${realmURL} failed while it wrote, and may have written some of the files. Run the codemod again`,
      response,
    );
  }
}

async function failure(
  what: string,
  response: Response,
): Promise<CodemodRefusal> {
  let body = (await response.text()).slice(0, 500);
  return new CodemodRefusal(`${what}: HTTP ${response.status} ${body}`.trim());
}
