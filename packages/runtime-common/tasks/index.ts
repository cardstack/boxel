import type * as JSONTypes from 'json-typescript';
import type {
  QueuePublisher,
  DBAdapter,
  IndexWriter,
  Prerenderer,
  Reader,
  RealmPermissions,
  DefinitionLookup,
  VirtualNetwork,
  RealmFileRewrite,
  RealmRewriteOptions,
} from '../index.ts';
import type { RewriteRealmFilesAnswer } from '../worker-request.ts';
import type {
  JobInfo,
  IndexingProgressEvent,
  ReadFromDisk,
} from '../worker.ts';
import type { MediaCacheAdapter } from '../media-cache.ts';
import type { MeteredCharges } from '../metered-charges.ts';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type { MintRunToken } from './run-automation.ts';
import type { CreateOAuthTabAuth } from '../oauth-tab-token.ts';
import type { AutomationAdmissionChecks } from '../automation-admission.ts';
import type { OAuthProviderCleanup } from './oauth-provider-cleanup.ts';
import type { AIBatchSettlement } from '../ai-batches.ts';
import type { CreateIndexVisitProducer } from '../index-runner/index-visit-producer.ts';
import type { NodeDefinitions } from '../node-definitions/node-definitions.ts';
import type { NodeVisitSettings } from '../shadow-index/check-rows.ts';
export type * from './lint.ts';
export * from '#lint-task';
export * from './full-reindex.ts';
export * from './daily-credit-grant.ts';
export * from './automation-storage-charge.ts';
export * from './automation-tick.ts';
export * from './automation-reconcile.ts';
export * from './ai-batch-settle.ts';
export * from './indexer.ts';
export * from './job-queue-cleanup.ts';
export * from './media-cache-gc.ts';
export * from './oauth-provider-cleanup.ts';
export * from './scoped-css-gc.ts';
export * from './prerender-html.ts';
export * from './prerender-html-reconcile.ts';
export * from './shadow-index.ts';
export * from './codemod-apply.ts';
export * from './codemod-dry-run.ts';
export * from './run-command.ts';
export * from './run-automation.ts';
export * from './capture.ts';

type LoggerInstance = ReturnType<typeof import('../index.ts').logger>;

export interface PrerenderAuthOptions {
  // Mints realm-authority sessions (see `TokenClaims.realmAuthority`). Set by
  // every render whose result is kept and served to others: the ones a realm
  // produces its own index, HTML and definitions with, and a capture that
  // persists. Not set for one whose result goes back only to whoever asked —
  // a command, or a capture answered to its requester — which runs as that
  // user.
  realmAuthority?: true;
  // Mints command sessions (`command-session.ts`), each good only in its own
  // realm and naming every realm `permissions` names. Set for the tab of a
  // command a user runs, which holds sessions for the realms the command was
  // given and no others.
  commandSession?: true;
}

// The session a prerender tab authenticates as, one token per realm
// `permissions` names, serialized the way the tab reads it.
export type CreatePrerenderAuth = (
  userId: string,
  permissions: RealmPermissions,
  opts?: PrerenderAuthOptions,
) => string;

export type RewriteRealmFiles = (
  realmURL: string,
  files: RealmFileRewrite[],
  opts?: RealmRewriteOptions,
) => Promise<RewriteRealmFilesAnswer>;

export interface TaskArgs {
  dbAdapter: DBAdapter;
  queuePublisher: QueuePublisher;
  indexWriter: IndexWriter;
  prerenderer: Prerenderer;
  // Makes the producer an index pass visits each file with. Optional: index
  // passes default to the browser visit; a test harness chooses another.
  createIndexVisitProducer?: CreateIndexVisitProducer;
  definitionLookup: DefinitionLookup;
  // Builds the Node indexer's definition entries. Optional: without it a
  // `shadow_index` job builds none.
  nodeDefinitions?: NodeDefinitions;
  // How the Node indexer visits files. Optional: without it, or without
  // `nodeDefinitions`, a `shadow_index` job compares no rows.
  nodeVisitSettings?: NodeVisitSettings;
  // Reads the files the Node indexer visits from the volume they sit on.
  // Optional: without it a `shadow_index` job reads them over HTTP.
  readFromDisk?: ReadFromDisk;
  virtualNetwork: VirtualNetwork;
  log: LoggerInstance;
  matrixURL: string;
  // The name of the Matrix server the paired homeserver serves, which every
  // realm user a job names by localpart is on (ADR 004 §1.2).
  matrixServerName: string;
  // The MediaCache's object store. Optional: a worker process without one
  // configured still registers media-cache jobs, whose tasks then no-op.
  mediaCacheAdapter?: MediaCacheAdapter;
  // Realms whose from-scratch index must not spawn the follow-on
  // `prerender_html` job. A test harness affordance, empty everywhere else —
  // see `--skipPrerenderHtmlRealm` in realm-server/worker.ts for what it costs.
  skipPrerenderHtmlRealms?: string[];
  getReader(fetch: typeof global.fetch, realmURL: string): Reader;
  getAuthedFetch(args: WorkerArgs): Promise<typeof globalThis.fetch>;
  createPrerenderAuth: CreatePrerenderAuth;
  // Mints the tab tokens an OAuth app's capture renders with
  // (`oauth-tab-token.ts`). Optional: a worker without it refuses such a
  // capture rather than render it with the user's sessions.
  createOAuthTabAuth?: CreateOAuthTabAuth;
  // Mints an automation run's token. Optional: a worker without it runs no
  // automation, and a run's job there ends the run as an error.
  mintRunToken?: MintRunToken;
  // What an automation run's admission asks of the realm server's side of the
  // worker: the Matrix server's view of an account, and the run's spending.
  // Optional: a worker without it admits no automation run.
  automationAdmissionChecks?: AutomationAdmissionChecks;
  // Writes metered charges at the process's prices. Optional: a worker
  // without it, such as a test harness's, measures what it would charge and
  // writes nothing.
  meteredCharges?: MeteredCharges;
  // Deletes the OAuth provider's expired and unused rows. Optional: a worker
  // without it, such as a test harness's, deletes nothing.
  oauthProviderCleanup?: OAuthProviderCleanup;
  // Bills batches of AI requests once they end. Optional: a worker without
  // it, such as a test harness's, settles no batch.
  aiBatchSettlement?: AIBatchSettlement;
  reportStatus(jobInfo: JobInfo | undefined, status: 'start' | 'finish'): void;
  reportProgress?(event: IndexingProgressEvent): void;
  // Request that a realm event be broadcast to subscribed hosts. A task runs
  // in a worker child that holds no matrix client; this callback bridges the
  // event to the realm server (through the worker manager), which broadcasts
  // it through the realm's matrix session rooms so it reaches subscribed hosts
  // exactly as a web-tier-originated event does. Transport-agnostic: the task
  // names its realm via the event's `realmURL` and does not know the wire path.
  reportRealmEvent?(event: RealmEventContent): void;
  // Rewrites files of a realm on the platform's behalf, as one commit by
  // `boxel-system`, and answers what became of each file (see
  // `Realm.rewriteFiles`). Optional: a worker without it, such as a test
  // harness's, rewrites nothing.
  rewriteRealmFiles?: RewriteRealmFiles;
}

export type Task<T, K> = (
  args: TaskArgs,
) => (args: T & { jobInfo?: JobInfo }) => Promise<K>;

export interface WorkerArgs extends JSONTypes.Object {
  realmURL: string;
  realmUsername: string;
}
