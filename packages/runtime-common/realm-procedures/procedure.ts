import type {
  AnonymousCaller,
  AnonymousCount,
  AnonymousSource,
} from '../anonymous-admission.ts';
import type { OperationCore } from '../card-operations/dispatch.ts';
import type { LocalPath, RealmPaths } from '../paths.ts';
import type { CrossRealmReader } from '../realm-index-query-engine.ts';
import type { RouteDescriptor } from '../router.ts';
import type { OperationSourceResult } from '../card-operations/types.ts';
import type { ResolvedCodeRef } from '../code-ref.ts';
import type {
  CachedDefinitionEntryResult,
  DefinitionCacheEntry,
} from '../definition-lookup.ts';
import type {
  AutomationRunCall,
  FileRef,
  Kind,
  RequestContext,
} from '../realm.ts';
import type { ConnectSessionClaims } from '../connect-session.ts';
import type {
  ConnectionState,
  RenewalOutcome,
  SpentConnectCode,
} from '../db-queries/connect-session-queries.ts';
import type { RunOverlayEntry } from '../run-overlay.ts';
import type {
  LooseSingleCardDocument,
  ModuleDefinitionResult,
  RealmPermissions,
} from '../index.ts';
import type { Clearance } from './clearance.ts';
import type { Procedure, ProcedureCall, ProcedureFailure } from './contract.ts';
import type {
  CardHeadersRead,
  CardJsonAssembly,
  CardLinkShape,
  CardPeek,
  CardReader,
  MissingCard,
  StagedCardRead,
} from './procedures/read-card.ts';
import type {
  IndexingErrorRow,
  StaleRenderingRow,
} from './procedures/indexing-errors.ts';
import type { SourceReader } from './procedures/read-file.ts';
import type { StagedRendering } from './procedures/staged-rendering.ts';
import type { RealmMetaValue } from '../index-structure.ts';
import type {
  EntrySingleDocument,
  SingleFileMetaDocument,
} from '../document-types.ts';
import type { PrerenderedHtmlFormat } from '../prerendered-html-format.ts';
import type { HtmlQuery } from '../resource-types.ts';
import type { SearchEntryFieldset } from '../search-entry.ts';
import type { Refusal } from './refusal.ts';
import type { WriteIndexOutcome } from '../jobs/indexing.ts';
import type { RequestTimings } from '../request-timings.ts';
import type { LintCheck } from '../lint-headers.ts';
import type { LintResult } from '../tasks/lint.ts';
import type {
  CardCreateDocument,
  CardWritten,
  WriteCall,
} from './procedures/card-write.ts';
import type { FileWriteInput, FileWritten } from './procedures/source-write.ts';
import type { DeleteInput, Deleted, FileDeleted } from './procedures/delete.ts';
import type {
  BatchResults,
  RunOperationsInput,
} from './procedures/run-operations.ts';
import type { AtomicWrite, AtomicWritten } from './procedures/atomic-write.ts';
import type { SessionGrant } from './procedures/create-session.ts';
import type { CaptureURLTokenClaims } from '../capture-url-token.ts';
import type {
  AutomationRunListInput,
  AutomationStatusInput,
} from './procedures/automation-views.ts';
import type {
  RunCommitCheckOutcome,
  RunCommitOutcome,
} from './procedures/run-commit.ts';
import type { FollowAutomationKeyApprovalsRequest } from './procedures/follow-automation-key-approvals.ts';
import type { RunAdmissionAnswer } from '../automation-admission-route.ts';
import type { AutomationListAnswer } from '../automation-list.ts';
import type { AutomationReaderListDocument } from '../automation-reader-list.ts';
import type { AutomationRunListAnswer } from '../automation-run-list.ts';
import type { RunLogLine } from '../automation-run-log.ts';
import type { AutomationStatusAnswer } from '../automation-status.ts';
import type { AutomationWebhooksAnswer } from '../automation-webhooks.ts';
import type { RealmInfo } from '../realm.ts';
import type { LaneHoldersRead } from '../jobs/indexing.ts';
import type { HostRoutesValidation } from '../host-routes.ts';
import type { PublishabilityScan } from './procedures/publishability.ts';
import type { LinkStrategy } from '@cardstack/base/operations';
import type { SearchEntryQuery } from '../search-entry.ts';
import type { EntryCollectionDocument } from '../document-types.ts';

