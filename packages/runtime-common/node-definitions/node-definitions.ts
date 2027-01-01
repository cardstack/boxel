import {
  addExplicitParens,
  baseRealm,
  CachingDefinitionLookup,
  fetchAllRealmsWithOwners,
  fetchRealmPermissions,
  getReader,
  hasExecutableExtension,
  internalKeyFor,
  isRealmArchived,
  logger,
  param,
  query,
  RealmPaths,
  rri,
  separatedByCommas,
  trimExecutableExtension,
  visibilityOf,
  type CacheScope,
  type DefinitionBuilder,
  type DefinitionBuildRequest,
  type DefinitionBuildResult,
  type DefinitionCacheEntry,
  type DefinitionLookup,
  type Expression,
  type PopulateDefinitionCacheEntryArgs,
  type Reader,
  type RealmIdentifier,
  type RealmResourceIdentifier,
  type VirtualNetwork,
  type RealmPermissions,
} from '../index.ts';
import { lowerOperationDeclarations } from '../card-operations/index.ts';
import { computeContentHash } from '../content-hash.ts';
import { moduleFrom, type CodeRef } from '../code-ref.ts';
import { internalKeyOf } from '../internal-key.ts';
import type {
  DefinitionCacheEntries,
  NodeDefinitionPromotion,
} from '../definition-lookup.ts';
import { realmModule } from '../definition-resolver/class-graph.ts';
import {
  resolveDefinition,
  resolveModuleDefinitions,
} from '../definition-resolver/resolve.ts';
import type {
  LowerOperations,
  ResolvedDefinition,
  ResolverContext,
} from '../definition-resolver/types.ts';
import { getMatrixUsername } from '../matrix-client.ts';
import { isUserOfMatrixServer } from '../matrix-server-name.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import {
  accountCheck,
  effectiveRealmPermissions,
} from '../realm-permission-checker.ts';
import type { ModuleIR } from '../module-ir/types.ts';
import type {
  DefinitionRead,
  VisitDefinitions,
} from '../node-indexer/index-visit.ts';
import {
  markOf,
  type IRMark,
  type KnownSchemas,
} from '../node-indexer/index-deps.ts';
import type { TaskArgs } from '../tasks/index.ts';
import type { ModuleSource } from '../translator/helpers.ts';
import { moduleTrust } from './definition-trust.ts';
import {
  buildDefinitionEntry,
  failureStatus,
  findModuleSource,
  type ModuleParser,
  type ModuleResolver,
} from './build-entry.ts';

export type { ModuleParser };

const log = logger('node-definitions');

// How long what the database says about realms (which exist, who owns them,
// who may read them) is reused. A build asks about every module it reaches.
const REALMS_TTL_MS = 30_000;
// How long `entriesFor` leaves out a module it could not read, was too slow to
// build, or did not find, and how many of those it remembers.
const UNREAD_TTL_MS = 30_000;
const MAX_UNREAD = 1_000;
// How many of the modules its visits are expected to need are read at once.
const MODULES_READ_AHEAD = 6;
// How many module IRs a build's `RealmModules` keeps.
const MAX_CACHED_IRS = 1_000;
// How many characters of source `NodeDefinitions` keeps beside them.
const MAX_SOURCE_CHARS = 64 * 1024 * 1024;
// How many of the classes no module exports `NodeDefinitions` keeps the
// definitions of.
const MAX_KNOWN_UNEXPORTED = 1_000;
// How long a module that wasn't there isn't looked for again, while the index
// has no file for it either. Finding that out asks the realm server for the
// module under every extension.
const MISSING_MODULE_MS = 30_000;
// How many of those modules `NodeDefinitions` remembers.
const MAX_KNOWN_MISSING = 1_000;
// How long a parse that failed twice in a row fails later reads at once. On a
// pool thread such a parse ran out of memory or time, which takes up to the
// pool's time limit each attempt.
const FAILED_PARSE_MS = 10 * 60_000;
// How long entries another `indexer_version` built are kept. During a rolling
// deploy two versions run at once, and neither should delete what the other
// is still using.
const OTHER_VERSION_RETENTION_MS = 24 * 60 * 60 * 1000;

interface OwningRealm {
  realmURL: string;
  ownerUserId: string;
  cacheScope: CacheScope;
  cacheUserId: string;
}

// The realms on this server, as the database had them when it was read.
interface Realms {
  readAt: number;
  // By URL, as `RealmPaths.innermost` looks for them.
  owned: Map<string, { realmURL: string; ownerUserId: string }>;
  origins: Set<string>;
  // What has been worked out from them so far, by realm, module or both.
  contexts: Map<string, Promise<OwningRealm | undefined>>;
  permissions: Map<string, Promise<RealmPermissions>>;
  isArchived: Map<string, Promise<{ isArchived: boolean }>>;
  readers: Map<string, Promise<Reader>>;
  access: Map<string, Promise<boolean>>;
}

type RealmModulesArgs = Pick<
  TaskArgs,
  'dbAdapter' | 'virtualNetwork' | 'matrixServerName' | 'getAuthedFetch'
> & {
  // `parseModuleIR` on the calling thread when omitted. The realm server
  // passes one that parses on a worker thread (ADR 074 §1.6).
  parseModule?: ModuleParser;
};

interface NodeDefinitionsArgs extends RealmModulesArgs {
  indexerVersion: string;
  // Reads the platform's icon modules, which are files of this repository.
  lookupIconModuleIR: ResolverContext['lookupIconModuleIR'];
  // Resolves a module's definitions when building its entry, on the calling
  // thread with `lookupIconModuleIR` when omitted. The realm server passes one
  // that resolves on a worker thread (ADR 074 §1.6), since resolving parses
  // again: formulas, and the JavaScript the translator reads.
  resolveModule?: ModuleResolver;
}

// A file that a module was last indexed from.
export interface IndexedModule {
  // With its extension.
  url: string;
  // Null when the index doesn't say.
  contentHash: string | null;
}

// What the index holds of modules, by URL without an extension, as the
// definition cache spells it. One it doesn't hold is left out. One that several
// files could be has them all.
export type ReadIndexedModules = (
  moduleURLs: string[],
) => Promise<Map<string, IndexedModule[]>>;