// What a realm procedure declares about itself, beside its code: its name,
// the level it needs, and its posture, which is how it wants clearance's
// answer treated, as the route options a route registers with. A route's
// registration reads the level and the posture from here, so the two cannot
// drift apart (ADR 055 §1.2). It is the route's own descriptor shape: a
// procedure registered as a route declares the one value for both.
export type RealmDescriptor = RouteDescriptor;

// What a realm's Clear judges a call by, beyond the requester and the
// descriptor: the URL the call names, in the realm that clears it. The
// posture is the descriptor's, and the scopes of the OAuth resource a token
// was issued for are the requester's (`UserRequester.oauth.resourceScopes`).
export interface RealmTarget {
  url: string;
}

// A call to a realm procedure, as `Realm.execute` takes it: the shared
// `ProcedureCall` (`contract.ts`) whose target is the URL the call names.
export type RealmCall<I> = ProcedureCall<I, RealmTarget>;

// What a realm's procedures read of it, together (`Realm.execute` hands
// every procedure the one value). A procedure declares the members it reads
// as a `Pick` of this, and imports nothing else of the realm (ADR 055 §1.3).
export interface RealmProcedureHost {
  paths: RealmPaths;
  // The realm's entries directly under a directory, or undefined where it
  // holds no such directory (or ignores it).
  directoryEntries(
    url: URL,
  ): Promise<{ name: string; kind: Kind; path: LocalPath }[] | undefined>;
  // The paths a run staged under a directory in this realm, none for a run
  // that may only read it.
  stagedPathsUnder(run: AutomationRunCall, dir: LocalPath): Promise<string[]>;
  // The paths a run staged the removal of under a directory in this realm,
  // none for a run that may only read it.
  stagedRemovalsUnder(
    run: AutomationRunCall,
    dir: LocalPath,
  ): Promise<string[]>;
  // When a file was last written, and when it was first created, as the
  // realm records them.
  lastModified(path: LocalPath): Promise<number | undefined>;
  createdAt(path: LocalPath): Promise<number | undefined>;
  warn(message: string): void;
  // The realm's URL.
  realmURL: string;
  // Whether Boxel Connect is on for the server (ADR 052 §1.1).
  connectEnabled(): boolean;
  // Spends a connect code, by the hash it was issued under, for a live
  // connection in this realm. A code is spent whatever its caller then makes
  // of it.
  spendConnectCode(codeHash: string): Promise<SpentConnectCode | undefined>;
  // Mints the connect session of a spent code's connection and makes it the
  // connection's current one, or answers that the connection ended meanwhile.
  mintConnectSession(
    spent: SpentConnectCode,
  ): Promise<{ token: string; expiresAt: string } | undefined>;
  // The claims of a connect session whose signature verifies under the
  // connect key and which names this realm, expired or not; undefined
  // otherwise.
  connectClaimsOf(token: string): ConnectSessionClaims | undefined;
  // Ends the connection a connect session names, as disconnected.
  endConnectSessionConnection(claims: ConnectSessionClaims): Promise<void>;
  // Signs a connect session for `jti` under the connect key.
  signConnectSession(session: {
    user: string;
    connection: string;
    jti: string;
  }): { token: string; expiresAt: string };
  // Whether the visitor's sessions were revoked after the session was minted.
  isConnectSessionRevoked(claims: ConnectSessionClaims): Promise<boolean>;
  // The connection row a connect session names, in this realm.
  connectionStateOf(
    claims: ConnectSessionClaims,
  ): Promise<ConnectionState | undefined>;
  // Renews the connection a connect session names (see `renewConnection`).
  renewConnectionOf(claims: ConnectSessionClaims): Promise<RenewalOutcome>;
  // Signs the realm's own Matrix client in, where its access token is no
  // longer valid.
  ensureMatrixLogin(): Promise<void>;
  // The Matrix user a homeserver says an OpenID token vouches for, asked
  // through the federation endpoint, or undefined where it vouches for no
  // one. A token with no homeserver named is the paired homeserver's.
  verifyOpenIdToken(
    openIdToken: string,
    matrixServerName: string | undefined,
  ): Promise<string | undefined>;
  // The session room of a user signing in to this realm, made where they have
  // none, or none for the realm's own Matrix user, who has no room with
  // itself. A user with no Boxel account on this realm server has no room,
  // and the message says so.
  sessionRoomOf(
    user: string,
  ): Promise<{ room: string | undefined } | { noAccount: string }>;
  // A session in this realm for a user, signed as the realm signs its
  // sessions, carrying the user's permissions read from the realm's rows.
  mintSession(grant: SessionGrant): Promise<string>;
  // The user a capture-URL token minted for this call binds: the reader the
  // call vouches for, whom a capture on the URL is drawn as and served to, or
  // undefined where it vouches for no one.
  captureSigner(clearance: Clearance): Promise<string | undefined>;
  // A capture-URL token for the claims, signed under the capture family's
  // own key (see `captureURLTokenSecret`).
  signCaptureToken(claims: CaptureURLTokenClaims): string;
  // Waits, scoped to the requester and bounded, on the incremental indexing
  // their own writes started, so a read sees what they just wrote (see
  // `Realm.drainRequestersOwnIndexing`). `anonymous` is a caller that
  // presented no credential, which has no write to wait on.
  drainOwnIndexing(read: {
    url: string;
    user: string | undefined;
    anonymous: boolean;
    duringPrerender: boolean;
  }): Promise<void>;
  // A run's card+json read of a path it staged, or undefined for a path it
  // hasn't staged and for a run that may only read the realm.
  stagedCard(
    run: AutomationRunCall,
    path: LocalPath,
  ): Promise<StagedCardRead | undefined>;
  // A card's index row, as the validator of its document.
  peekCard(url: URL, linkShape: CardLinkShape): Promise<CardPeek>;
  // The realm's answer for a card the index has no row for.
  missingCard(path: LocalPath): Promise<MissingCard>;
  // The card's document, read through the `read` operation for `reader`.
  // `keyEtag` is the validator a response cache keyed the read on.
  assembleCard(
    url: URL,
    path: LocalPath,
    linkShape: CardLinkShape,
    keyEtag: string | undefined,
    reader: CardReader,
  ): Promise<CardJsonAssembly>;
  // The headers the card's document would be sent with, from a read that
  // assembles no document.
  readCardHeaders(
    url: URL,
    linkShape: CardLinkShape,
    reader: CardReader,
  ): Promise<CardHeadersRead>;
  // Who a call this realm cleared reads another realm as (see
  // `CrossRealmReader`): undefined for the realm's own read, which reads as
  // its owner.
  crossRealmReader(clearance: Clearance): Promise<CrossRealmReader | undefined>;
  // How a query field of a card this realm serves to a call it cleared runs
  // here for that caller (see `CardReader.scopeQueryField`): undefined where
  // it runs as declared, as the realm's owner.
  queryFieldScope(
    clearance: Clearance,
  ): CardReader['scopeQueryField'] | undefined;
  // Whether the run has staged a file or a removal in any realm it writes.
  runHasStagedAnywhere(run: AutomationRunCall): Promise<boolean>;
  // A card or search document as a run reads it (ADR 027 §1.3): each card it
  // staged as it staged it, and each it staged the removal of left out. The
  // document is changed in place and returned.
  withStagedCards<T>(run: AutomationRunCall, doc: T): Promise<T>;
  // Whether the run has staged a file or a removal in this realm; never for
  // a run that may only read it.
  runHasStaged(run: AutomationRunCall): Promise<boolean>;
  // The wait a report on the realm's index takes before reading it, and
  // whether indexing was still in flight when it stopped waiting (see
  // `Realm.#drainForIndexReportWait`).
  drainForIndexReport(
    wait: IndexReportWait,
  ): Promise<{ indexPending: boolean }>;
  // How the indexing of the writes client request ids name went, in their
  // order, waiting up to `waitMs` for it to finish, or with `untilQueued`
  // only for their index jobs to be queued (see `awaitWritesIndexed`). It
  // reads the jobs table, so it answers the same on every replica.
  writeIndexOutcomes(
    clientRequestIds: string[],
    waitMs: number,
    opts?: { untilQueued?: true },
  ): Promise<WriteIndexOutcome[]>;
  // The realm's index rows that failed to index or carry a finding, and its
  // renderings whose transient render failures used up their retries, each
  // ordered by type and URL. Given `urls` (spelled as `boxel_index.url`),
  // only the rows at those URLs.
  indexingErrorRows(urls?: string[]): Promise<IndexingErrorRow[]>;
  staleRenderingRows(urls?: string[]): Promise<StaleRenderingRow[]>;
  // What a run staged at a path in this realm (ADR 027 §1.3): the file's
  // bytes, its removal, or undefined where it staged nothing there and for a
  // run that may only read the realm.
  stagedFile(
    run: AutomationRunCall,
    path: LocalPath,
  ): Promise<RunOverlayEntry | undefined>;
  // Whether a run sees a file at a path: one it staged, or one the realm holds
  // that it hasn't staged the removal of.
  runSees(run: AutomationRunCall, path: LocalPath): Promise<boolean>;
  // Whether the realm names a policy that did not compile.
  policyUncompilable(): Promise<boolean>;
  // The file a name resolves to, trying each of `fallbacks` appended to it in
  // turn where the name itself holds nothing, or undefined.
  findFile(name: LocalPath, fallbacks: string[]): Promise<FileRef | undefined>;
  // A file's stored bytes and what describes them, read through the
  // `readSource` operation for `reader`, or undefined where the read finds
  // nothing it may serve them.
  readStoredSource(
    path: LocalPath,
    reader: SourceReader,
  ): Promise<OperationSourceResult | undefined>;
  // The stylesheet with a content hash among this realm's own, or undefined.
  scopedCSS(hash: string): Promise<string | undefined>;
  // One run of the realm's automations as the AutomationRun card a direct
  // writer of the realm is shown, or undefined where `viewer` isn't one, the
  // run is another realm's, or there is no such run (see
  // `answerAutomationRunCard`).
  automationRunCard(
    runId: string,
    viewer: string,
  ): Promise<LooseSingleCardDocument | undefined>;
  // The automation views' answers for `viewer`, who is looking (see
  // `automationViewer`): an automation card's status (`answerAutomationStatus`),
  // the realm's automations (`answerAutomationList`), the automations in
  // other realms that read it (`answerAutomationReaderList`), an
  // automation's runs (`answerAutomationRunList`), and the webhooks an
  // automation may name (`answerAutomationWebhooks`). Each tells a viewer
  // who isn't a direct writer of the realm only that.
  automationStatus(
    query: AutomationStatusInput & { viewer: string | undefined },
  ): Promise<AutomationStatusAnswer>;
  automationList(viewer: string | undefined): Promise<AutomationListAnswer>;
  automationReaderList(
    viewer: string | undefined,
  ): Promise<{ status: 200; document: AutomationReaderListDocument }>;
  automationRunList(
    query: AutomationRunListInput & { viewer: string | undefined },
  ): Promise<AutomationRunListAnswer>;
  automationWebhooks(
    viewer: string | undefined,
  ): Promise<AutomationWebhooksAnswer>;
  // Appends a run's script lines to its log, none of them carrying any of
  // `secrets`, and reports the run's change where they record a milestone or
  // a task. Answers how many it stored and dropped.
  appendScriptRunLog(
    run: AutomationRunCall,
    lines: RunLogLine[],
    secrets: string[],
  ): Promise<{ stored: number; dropped: number }>;
  // Checks each operation the run's automation declares as the run's
  // identity (see `Realm.admitRunOperations`).
  admitRunOperations(run: AutomationRunCall): Promise<RunAdmissionAnswer>;
  // Commits the run's overlay in this realm, and logs on the run what the
  // commit did (see `Realm.commitRunOverlay`). A commit that fails while
  // writing is thrown.
  commitRunOverlay(run: AutomationRunCall): Promise<RunCommitOutcome>;
  // Whether this realm would commit the run's files now, writing and
  // claiming nothing (see `Realm.checkRunCommit`).
  checkRunCommit(run: AutomationRunCall): Promise<RunCommitCheckOutcome>;
  // Starts the follow of the automations' key approvals a worker's index
  // pass asks for: those it touched, or, after a from-scratch pass
  // (`undefined`), every one. It settles on its own.
  startKeyApprovalFollow(
    touched: FollowAutomationKeyApprovalsRequest | undefined,
  ): void;
  // A type's entry in the realm's definition cache, read without rendering
  // anything: found, or why not (`CachedDefinitionEntryResult`).
  cachedDefinitionEntry(
    codeRef: ResolvedCodeRef,
  ): Promise<CachedDefinitionEntryResult>;
  // A type's entry, read through the cache as a request reads it: a miss
  // renders the module, bounded by the request deadline. It throws as the
  // request path's lookup does: `definition-not-ready` where the definition
  // isn't built in time or the lookup failed transiently, and
  // `FilterRefersToNonexistentTypeError` where there is no such type.
  definitionEntry(codeRef: ResolvedCodeRef): Promise<ModuleDefinitionResult>;
  // A module's whole entry in the realm's definition cache, every export it
  // defines, read without rendering anything. Undefined when the cache
  // doesn't hold the module yet.
  cachedModuleDefinitions(
    module: string,
  ): Promise<DefinitionCacheEntry | undefined>;
  // A module's whole entry, read through the cache as a request reads it: a
  // miss renders the module, bounded by the request deadline, and throws
  // `definition-not-ready` as `definitionEntry` does. Undefined where no such
  // module exists.
  moduleDefinitions(module: string): Promise<DefinitionCacheEntry | undefined>;
  // The operation core a capability check's pairs are decided on: a run's
  // sees what it staged, as its batch does.
  capabilityCore(run: AutomationRunCall | undefined): OperationCore;
  // Counts `cost` invocations by a caller admitted without a session against
  // its address's budget, and records what came of it.
  chargeAnonymous(
    source: AnonymousSource,
    caller: AnonymousCaller,
    cost: number,
  ): Promise<AnonymousCount>;
  // The URL an href names, resolving a registered prefix (`@cardstack/…`) to
  // the URL it is served at. Throws for one that doesn't parse.
  toURL(href: string): URL;
  // What a run's read of what indexing made for `paths` meets of what the run
  // staged (see `StagedRendering`), or undefined where it depends on nothing
  // the run staged.
  stagedRendering(
    run: AutomationRunCall,
    paths: LocalPath[],
  ): Promise<StagedRendering | undefined>;
  // Every type the realm's index holds, with how many of each.
  cardTypeSummary(): Promise<RealmMetaValue>;
  // The live index rows for a resource, by its URL or the file it aliases,
  // of the given types, and only those that failed for `errorsOnly`.
  dependencyRows(query: {
    url: string;
    types: string[];
    errorsOnly: boolean;
  }): Promise<DependencyRow[]>;
  // The modules a card's instance depends on. Throws where the index holds no
  // instance for the URL.
  cardDependencies(url: URL): Promise<string[]>;
  // Lints and autofixes a module's source under its file name, or makes only
  // the `check` it is asked for, as the realm's lint job does, or as the
  // adapter's `lintStub` does in a test. The modules it imports are read as
  // `readAs` may read them (`LintArgs.imports`), and not at all without it.
  lint(args: {
    source: string;
    filename: string;
    check?: LintCheck;
    readAs?: string;
  }): Promise<LintResult>;
  // The realm's permission rows, as the database holds them.
  realmPermissions(): Promise<RealmPermissions>;
  // Whether any user the permissions name administers the realm (see
  // `isRealmAdministrator`).
  hasAdministrator(permissions: RealmPermissions): boolean;
  // Writes a change to the realm's permission rows, `current` being the rows
  // it was judged against, and tells whom it concerns: the realm's peers drop
  // what they derived from the rows, the realm's event room loses a user whose
  // grant was revoked or invites one newly named, and every affected user
  // hears their set of realms changed.
  writePermissions(
    patch: RealmPermissions,
    current: RealmPermissions,
  ): Promise<void>;
  // The prerendered formats a read rooted at the card serves data-only, as
  // its type's `read` declares them.
  unshareableFormatsOf(url: URL): Promise<PrerenderedHtmlFormat[]>;
  // One entry of the index as `_search` would answer it, with its links read
  // as `crossRealmReader` may read them, or undefined where the index holds
  // no entry of the kind at the URL.
  searchEntry(
    url: URL,
    query: {
      htmlQuery: HtmlQuery;
      fieldset: SearchEntryFieldset;
      kind: 'instance' | 'file';
    },
    read: {
      crossRealmReader: CrossRealmReader | undefined;
      duringPrerender: boolean;
      resolveLinksOnly: boolean;
      unshareableFormats: PrerenderedHtmlFormat[];
      // Serve the markup rendered as a visitor who isn't signed in under this
      // publicly readable prerender epoch, and no markup where the card has
      // no such copy (see `publicly-readable-prerender.ts`).
      publiclyReadablePrerenderEpoch?: number;
    },
  ): Promise<EntrySingleDocument | undefined>;
  // The realm's publicly readable prerender epoch where it has a host URL,
  // or undefined where it has none and so holds no markup rendered as a
  // visitor who isn't signed in.
  publiclyReadablePrerenderEpoch(): Promise<number | undefined>;
  // The hash of the realm info the realm last read, which a validator over
  // documents carrying it folds in.
  realmInfoHash(): string | undefined;
  // What a card's instance row says of its markdown, or undefined where the
  // index has no instance row for the URL.
  instanceMarkdown(url: URL): Promise<
    | {
        indexError: boolean;
        renderError: boolean;
        markdown: string | null;
      }
    | undefined
  >;
  // A file row's markdown, or undefined where the index has no file row.
  fileMarkdown(url: URL): Promise<{ markdown: string | null } | undefined>;
  // Whether the path holds bytes that are no card's document.
  nonJsonFileExists(path: LocalPath): Promise<boolean>;
  // The metadata document of a file a run staged, from its staged bytes.
  stagedFileMeta(
    path: LocalPath,
    bytes: Uint8Array,
  ): Promise<SingleFileMetaDocument>;
  // A file's metadata document as the index holds it, or as its bytes on
  // disk say where the index has no row for it; undefined for no file.
  fileMeta(path: LocalPath): Promise<SingleFileMetaDocument | undefined>;
  // A card+json create of `write.document` under the directory `write.url`
  // names, as the call the clearance was granted to, with what the write
  // reads of that call (`write.call`): resolved, judged by the policy gate
  // where the caller needs it, sealed where the realm is archived, and
  // committed (staged in its overlay for a run). A refusal is returned; a
  // failure (a 5xx) is thrown as a `ProcedureFailure`.
  createCard(
    clearance: Clearance,
    write: {
      url: string;
      document: CardCreateDocument;
      call: WriteCall;
      timings: RequestTimings;
    },
  ): Promise<CardWritten | Refusal>;
  // A card+json update of the card `write.url` names with the document
  // `write.body` holds, as the call the clearance was granted to, which the
  // gate admits before the document is read. As `createCard` otherwise.
  updateCard(
    clearance: Clearance,
    write: {
      url: string;
      body: string;
      call: WriteCall;
      timings: RequestTimings;
    },
  ): Promise<CardWritten | Refusal>;
  // The card+source write of the bytes `write.body` holds, read as text, to
  // the file `write.url` names, as the call the clearance was granted to:
  // judged by the policy gate where the caller needs it, sealed where the
  // realm is archived, carried out as the type's own `create` or `update`
  // where the path is a card's document whose type declares one, and
  // committed, or staged in its overlay for a run. A refusal is returned; a
  // failure (a 5xx) is thrown.
  writeSource(
    clearance: Clearance,
    write: FileWriteInput,
  ): Promise<FileWritten | Refusal>;
  // The octet-stream write of the same: as `writeSource`, except that bytes
  // which are no card's document are streamed to disk, under the realm's
  // size limit for the file's kind, only once the gate has admitted the
  // write.
  writeBinary(
    clearance: Clearance,
    write: FileWriteInput,
  ): Promise<FileWritten | Refusal>;
  // The card+json removal of the card `removal.url` names, as the call the
  // clearance was granted to: judged by the policy gate where the caller
  // needs it, sealed where the realm is archived, held to `If-Match`,
  // carried out as the `delete` the card's type declares where it declares
  // one, and committed, waiting for its index pass only within the realm's
  // bound, or staged in its overlay for a run. A refusal is returned; a
  // failure (a 5xx) is thrown as a `ProcedureFailure`.
  deleteCard(
    clearance: Clearance,
    removal: DeleteInput,
  ): Promise<Deleted | Refusal>;
  // The card+source removal of the file `removal.url` names, resolved with
  // the realm's fallbacks, as `deleteCard` otherwise, without waiting for
  // its index pass. It answers the URL of the file it removed. A refusal is
  // returned; a failure (a 5xx) is thrown.
  deleteFile(
    clearance: Clearance,
    removal: DeleteInput,
  ): Promise<FileDeleted | Refusal>;
  // The operations envelope `batch.body` holds, as the call the clearance
  // was granted to: every entry resolved, judged by the policy gate where
  // the caller needs it, the reads run, the writes committed (staged in its
  // overlay for a run), sealed where the realm is archived. A batch cleared
  // at read refuses an entry that writes. A batch's own refusal is returned
  // as `operations-refused`; one the server or an upstream failed (a 5xx) is
  // thrown as an `OperationsFailure`. A sealed realm
  // returns `archived`, a `callApi` through `/mcp` `forbidden`, and a commit
  // `/mcp` refused `card-write-refused`. Anything else that fails is
  // thrown.
  runOperations(
    clearance: Clearance,
    batch: RunOperationsInput,
  ): Promise<BatchResults | Refusal>;
  // How the realm presents itself, as its realm info file says.
  realmInfo(): Promise<RealmInfo>;
  // Every file the realm holds and doesn't ignore, by URL, with when it was
  // last modified, in seconds.
  fileMtimes(): Promise<Record<string, number>>;
  // Whether the realm's startup (its first from-scratch index) settled by
  // `deadline` (epoch ms).
  startupSettledBy(deadline: number): Promise<boolean>;
  // Whether the indexing this process has in flight for the realm, full or
  // incremental, settled by `deadline` (epoch ms).
  indexingSettledBy(deadline: number): Promise<boolean>;
  // The index passes this process has in flight for the realm, for a log
  // line.
  describeIndexing(): string[];
  // Whether the realm's index lane in the jobs table, narrowed to the jobs
  // that write the index, drained within `timeoutMs`.
  indexLaneSettled(timeoutMs: number): Promise<boolean>;
  // The jobs holding that lane, read best-effort within `budgetMs`.
  indexLaneHolders(budgetMs: number): Promise<LaneHoldersRead>;
  // Why the realm's index was never built, where its newest from-scratch
  // index job was rejected and no index was ever built; undefined otherwise.
  unbuiltIndexFailure(): Promise<string | undefined>;
  // Whether the published HTML of the realm's current generation became live
  // within `timeoutMs`.
  publishedHtmlReady(timeoutMs: number): Promise<boolean>;
  // The realm's validated host route tree: the one it keeps, or, `fresh`,
  // read from the index. Throws `HostRoutesReadError` where the index can't
  // be read.
  hostRoutes(fresh: boolean): Promise<HostRoutesValidation>;
  // Writes a line at info level to the realm's own log.
  info(message: string): void;
  // What the realm's index says about its instances for a publishability
  // report: each one's dependencies on private realms, followed through
  // other realms' dependency reports, and its error documents.
  publishabilityScan(): Promise<PublishabilityScan>;
  // The operation core the realm's searches resolve declared queries and
  // policy grants on.
  operationCore(): OperationCore;
  // Whether the realm names a policy.
  hasPolicy(): Promise<boolean>;
  // Whether a search would answer with at least one row, asked of the index
  // without building anything an answer carries.
  answersWithARow(query: SearchEntryQuery): Promise<boolean>;
  // One page of the realm's index as `_search` answers it to the call the
  // clearance was granted to: its links read as that caller may read other
  // realms, and the markup rendered for visitors served to a caller who isn't
  // signed in. A render's search skips the link assembly and keeps every
  // format's markup, unless an OAuth caller sent it. `signal` stops a search
  // cut off by its time budget.
  searchIndex(
    clearance: Clearance,
    query: SearchEntryQuery,
    read: {
      duringPrerender: boolean;
      links: LinkStrategy;
      unshareableFormats: PrerenderedHtmlFormat[];
      // The caller isn't signed in and the realm's policy scoped their search
      // (see `SearchOpts.anonymousVisitor`).
      anonymousVisitor?: AnonymousCaller;
      signal?: AbortSignal;
    },
  ): Promise<EntryCollectionDocument>;
  // An atomic batch (`POST /_atomic`), its shape already checked, as the call
  // the clearance was granted to, with what the batch reads of that call
  // (`write.call`): judged by the policy gate where the caller needs it,
  // sealed where the realm is archived, each card's declared `create` or
  // `update` carried out, checked and written under the locks on every path
  // it names, all or nothing (staged in its overlay for a run). A refusal is
  // returned; a failure (a 5xx) is thrown as a `ProcedureFailure`.
  atomicWrite(
    clearance: Clearance,
    write: AtomicWrite,
  ): Promise<AtomicWritten | Refusal>;
  // Cancels the realm's indexing jobs that are running, or every one of them,
  // running or waiting to run.
  cancelIndexingJobs(which: 'running' | 'all'): Promise<void>;
  // Queues a reindex of the realm at the priority of a user's request, and
  // returns once the job is queued. `clearLastModified` forgets when each
  // file was last indexed, so every file is re-indexed.
  queueReindex(opts: { clearLastModified: boolean }): Promise<void>;
  // Re-indexes the URLs, each in the realm, as if each had been written,
  // with what depends on them, attributed to `initiatedBy`, and tells the
  // realm's subscribers what the pass invalidated.
  invalidateIndex(urls: URL[], initiatedBy: string | null): Promise<void>;
}