// Reads modules as IR, each as the realm that owns it reads its own files.
//
// A module's IR is cached by its content hash, for the life of the process,
// which runs one `indexer_version`. So a module is parsed once however many
// realms import it, and an IR is never stale: the source is read each time to
// learn its hash, unless the caller says which version it wants. Its readers,
// the Node builder and the lint that looks up what a module's definitions
// import, each keep their own, so it is not stored in the `modules` table. The cache sits in front of `parseModule`, so a module
// parsed on a thread is parsed once too, except when a resolve on a thread
// reaches a module whose parse hasn't finished: that parse may be waiting for
// the thread the resolve holds, so the module is parsed again on the
// resolve's thread. A parse that fails is tried once more, and one that fails
// twice is remembered for a while (`#parse`).
export class RealmModules {
  #args: RealmModulesArgs;
  // The latest read of the realms, which may still be under way.
  #realms: { readAt: number; read: Promise<Realms> } | undefined;
  #runStartedAt = 0;
  #irs = new Map<string, Promise<ModuleIR>>();
  // The sources IRs in `#irs` were parsed from, by the same key.
  #sources = new Map<string, string>();
  #sourceChars = 0;
  // The IRs in `#irs` whose parse has finished.
  #parsed = new WeakSet<Promise<ModuleIR>>();
  // Parses that failed twice in a row, by the key of `#irs`, with the time
  // until which a read fails at once with the same error.
  #failed = new Map<string, { error: unknown; until: number }>();
  #maxCachedIRs: number;
  #maxSourceChars: number;
  #parseModule: ModuleParser;

  // `maxSourceChars` bounds the sources it keeps, which only a read given
  // `indexed` uses.
  constructor(
    args: RealmModulesArgs,
    {
      maxCachedIRs = MAX_CACHED_IRS,
      maxSourceChars = 0,
    }: { maxCachedIRs?: number; maxSourceChars?: number } = {},
  ) {
    this.#args = args;
    this.#maxCachedIRs = maxCachedIRs;
    this.#maxSourceChars = maxSourceChars;
    this.#parseModule = args.parseModule ?? parseModuleIR;
  }

  // A module's URL without its extension, as the definition cache spells it:
  // the alias of a realm that has one, such as the base realm's. Undefined
  // for an identifier under a prefix no realm here is registered under.
  depFor(identifier: string): string | undefined {
    let { virtualNetwork } = this.#args;
    let url: URL;
    try {
      url = virtualNetwork.toURL(identifier);
    } catch {
      return undefined;
    }
    return trimExecutableExtension(
      (virtualNetwork.mapURL(url, 'real-to-virtual') ?? url).href,
    );
  }

  // Called when a run of builds, or a lint, starts. A module that no listed realm holds
  // makes the list be read again only when it is older than the run: a realm
  // that existed when the run's modules were written is in a newer one.
  startRun() {
    this.#runStartedAt = Date.now();
  }

  // The realm on this server that holds a module, with the key its entries
  // are cached under. Undefined when no realm here does, or when its owner is
  // on another homeserver: a worker names the user it reads as by localpart,
  // which would name a different account on this server's.
  //
  // TODO: this assumes one realm server (ADR 004 §1.9). A module in a realm on
  // another server is taken for one that no realm holds, so a definition that
  // builds on it is rejected, and so is a card of a type in it. Such a module
  // must be read as the owner of the realm that imports it, as
  // `CachingDefinitionLookup` does, since this server can't act as the owner of
  // a realm it doesn't serve.
  async owningRealm(moduleURL: string): Promise<OwningRealm | undefined> {
    let identifier = this.#args.virtualNetwork.unresolveURL(moduleURL);
    let realms = await this.#currentRealms();
    let realm = await this.#owningRealmIn(realms, identifier);
    if (realm || realms.readAt > this.#runStartedAt) {
      return realm;
    }
    return await this.#owningRealmIn(
      await this.#realmsReadAfter(this.#runStartedAt),
      identifier,
    );
  }

  // Whether a module that no realm here holds is at an origin none of them is
  // at. It may then exist on another server, where a tab reads it.
  async isElsewhere(moduleURL: string): Promise<boolean> {
    let { origins } = await this.#currentRealms();
    return !origins.has(new URL(moduleURL).origin);
  }

  async #owningRealmIn(
    realms: Realms,
    identifier: RealmResourceIdentifier,
  ): Promise<OwningRealm | undefined> {
    let { owned, contexts } = realms;
    // An answer of no is kept too: it comes from this read of the realms, and a
    // realm created since is in the next one.
    let known = contexts.get(identifier);
    if (known) {
      return await known;
    }
    let context = (async (): Promise<OwningRealm | undefined> => {
      let realm = RealmPaths.innermost(owned, identifier);
      if (!realm) {
        return undefined;
      }
      let { realmURL, ownerUserId } = realm;
      if (!isUserOfMatrixServer(ownerUserId, this.#args.matrixServerName)) {
        return undefined;
      }
      let isPublic =
        visibilityOf(await this.#permissionsOf(realms, realmURL)) === 'public';
      return {
        realmURL,
        ownerUserId,
        cacheScope: isPublic ? 'public' : 'realm-auth',
        cacheUserId: isPublic ? '' : ownerUserId,
      };
    })();
    contexts.set(identifier, context);
    context.catch(() => contexts.delete(identifier));
    return await context;
  }

  // The IR and source of a module that a build or a lint running as `userId`
  // reaches. `parseModule`, when given, parses one whose IR isn't cached in
  // place of the parser this was made with.
  //
  // `indexed`, when given, says what the index holds of a module named without
  // an extension. The version it names is used without reading the file when it
  // is cached here. Otherwise the file it names is read, as it is now, in place
  // of looking for the extension the module has.
  //
  // `source`, when given, is a `readSource` of the module begun earlier.
  async read(
    identifier: RealmResourceIdentifier,
    userId: string,
    {
      signal,
      parseModule,
      indexed,
      source,
    }: {
      signal?: AbortSignal;
      parseModule?: ModuleParser;
      source?: ReturnType<RealmModules['readSource']>;
      indexed?: (moduleURL: string) => Promise<IndexedModule | undefined>;
    } = {},
  ): Promise<ModuleSource | 'missing' | 'non-realm'> {
    let found =
      (indexed && (await this.#readIndexed(identifier, userId, indexed))) ??
      (await (source ?? this.readSource(identifier, userId, signal)));
    return typeof found === 'string'
      ? found
      : {
          ir: await this.#parse(
            this.#keyOf(
              found.url,
              ('contentHash' in found ? found.contentHash : undefined) ??
                computeContentHash(found.source),
            ),
            found.url,
            found.source,
            parseModule,
          ),
          source: found.source,
        };
  }

  // Undefined when the index doesn't settle which file the module is.
  // `contentHash` is given for a source kept here, which was hashed when it was
  // read.
  async #readIndexed(
    identifier: RealmResourceIdentifier,
    userId: string,
    indexed: (moduleURL: string) => Promise<IndexedModule | undefined>,
  ): Promise<
    { url: string; source: string; contentHash?: string } | undefined
  > {
    let moduleURL = hasExecutableExtension(identifier)
      ? undefined
      : this.depFor(identifier);
    let realm = moduleURL && (await this.readableRealm(moduleURL, userId));
    let file = moduleURL && realm && (await indexed(moduleURL));
    // The realm server refuses to serve an archived realm's files.
    if (!realm || !file || (await this.#isArchived(realm))) {
      return undefined;
    }
    let { url, contentHash } = file;
    if (contentHash !== null) {
      let source = this.#sources.get(this.#keyOf(url, contentHash));
      if (source !== undefined) {
        return { url, source, contentHash };
      }
    }
    let read = await this.#readFile(url, realm);
    return 'content' in read ? { url, source: read.content } : undefined;
  }

  // A module's authored source, with its URL and its realm's. It is read as the
  // owner of the realm that holds it, but only when `userId` may read that
  // realm; otherwise it answers as if the module weren't there. Once `signal` is
  // aborted, it rejects before the next file it would read.
  async readSource(
    identifier: RealmResourceIdentifier,
    userId: string,
    signal?: AbortSignal,
  ): Promise<
    { url: string; realmURL: string; source: string } | 'missing' | 'non-realm'
  > {
    signal?.throwIfAborted();
    let url = this.depFor(identifier);
    let realm = url && (await this.owningRealm(url));
    if (!url || !realm) {
      return 'non-realm';
    }
    if (!(await this.#mayRead(userId, realm))) {
      return 'missing';
    }
    let found = await findModuleSource(identifier, url, async (file) => {
      signal?.throwIfAborted();
      return await this.#readFile(file, realm);
    });
    return found ? { ...found, realmURL: realm.realmURL } : 'missing';
  }

  // The realm that holds a module, when `userId` may read it.
  async readableRealm(
    moduleURL: string,
    userId: string,
  ): Promise<OwningRealm | undefined> {
    let realm = await this.owningRealm(moduleURL);
    return realm && (await this.#mayRead(userId, realm)) ? realm : undefined;
  }

  // Modules by the realm that holds them, those `userId` may read.
  async byReadableRealm(
    moduleURLs: Iterable<string>,
    userId: string,
  ): Promise<{ realm: OwningRealm; modules: string[] }[]> {
    let byRealm = new Map<string, { realm: OwningRealm; modules: string[] }>();
    let modules = [...moduleURLs];
    let realms = await Promise.all(
      modules.map((moduleURL) => this.readableRealm(moduleURL, userId)),
    );
    for (let [i, moduleURL] of modules.entries()) {
      let realm = realms[i];
      if (realm) {
        let group = byRealm.get(realm.realmURL) ?? { realm, modules: [] };
        group.modules.push(moduleURL);
        byRealm.set(realm.realmURL, group);
      }
    }
    return [...byRealm.values()];
  }

  async #isArchived({ realmURL }: OwningRealm): Promise<boolean> {
    let { isArchived: archived } = await this.#currentRealms();
    let { isArchived } = await memoized(archived, realmURL, async () => ({
      isArchived: await isRealmArchived(
        this.#args.dbAdapter,
        new URL(realmURL),
      ),
    }));
    return isArchived;
  }

  async #mayRead(userId: string, realm: OwningRealm): Promise<boolean> {
    if (userId === realm.ownerUserId) {
      return true;
    }
    let { dbAdapter, matrixServerName } = this.#args;
    let realms = await this.#currentRealms();
    return await memoized(
      realms.access,
      `${realm.realmURL} ${userId}`,
      async () => {
        let isPermitted = async () => {
          let permissions = await effectiveRealmPermissions(
            await this.#permissionsOf(realms, realm.realmURL),
            userId,
            matrixServerName,
            accountCheck(dbAdapter, userId),
          );
          if (permissions.includes('read')) {
            return true;
          }
          realms.permissions.delete(realm.realmURL);
          return false;
        };
        // An answer of no from rows read earlier may be from before the
        // permission was granted.
        let wasRead = realms.permissions.has(realm.realmURL);
        return (await isPermitted()) || (wasRead && (await isPermitted()));
      },
    );
  }

  // Both a realm's visibility and who may read it are worked out from these.
  #permissionsOf(
    { permissions }: Realms,
    realmURL: string,
  ): Promise<RealmPermissions> {
    return memoized(permissions, realmURL, () =>
      fetchRealmPermissions(this.#args.dbAdapter, new URL(realmURL)),
    );
  }

  async #readFile(
    url: string,
    { realmURL, ownerUserId }: OwningRealm,
  ): Promise<{ content: string } | { status: number }> {
    let { readers } = await this.#currentRealms();
    let reader = await memoized(readers, realmURL, async () =>
      getReader(
        await this.#args.getAuthedFetch({
          realmURL,
          realmUsername: getMatrixUsername(ownerUserId),
        }),
        realmURL,
      ),
    );
    let status = 404;
    let file = await reader.readFile(new URL(url), {
      onNoFile: (answered) => (status = answered),
    });
    return file ?? { status };
  }

  // `key` is the source's, as `#keyOf` gives it. `retried` is true for the second
  // attempt at a parse that failed.
  async #parse(
    key: string,
    url: string,
    source: string,
    parseModule?: ModuleParser,
    retried = false,
  ): Promise<ModuleIR> {
    let identifier = this.#args.virtualNetwork.unresolveURL(url);
    let failed = this.#failed.get(key);
    if (failed && failed.until > Date.now()) {
      throw failed.error;
    }
    this.#failed.delete(key);
    let cached = this.#irs.get(key);
    if (cached && parseModule && !this.#parsed.has(cached)) {
      cached = undefined;
    }
    // Moved to the end, so that the first key is the least recently used.
    this.#irs.delete(key);
    let ir = cached ?? (parseModule ?? this.#parseModule)(identifier, source);
    if (!cached) {
      ir.then(
        () => this.#parsed.add(ir),
        () => {},
      );
    }
    this.#irs.set(key, ir);
    this.#keepSource(key, source);
    if (this.#irs.size > this.#maxCachedIRs) {
      this.#forget(this.#irs.keys().next().value!);
    }
    try {
      return await ir;
    } catch (error) {
      // A module that doesn't parse gets an IR holding its `parseError`, so a
      // rejection is the parser's own failure: a pool thread that ran out of
      // memory or time, or one that died and failed every job on it, some of
      // them another module's. So a failed parse is tried once more, and the
      // reads that waited for it all wait for that one. When it fails too,
      // later reads fail at once until `FAILED_PARSE_MS` has passed, rather
      // than hold a thread with another attempt.
      if (this.#irs.get(key) === ir) {
        this.#forget(key);
      }
      if (!retried) {
        return await this.#parse(key, url, source, parseModule, true);
      }
      this.#failed.delete(key);
      this.#failed.set(key, { error, until: Date.now() + FAILED_PARSE_MS });
      if (this.#failed.size > this.#maxCachedIRs) {
        this.#failed.delete(this.#failed.keys().next().value!);
      }
      throw error;
    }
  }

  #keyOf(url: string, contentHash: string): string {
    return `${contentHash} ${this.#args.virtualNetwork.unresolveURL(url)}`;
  }

  #keepSource(key: string, source: string) {
    // Moved to the end, as its IR is.
    this.#dropSource(key);
    this.#sources.set(key, source);
    this.#sourceChars += source.length;
    while (this.#sourceChars > this.#maxSourceChars && this.#sources.size > 0) {
      this.#dropSource(this.#sources.keys().next().value!);
    }
  }

  #dropSource(key: string) {
    this.#sourceChars -= this.#sources.get(key)?.length ?? 0;
    this.#sources.delete(key);
  }

  #forget(key: string) {
    this.#irs.delete(key);
    this.#dropSource(key);
  }

  async #currentRealms(): Promise<Realms> {
    return await this.#realmsReadAfter(Date.now() - REALMS_TTL_MS);
  }

  // Modules are read several at a time, so those that need a newer list than
  // the one here share the read of it.
  async #realmsReadAfter(time: number): Promise<Realms> {
    if (!this.#realms || this.#realms.readAt <= time) {
      let readAt = Date.now();
      this.#realms = { readAt, read: this.#readRealms(readAt) };
    }
    let current = this.#realms;
    try {
      return await current.read;
    } catch (error) {
      if (this.#realms === current) {
        this.#realms = undefined;
      }
      throw error;
    }
  }

  async #readRealms(readAt: number): Promise<Realms> {
    let { dbAdapter, matrixServerName, virtualNetwork } = this.#args;
    let rows = await fetchAllRealmsWithOwners(dbAdapter, matrixServerName);
    return {
      readAt,
      owned: new Map(
        rows.map(({ realm_url: realmURL, owner_user_id }) => [
          // In canonical form, as the modules asked about are, and decoded.
          new RealmPaths(
            virtualNetwork.unresolveURL(realmURL) as string as RealmIdentifier,
          ).url,
          { realmURL, ownerUserId: owner_user_id },
        ]),
      ),
      origins: new Set(rows.map(({ realm_url }) => new URL(realm_url).origin)),
      contexts: new Map(),
      permissions: new Map(),
      isArchived: new Map(),
      readers: new Map(),
      access: new Map(),
    };
  }
}