// An index row as a dependency report reads it.
export interface DependencyRow {
  url: string;
  realmURL: string;
  type: string;
  hasError: boolean;
  deps: string[];
}

// What the wait before a report on the realm's index is scoped by: `user` is
// the user the call acts as; `anonymous` is a caller that presented no
// credential, which has no pass of its own to wait on. A call with neither, a
// realm-internal dispatch, waits on every pass. `skipWait` answers from the
// index as it stands.
export interface IndexReportWait {
  user: string | undefined;
  anonymous: boolean;
  skipWait: boolean;
}

// A realm procedure, as `executeProcedure` runs it: its descriptor and its
// work, run under a realm's `Clearance` with the host it declares, a `Pick`
// of `RealmProcedureHost`. A target that isn't there is part of the result
// (`O` includes `undefined`), which each adapter words as it words a missing
// target.
export type RealmProcedure<
  I,
  O,
  H extends Partial<RealmProcedureHost> = RealmProcedureHost,
> = Procedure<I, O, Clearance, RealmDescriptor, H>;

// What a realm route served from a procedure (`Realm.serve`) reads of a
// request and writes back: the procedure's input, decoded from the request,
// and the response for its result. A refusal, from the decode or the work, is
// answered by the realm's one mapper, never here.
export interface RealmCodec<I, O> {
  // What the call is about, read from the request before Clear.
  target(request: Request): RealmTarget;
  // Where a request is redirected instead of running the work, as the route
  // answers a spelling of a URL it doesn't serve itself (a card's `.json`):
  // asked once Clear admits the call, so a caller Clear refuses is refused
  // rather than redirected. Undefined runs the work.
  redirect?(request: Request): string | undefined;
  // The rest of the input, decoded only once Clear admits the call. An input
  // that is malformed is a refusal (`invalid-input`), never a throw.
  input(request: Request): Promise<I | Refusal>;
  // The response for a result.
  encode(
    result: O,
    answering: {
      request: Request;
      requestContext: RequestContext;
      clearance: Clearance;
    },
  ): Response | Promise<Response>;
  // The response for a failure the work worded (`ProcedureFailure`), for a
  // route that answers its failures in an error document of its own;
  // undefined leaves it to the realm's. The status stays the work's (ADR 055
  // §1.3). Every other transport answers the failure in its own message, so
  // what the server said reaches only this route's document.
  failed?(
    failure: ProcedureFailure,
    answering: { request: Request; requestContext: RequestContext },
  ): Response | undefined;
  // Called once for every request the route is handed, however it ends: a
  // result encoded, a refusal, or a throw. It runs before the answer is
  // charged or a throw is answered, for what the route does at the end of each
  // request whatever its answer (a card read's serve-time line, a card
  // write's timing line).
  finish?(request: Request, ended: CodecEnding): void;
}

// How a served request ended, as `RealmCodec.finish` is told: with a
// response, which answers a result, a redirect or a refusal (`refusal`
// names it); or with a throw from the decode, the work or the encode, which
// is answered after `finish` returns.
export type CodecEnding =
  | { response: Response; refusal?: Refusal }
  | { thrown: unknown };