// Keeps what `compute` answers, except an answer of no: a realm created, or a
// permission granted, since then is found the next time it is asked about.
async function memoized<T>(
  memo: Map<string, Promise<T>>,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  let pending = memo.get(key);
  if (!pending) {
    pending = compute();
    memo.set(key, pending);
  }
  let found = false;
  try {
    let answer = await pending;
    found = Boolean(answer);
    return answer;
  } finally {
    if (!found) {
      memo.delete(key);
    }
  }
}

// The modules a run of index visits is expected to need, read together rather
// than one after another as a visit reaches each, when the first of them is
// needed. A module that isn't among them is read when it is reached.
class ExpectedModules {
  #modules: RealmModules;
  #lookup: CachingDefinitionLookup;
  #userId: string;
  #readIndexed: ReadIndexedModules;
  // By URL without an extension, as the rest are.
  #expected: string[];
  #indexed = new Map<string, ReturnType<ReadIndexedModules>>();
  #reads = new Map<string, ReturnType<RealmModules['read']>>();
  #entries: Promise<Map<string, DefinitionCacheEntry>> | undefined;
  #isReading = false;
  #isClosed = false;

  constructor({
    modules,
    lookup,
    userId,
    readIndexed,
    expected,
  }: {
    modules: RealmModules;
    lookup: CachingDefinitionLookup;
    userId: string;
    readIndexed: ReadIndexedModules;
    expected: Iterable<string>;
  }) {
    this.#modules = modules;
    this.#lookup = lookup;
    this.#userId = userId;
    this.#readIndexed = readIndexed;
    this.#expected = [
      ...new Set([...expected].flatMap((id) => modules.depFor(id) ?? [])),
    ];
  }

  read(
    identifier: RealmResourceIdentifier,
  ): ReturnType<ResolverContext['lookupModule']> {
    let moduleURL = this.#modules.depFor(identifier);
    if (!moduleURL || hasExecutableExtension(identifier)) {
      return this.#modules.read(identifier, this.#userId);
    }
    let read = this.#start(identifier, moduleURL);
    if (!this.#isReading) {
      this.#isReading = true;
      let pending = this.#expected.values();
      for (let i = 0; i < MODULES_READ_AHEAD; i++) {
        void this.#readAll(pending);
      }
    }
    return read;
  }

  // Asks for the entries and what the index holds of the modules, which the first
  // visit that needs a definition would otherwise wait for from the start.
  start() {
    if (this.#expected.length === 0) {
      return;
    }
    // The visit that needs one that failed asks again, and hears of it.
    this.entryOf(this.#expected[0]).catch(() => {});
    this.#indexedModule(this.#expected[0]).catch(() => {});
  }

  // Whether the index has a file for a module.
  async isIndexed(moduleURL: string): Promise<boolean> {
    await this.#indexedModule(moduleURL);
    return (await this.#indexed.get(moduleURL)!).has(moduleURL);
  }

  // The entry the definition cache has for a module, unless it holds an error,
  // which can be due another try. Undefined when it isn't among the expected.
  async entryOf(moduleURL: string): Promise<DefinitionCacheEntry | undefined> {
    let entries = (this.#entries ??= this.#readEntries());
    try {
      return (await entries).get(moduleURL);
    } catch (error) {
      // The next visit tries again.
      if (this.#entries === entries) {
        this.#entries = undefined;
      }
      throw error;
    }
  }

  // Ends the reading ahead, and fails what would still ask the index. A visit
  // that failed can leave reads behind it.
  close() {
    this.#isClosed = true;
  }

  #start(identifier: RealmResourceIdentifier, moduleURL: string) {
    let read = this.#reads.get(moduleURL);
    if (!read) {
      read = this.#modules.read(identifier, this.#userId, {
        indexed: (url) => this.#indexedModule(url),
      });
      this.#reads.set(moduleURL, read);
      // A read that failed is tried again by the next visit that needs it.
      read.catch(() => this.#reads.delete(moduleURL));
    }
    return read;
  }

  // Only what the index holds is read ahead. The rest are packages' modules,
  // mostly.
  async #readAll(pending: Iterator<string>) {
    for (
      let next = pending.next();
      !next.done && !this.#isClosed;
      next = pending.next()
    ) {
      try {
        if (await this.#indexedModule(next.value)) {
          await this.#start(rri(next.value), next.value);
        }
      } catch {
        // The visit that needs it hears of it.
      }
    }
  }

  // Undefined when several files could be the module, too.
  async #indexedModule(moduleURL: string): Promise<IndexedModule | undefined> {
    if (!this.#indexed.has(moduleURL)) {
      if (this.#isClosed) {
        throw new Error(`${moduleURL} was asked for after its visits ended`);
      }
      let asked =
        this.#indexed.size === 0
          ? [...new Set([...this.#expected, moduleURL])]
          : [moduleURL];
      let answer = this.#readIndexed(asked);
      for (let url of asked) {
        this.#indexed.set(url, answer);
      }
    }
    let files = (await this.#indexed.get(moduleURL)!).get(moduleURL);
    return files?.length === 1 ? files[0] : undefined;
  }

  async #readEntries(): Promise<Map<string, DefinitionCacheEntry>> {
    let byRealm = await this.#modules.byReadableRealm(
      this.#expected,
      this.#userId,
    );
    let found = await Promise.all(
      byRealm.map(({ realm, modules }) =>
        cachedIn(this.#lookup, realm, modules),
      ),
    );
    return new Map(
      found.flatMap(Object.entries).filter(([, entry]) => !entry.error),
    );
  }
}

// The cached entries of modules a realm holds.
async function cachedIn(
  lookup: DefinitionLookup,
  { realmURL, cacheScope, cacheUserId }: OwningRealm,
  modules: string[],
): Promise<DefinitionCacheEntries> {
  return await lookup.getCachedDefinitionsBatch({
    moduleUrls: modules,
    cacheScope,
    authUserId: cacheUserId,
    resolvedRealmURL: realmURL,
  });
}

// Whether each module reads as it did: as the same parse, or as missing.
async function isUnchanged(
  modules: ReadonlyMap<RealmResourceIdentifier, IRMark | string>,
  lookupModule: ResolverContext['lookupModule'],
): Promise<boolean> {
  let same = await Promise.all(
    [...modules].map(async ([identifier, known]) => {
      let found = await lookupModule(identifier);
      return (typeof found === 'string' ? found : markOf(found.ir)) === known;
    }),
  );
  return same.every(Boolean);
}

// Sets a key as the newest, and drops the oldest past `max`.
function keepNewest<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  max: number,
) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    map.delete(map.keys().next().value!);
  }
}

// Whether a module is the base realm's, whose modules change only with a
// deploy.
function isPlatformModule(dep: string): boolean {
  return baseRealm.inRealm(rri(dep));
}

// The other modules that hold what the definitions of a module's classes need:
// their parents, the types of their fields, and what their formulas import.
function modulesDefinitionsNeed(ir: ModuleIR): Set<RealmResourceIdentifier> {
  let refs = ir.classes.flatMap((cls) => [
    cls.extends,
    ...cls.fields.flatMap(({ type, options: { computeVia } }) => [
      type,
      ...(computeVia && 'with' in computeVia
        ? Object.values(computeVia.with)
        : []),
    ]),
  ]);
  return new Set(
    refs.flatMap((ref) =>
      'specifier' in ref ? (realmModule(ref.specifier, ir) ?? []) : [],
    ),
  );
}

// Builds a module's definitions from its authored source, running none of its
// code (ADR 064).
class NodeDefinitionBuilder implements DefinitionBuilder {
  readonly name = 'node';
  readonly version: string;
  #modules: RealmModules;
  #virtualNetwork: VirtualNetwork;
  #resolveModule: ModuleResolver;

  constructor(
    modules: RealmModules,
    {
      virtualNetwork,
      indexerVersion,
      lookupIconModuleIR,
      resolveModule,
    }: NodeDefinitionsArgs,
  ) {
    this.#modules = modules;
    this.#virtualNetwork = virtualNetwork;
    this.version = indexerVersion;
    this.#resolveModule =
      resolveModule ??
      ((module, lookupModule) =>
        resolveModuleDefinitions(module, {
          lookupModule,
          lookupIconModuleIR,
          lowerOperations: lowerOperationDeclarations as LowerOperations,
        }));
  }

  async build({
    moduleURL,
    userId,
  }: DefinitionBuildRequest): Promise<DefinitionBuildResult> {
    let startedAt = Date.now();
    // The lookup asks for the bare URL after every extension. No module is
    // served there.
    let identifier = this.#virtualNetwork.unresolveURL(moduleURL);
    // The sources a resolve is about to ask for, which it does one at a time.
    // Only sources: a parse can need the thread that the resolve holds.
    let ahead = new Map<string, ReturnType<RealmModules['readSource']>>();
    let entry = await buildDefinitionEntry(moduleURL, identifier, {
      readModule: async (module, parseModule) => {
        if (module === identifier && !hasExecutableExtension(module)) {
          return 'missing';
        }
        let read = await this.#modules.read(module, userId, {
          parseModule,
          source: ahead.get(module),
        });
        // A module of the base realm has many classes, of which a resolve
        // mostly needs one.
        if (typeof read !== 'string' && !isPlatformModule(module)) {
          for (let next of modulesDefinitionsNeed(read.ir)) {
            if (next !== identifier && !ahead.has(next)) {
              let source = this.#modules.readSource(next, userId);
              // The resolve hears of a failure if it needs the module.
              source.catch(() => {});
              ahead.set(next, source);
            }
          }
        }
        return read;
      },
      depFor: (module) => this.#modules.depFor(module),
      keyFor: (ref) => internalKeyFor(ref, undefined, this.#virtualNetwork),
      isPlatformModule,
      resolveModule: this.#resolveModule,
    });
    return { ...entry, startedAt };
  }
}

export interface NodeDefinitionsBuilt {
  // The modules whose entries were read or built, and how many of the entries
  // hold an error.
  modules: string[];
  errors: number;
  // Modules whose entry couldn't be stored, on a second try as well.
  failed: number;
}

// A module's entry in the definition cache, and which module it is.
export interface ModuleEntry {
  // The realm that holds the module.
  realmURL: string;
  // The module's URL without its extension, as the cache spells it.
  moduleURL: string;
  entry: DefinitionCacheEntry;
}

export type PopulateOptions = Pick<
  PopulateDefinitionCacheEntryArgs,
  | 'acceptExpiredErrors'
  | 'notBefore'
  | 'persistErrors'
  | 'priority'
  | 'reloadModules'
> & { lookup?: DefinitionLookup };

// The definitions the Node indexer builds: `builder = 'node'` entries in the
// `modules` table, beside those a prerender tab builds, which every reader
// uses. The two never read or overwrite each other's.
export class NodeDefinitions {
  // Reads and builds Node entries only. It has no realm registered, so it
  // removes none: the realm that holds a module does, through its own lookup.
  // This one hears of that through a `ModuleCacheInvalidationListener`.
  readonly lookup: CachingDefinitionLookup;
  // What a reader's lookup is given to answer with these definitions where
  // they are trusted (`CachingDefinitionLookupOptions.node`). Its trust is
  // read from the verdicts on the module where the shadow records them, under
  // the realm that holds it, whatever key the reader's lookup uses.
  readonly promotion: NodeDefinitionPromotion;
  #args: NodeDefinitionsArgs;
  #modules: RealmModules;
  #knownSchemas: KnownSchemas = new Map();
  // The modules `entriesFor` leaves out, with the time until which it does.
  #unreadUntil = new Map<string, number>();
  // The definitions of classes no module exports, by key, each with what stands
  // for every module it was resolved from (`markOf`). One is used again only
  // while they are all the same, so it is never stale.
  #unexported = new Map<
    string,
    {
      modules: Map<RealmResourceIdentifier, IRMark | string>;
      read: Extract<DefinitionRead, { definition: unknown }> & {
        declaredAs?: string;
      };
    }
  >();
  // The modules that weren't there, with when to look for each again.
  #missing = new Map<string, number>();

  constructor(args: NodeDefinitionsArgs) {
    this.#args = args;
    this.#modules = new RealmModules(args, {
      maxSourceChars: MAX_SOURCE_CHARS,
    });
    let builder = new NodeDefinitionBuilder(this.#modules, args);
    this.lookup = new CachingDefinitionLookup(
      args.dbAdapter,
      builder,
      args.virtualNetwork,
    );
    this.promotion = {
      builder,
      trust: async (modules) => {
        let nodes = await Promise.all(
          modules.map(async ({ moduleURL, entry }) => {
            let realm = await this.#modules.owningRealm(moduleURL);
            let dep = this.#modules.depFor(moduleURL);
            return realm && dep
              ? { realmURL: realm.realmURL, moduleURL: dep, entry }
              : undefined;
          }),
        );
        let served = nodes.filter((node) => node !== undefined);
        let trust = await moduleTrust(
          args.dbAdapter,
          served,
          args.indexerVersion,
        );
        return nodes.map((node) =>
          node ? trust[served.indexOf(node)] : new Map(),
        );
      },
      serves: (moduleURL) => this.isServed(moduleURL),
      entriesFor: (moduleURLs, userId, deadline) =>
        this.entriesFor(moduleURLs, userId, deadline),
    };
  }

  // Makes sure each module has an entry, and so does every module of another
  // realm that one of them reaches. Every entry is built as the owner of the
  // realm its module is in and stored under that realm's key, so an entry in
  // place is used as it is, whichever realm's job asked for it.
  //
  // A module whose build failed to read something, or was discarded because
  // the module was invalidated meanwhile, is tried once more after the others.
  //
  // `notBefore` builds the modules given again when their entries are older,
  // as an index pass that settles drops the entries built before its commit.
  // `beforeEach` is called ahead of each module and ends the run by answering
  // false.
  async build(
    moduleURLs: string[],
    {
      beforeEach,
      notBefore,
    }: { beforeEach?: () => boolean; notBefore?: number } = {},
  ): Promise<NodeDefinitionsBuilt> {
    this.#modules.startRun();
    let built: NodeDefinitionsBuilt = { modules: [], errors: 0, failed: 0 };
    let given = new Set(moduleURLs);
    let seen = new Set(moduleURLs.map((url) => this.#modules.depFor(url)));
    let retried = new Set<string>();
    // An array grows safely while it is iterated.
    let pending = [...moduleURLs];
    for (let moduleURL of pending) {
      if (beforeEach && !beforeEach()) {
        break;
      }
      let generation = this.lookup.definitionGeneration();
      try {
        let realm = await this.#modules.owningRealm(moduleURL);
        if (!realm) {
          log.warn(`no realm this server can read holds ${moduleURL}`);
          built.failed++;
          continue;
        }
        let entry = await this.#populate(moduleURL, realm, {
          notBefore: given.has(moduleURL) ? notBefore : undefined,
        });
        if (!entry) {
          if (this.lookup.definitionGeneration() === generation) {
            // The module is gone.
            continue;
          }
          throw new Error('it was invalidated while it was being built');
        }
        built.modules.push(moduleURL);
        if (entry.error) {
          built.errors++;
        }
        for (let dep of entry.deps) {
          if (seen.has(dep)) {
            continue;
          }
          let owner = await this.#modules.owningRealm(dep);
          if (owner && owner.realmURL !== realm.realmURL) {
            seen.add(dep);
            pending.push(dep);
          }
        }
      } catch (error) {
        if (!retried.has(moduleURL)) {
          retried.add(moduleURL);
          pending.push(moduleURL);
          continue;
        }
        log.warn(`could not build the definitions of ${moduleURL}`, error);
        built.failed++;
      }
    }
    return built;
  }

  get indexerVersion(): string {
    return this.#args.indexerVersion;
  }

  // A module's entry, read or built under the key of the realm that holds it.
  // `lookup` is where to look when not among the Node entries. Undefined when
  // no realm here holds the module, when it is gone, or when its build was
  // discarded or left no entry.
  async entryOf(
    moduleURL: string,
    options: PopulateOptions = {},
  ): Promise<ModuleEntry | undefined> {
    let realm = await this.#modules.owningRealm(moduleURL);
    let dep = this.#modules.depFor(moduleURL);
    let entry = realm && (await this.#populate(moduleURL, realm, options));
    return realm && dep && entry
      ? { realmURL: realm.realmURL, moduleURL: dep, entry }
      : undefined;
  }

  // The entries of modules of any realm here that `userId` may read, each read
  // or built under the key of the realm that holds it. Leaves out the base
  // realm's, which aren't broken by an edit, and one that can't be built by
  // `deadline`.
  //
  // An entry comes without its error when a tab built the module, since then
  // only Node fails on it. Its `deps` still say what to look at behind it.
  async entriesFor(
    moduleURLs: string[],
    userId: string,
    deadline: number,
  ): Promise<DefinitionCacheEntry[]> {
    let byRealm = await this.#modules.byReadableRealm(
      moduleURLs
        .map((moduleURL) => this.#modules.depFor(moduleURL))
        .filter(
          (dep) => dep !== undefined && !isPlatformModule(dep),
        ) as string[],
      userId,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(
        () => resolve('expired'),
        Math.max(0, deadline - Date.now()),
      );
    });
    try {
      let found = await Promise.all(
        byRealm.map(async ({ realm, modules }) => {
          let cached = await cachedIn(this.lookup, realm, modules);
          let entries = (
            await Promise.all(
              modules.map(async (moduleURL) => {
                let entry = cached[moduleURL];
                // An edit in another realm leaves an error entry in place, so
                // a populate decides whether it is still fresh.
                return entry && !entry.error
                  ? { moduleURL, entry }
                  : {
                      moduleURL,
                      entry: await this.#populateBy(expired, moduleURL, realm),
                    };
              }),
            )
          ).filter(
            (
              read,
            ): read is { moduleURL: string; entry: DefinitionCacheEntry } =>
              read.entry !== undefined,
          );
          let builtInTab = await this.#builtInTab(
            realm,
            entries
              // One that needs a module that isn't there fails in a tab too,
              // whose entry then dates from before that module was deleted.
              .filter(
                ({ entry }) => entry.error && entry.error.error.status !== 404,
              )
              .map(({ moduleURL }) => moduleURL),
          );
          return await Promise.all(
            entries.map(async ({ moduleURL, entry }) => ({
              ...entry,
              error: builtInTab.has(moduleURL)
                ? undefined
                : await this.#errorFor(userId, moduleURL, entry),
              builder: this.promotion.builder.name,
            })),
          );
        }),
      );
      return found.flat();
    } finally {
      clearTimeout(timer);
    }
  }

  // A module's entry, unless `expired` settles first. One it can't give is not
  // tried again for a while, since every card that fails in a pass can reach
  // the same module. One that wasn't there is tried again after an
  // invalidation too, which may be of the write that added it.
  async #populateBy(
    expired: Promise<'expired'>,
    moduleURL: string,
    realm: OwningRealm,
  ): Promise<DefinitionCacheEntry | undefined> {
    let key = `${realm.realmURL}|${moduleURL}`;
    let missingKey = `${key}|${this.lookup.definitionGeneration()}`;
    for (let each of [key, missingKey]) {
      if ((this.#unreadUntil.get(each) ?? 0) > Date.now()) {
        return undefined;
      }
      this.#unreadUntil.delete(each);
    }
    let populating = this.#populate(moduleURL, realm, {});
    let entry: DefinitionCacheEntry | 'expired' | undefined;
    let isMissing = true;
    try {
      entry = await Promise.race([populating, expired]);
    } catch (error) {
      isMissing = false;
      log.warn(`could not build the definitions of ${moduleURL}`, error);
    }
    if (entry !== undefined && entry !== 'expired') {
      return entry;
    }
    keepNewest(
      this.#unreadUntil,
      isMissing && entry !== 'expired' ? missingKey : key,
      Date.now() + UNREAD_TTL_MS,
      MAX_UNREAD,
    );
    if (entry === 'expired') {
      log.warn(`building the definitions of ${moduleURL} took too long`);
      // The build runs on, and a later read can use what it stores.
      populating.then(
        (late) => late && this.#unreadUntil.delete(key),
        () => {},
      );
    }
    return undefined;
  }

  // Which of a realm's modules have a tab entry without an error.
  async #builtInTab(
    { realmURL, cacheScope, cacheUserId }: OwningRealm,
    modules: string[],
  ): Promise<Set<string>> {
    if (modules.length === 0) {
      return new Set();
    }
    let rows = (await query(this.#args.dbAdapter, [
      `SELECT file_alias FROM modules
       WHERE builder = 'tab' AND error_doc IS NULL AND resolved_realm_url =`,
      param(realmURL),
      'AND cache_scope =',
      param(cacheScope),
      'AND auth_user_id =',
      param(cacheUserId),
      'AND file_alias IN',
      ...(addExplicitParens(
        separatedByCommas(modules.map((module) => [param(module)])),
      ) as Expression),
    ])) as { file_alias: string }[];
    return new Set(rows.map(({ file_alias }) => file_alias));
  }

  // An entry's error as `userId` may see it. The entry was built as the owner
  // of the module's realm, so its message can quote a module `userId` may not
  // read.
  async #errorFor(
    userId: string,
    moduleURL: string,
    { error }: DefinitionCacheEntry,
  ): Promise<DefinitionCacheEntry['error']> {
    if (!error) {
      return undefined;
    }
    let deps: string[] = [];
    let hidden = false;
    for (let dep of error.error.deps ?? []) {
      let owner = await this.#modules.owningRealm(dep);
      if (owner && !(await this.#modules.readableRealm(dep, userId))) {
        hidden = true;
      } else {
        deps.push(dep);
      }
    }
    return hidden
      ? {
          ...error,
          error: {
            ...error.error,
            message: `encountered error building definitions of module "${moduleURL}": it needs a module of a realm that can't be read from here, and it or that module is broken`,
            deps,
            additionalErrors: null,
          },
        }
      : error;
  }

  // Whether a realm on this server holds a module.
  async isServed(moduleURL: string): Promise<boolean> {
    return (await this.#modules.owningRealm(moduleURL)) !== undefined;
  }

  // The definition of a class its module doesn't export, read as the owner of
  // the realm that holds the module its ref starts from. `declaredAs` is the
  // same for every ref that names the class. Undefined when it can't be built.
  async unexportedDefinition(
    codeRef: CodeRef,
  ): Promise<
    { definition: ResolvedDefinition; declaredAs?: string } | undefined
  > {
    let realm = await this.#modules.owningRealm(moduleFrom(codeRef));
    if (!realm) {
      return undefined;
    }
    let read = await this.#resolveUnexported(codeRef, (module) =>
      this.#modules.read(module, realm.ownerUserId),
    );
    return 'definition' in read
      ? { definition: read.definition, declaredAs: read.declaredAs }
      : undefined;
  }

  // The entries modules of a realm have in the cache, by module. It builds none.
  async cachedEntries(
    moduleURLs: string[],
    realmURL: string,
  ): Promise<DefinitionCacheEntries> {
    let realm = await this.#modules.owningRealm(realmURL);
    return realm
      ? await cachedIn(this.lookup, { ...realm, realmURL }, moduleURLs)
      : {};
  }

  // What an index visit reads definitions and modules through, as `userId`: a
  // module that user can't read answers as if it weren't there.
  //
  // With `index`, a module is read as `RealmModules.read` reads one the index
  // holds, and what the visits are `expected` to need is read together. It keeps
  // what it reads, so it must not outlive the snapshot `readIndexed` reads:
  // `close` it before the snapshot ends.
  definitionsFor(
    userId: string,
    index?: { readIndexed: ReadIndexedModules; expected: Iterable<string> },
  ): VisitDefinitions & { close(): void } {
    let ahead =
      index &&
      new ExpectedModules({
        ...index,
        modules: this.#modules,
        lookup: this.lookup,
        userId,
      });
    ahead?.start();
    let lookupModule: ResolverContext['lookupModule'] = (module) =>
      ahead ? ahead.read(module) : this.#modules.read(module, userId);
    let { lookupIconModuleIR } = this.#args;
    return {
      lookupModule,
      lookupIconModuleIR,
      knownSchemas: this.#knownSchemas,
      close: () => ahead?.close(),
      lookup: async (codeRef) =>
        'type' in codeRef
          ? await this.#resolveUnexported(codeRef, lookupModule)
          : await this.#lookupExported(codeRef, userId, ahead),
    };
  }

  async #lookupExported(
    codeRef: Exclude<CodeRef, { type: string }>,
    userId: string,
    ahead?: ExpectedModules,
  ): Promise<DefinitionRead> {
    let { module, name } = codeRef;
    let moduleURL = this.#modules.depFor(module);
    let realm =
      moduleURL && (await this.#modules.readableRealm(moduleURL, userId));
    let notFound = (message: string, built: boolean): DefinitionRead => ({
      built,
      error: {
        message,
        status: 404,
        deps: [trimExecutableExtension(module)],
        additionalErrors: null,
      },
    });
    if (!moduleURL || !realm) {
      return moduleURL && (await this.#modules.isElsewhere(moduleURL))
        ? { built: false, unsupported: 'non-realm-definition' }
        : notFound(`${module} not found`, false);
    }
    let startedAt = Date.now();
    let generation = this.lookup.definitionGeneration();
    let entry = await ahead?.entryOf(moduleURL);
    if (
      !entry &&
      ahead &&
      (this.#missing.get(moduleURL) ?? 0) > startedAt &&
      !(await ahead.isIndexed(moduleURL))
    ) {
      return notFound(`${module} not found`, false);
    }
    entry ??= await this.#populate(moduleURL, realm, {});
    if (!entry) {
      if (this.lookup.definitionGeneration() !== generation) {
        throw new Error(
          `the definitions of ${moduleURL} were invalidated while they were being built`,
        );
      }
      keepNewest(
        this.#missing,
        moduleURL,
        Date.now() + MISSING_MODULE_MS,
        MAX_KNOWN_MISSING,
      );
      return notFound(`${module} not found`, true);
    }
    // An entry is dated from the start of its build.
    let built = (entry.createdAt ?? 0) >= startedAt;
    if (entry.error) {
      return { built, error: entry.error.error };
    }
    let found =
      entry.definitions[
        internalKeyFor(
          { module: trimExecutableExtension(module), name },
          undefined,
          this.#args.virtualNetwork,
        )
      ];
    return found && 'definition' in found
      ? { built, definition: found.definition as ResolvedDefinition }
      : notFound(
          `Cannot find card ${name}. Make sure ${module} exports ${name}`,
          built,
        );
  }

  // No entry holds a class its module doesn't export, so it is resolved here.
  async #resolveUnexported(
    codeRef: CodeRef,
    lookupModule: ResolverContext['lookupModule'],
  ): Promise<DefinitionRead & { declaredAs?: string }> {
    let key = internalKeyOf(codeRef);
    let known = this.#unexported.get(key);
    if (known && (await isUnchanged(known.modules, lookupModule))) {
      return { ...known.read, built: false };
    }
    let reached = new Map<string | undefined, ModuleIR | 'missing'>();
    let modules = new Map<RealmResourceIdentifier, IRMark | string>();
    let resolved = await resolveDefinition(codeRef, {
      lookupModule: async (identifier) => {
        let found = await lookupModule(identifier);
        modules.set(
          identifier,
          typeof found === 'string' ? found : markOf(found.ir),
        );
        if (found !== 'non-realm') {
          reached.set(
            this.#modules.depFor(identifier),
            found === 'missing' ? found : found.ir,
          );
        }
        return found;
      },
      lookupIconModuleIR: this.#args.lookupIconModuleIR,
      lowerOperations: lowerOperationDeclarations as LowerOperations,
    });
    if (resolved && 'definition' in resolved) {
      let read = { built: true, ...resolved };
      keepNewest(
        this.#unexported,
        key,
        { modules, read },
        MAX_KNOWN_UNEXPORTED,
      );
      return read;
    }
    let module = trimExecutableExtension(moduleFrom(codeRef));
    return {
      built: true,
      error: {
        message:
          resolved?.error.message ??
          `${internalKeyFor(codeRef, undefined, this.#args.virtualNetwork)} is not a card or field definition`,
        status: resolved
          ? failureStatus(
              reached.get(this.#modules.depFor(resolved.error.module)),
            )
          : 404,
        deps: [
          ...new Set([module, ...(resolved ? [resolved.error.module] : [])]),
        ],
        additionalErrors: null,
      },
    };
  }

  // Whether a module's definitions depend on a realm other than its own,
  // leaving out the base realm, whose modules change only with a deploy.
  async reachesOtherRealm({ realmURL, entry }: ModuleEntry): Promise<boolean> {
    for (let dep of entry.deps) {
      if (isPlatformModule(dep)) {
        continue;
      }
      let owner = await this.#modules.owningRealm(dep);
      if (owner && owner.realmURL !== realmURL) {
        return true;
      }
    }
    return false;
  }

  async #populate(
    moduleURL: string,
    { realmURL, ownerUserId, cacheScope, cacheUserId }: OwningRealm,
    { lookup = this.lookup, persistErrors = true, ...options }: PopulateOptions,
  ): Promise<DefinitionCacheEntry | undefined> {
    return await lookup.populateDefinitionCacheEntry({
      moduleURL,
      realmURL,
      resolvedRealmURL: realmURL,
      cacheScope,
      cacheUserId,
      prerenderUserId: ownerUserId,
      persistErrors,
      ...options,
    });
  }

  // Deletes a realm's entries that code no longer running built. Nothing
  // reads them once every process has this version.
  async deleteOtherVersions(realmURL: string): Promise<void> {
    await query(this.#args.dbAdapter, [
      `DELETE FROM modules WHERE builder = 'node' AND resolved_realm_url =`,
      param(realmURL),
      'AND indexer_version <>',
      param(this.#args.indexerVersion),
      'AND created_at <',
      param(Date.now() - OTHER_VERSION_RETENTION_MS),
    ]);
  }
}
