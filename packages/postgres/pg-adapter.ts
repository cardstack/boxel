import {
  type DBAdapter,
  type PgPrimitive,
  type ExecuteOptions,
  type Expression,
  type Querier,
  type TransactionOptions,
  AccountDataLockTimeoutError,
  Deferred,
  expressionToSql,
  loggableBindings,
  logger,
  param,
} from '@cardstack/runtime-common';
import { WriteLockTimeoutError } from '@cardstack/runtime-common/card-operations/types';
import {
  exprFieldPaths,
  exprSortSql,
} from '@cardstack/runtime-common/query-v2/formula-sql';
import { provideExpressionSql } from '@cardstack/runtime-common/query-v2/query-expression';
import { SearchBoundError } from '@cardstack/runtime-common/query-v2/search-bounds';
import { searchSettingsStatements } from '@cardstack/runtime-common/search-session';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'crypto';
import nodePgMigrate, { type RunnerOption } from 'node-pg-migrate';
import { join } from 'path';
import { Pool, Client, type PoolClient, type Notification } from 'pg';

import {
  ConnectionScheduler,
  markConnectionHeld,
  type ConnectionHold,
  waitingOnLock,
  waitingOnSharedWork,
  withSharedWork,
} from './connection-scheduler.ts';
import { boxelDatabaseConfig, postgresConfig } from './pg-config.ts';
import migrationNameFixes from './scripts/migration-name-fixes.cjs';

// Postgres runs a query's expressions as SQL (BXL's score profile). Wherever
// this adapter is loaded, the query grammar checks that an expression
// compiles and the index query engine compiles it; a browser has no Postgres
// and checks expressions lightly (runtime-common/query-expression.ts).
provideExpressionSql({ exprSortSql, exprFieldPaths });

// node-pg-migrate is CJS and exposes the runner as its default export. Under
// native ESM the default import binds the module's namespace object, so the
// callable lives on `.default`; the package's types declare the default as the
// runner, so cast to its call signature.
const migrate = ((nodePgMigrate as any).default ?? nodePgMigrate) as (
  options: RunnerOption,
) => Promise<unknown>;

// Hash a realm URL to a stable signed int64 (as a string, because JS numbers
// can't represent the full int64 range). Used as a pg advisory lock key:
// two writers for the same realm URL hash to the same key and serialize;
// writers for different URLs use different keys and run in parallel.
//
// sha256 is overkill crypto-wise but the cost is negligible, and it gives
// excellent collision resistance at the 10,000+ realm scale the project
// plans for. Returning a string (rather than BigInt) keeps the value
// parameter-compatible with our existing `query` / `param` helpers, which
// don't accept BigInt directly.
export function hashRealmUrlForAdvisoryLock(url: string): string {
  const digest = createHash('sha256').update(url).digest();
  return digest.readBigInt64BE(0).toString();
}

// Lock key for the per-matrix-user "next request waits for prior cost to land"
// barrier (see PgAdapter.withUserCostLock). Namespaced so the user-cost lock
// space cannot collide with the realm-write lock space — a matrix user id is
// extremely unlikely to hash-collide with a realm URL even without the
// namespace (input shapes are disjoint), but the prefix makes the partition
// explicit at the key-derivation site rather than implicit in input formats.
export function hashUserIdForCostLock(matrixUserId: string): string {
  const digest = createHash('sha256')
    .update('cost-barrier:')
    .update(matrixUserId)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

// Lock key for one Matrix user's account data (see
// PgAdapter.withAccountDataLock), in a space of its own so it never collides
// with the same user's cost lock.
export function hashUserIdForAccountDataLock(matrixUserId: string): string {
  const digest = createHash('sha256')
    .update('account-data:')
    .update(matrixUserId)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

// Whether `promise` settles before `deadline` (a `Date.now()` timestamp).
async function settlesBefore(
  promise: Promise<unknown>,
  deadline: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => resolve(false),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Lock key for one file within one realm (see PgAdapter.withFileWriteLocks).
// Namespaced away from both the realm-write and user-cost spaces: a file lock
// and its realm's lock must never collide, or a writer holding a file would
// exclude a realm-lifecycle caller that has nothing to do with it. The realm
// URL and the path are joined through a separator that cannot appear in
// either, so two different (realm, path) pairs cannot produce one key by
// running together at the join.
export function hashFilePathForAdvisoryLock(
  realmUrl: string,
  localPath: string,
): string {
  const digest = createHash('sha256')
    .update('file-write:')
    .update(realmUrl)
    .update('\u0000')
    .update(localPath)
    .digest();
  return digest.readBigInt64BE(0).toString();
}

// How many files one write may lock individually before it takes the realm
// instead. Advisory locks occupy a cluster-wide table sized by
// `max_locks_per_transaction`, and a transaction holding one per file would
// exhaust it on a caller that names a file per entry — the realm-wide
// `deleteAll` an unpublish performs is the one that reaches that scale.
//
// Sized by the shape of the callers rather than by the table: an interactive
// card write names one file and its side-loads, a composed batch a few dozen.
// Anything past this is a bulk operation whose natural scope is the realm.
const MAX_FILE_WRITE_LOCKS = 256;

const log = logger('pg-adapter');

// deadlock_detected and serialization_failure: the attempt lost a race with
// another transaction and is expected to succeed when run again.
const RETRYABLE_TRANSACTION_SQLSTATES = new Set(['40P01', '40001']);

// One line per file-write lock acquisition. Separate from `pg-adapter`'s own
// channel because it is operational signal rather than adapter diagnostics,
// and it answers the question request latency cannot: a write that took a
// minute either did a minute of work or spent it queued behind another writer
// of the same card, and only `waitMs` against `holdMs` tells those apart.
//
// Emitted for every acquisition, not sampled and not gated on a correlation
// id. Writes are a small fraction of a realm's requests — hundreds an hour
// against tens of thousands of reads — and a contended write is rarely one
// that was instrumented in advance.
//
// The line leads with a fixed token because the log envelope does not carry
// the channel name: filtering for this signal means matching the content.
const lockLog = logger('realm:write-lock');

// The longest a writer waits for its write locks before it gives up and its
// request is answered 503. A waiter sits in postgres with a pool connection
// checked out and a transaction open, so an unbounded wait lets one long
// holder — or a realm-lifecycle caller queued behind one — gather a pooled
// connection from every writer that arrives after it, until the replica has
// none left for the work the holder itself needs to finish. A bounded wait
// gives each of those connections back on its own.
//
// Sized from the lock's own telemetry: deployed writers wait a fraction of a
// second at the 99th percentile, and the waits past a minute are the ones
// queued behind a holder that is itself stuck. Override with
// PG_WRITE_LOCK_WAIT_MS.
const DEFAULT_WRITE_LOCK_WAIT_MS = 60_000;
function configuredWriteLockWaitMs(): number {
  let rawValue = process.env.PG_WRITE_LOCK_WAIT_MS;
  if (!rawValue) {
    return DEFAULT_WRITE_LOCK_WAIT_MS;
  }
  let value = Number(rawValue);
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_WRITE_LOCK_WAIT_MS;
}

// lock_not_available: a lock statement waited out the transaction's
// `lock_timeout`.
const LOCK_NOT_AVAILABLE_SQLSTATE = '55P03';

type MigrationNameFixes = {
  migrationRenames: Array<[string, string]>;
  buildUpdateMigrationSql: (mapping: Array<[string, string]>) => string;
};

const { migrationRenames, buildUpdateMigrationSql } =
  migrationNameFixes as MigrationNameFixes;

function config() {
  return boxelDatabaseConfig();
}

type Config = ReturnType<typeof config>;

// node-postgres' default pool max is 10. That's too small for the
// realm-server under parallel indexing — a single file render can
// fire several federated-search calls, each running primaryQuery +
// loadLinks-layer queries that each hold a connection for the
// duration of the SQL round-trip. With INDEX_RUNNER_MAX_CONCURRENCY=4
// renders in flight at peak, observed pg connection demand reaches
// 20+ — and any waiter past max sits in node-postgres' internal
// acquire queue, which is indistinguishable from "the SQL is slow"
// in diagnostic logs (we saw primaryQuery=73s for queries returning
// 3 rows during the ambitious-piranha benchmark). 40 gives a margin
// over that peak for non-search realm-server work (advisory locks,
// indexer writes, NOTIFY dispatch) so a search burst doesn't crowd
// out the indexer's own commits. Hosted RDS sizing (staging
// db.r7g.large ≈ 1700, prod db.r7g.xlarge ≈ 3500 default
// max_connections) leaves plenty of headroom even with 4-6 client
// processes each opening their own pool. Operators can raise it
// further via the env var for fleets with bigger pg instances; lower
// it to throttle a noisy realm.
const DEFAULT_POOL_MAX = 40;

// Which kind of process a pool belongs to, for sizing it. The realm server
// (the default) serves searches and needs the 40 above. The worker manager
// only hands out jobs and records their progress, and each indexing worker it
// spawns runs one job at a time, so neither needs a realm server's pool;
// without their own sizes every one of them opened up to 40 connections,
// because the spawned workers inherit the manager's environment.
export type PgPoolRole = 'realm-server' | 'worker-manager' | 'worker';

const ROLE_POOL_MAX: Record<PgPoolRole, { env?: string; default: number }> = {
  'realm-server': { default: DEFAULT_POOL_MAX },
  'worker-manager': { env: 'PG_POOL_MAX_WORKER_MANAGER', default: 4 },
  worker: { env: 'PG_POOL_MAX_WORKER', default: 10 },
};

// The pool max for a process of `role`, first of:
//   1. its role's own variable (`PG_POOL_MAX_WORKER_MANAGER`,
//      `PG_POOL_MAX_WORKER`), when set to a positive integer;
//   2. `PG_POOL_MAX`, when set to a positive integer — so a deployment that
//      sets it today keeps sizing every process with it;
//   3. the role's default: 40 for the realm server, 4 for the worker
//      manager, 10 for a worker.
// An unset or invalid value falls through to the next.
export function resolvePoolMax(
  role: PgPoolRole = 'realm-server',
  env: Record<string, string | undefined> = process.env,
): number {
  let { env: roleEnv, default: roleDefault } = ROLE_POOL_MAX[role];
  return (
    (roleEnv ? positivePoolSize(env[roleEnv]) : undefined) ??
    positivePoolSize(env.PG_POOL_MAX) ??
    roleDefault
  );
}

function positivePoolSize(rawValue: string | undefined): number | undefined {
  if (!rawValue) {
    return undefined;
  }
  let value = Number(rawValue);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

// How many of the pool's connections one tenant may hold while the pool is
// oversubscribed and another tenant has work open (see `ConnectionScheduler`).
// The tenants are the realm sets searches name — usually a single realm — so
// this is the share of a replica's database concurrency one realm's searches
// keep when they want more than the pool has and another realm is searching
// too.
//
// Sized at the concurrency past which the database stops getting faster. On
// the staging instance (2 vCPU), a single realm's saturating search load drove
// CPU to 85% at 8.0 average active sessions and 95% at 8.7, then sat at
// 98-99% from 11 up through the 54-session bursts the load reached — so across
// the fleet's two replicas, about eight concurrent sessions is what saturates
// it, and everything above that queued inside Postgres. Four per replica is
// the smallest share that still lets one realm drive the database to that
// point on its own, so a heavy realm keeps most of its throughput while
// contending without multiplying every other realm's query time by its
// session count. It scales with the database the fleet shares and with
// the number of replicas sharing it, so an environment with more cores per
// replica wants a proportionally larger value.
const DEFAULT_POOL_TENANT_SHARE = 4;
function configuredPoolTenantShare(): number {
  let rawValue = process.env.PG_POOL_TENANT_SHARE;
  if (!rawValue) {
    return DEFAULT_POOL_TENANT_SHARE;
  }
  let value = Number(rawValue);
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_POOL_TENANT_SHARE;
}

// How many connections past `PG_POOL_MAX` the scheduler may grant to unwedge
// a pool whose every connection is held by work waiting on a nested checkout
// (see `ConnectionScheduler`). Unset, it is the scheduler's default: a quarter
// of the pool's max, and at least four. What a wedge needs is how deep holds
// nest, not how many there are, so this rarely needs raising; set it when a
// fixed connection budget has to cover `PG_POOL_MAX + PG_POOL_OVERFLOW` for
// every process. `0` turns it off, leaving a wedged pool wedged.
function configuredPoolOverflow(): number | undefined {
  let rawValue = process.env.PG_POOL_OVERFLOW;
  if (!rawValue) {
    return undefined;
  }
  let value = Number(rawValue);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

// How long a nested acquisition — one made while its caller holds a
// connection, as a search's definition lookup does inside its read snapshot —
// may wait before it fails with `PoolWedgedError` (see `ConnectionScheduler`).
// It is a backstop for a wedge the scheduler cannot see: no healthy nested
// acquisition waits this long, since nested work is granted ahead of the
// queue. PG_POOL_NESTED_ACQUIRE_TIMEOUT_MS overrides it.
export const NESTED_ACQUIRE_TIMEOUT_MS = 60_000;

// How long a read snapshot's transaction may sit idle between statements
// before Postgres ends its session (`idle_in_transaction_session_timeout`).
// A search is idle in its snapshot while it waits on work outside the
// database, such as a definition lookup that prerenders a module; past this,
// the snapshot is given up rather than held. PG_READ_SNAPSHOT_IDLE_TIMEOUT_MS
// overrides it.
export const READ_SNAPSHOT_IDLE_TIMEOUT_MS = 300_000;

// How long a read snapshot that holds its connection lets its body wait on
// work outside the database (`outsideReadSnapshot`) before the attempt is
// given up and the wait moves outside the snapshot: long enough for a cached
// definition's read, short enough that no connection sits idle in its
// transaction for a prerender. PG_READ_SNAPSHOT_WAIT_GRACE_MS overrides it.
export const READ_SNAPSHOT_WAIT_GRACE_MS = 250;

// How many times a read snapshot is opened for one body before work it waits
// on is waited on in place. Each wait moved outside the snapshot settles the
// work it names for every later attempt, so a body needs one attempt more
// than the rounds of new work it discovers; this is a backstop against a body
// that discovers new work on every attempt.
export const READ_SNAPSHOT_MAX_ATTEMPTS = 8;

// Thrown inside a read snapshot's body once the attempt is being given up to
// wait outside it (`withReadSnapshot`). The body's outcome is discarded
// whatever it does with this, so a caller that swallows it changes nothing.
export class ReadSnapshotRestart extends Error {
  constructor() {
    super('the read snapshot is being reopened after waiting outside it');
    this.name = 'ReadSnapshotRestart';
  }
}

// One read snapshot call's waits on work outside the database.
interface SnapshotWaits {
  // every piece of work the body waited on, by key, across attempts
  known: Map<string, Promise<unknown>>;
  signal?: AbortSignal;
  deadline?: number;
  // this attempt:
  // the work to wait on before the next attempt
  deferred: Set<Promise<unknown>>;
  // the attempt is being given up
  restart: boolean;
  // false on the last attempt: work is waited on in place
  canRestart: boolean;
  // the attempt has checked out (or is checking out) its connection
  pinned: boolean;
  onPinned: Set<() => void>;
  // waits to end at once when the attempt is given up
  onRestart: Set<() => void>;
}

const snapshotWaits = new AsyncLocalStorage<SnapshotWaits>();

function freshAttempt(
  canRestart: boolean,
): Pick<
  SnapshotWaits,
  'deferred' | 'restart' | 'canRestart' | 'pinned' | 'onPinned' | 'onRestart'
> {
  return {
    deferred: new Set(),
    restart: false,
    canRestart,
    pinned: false,
    onPinned: new Set(),
    onRestart: new Set(),
  };
}

// Give the attempt up to wait on `work` outside it. Every other wait of the
// attempt ends too, so the body settles and its connection goes back.
function giveUpAttempt(waits: SnapshotWaits, work: Promise<unknown>) {
  waits.deferred.add(work);
  if (waits.restart) return;
  waits.restart = true;
  for (let notify of [...waits.onRestart]) notify();
  waits.onRestart.clear();
}

function markPinned(waits: SnapshotWaits) {
  if (waits.pinned) return;
  waits.pinned = true;
  for (let notify of [...waits.onPinned]) notify();
  waits.onPinned.clear();
}

// Whether `work` settles before the attempt has held its connection for the
// grace: a wait while nothing is pinned holds nothing, so it runs on until
// the attempt pins a connection, and only then is the grace counted.
function settlesWhileUnpinnedOrWithinGrace(
  work: Promise<unknown>,
  waits: SnapshotWaits,
): Promise<boolean> {
  let graceMs =
    positiveIntegerEnv('PG_READ_SNAPSHOT_WAIT_GRACE_MS') ??
    READ_SNAPSHOT_WAIT_GRACE_MS;
  return new Promise<boolean>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let arm = () => {
      timer = setTimeout(() => {
        waits.onRestart.delete(giveUp);
        resolve(false);
      }, graceMs);
    };
    let giveUp = () => {
      if (timer !== undefined) clearTimeout(timer);
      waits.onPinned.delete(arm);
      resolve(false);
    };
    let done = () => {
      if (timer !== undefined) clearTimeout(timer);
      waits.onPinned.delete(arm);
      waits.onRestart.delete(giveUp);
      resolve(true);
    };
    waits.onRestart.add(giveUp);
    work.then(done, done);
    if (waits.pinned) {
      arm();
    } else {
      waits.onPinned.add(arm);
    }
  });
}

// Wait for every piece of `work` to settle, or for `signal` to abort (with
// its reason).
async function settledOrAborted(
  work: Promise<unknown>[],
  signal?: AbortSignal,
): Promise<void> {
  let all = Promise.allSettled(work);
  if (!signal) {
    await all;
    return;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      all,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal!.reason);
        signal!.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

// The margin a read snapshot's statement timeout allows past its search's
// deadline (`withReadSnapshot`): the signal cancels a statement first, and
// Postgres stops it only when that failed. PG_SEARCH_STATEMENT_TIMEOUT_MARGIN_MS
// overrides it.
export const STATEMENT_TIMEOUT_MARGIN_MS = 500;

function positiveIntegerEnv(name: string): number | undefined {
  let raw = process.env[name];
  if (!raw) return undefined;
  let value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function statementTimeoutMarginMs(): number {
  return (
    positiveIntegerEnv('PG_SEARCH_STATEMENT_TIMEOUT_MARGIN_MS') ??
    STATEMENT_TIMEOUT_MARGIN_MS
  );
}

// A whole number of milliseconds, at least 1 (0 would turn the timeout off).
export function statementTimeoutFor(
  deadline: number,
  now: number = Date.now(),
): number {
  return Math.max(1, Math.ceil(deadline - now)) + statementTimeoutMarginMs();
}

// The search settings a read snapshot opens with (jit off, work_mem) live in
// runtime-common's search-session.ts, so a search's reads outside a snapshot
// share them.
export {
  SEARCH_WORK_MEM_KB,
  searchSessionSettings,
} from '@cardstack/runtime-common/search-session';

// Postgres's query_canceled (57014) raised by `statement_timeout`; the same
// code for a cancel request says "user request".
function isStatementTimeout(e: any): boolean {
  return (
    e?.code === '57014' && /statement timeout/i.test(String(e?.message ?? ''))
  );
}

function budgetRefusal() {
  return new SearchBoundError(
    408,
    'search exceeded the request time limit and was stopped by the database; narrow the query or request a smaller page',
  );
}

export type NotificationHandler = (notification: Notification) => void;

export interface NotificationSubscription {
  unsubscribe(): Promise<void>;
}

// Per-channel state kept alive while at least one subscriber is registered
// or while a LISTEN is being established. Each subscribe() pushes its own
// handler entry and holds a reference to it, so unsubscribing removes the
// exact entry — even when the same function reference is subscribed twice.
// `establishment` resolves when LISTEN has succeeded; concurrent subscribers
// to the same channel join the same promise so a LISTEN failure rejects all
// of them atomically rather than leaving later subscribers stranded.
type HandlerEntry = { fn: NotificationHandler; onReconnect?: () => void };
type ChannelState = {
  handlers: HandlerEntry[];
  establishment: Promise<void>;
};

export interface SubscribeOptions {
  // Called after the shared notification client reconnects. Notifications sent
  // while it was disconnected are lost, so a subscriber that keeps state in
  // step with them (a cache, a waiter) uses this to catch up as if it had
  // missed any of them: drop what they would have invalidated, or wake what
  // they would have woken.
  onReconnect?: () => void;
}

// Backoff for reconnecting the shared notification client: the first retry
// comes quickly, because a dropped connection to a healthy database usually
// reconnects at once, and later ones slow down to the cap so a database that
// stays down is not retried in a tight loop.
const NOTIFICATION_RECONNECT_INITIAL_DELAY_MS = 250;
const NOTIFICATION_RECONNECT_MAX_DELAY_MS = 30_000;

// A connection can also die without a word: a failover or a network drop that
// sends no reset leaves the socket open on this side, and an idle LISTEN
// connection sends nothing that would find out. TCP keepalive notices in the
// end, but with operating-system defaults that takes minutes, so the shared
// client is also asked a trivial query on an interval, and a query that gets
// no answer within the timeout counts as a lost connection.
const NOTIFICATION_KEEPALIVE_INITIAL_DELAY_MS = 10_000;
const NOTIFICATION_HEARTBEAT_INTERVAL_MS = 30_000;
const NOTIFICATION_HEARTBEAT_TIMEOUT_MS = 10_000;

// `pg` reports a connection dying as an `error` event, and an `error` event
// with no listener is an uncaught exception — so every connection whose
// lifecycle this module owns carries one, whether it lives for a query or for
// the life of a subscription. A short-lived client is no less exposed: its
// in-flight query rejects into the caller that can handle it, and the socket's
// closing event arrives afterwards. A client this module opens itself has only
// this listener to hear that event. A pooled checkout also has its own, which
// gives the dead connection back (see `#checkout`), so recording one is for
// the log.
//
// The migration runner is the deliberate exception. `migrate()` is given a
// connection config rather than a client, so node-pg-migrate opens and owns
// that connection, and a drop there has to stop startup rather than be logged
// and continued: the rejection it raises already does that, and a listener
// would only be racing it. Recording is for a process that should survive the
// drop, which a half-applied schema is not.
//
// Severity says whether anything recovers. A pooled client is replaced on the
// next checkout and a short-lived one reports through its caller, so those are
// `warn`. The shared notification client logs its own loss and reconnect (see
// `#onNotificationClientLost`).
//
// Returns a function that stops recording, for the callers that hand their
// client back: a pool re-attaches its own idle listener on release, and this
// one must come off so the client it owns again carries exactly one.
function recordConnectionErrors(
  client: Client | PoolClient,
  label: string,
  severity: 'warn' | 'error',
): () => void {
  let onError = (e: Error) => {
    log[severity](`connection error on ${label}: ${String(e)}`);
  };
  client.on('error', onError);
  return () => client.removeListener('error', onError);
}

export class PgAdapter implements DBAdapter {
  readonly kind = 'pg';
  #isClosed = false;
  // The open read snapshots, by the handle their statements carry through
  // `execute` (see `withReadSnapshot`).
  #snapshots = new WeakMap<
    object,
    (
      sql: string,
      opts?: ExecuteOptions,
    ) => Promise<Record<string, PgPrimitive>[]>
  >();
  private pool: Pool;
  // Decides who checks out the pool's connections, and in what order. Every
  // checkout goes through it, and it grants at most the pool's own max at
  // once, so the pool's internal FIFO queue never forms.
  #scheduler: ConnectionScheduler;
  private started: Promise<void>;
  private config: Config;
  // Shared LISTEN connection used by all subscribe() callers. A dedicated
  // Client (not Pool-acquired) is required because LISTEN/NOTIFY is
  // unreliable on pooled connections — see node-postgres#1543. Lazily
  // opened on first subscribe; reopened after it is lost; closed in close().
  #notificationClient?: Client;
  #notificationClientStarting?: Promise<Client>;
  #notificationReconnecting?: Promise<void>;
  // When the shared client was lost, while it is being reopened. The open that
  // succeeds clears it and calls each subscriber's `onReconnect`.
  #notificationsLostAt?: number;
  #reconnectWait?: { timer: ReturnType<typeof setTimeout>; done: () => void };
  #notificationHeartbeat?: ReturnType<typeof setInterval>;
  #notificationHeartbeatInFlight = false;
  #channels = new Map<string, ChannelState>();
  // In-process coalescer for the per-user cost-barrier. Multiple concurrent
  // same-user callers in this process chain on the same in-memory promise so
  // only ONE of them is actively waiting on the cross-replica advisory lock
  // (and therefore pinning a pool connection) at a time. The advisory lock
  // itself serializes the holder across replicas; the in-process map keeps
  // the per-replica pool footprint bounded to one connection per active
  // same-user user, not one per concurrent same-user request. See
  // withUserCostLock for the full rationale.
  #userCostQueue = new Map<string, Promise<void>>();
  // The same coalescer, for edits of one user's account data. See
  // withAccountDataLock.
  #accountDataQueue = new Map<string, Promise<void>>();
  // The same coalescer, for writers contending over one set of files. Keyed by
  // the lock keys a call asks for, joined in the order they are taken — so two
  // writers aimed at one card chain in memory and only the head of the chain
  // pins a pool connection while it waits, and two writers aimed at different
  // cards never meet here at all. See withFileWriteLocks.
  #fileWriteQueue = new Map<string, Promise<void>>();
  readonly #writeLockWaitMs: number;

  constructor(opts?: {
    autoMigrate?: boolean;
    migrationLogging?: boolean;
    // How long a writer may wait for its write locks; see
    // DEFAULT_WRITE_LOCK_WAIT_MS.
    writeLockWaitMs?: number;
    // A pool to check connections out of instead of one this adapter opens,
    // for tests that stand in for Postgres. It gets the same wiring, and must
    // allow the scheduler's ceiling of connections like the one it replaces.
    testOnlyPool?: Pool;
    // Sizes the pool for this kind of process; see resolvePoolMax.
    poolRole?: PgPoolRole;
  }) {
    this.#writeLockWaitMs =
      opts?.writeLockWaitMs ?? configuredWriteLockWaitMs();
    if (opts?.autoMigrate) {
      this.started = this.migrateDb(opts.migrationLogging !== false);
    } else {
      this.started = Promise.resolve();
    }
    this.config = config();
    let { user, host, database, password, port } = this.config;
    let max = resolvePoolMax(opts?.poolRole);
    this.#scheduler = new ConnectionScheduler({
      limit: max,
      tenantShare: configuredPoolTenantShare(),
      overflow: configuredPoolOverflow(),
      nestedAcquireTimeoutMs:
        positiveIntegerEnv('PG_POOL_NESTED_ACQUIRE_TIMEOUT_MS') ??
        NESTED_ACQUIRE_TIMEOUT_MS,
    });
    log.debug(`connecting to DB ${this.url}`);
    this.pool =
      opts?.testOnlyPool ??
      new Pool({
        user,
        host,
        database,
        password,
        port,
        // Room for the overflow the scheduler grants past `max` once every
        // connection is held by a hold waiting on nested work. It never
        // grants more than this, so the pool's own queue still never forms.
        max: this.#scheduler.ceiling,
      });
    // An idle client whose connection dies — a failover, a restart, an
    // administrator terminating the backend — emits `error` on the pool, and
    // an `error` event nobody listens for is an uncaught exception. The pool
    // has already discarded the client by the time this runs and stays
    // usable, so recording it is the whole job: without this listener a
    // process that was about to reconnect dies instead.
    this.pool.on('error', (e: Error) => {
      log.warn(`error on idle client of ${this.url}: ${String(e)}`);
    });
  }

  get isClosed() {
    return this.#isClosed;
  }

  // Test seam: the backend pid of the shared notification connection, so a
  // test can terminate exactly that connection. Undefined while there is none.
  async __testOnlyNotificationBackendPid(): Promise<number | undefined> {
    let client = this.#notificationClient;
    if (!client) {
      return undefined;
    }
    let { rows } = await client.query('SELECT pg_backend_pid() AS pid');
    return Number(rows[0].pid);
  }

  // The connection scheduler's state when read, for the health sampler:
  // connections checked out against the pool's max, how many of those are
  // held by `withConnection` callers, acquisitions waiting, how many of those
  // wait only because their tenant is at its share, and how long the
  // longest-waiting of them has waited. `inUse` above `limit` is the overflow
  // granted once every connection was held by a hold waiting on nested work or
  // on a lock.
  get connectionStats(): {
    inUse: number;
    holds: number;
    limit: number;
    waiting: number;
    waitingAtShare: number;
    oldestWaitMs: number;
  } {
    return {
      inUse: this.#scheduler.inUse,
      holds: this.#scheduler.holds,
      limit: this.#scheduler.limit,
      waiting: this.#scheduler.waiting,
      waitingAtShare: this.#scheduler.waitingAtShare,
      oldestWaitMs: this.#scheduler.oldestWaitMs,
    };
  }

  // See `DBAdapter.withSharedWork`.
  withSharedWork<T>(fn: () => Promise<T>): Promise<T> {
    return withSharedWork(fn);
  }

  // See `DBAdapter.waitingOnSharedWork`.
  waitingOnSharedWork<T>(fn: () => Promise<T>): Promise<T> {
    return waitingOnSharedWork(fn);
  }

  get url() {
    let { user, host, database, port } = this.config;
    return `${user}@${host}:${port}/${database}`;
  }

  async close() {
    log.debug(`closing ${this.url}`);
    this.#isClosed = true;
    if (this.#notificationHeartbeat) {
      clearInterval(this.#notificationHeartbeat);
      this.#notificationHeartbeat = undefined;
    }
    // A reconnect waiting out its backoff stops now, rather than at its next
    // check, so it cannot outlive close().
    this.#reconnectWait?.done();
    await this.#notificationReconnecting;
    await this.started;
    // Resolve any in-flight notification-client startup so we can end the
    // resulting Client. Without this await, a close() that races a first
    // subscribe() can leave the connection alive after #isClosed flipped to
    // true, because the connect() resolves into #notificationClient only
    // after we've already returned from close().
    let pendingStart = this.#notificationClientStarting;
    if (pendingStart) {
      try {
        await pendingStart;
      } catch {
        // Startup failed — there's nothing for us to end.
      }
    }
    const client = this.#notificationClient;
    this.#notificationClient = undefined;
    this.#channels.clear();
    this.#scheduler.dispose();
    if (client) {
      try {
        await client.end();
      } catch (err: unknown) {
        log.warn(`failed to end shared notification client: ${String(err)}`);
      }
    }
    await this.pool.end();
  }

  // Subscribe a handler to a Postgres NOTIFY channel. Multiple subscribe()
  // callers — across channels, or even on the same channel — share one
  // dedicated Client; the Client is opened lazily on the first subscribe and
  // closed in close(). Each call returns an `unsubscribe()` that removes
  // just this handler; UNLISTEN is sent only after the last handler for a
  // channel is removed. Concurrent subscribes on the same channel join the
  // same in-flight LISTEN, so a LISTEN failure rejects all racing callers
  // atomically — no caller is ever stranded with a registered handler that
  // the backend isn't actually delivering to.
  //
  // If the shared client's connection is lost, it is reopened with backoff and
  // every channel that still has subscribers is listened on again. What was
  // sent in between is lost, so each subscriber's `onReconnect` is then called
  // for it to catch up.
  async subscribe(
    channel: string,
    handler: NotificationHandler,
    opts: SubscribeOptions = {},
  ): Promise<NotificationSubscription> {
    await this.started;
    // Loop in case the channel state we joined gets torn down by a concurrent
    // unsubscribe (or LISTEN failure) while we were still awaiting establishment.
    while (true) {
      if (this.#isClosed) {
        throw new Error('PgAdapter is closed');
      }
      const client = await this.#ensureNotificationClient();
      if (this.#isClosed) {
        throw new Error('PgAdapter is closed');
      }
      let state = this.#channels.get(channel);
      if (!state) {
        const safeChannel = safeName(channel);
        const establishment = (async () => {
          await client.query(`LISTEN ${safeChannel}`);
        })();
        const newState: ChannelState = { handlers: [], establishment };
        this.#channels.set(channel, newState);
        // If LISTEN ultimately rejects, drop the channel from the map so the
        // next subscribe gets a fresh attempt rather than re-awaiting a
        // permanently-rejected promise. Awaiting subscribers see the rejection
        // through their own `await state.establishment` below.
        establishment.catch(() => {
          if (this.#channels.get(channel) === newState) {
            this.#channels.delete(channel);
          }
        });
        state = newState;
      }
      const joined = state;
      await joined.establishment;
      // A concurrent unsubscribe may have torn the channel state down between
      // when we joined it and when LISTEN resolved. Re-check, retry from the
      // top if so.
      if (this.#channels.get(channel) !== joined) {
        continue;
      }
      const entry: HandlerEntry = {
        fn: handler,
        onReconnect: opts.onReconnect,
      };
      joined.handlers.push(entry);
      let unsubscribed = false;
      return {
        unsubscribe: async () => {
          if (unsubscribed) {
            return;
          }
          unsubscribed = true;
          const cur = this.#channels.get(channel);
          if (!cur) {
            return;
          }
          const idx = cur.handlers.indexOf(entry);
          if (idx >= 0) {
            cur.handlers.splice(idx, 1);
          }
          if (cur.handlers.length > 0) {
            return;
          }
          this.#channels.delete(channel);
          if (this.#notificationClient && !this.#isClosed) {
            try {
              await this.#notificationClient.query(
                `UNLISTEN ${safeName(channel)}`,
              );
            } catch (err: unknown) {
              log.warn(`UNLISTEN ${channel} failed: ${String(err)}`);
            }
          }
        },
      };
    }
  }

  async #ensureNotificationClient(): Promise<Client> {
    if (this.#notificationClient) {
      return this.#notificationClient;
    }
    if (this.#notificationClientStarting) {
      return this.#notificationClientStarting;
    }
    this.#notificationClientStarting = (async () => {
      const client = new Client({
        ...this.config,
        keepAlive: true,
        keepAliveInitialDelayMillis: NOTIFICATION_KEEPALIVE_INITIAL_DELAY_MS,
      });
      client.on('notification', (n) => {
        log.debug(`heard pg notification for channel %s`, n.channel);
        const state = this.#channels.get(n.channel);
        if (!state) {
          return;
        }
        for (const entry of [...state.handlers]) {
          try {
            entry.fn(n);
          } catch (err: unknown) {
            log.warn(
              `notification handler for channel ${n.channel} threw: ${String(err)}`,
            );
          }
        }
      });
      // A connection can die under a healthy process: a failover, a restart,
      // an administrator terminating the backend. `pg` reports it as `error`
      // (and then `end`), and nothing else would notice, so both start the
      // reconnect.
      client.on('error', (err) => this.#onNotificationClientLost(client, err));
      client.on('end', () => this.#onNotificationClientLost(client));
      try {
        await client.connect();
        if (this.#isClosed) {
          throw new Error('PgAdapter is closed');
        }
        // After a reconnect, every channel that still has subscribers was
        // listened on by the client that died: listen on all of them in one
        // round trip, since notifications sent until then are lost. A first
        // connect has none yet: subscribe() adds its channel after this
        // returns.
        const channels = [...this.#channels.keys()];
        if (channels.length > 0) {
          await client.query(
            channels.map((channel) => `LISTEN ${safeName(channel)}`).join('; '),
          );
        }
      } catch (err: unknown) {
        // Not the current client yet, so ending it here does not count as
        // losing the shared one.
        client.end().catch(() => {});
        throw err;
      }
      this.#notificationClient = client;
      this.#startNotificationHeartbeat();
      // Whichever call opens the client after a loss, the reconnect loop or a
      // subscribe() during its backoff, catches the subscribers up at once.
      if (this.#notificationsLostAt !== undefined) {
        const lostForMs = Date.now() - this.#notificationsLostAt;
        this.#notificationsLostAt = undefined;
        log.info(
          `shared notification client reconnected after ${lostForMs}ms; listening on ${this.#channels.size} channel(s)`,
        );
        this.#callOnReconnect();
      }
      return client;
    })();
    try {
      return await this.#notificationClientStarting;
    } finally {
      this.#notificationClientStarting = undefined;
    }
  }

  // The shared client is the substrate for every subscriber, so losing it
  // silently stops them all. Log the loss as an error, so it can be alerted
  // on, and reconnect. `error` and `end` both arrive for one loss, and a
  // client that is not the current one (one that failed to start, or one
  // already replaced) changes nothing.
  #onNotificationClientLost(client: Client, err?: Error): void {
    if (this.#notificationClient !== client) {
      if (err) {
        log.warn(
          `error on a notification client that is no longer in use: ${String(err)}`,
        );
      }
      return;
    }
    this.#notificationClient = undefined;
    client.end().catch(() => {});
    if (this.#isClosed) {
      return;
    }
    const reason = err ? `error: ${String(err)}` : 'connection ended';
    if (this.#channels.size === 0) {
      // Nobody is listening, so there is nothing to keep open or catch up:
      // the next subscribe() opens a new client.
      log.warn(
        `shared notification client ${reason}; no channel has subscribers, so it is opened again on the next subscribe`,
      );
      return;
    }
    this.#notificationsLostAt ??= Date.now();
    log.error(
      `shared notification client ${reason}; reconnecting and listening again on ${this.#channels.size} channel(s)`,
    );
    void this.#reconnectNotificationClient();
  }

  #reconnectNotificationClient(): Promise<void> {
    if (this.#notificationReconnecting) {
      return this.#notificationReconnecting;
    }
    this.#notificationReconnecting = (async () => {
      let delay = NOTIFICATION_RECONNECT_INITIAL_DELAY_MS;
      for (let attempt = 1; ; attempt++) {
        // A subscribe() may have opened the client during the backoff, and
        // the last subscriber may have left: either way the loop is done.
        if (this.#isClosed || this.#notificationClient) {
          return;
        }
        if (this.#channels.size === 0) {
          this.#notificationsLostAt = undefined;
          return;
        }
        try {
          await this.#ensureNotificationClient();
          return;
        } catch (err: unknown) {
          if (this.#isClosed) {
            return;
          }
          log.error(
            `shared notification client reconnect attempt ${attempt} failed: ${String(err)}; retrying in ${delay}ms`,
          );
          await this.#waitBeforeReconnecting(delay);
          delay = Math.min(delay * 2, NOTIFICATION_RECONNECT_MAX_DELAY_MS);
        }
      }
    })().finally(() => {
      this.#notificationReconnecting = undefined;
    });
    return this.#notificationReconnecting;
  }

  // Resolves after `ms`, or at once when close() cancels it.
  #waitBeforeReconnecting(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.#reconnectWait?.done === done) {
          this.#reconnectWait = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      (timer as { unref?: () => void }).unref?.();
      this.#reconnectWait = { timer, done };
    });
  }

  #startNotificationHeartbeat(): void {
    if (this.#notificationHeartbeat || this.#isClosed) {
      return;
    }
    this.#notificationHeartbeat = setInterval(
      () => void this.#checkNotificationClient(),
      NOTIFICATION_HEARTBEAT_INTERVAL_MS,
    );
    (this.#notificationHeartbeat as { unref?: () => void }).unref?.();
  }

  // Asks the shared client a trivial query. One that fails, or gets no answer
  // within the timeout, means the connection is gone even if its socket has
  // not said so.
  async #checkNotificationClient(): Promise<void> {
    const client = this.#notificationClient;
    if (!client || this.#notificationHeartbeatInFlight) {
      return;
    }
    this.#notificationHeartbeatInFlight = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.query('SELECT 1'),
        new Promise((_resolve, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `no answer to a heartbeat within ${NOTIFICATION_HEARTBEAT_TIMEOUT_MS}ms`,
                ),
              ),
            NOTIFICATION_HEARTBEAT_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err: unknown) {
      this.#onNotificationClientLost(
        client,
        err instanceof Error ? err : new Error(String(err)),
      );
    } finally {
      clearTimeout(timer);
      this.#notificationHeartbeatInFlight = false;
    }
  }

  #callOnReconnect(): void {
    for (const [channel, state] of this.#channels) {
      for (const entry of [...state.handlers]) {
        if (!entry.onReconnect) {
          continue;
        }
        try {
          entry.onReconnect();
        } catch (err: unknown) {
          log.warn(
            `onReconnect for a subscriber of channel ${channel} threw: ${String(err)}`,
          );
        }
      }
    }
  }

  async execute(
    sql: string,
    opts?: ExecuteOptions,
  ): Promise<Record<string, PgPrimitive>[]> {
    // A statement of a read snapshot runs on the snapshot's connection.
    let snapshot = opts?.readSnapshot
      ? this.#snapshots.get(opts.readSnapshot)
      : undefined;
    if (snapshot) {
      return await snapshot(sql, opts);
    }
    await this.started;
    // Work whose caller has already gone does not wait for a connection.
    opts?.signal?.throwIfAborted();
    let { client, release } = await this.#checkout();
    // The checkout gives this connection back if it dies; recording logs why.
    let stopRecording = recordConnectionErrors(client, this.url, 'warn');
    log.debug(
      `executing sql: ${sql}, with bindings: ${loggableBindings(opts)}`,
    );
    try {
      let { rows } = await this.#cancellable(client, opts?.signal, () =>
        client.query({
          text: sql,
          values: opts?.bind,
        }),
      );
      return rows;
    } catch (e: any) {
      if (opts?.signal?.aborted) {
        // Cancelled on purpose: the caller has gone, and the statement with it.
        throw opts.signal.reason ?? e;
      }
      if (opts?.redactBindings) {
        // Postgres quotes the offending row or value in `detail` (and the
        // statement context in `where`) for constraint and type errors.
        delete e.detail;
        delete e.where;
      }
      console.error(
        `Error executing SQL ${e.message} (${e.hint}):\n${sql}${
          opts?.bind ? ' with bindings: ' + loggableBindings(opts) : ''
        }`,
        e,
      );
      throw e;
    } finally {
      stopRecording();
      release();
    }
  }

  // Run one statement on `client`, cancelling it in Postgres if `signal`
  // aborts while it runs. The cancel goes over a connection of its own (the
  // pool may be the very thing the abandoned work is holding), and it names
  // the backend by pid, so this does not return until any cancel it sent has
  // been answered: the client goes back to the pool only once no cancel aimed
  // at it is still on its way, so the next statement it runs cannot be the one
  // cancelled.
  async #cancellable<T>(
    client: PoolClient,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!signal) {
      return await run();
    }
    signal.throwIfAborted();
    let pid = (client as unknown as { processID?: number }).processID;
    let cancelling: Promise<void> | undefined;
    let onAbort = () => {
      if (pid !== undefined) {
        cancelling = this.#cancelBackend(pid);
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await run();
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (cancelling) {
        await cancelling;
      }
    }
  }

  async #cancelBackend(pid: number): Promise<void> {
    let { user, host, database, password, port } = this.config;
    let client = new Client({ user, host, database, password, port });
    try {
      await client.connect();
      await client.query('SELECT pg_cancel_backend($1)', [pid]);
      log.debug(`cancelled the statement running on backend ${pid}`);
    } catch (e) {
      log.warn(`could not cancel the statement on backend ${pid}: ${e}`);
    } finally {
      await client.end().catch(() => {});
    }
  }

  // Wait for the scheduler's go-ahead, then check a client out of the pool.
  // `release` gives back the client and the turn together, once; a failed
  // checkout gives the turn back here. `hold` is for a checkout kept across
  // the caller's other work rather than given back once one statement
  // returns (see `ConnectionScheduler`).
  //
  // A connection that dies while checked out (Postgres ending an idle
  // transaction, an administrator terminating the backend, a failover) is
  // given back as soon as the client reports it, not when the caller is done.
  // The caller may be a hold waiting on other work, and that work may be what
  // is waiting for a turn. Counted until the hold ends, a dead connection
  // would keep the scheduler's count above what Postgres has, with every
  // waiter queued behind it. The caller's own statements on the client fail,
  // its later `release` does nothing, and `isLost` tells it why.
  async #checkout(opts?: { hold?: ConnectionHold }): Promise<{
    client: PoolClient;
    release: (destroy?: boolean | Error) => void;
    isLost: () => boolean;
  }> {
    let releaseTurn = await this.#scheduler.acquire(opts);
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (e) {
      releaseTurn();
      throw e;
    }
    let released = false;
    let release = (destroy?: boolean | Error) => {
      if (released) {
        return;
      }
      released = true;
      client.removeListener('error', onLost);
      try {
        client.release(destroy);
      } finally {
        releaseTurn();
      }
    };
    // A hold whose connection is gone holds nothing a waiter could be
    // deadlocked behind, so the rest of its work, including any already
    // waiting for a turn, stops counting as nested.
    let lost = false;
    let onLost = (e: Error) => {
      lost = true;
      opts?.hold?.end();
      release(e);
    };
    client.on('error', onLost);
    return { client, release, isLost: () => lost };
  }

  async notify(channel: string, payload: string): Promise<void> {
    await this.execute('SELECT pg_notify($1, $2)', {
      bind: [channel, payload],
    });
  }

  // Subscribe `handler` to `channel` for the duration of `fn`. A scoped form of
  // `subscribe()` on the same shared client, so it is reconnected the same
  // way: `opts.onReconnect` is called after a reconnect, for the caller to
  // catch up on what it missed.
  async listen(
    channel: string,
    handler: (notification: Notification) => void,
    fn: () => Promise<void>,
    opts: SubscribeOptions = {},
  ) {
    // A closed adapter has nothing to listen on: return rather than reject, so
    // a work loop that starts during shutdown ends quietly.
    if (this.#isClosed) {
      return;
    }
    let subscription: NotificationSubscription;
    try {
      subscription = await this.subscribe(channel, handler, opts);
    } catch (err: unknown) {
      if (this.#isClosed) {
        return;
      }
      throw err;
    }
    try {
      await fn();
    } finally {
      await subscription.unsubscribe();
    }
  }

  // Run `fn` while holding a per-realm transaction-scoped Postgres advisory
  // lock. The lock is taken with `pg_advisory_xact_lock` inside an explicit
  // BEGIN / COMMIT on a pinned pool connection (via withConnection), so the
  // lock is automatically released by the transaction's commit or rollback
  // — there is no "unlock failed → stale lock on pooled connection" failure
  // mode that a session-scoped `pg_advisory_lock` + `pg_advisory_unlock`
  // pattern would expose.
  //
  // Concurrent callers for the same realm URL serialize (the second call
  // blocks on the xact-lock until the first's transaction commits/rolls
  // back). Callers for different URLs run in parallel — the hash key space
  // ensures that.
  //
  // Reads are NOT gated by this lock; reads hit the DB directly (or go
  // through in-memory caches on the realm-server) without acquiring it.
  // Read-heavy paths should never call this helper.
  //
  // Note on the enclosing transaction: `fn` runs inside BEGIN/COMMIT here so
  // the advisory lock is correctly scoped, AND so any DELETEs `fn` runs via
  // the pinned `txQuerier` argument share that transaction's atomicity.
  // CS-10898 plumbed the pinned querier through the realm-destruction
  // helpers (removeRealmDatabaseArtifacts, removeRealmPermissions,
  // deleteRegistryRowByUrl, deletePublishedRowsBySourceUrl,
  // cancelRunningJobsInLaneFamily); when callers pass `txQuerier` to
  // those helpers, all their writes commit or roll back together with the
  // advisory lock's own transaction. Queries `fn` issues through the shared
  // dbAdapter still go via separate pool connections and are NOT part of
  // this transaction.
  //
  // What reaches this method is the realm-lifecycle work — creating,
  // destroying, publishing and unpublishing a realm — which is the work that
  // wants the realm itself held and the pinned querier's atomicity. A card
  // write takes `withFileWriteLocks` instead: it is scoped to the files it
  // touches, and its inner work (writing them through the FS adapter,
  // enqueuing indexing, broadcasting NOTIFY) is not transactional with a
  // lock-holder's connection in any case, so it is handed no querier to
  // consume.
  //
  // Pool-exhaustion caveat: when the callback opts into the pinned querier
  // for all of its DB work, only one client is checked out for the entire
  // critical section. If the callback also issues queries through the
  // shared dbAdapter (e.g. existence-check SELECTs), each of those checks
  // out an additional pool client briefly. Under N concurrent same-URL
  // writers, N-1 block on the advisory lock before doing anything — so
  // this method does not itself amplify pool pressure. Under N concurrent
  // different-URL writers, each pins one client, and a callback that needs
  // another waits for it behind the rest of the pool's demand. When every
  // connection is held either way — a holder waiting on its nested checkout,
  // or a writer waiting on the advisory lock — the connection scheduler
  // grants the nested checkout past the pool's limit. That is bounded by the
  // scheduler's overflow, though, and it cannot see a holder waiting on
  // anything but a checkout or this lock. A callback that keeps its DB work on
  // the pinned querier needs none of it, and that is still the way to write
  // one.
  //
  // Bounded wait: a caller waits at most the adapter's write-lock budget for
  // the lock (see DEFAULT_WRITE_LOCK_WAIT_MS) and then rejects with
  // `WriteLockTimeoutError`, giving its pooled connection back. That matters
  // here more than anywhere: while this exclusive caller waits on a realm
  // whose files are being written, postgres queues every later file writer of
  // the realm behind it, each holding a pooled connection, so an unbounded
  // wait turns one slow writer into a replica with no connections left. The
  // bound covers only the wait for the lock — once it is held, `fn`'s own
  // statements on the pinned querier wait as long as they need.
  //
  // Re-entrancy: callers MUST NOT re-enter the lock for the same URL while
  // already holding it — a second `pg_advisory_xact_lock` on the same key
  // would pin a different pool connection and block forever on its own
  // transaction. Code that wraps a wider critical section around a method
  // that also takes the lock must invoke the unlocked inner variant, the way
  // `withFileWriteLocks`'s callers reach `_batchWriteUnlocked` rather than the
  // public write methods that would take those locks again.
  async withWriteLock<T>(
    realmUrl: string,
    fn: (txQuerier: Querier | undefined) => Promise<T>,
  ): Promise<T> {
    const lockKey = hashRealmUrlForAdvisoryLock(realmUrl);
    return await this.#runWithAdvisoryXactLock(
      lockKey,
      realmUrl,
      fn,
      Date.now() + this.#writeLockWaitMs,
    );
  }

  // Serialize the writers of a set of files, rather than the writers of a
  // realm. What a card write needs to be exclusive over is the read-merge-write
  // of the files it touches: two writers that both read one card's stored
  // bytes, merge independently, and write must not interleave, or the second
  // silently drops the first's changes. That is a property of the files, and
  // holding the realm instead charges every other writer in the realm for it —
  // including the writers of cards this one never reads.
  //
  // Scope is what separates this from `withWriteLock`. Both are
  // `pg_advisory_xact_lock`, so both serialize across replicas and both release
  // on commit or rollback with no stale-lock mode. This one takes a key per
  // file, in a key space of its own, so two writers of different cards do not
  // exclude each other. A caller that must exclude every writer in the realm —
  // destroying it, publishing it — still wants `withWriteLock`, and this one
  // holds the realm's own key in shared mode so that caller still excludes it.
  //
  // Deadlock: keys are sorted and taken in that order, so two batches whose
  // file sets overlap take the shared keys in the same sequence and one waits
  // rather than each holding what the other needs. What matters is that every
  // caller agrees on the order, not what the order means — these are hashes,
  // so their sequence carries nothing about the files. The realm's own key is
  // always taken first, ahead of any file key, for the same reason.
  // Duplicates collapse — one file named twice in a batch is one lock.
  //
  // Pool footprint: a waiter blocks on `pg_advisory_xact_lock` with its client
  // already checked out and its transaction open, so N contending writers would
  // pin N clients from the pool indexing and `_federated-search` also draw on.
  // The in-process queue in front bounds that to one pinned client per
  // contended file set per replica, the same trade `withUserCostLock` makes
  // and for the same reason.
  //
  // What that queue does not bound is writers of *different* files, and
  // nothing else does either — the realm key is taken shared, so it no longer
  // holds a replica to one critical section per realm the way an exclusive
  // realm lock did. Each section pins its client for as long as it holds the
  // locks, and its inner work draws further clients from the same pool, so
  // per-realm peak demand is the number of concurrent writers rather than one.
  // A section that releases early gives its client back there rather than at
  // its own end, so the work it does afterwards costs the pool nothing.
  //
  // Left unbounded deliberately. The number of sections in flight is arrival
  // rate times hold time, and the hold is what this scope shortens: a writer
  // no longer waits out another card's indexing, nor its own. A realm taking a
  // few hundred writes an hour against a hold measured in seconds keeps well
  // under one concurrent section on average. Adding a cap would reintroduce,
  // at a fixed width, the queueing this removes.
  //
  // The pool is the backstop if that reasoning is ever wrong: past its ceiling
  // `pool.connect()` makes writers wait for a client instead of failing, which
  // degrades the same way the previous lock did and is visible as `waitMs` on
  // the lock's own telemetry.
  //
  // The callback gets no pinned querier. These locks serialize file writers;
  // they do not group the writes into a transaction, and the work inside —
  // writing bytes through the filesystem adapter, enqueueing indexing — is not
  // transactional with this connection anyway.
  //
  // Re-entrancy: a caller holding any of these keys must not ask for them
  // again. A second `pg_advisory_xact_lock` on a held key runs on a different
  // pooled connection and waits on the first's transaction forever.
  // Ending the section early: `fn` is handed a `releaseLocks` it may call once
  // it is done with the files, and everything it does after that call runs
  // with the locks already gone. What that is for is the write path, where the
  // work after the bytes are durable — queueing an index job and waiting for a
  // worker to run it — needs no exclusivity over the files at all, while being
  // by far the longest part of the section. Holding across it makes the Nth
  // concurrent writer of one card wait N index passes; releasing at the
  // durable boundary makes it wait for one. A section that never calls it
  // behaves exactly as before, releasing when it returns.
  //
  // It releases the realm's shared guard along with the file keys, since one
  // transaction holds them all and ends as a unit. So a section that releases
  // early excludes a realm-lifecycle caller up to its durable write rather
  // than to its own end, and a realm destroyed in that window takes out the
  // job rows a released section may still be waiting on. A section whose
  // remaining work depends on the realm surviving it should hold to the end.
  async withFileWriteLocks<T>(
    realmUrl: string,
    localPaths: readonly string[],
    fn: (releaseLocks: () => void) => Promise<T>,
  ): Promise<T> {
    // Before anything waits, so the wait this call reports covers the in-
    // process queue below as well as the lock itself. A writer that spent its
    // time chained in memory waited just as long as one that spent it blocked
    // in postgres, and the queue is where same-file contention now lands.
    const enqueuedAt = Date.now();
    const fileKeys = [
      ...new Set(
        localPaths.map((localPath) =>
          hashFilePathForAdvisoryLock(realmUrl, localPath),
        ),
      ),
    ].sort();
    const realmKey = hashRealmUrlForAdvisoryLock(realmUrl);
    if (fileKeys.length === 0) {
      // A write that names no file still runs under the realm guard. It has no
      // read-merge-write of its own to protect — a create the client did not
      // name mints a path while staging that no other writer can be aimed at —
      // but it does write, and a realm-lifecycle caller taking the realm key
      // exclusively must still exclude it. Dropping the guard here is what
      // would let a realm be torn down under a create.
      //
      // No in-process chaining: a shared holder conflicts with no other shared
      // holder, so there is nothing for a queue in front of it to bound.
      let { work } = await this.#runWithAdvisoryXactLocks(
        [{ key: realmKey, mode: 'shared' }],
        { realmUrl, fileCount: 0, enqueuedAt },
        fn,
      );
      return await work;
    }
    // Past the ceiling the file keys are dropped for the realm's own key, held
    // exclusively. Every advisory lock a transaction takes occupies a slot in
    // a cluster-wide table sized by `max_locks_per_transaction`, so a caller
    // naming a file per entry — unpublishing a realm hands `deleteAll` every
    // file in it — would otherwise take thousands of them at once and fail the
    // write with "out of shared memory". Falling back to the realm is sound
    // rather than merely cheap: it excludes strictly more writers than the
    // file keys would, and a caller touching this many files is realm-scoped
    // in effect already.
    const bulk = fileKeys.length > MAX_FILE_WRITE_LOCKS;
    const lockPlan: { key: string; mode: 'shared' | 'exclusive' }[] = bulk
      ? [{ key: realmKey, mode: 'exclusive' }]
      : [
          // Shared on the realm, so file writers do not exclude each other
          // through it, but a realm-lifecycle caller taking the realm key
          // exclusively — destroying, publishing or unpublishing the realm —
          // is held out for as long as each of them holds. Without this the
          // two lock spaces are disjoint and a realm could be torn down under
          // a live write. How long each holds is the section's to decide; see
          // the early release above.
          { key: realmKey, mode: 'shared' as const },
          ...fileKeys.map((key) => ({ key, mode: 'exclusive' as const })),
        ];
    const queueKey = bulk ? `bulk:${realmKey}` : fileKeys.join(',');
    const previous = this.#fileWriteQueue.get(queueKey) ?? Promise.resolve();
    // Resolves when this caller's locks are gone, carrying whatever of its
    // section is still running. The two moments are the same for a section
    // that holds to the end and different for one that releases early, and the
    // queue below has to chain on the first of them while the caller waits on
    // the second.
    // Outcome-erased: a prior caller's failure must not cascade — the next
    // writer of these files still gets its turn at the lock.
    const previousDone = previous.then(
      () => undefined,
      () => undefined,
    );
    const myTurn = (async (): Promise<{ work: Promise<T> }> => {
      // The wait is bounded from the call, not from the turn: time spent
      // chained here behind a same-file writer counts against it. So the turn
      // is raced against what is left of the budget, and a writer whose budget
      // runs out here gives up then — without waiting for the holder ahead of
      // it, and without checking out a connection at all.
      const deadline = enqueuedAt + this.#writeLockWaitMs;
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const budgetSpent = new Promise<'spent'>((resolve) => {
        budgetTimer = setTimeout(
          () => resolve('spent'),
          Math.max(0, deadline - Date.now()),
        );
      });
      const outcome = await Promise.race([
        previousDone.then(() => 'turn' as const),
        budgetSpent,
      ]);
      clearTimeout(budgetTimer);
      if (outcome === 'spent' || Date.now() >= deadline) {
        lockLog.warn(
          `writeLock realm=${realmUrl} waitMs=${Date.now() - enqueuedAt} holdMs=0 files=${fileKeys.length} scope=${bulk ? 'realm' : 'files'} timedOut=true`,
        );
        throw new WriteLockTimeoutError(realmUrl, this.#writeLockWaitMs);
      }
      return await this.#runWithAdvisoryXactLocks(
        lockPlan,
        { realmUrl, fileCount: fileKeys.length, enqueuedAt },
        fn,
      );
    })();
    // What the next caller for this same file set waits on: outcome-erased so
    // its own try/catch is not sensitive to ours, and tee'd off `myTurn` to
    // keep one source of truth for when the files came free. Chaining on the
    // whole section instead would put back in memory exactly the queueing the
    // early release removes in postgres — the next writer would sit here for
    // the duration of this one's index wait, on this replica, having been let
    // through by every other replica.
    //
    // It also waits for the writer ahead of this one. A caller whose budget ran
    // out in the queue gives up before its predecessor is done, and a
    // successor that chained on that alone would go straight to postgres and
    // wait there behind the same holder, with a connection checked out —
    // exactly what the queue keeps to one per file set.
    const myCompletion: Promise<void> = Promise.all([
      previousDone,
      myTurn.then(
        () => undefined,
        () => undefined,
      ),
    ]).then(() => undefined);
    this.#fileWriteQueue.set(queueKey, myCompletion);
    // Compact the map once the chain is idle. Only delete if no later caller
    // has overwritten the tail — otherwise the chain is unlinked and a
    // same-file-set caller races past it.
    void myCompletion.finally(() => {
      if (this.#fileWriteQueue.get(queueKey) === myCompletion) {
        this.#fileWriteQueue.delete(queueKey);
      }
    });
    const { work } = await myTurn;
    return await work;
  }

  // Per-matrix-user serialization barrier for a user's credit bookkeeping.
  // Callers hold it around the steps that read the user's balance and act on
  // it — gating a billable call on the balance, and debiting a call's cost —
  // so two such steps for the same matrix user never interleave, including
  // across replicas with no stickiness. The debit reads each credit bucket
  // before writing it, so two unserialized debits can both spend the same
  // credits.
  //
  // Two coordination layers compose:
  //
  // 1. In-process: `#userCostQueue` chains same-user callers within this
  //    process on an in-memory promise. Only the head of the chain is
  //    actively waiting on the DB lock; later callers wait in memory.
  // 2. Cross-replica: `pg_advisory_xact_lock` on a namespaced hash of the
  //    matrix user id serializes holders across replicas.
  //
  // Pool-pressure budget: this is the realm-server's main pool (also used
  // by indexing / federated-search), and a burst of one user's calls
  // arrives at the barrier together. Without
  // the in-process queue, N concurrent same-user requests landing on one
  // replica would each pin a pool client while blocked on the advisory
  // lock — that scales badly against the 40-client default and the
  // indexer's 20-client baseline. With the queue, per-replica pool
  // footprint is bounded to *one* pinned client per active same-user
  // user, not per concurrent request. Across N replicas a single user's
  // requests fan out to at most N pinned clients cluster-wide; per-replica
  // count is invariant to per-user concurrency.
  //
  // Failure semantics: a prior caller's rejection does NOT cascade — the
  // next caller's `await previous.catch(...)` swallows it so the chain
  // marches on. Each caller's own error is surfaced via the returned
  // promise. The advisory lock's own rollback/release semantics are the
  // same as withWriteLock (xact-lock released on transaction abort, no
  // stale-lock risk).
  //
  // The callback does NOT receive a `txQuerier` — the barrier only needs
  // serialization, not transactional grouping of the work inside it.
  // Inner DB calls (validateCredits, spendUsageCost) run via the shared
  // dbAdapter on separate pool connections as today.
  async withUserCostLock<T>(
    matrixUserId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#userCostQueue.get(matrixUserId) ?? Promise.resolve();
    const lockKey = hashUserIdForCostLock(matrixUserId);
    const myWork = (async (): Promise<T> => {
      try {
        await previous;
      } catch {
        // A prior caller's failure must not cascade — the next request
        // in the queue should still get its turn at the lock.
      }
      return await this.#runWithAdvisoryXactLock(
        lockKey,
        `user-cost:${matrixUserId}`,
        () => fn(),
      );
    })();
    // What the NEXT same-user caller waits on: outcome-erased so its
    // own try/catch isn't sensitive to ours. Tee'd off myWork to keep a
    // single source of truth for completion timing.
    const myCompletion: Promise<void> = myWork.then(
      () => undefined,
      () => undefined,
    );
    this.#userCostQueue.set(matrixUserId, myCompletion);
    // Compact the map once the chain is idle. Only delete if no later
    // caller has overwritten the tail — otherwise we'd unlink the chain
    // and let a same-user race past it.
    void myCompletion.finally(() => {
      if (this.#userCostQueue.get(matrixUserId) === myCompletion) {
        this.#userCostQueue.delete(matrixUserId);
      }
    });
    return await myWork;
  }

  // Serializes the realm server's edits of one Matrix user's account data
  // (the workspace list, `app.boxel.realms`, above all) across replicas. Matrix
  // account data has no compare-and-set, and every edit rewrites the whole
  // value, so two edits that overlap can each drop what the other wrote.
  // Holding this around each read-modify-write keeps two of them from
  // overlapping. It covers only callers that take it: a client that writes
  // the same account data straight to Matrix is not held back by it.
  //
  // The same two layers as withUserCostLock, in a key space of its own: an
  // in-process queue per user, so one replica pins at most one pool
  // connection per user while it waits, then `pg_advisory_xact_lock` on the
  // user's key across replicas. The holder keeps its connection, idle in its
  // transaction, while `fn` makes its Matrix requests, and the lock ends with
  // that transaction, whether `fn` returns or throws.
  //
  // `deadline` bounds the whole wait for the lock, in the in-process queue
  // behind this replica's earlier callers and then in postgres behind other
  // replicas': a caller still waiting then rejects with
  // `AccountDataLockTimeoutError`, before `fn` starts. `fn` bounds its own
  // requests. A caller that gives up still holds its place in the queue for
  // the callers behind it, which wait for the callers ahead of it as well, so
  // the queue keeps one replica to one waiter in postgres per user.
  //
  // Re-entrancy: `fn` must not take this lock for the same user again; the
  // second take would wait on the first's transaction forever.
  async withAccountDataLock<T>(
    matrixUserId: string,
    fn: () => Promise<T>,
    { deadline }: { deadline: number },
  ): Promise<T> {
    const previous =
      this.#accountDataQueue.get(matrixUserId) ?? Promise.resolve();
    const lockKey = hashUserIdForAccountDataLock(matrixUserId);
    const myWork = (async (): Promise<T> => {
      if (!(await settlesBefore(previous, deadline))) {
        throw new AccountDataLockTimeoutError(matrixUserId);
      }
      try {
        return await this.#runWithAdvisoryXactLock(
          lockKey,
          `account-data:${matrixUserId}`,
          () => fn(),
          deadline,
        );
      } catch (err: unknown) {
        if (err instanceof WriteLockTimeoutError) {
          throw new AccountDataLockTimeoutError(matrixUserId);
        }
        throw err;
      }
    })();
    const myCompletion: Promise<void> = Promise.all([
      previous,
      myWork.then(
        () => undefined,
        () => undefined,
      ),
    ]).then(() => undefined);
    this.#accountDataQueue.set(matrixUserId, myCompletion);
    void myCompletion.finally(() => {
      if (this.#accountDataQueue.get(matrixUserId) === myCompletion) {
        this.#accountDataQueue.delete(matrixUserId);
      }
    });
    return await myWork;
  }

  // Take several advisory locks in one transaction, in the order given, and
  // run `fn` holding all of them. Postgres keeps every xact-lock a transaction
  // takes until it ends, so the set is released together on commit or
  // rollback; there is no partial hold to unwind if a later key blocks.
  //
  // Each key is its own statement rather than one set-returning call, because
  // the order keys are taken in is what prevents deadlock and a single
  // statement over a set does not promise the order it evaluates them in. A
  // single-file write — the common case — is one statement either way.
  //
  // The timing line is the signal this lock is judged on: `waitMs` is how long
  // the writer queued behind other writers of these same files, `holdMs` how
  // long it kept them from running. A write that spent a minute working and
  // one that spent it queued look identical from request latency alone; they
  // differ here. A section that releases early holds for less than it runs
  // for, and `holdMs` is the shorter of the two — which is the whole point of
  // the field: it is what this caller cost the next one.
  //
  // Resolves when the locks are gone rather than when the section finishes,
  // handing back the section's remaining work so the caller can wait on it
  // afterwards. Those are the same moment unless the section released early,
  // and separating them is what lets the in-process queue advance on the lock
  // rather than on the work.
  async #runWithAdvisoryXactLocks<T>(
    lockPlan: readonly { key: string; mode: 'shared' | 'exclusive' }[],
    context: { realmUrl: string; fileCount: number; enqueuedAt: number },
    fn: (releaseLocks: () => void) => Promise<T>,
  ): Promise<{ work: Promise<T> }> {
    let work: Promise<T> | undefined;
    const deadline = context.enqueuedAt + this.#writeLockWaitMs;
    await this.withConnection(async (queryFn) => {
      await queryFn(['BEGIN']);
      let holdStart: number | undefined;
      let timedOut = false;
      try {
        try {
          for (const { key, mode } of lockPlan) {
            await this.#takeAdvisoryXactLock(
              queryFn,
              key,
              mode,
              deadline,
              context.realmUrl,
            );
          }
        } catch (err: unknown) {
          timedOut = err instanceof WriteLockTimeoutError;
          throw err;
        }
        holdStart = Date.now();
        const releasedEarly = new Deferred<void>();
        work = fn(() => releasedEarly.fulfill());
        // Whichever comes first. The rejection arm exists so a section that
        // fails before releasing still rolls back here, the way it always
        // has, rather than committing and reporting the failure from a
        // transaction that already ended — and attaching it is also what
        // keeps a rejection that nobody has awaited yet from surfacing as an
        // unhandled one in the window between the commit and the caller.
        const failure = await Promise.race([
          work.then(
            () => undefined,
            (error: unknown) => ({ error }),
          ),
          releasedEarly.promise.then(() => undefined),
        ]);
        if (failure) {
          throw failure.error;
        }
        await queryFn(['COMMIT']);
      } catch (err: unknown) {
        try {
          await queryFn(['ROLLBACK']);
        } catch (rollbackErr: unknown) {
          // Rollback failed — the xact-locks are still released when the
          // connection's transaction is aborted (pg auto-rollbacks on client
          // release), so there is no stale-lock problem. Logged for
          // visibility, and the original error is what propagates.
          log.warn(
            `ROLLBACK after advisory-lock error for ${context.realmUrl} failed: ${String(rollbackErr)}`,
          );
        }
        throw err;
      } finally {
        const now = Date.now();
        // Measured from before the in-process queue rather than from the
        // transaction, so it covers everything between the call and the hold:
        // waiting behind a same-file writer in memory, checking out a pool
        // client, and blocking in postgres. Timing only the last of those
        // would report no contention in exactly the case the queue exists for,
        // where the wait is spent in memory and never reaches the lock.
        //
        // A caller that never reached the hold waited for the whole of its
        // time here and held for none of it, which is what a failed
        // acquisition should read as rather than as a zero-length wait.
        const waitMs = (holdStart ?? now) - context.enqueuedAt;
        const holdMs = holdStart === undefined ? 0 : now - holdStart;
        // `files` is what the write named, and `scope` says whether it got a
        // key each (`files`), fell back to the realm past the ceiling
        // (`realm`), or named no file and holds only the realm guard
        // (`guard`) — so a long `waitMs` reads as the ceiling or a realm
        // lifecycle operation rather than as contention over one card.
        let scope =
          lockPlan[0]?.mode === 'exclusive'
            ? 'realm'
            : context.fileCount === 0
              ? 'guard'
              : 'files';
        // A writer that gave up is a refused request, so it logs at warn.
        let line = `writeLock realm=${context.realmUrl} waitMs=${waitMs} holdMs=${holdMs} files=${context.fileCount} scope=${scope}`;
        if (timedOut) {
          lockLog.warn(`${line} timedOut=true`);
        } else {
          lockLog.info(line);
        }
      }
    });
    // Only reachable once the transaction ended without the section having
    // failed inside it, which is where `work` is assigned.
    return { work: work! };
  }

  // `deadline`, when given, bounds the wait for the lock (see
  // `#takeAdvisoryXactLock`). The callback is handed this transaction's
  // querier, so the bound is lifted again once the lock is held: it is a limit
  // on queueing for the lock, not on the row locks the callback's own
  // statements wait for.
  async #runWithAdvisoryXactLock<T>(
    lockKey: string,
    contextLabel: string,
    fn: (txQuerier: Querier) => Promise<T>,
    deadline?: number,
  ): Promise<T> {
    return await this.withConnection(async (queryFn) => {
      await queryFn(['BEGIN']);
      try {
        let timeoutSet = await this.#takeAdvisoryXactLock(
          queryFn,
          lockKey,
          'exclusive',
          deadline,
          contextLabel,
        );
        if (timeoutSet) {
          await queryFn(['SET LOCAL lock_timeout TO DEFAULT']);
        }
        const result = await fn(queryFn);
        await queryFn(['COMMIT']);
        return result;
      } catch (err: unknown) {
        try {
          await queryFn(['ROLLBACK']);
        } catch (rollbackErr: unknown) {
          // Rollback failed — the xact-lock is still released when the
          // connection's transaction is aborted (pg will auto-rollback on
          // client release), so we don't have a stale-lock problem. Log
          // for visibility and rethrow the original error.
          log.warn(
            `ROLLBACK after advisory-lock error for ${contextLabel} failed: ${String(rollbackErr)}`,
          );
        }
        throw err;
      }
    });
  }

  // Take one transaction-scoped advisory lock on `queryFn`'s open
  // transaction. With a `deadline`, the statement waits no later than it:
  // `lock_timeout` is set to what remains of the budget before each lock, so a
  // plan of several keys shares one budget rather than getting a fresh one per
  // key. A lock not granted in time rejects with `WriteLockTimeoutError`, and
  // the caller's ROLLBACK releases whatever this transaction did take.
  //
  // A bounded lock is tried without waiting first. Most are uncontended, and
  // one that is granted straight away costs the single statement it always
  // did; only one that has to wait pays for setting the timeout. Resolves to
  // whether it set `lock_timeout` on the transaction.
  async #takeAdvisoryXactLock(
    queryFn: (e: Expression) => Promise<Record<string, PgPrimitive>[]>,
    key: string,
    mode: 'shared' | 'exclusive',
    deadline: number | undefined,
    realmUrl: string,
  ): Promise<boolean> {
    if (deadline !== undefined) {
      let [tried] = await queryFn([
        mode === 'shared'
          ? `SELECT pg_try_advisory_xact_lock_shared(`
          : `SELECT pg_try_advisory_xact_lock(`,
        param(key),
        `::bigint) AS granted`,
      ]);
      if (tried?.granted === true) {
        return false;
      }
      let remainingMs = Math.ceil(deadline - Date.now());
      if (remainingMs <= 0) {
        throw new WriteLockTimeoutError(realmUrl, this.#writeLockWaitMs);
      }
      // An integer this process computed, never caller input, so it is safe
      // to interpolate; SET takes no bind parameters.
      await queryFn([`SET LOCAL lock_timeout = ${remainingMs}`]);
    }
    try {
      // The blocking form waits in postgres, so the hold is counted as blocked
      // on a lock while it does (see `waitingOnLock`). The try above never
      // waits and needs no such marking.
      await waitingOnLock(() =>
        queryFn([
          mode === 'shared'
            ? `SELECT pg_advisory_xact_lock_shared(`
            : `SELECT pg_advisory_xact_lock(`,
          param(key),
          `::bigint)`,
        ]),
      );
    } catch (err: unknown) {
      if (
        deadline !== undefined &&
        (err as { code?: unknown })?.code === LOCK_NOT_AVAILABLE_SQLSTATE
      ) {
        throw new WriteLockTimeoutError(realmUrl, this.#writeLockWaitMs);
      }
      throw err;
    }
    return deadline !== undefined;
  }

  // One transaction on one pinned pool connection: BEGIN, `fn`, COMMIT, with
  // withConnection issuing the ROLLBACK when `fn` or the COMMIT throws. `fn`'s
  // statements must go through `txQuerier`; anything it runs through
  // `execute` checks out a different client and is outside the transaction.
  //
  // Postgres resolves a deadlock by aborting one participant (40P01), and a
  // serialization failure (40001) means the same thing: this attempt lost,
  // and running it again is expected to succeed. Both roll back and run `fn`
  // again from the start, up to `maxAttempts`. Any other error is thrown
  // straight away.
  async withTransaction<T>(
    fn: (txQuerier: Querier) => Promise<T>,
    opts?: TransactionOptions,
  ): Promise<T> {
    let maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.withConnection(async (queryFn) => {
          await queryFn(['BEGIN']);
          let result = await fn(queryFn);
          await queryFn(['COMMIT']);
          return result;
        });
      } catch (err: unknown) {
        let code = (err as { code?: unknown })?.code;
        if (
          attempt >= maxAttempts ||
          typeof code !== 'string' ||
          !RETRYABLE_TRANSACTION_SQLSTATES.has(code)
        ) {
          throw err;
        }
        log.warn(
          `transaction${opts?.label ? ` for ${opts.label}` : ''} rolled back on SQLSTATE ${code} (attempt ${attempt} of ${maxAttempts}); retrying: ${(err as Error).message}`,
        );
        // A short randomized pause so the transaction that won the deadlock
        // can finish before this one takes its locks again.
        await new Promise((resolve) =>
          setTimeout(resolve, attempt * (25 + Math.random() * 50)),
        );
      }
    }
  }

  async withConnection<T>(
    fn: (
      query: (e: Expression) => Promise<Record<string, PgPrimitive>[]>,
    ) => Promise<T>,
  ): Promise<T> {
    await this.started;

    // `fn` runs holding this client, so any connection it checks out through
    // the adapter is one it needs before it can give this one back. The hold
    // is made before the checkout so the scheduler knows it as a hold.
    let holding = markConnectionHeld();
    let { client, release, isLost } = await this.#checkout({
      hold: holding,
    });
    let stopRecording = recordConnectionErrors(client, this.url, 'warn');
    let query = async (expression: Expression) => {
      let sql = expressionToSql(this.kind, expression);
      log.debug('search: %s trace: %j', sql.text, sql.values);
      let { rows } = await client.query(sql);
      return rows;
    };
    try {
      return await holding.run(() => fn(query));
    } catch (e) {
      // A lost connection has nothing to clean up: Postgres ended its
      // transaction with the session, and the pool has discarded the client.
      if (isLost()) {
        throw e;
      }
      // Clean up any in-progress transaction before returning the client to
      // the pool. Without this, a connection left in a dirty transaction
      // state will cause "SET TRANSACTION ISOLATION LEVEL must be called
      // before any query" errors for the next caller that picks it up.
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // ROLLBACK failed — the connection is in an unrecoverable state.
        // Destroy it instead of returning it to the pool.
        log.error(
          'ROLLBACK failed during connection cleanup, destroying client: %s',
          rollbackError,
        );
        release(true);
        throw e;
      }
      throw e;
    } finally {
      holding.end();
      stopRecording();
      release();
    }
  }

  // One read snapshot for `fn` (see `DBAdapter.withReadSnapshot`). The
  // connection is checked out at the first statement rather than here, so the
  // work a search does before it reads anything (definition lookups, which
  // may prerender a module) holds no connection, and a search refused before
  // it reads holds none at all. It is a holding checkout, as `withConnection`'s
  // is: whatever `fn` checks out through the adapter meanwhile (a write, a
  // statistics read) is nested work, granted ahead of the queue, so a pool
  // full of snapshots cannot deadlock on their own nested statements.
  //
  // Statements run one at a time on the pinned client, in the order they
  // arrive: a search's concurrent reads queue here instead of each taking a
  // connection. A failed statement rolls back to the savepoint taken after
  // BEGIN, which leaves the snapshot in place (a REPEATABLE READ transaction
  // keeps the snapshot its first statement took), so a caller that catches
  // the error reads on as it would have outside a transaction.
  //
  // With a `deadline`, the transaction's `statement_timeout` is the time left
  // when the snapshot opens plus a small margin: a backstop that has Postgres
  // stop a statement the signal failed to cancel. A statement it stops fails
  // as the time budget's refusal (`SearchBoundError`, 408).
  //
  // Work outside the database that `fn` waits on through
  // `outsideReadSnapshot` (a definition lookup) is never waited on with the
  // connection idle in its transaction: past a short grace, the attempt is
  // given up, its connection and snapshot released, the work awaited holding
  // nothing, and `fn` run again on a fresh snapshot, where the work is
  // already settled. `fn` must therefore be safe to run again; a search is.
  async withReadSnapshot<T>(
    fn: (reader: DBAdapter) => Promise<T>,
    opts?: {
      signal?: AbortSignal;
      deadline?: number;
      settled?: ReadonlyMap<string, Promise<unknown>>;
    },
  ): Promise<T> {
    await this.started;
    opts?.signal?.throwIfAborted();
    let waits: SnapshotWaits = {
      known: new Map(opts?.settled ?? []),
      signal: opts?.signal,
      deadline: opts?.deadline,
      ...freshAttempt(true),
    };
    for (let attempt = 1; ; attempt++) {
      Object.assign(waits, freshAttempt(attempt < READ_SNAPSHOT_MAX_ATTEMPTS));
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        outcome = {
          ok: true,
          value: await this.#readSnapshotAttempt(fn, waits, opts),
        };
      } catch (error) {
        outcome = { ok: false, error };
      }
      if (!waits.restart) {
        if (outcome.ok) return outcome.value;
        throw outcome.error;
      }
      // The attempt's connection is back in the pool; wait holding nothing.
      this.#readSnapshotRestarts++;
      log.debug(
        `a read snapshot gave up its connection to wait on ${waits.deferred.size} pending lookup(s) (attempt ${attempt})`,
      );
      await settledOrAborted([...waits.deferred], opts?.signal);
    }
  }

  // How many times a read snapshot has given its connection up to wait on
  // work outside the database and been reopened (`outsideReadSnapshot`).
  #readSnapshotRestarts = 0;
  get readSnapshotRestarts(): number {
    return this.#readSnapshotRestarts;
  }

  // See `DBAdapter.outsideReadSnapshot`.
  async outsideReadSnapshot<T>(
    key: string,
    start: (bound: { signal?: AbortSignal; deadline?: number }) => Promise<T>,
  ): Promise<T> {
    let waits = snapshotWaits.getStore();
    if (!waits) {
      return await start({});
    }
    let known = waits.known.get(key) as Promise<T> | undefined;
    if (!known) {
      let bound = { signal: waits.signal, deadline: waits.deadline };
      // started outside the snapshot's scope: the work outlives an attempt
      known = snapshotWaits.exit(() => start(bound));
      known.catch(() => {});
      waits.known.set(key, known);
    }
    if (!waits.canRestart) {
      return await known;
    }
    if (waits.restart) {
      waits.deferred.add(known);
      throw new ReadSnapshotRestart();
    }
    if (!(await settlesWhileUnpinnedOrWithinGrace(known, waits))) {
      giveUpAttempt(waits, known);
      throw new ReadSnapshotRestart();
    }
    return await known;
  }

  async #readSnapshotAttempt<T>(
    fn: (reader: DBAdapter) => Promise<T>,
    waits: SnapshotWaits,
    opts?: { signal?: AbortSignal; deadline?: number },
  ): Promise<T> {
    opts?.signal?.throwIfAborted();
    let snapshotSignal = opts?.signal;
    let deadline = opts?.deadline;
    let timeoutSet = false;
    let adapterIsClosed = () => this.isClosed;
    let holding = markConnectionHeld({ held: false });
    let pinned:
      | {
          client: PoolClient;
          release: (destroy?: boolean) => void;
          stopRecording: () => void;
        }
      | undefined;
    // the client cannot be trusted with the next caller's work
    let broken = false;
    let ended = false;
    let tail: Promise<unknown> = Promise.resolve();
    // Statements, and a savepoint block with its statements, run one after
    // another: a block's SET LOCAL and its read must not interleave with
    // another statement of the search.
    let inTurn = <R>(work: () => Promise<R>): Promise<R> => {
      let run = tail.then(
        () => work(),
        () => work(),
      );
      tail = run.catch(() => {});
      return run;
    };
    let raw = async (text: string, values?: unknown[]) =>
      (await pinned!.client.query({ text, values })).rows as Record<
        string,
        PgPrimitive
      >[];
    let open = async () => {
      if (ended) {
        throw new Error('a read snapshot was used after it ended');
      }
      // this attempt is being given up to wait outside it
      if (waits.restart) {
        throw new ReadSnapshotRestart();
      }
      if (!pinned) {
        markPinned(waits);
        let { client, release } = await this.#checkout({ hold: holding });
        holding.hold();
        pinned = {
          client,
          release,
          stopRecording: recordConnectionErrors(client, this.url, 'warn'),
        };
        try {
          // One simple-protocol message, so opening the snapshot costs one
          // round trip rather than one per statement. The settings come
          // before the savepoint, so rolling back to it keeps them; they are
          // whole numbers and fixed words this code computed, so they are
          // written into the SQL.
          let setup = [
            'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
            ...searchSettingsStatements(),
            `SET LOCAL idle_in_transaction_session_timeout = ${
              positiveIntegerEnv('PG_READ_SNAPSHOT_IDLE_TIMEOUT_MS') ??
              READ_SNAPSHOT_IDLE_TIMEOUT_MS
            }`,
          ];
          let withTimeout = deadline !== undefined && Number.isFinite(deadline);
          if (withTimeout) {
            setup.push(
              `SET LOCAL statement_timeout = ${statementTimeoutFor(deadline!)}`,
            );
          }
          setup.push('SAVEPOINT read_snapshot');
          await raw(setup.join('; '));
          timeoutSet = withTimeout;
        } catch (e) {
          broken = true;
          throw e;
        }
      }
      if (broken) {
        throw new Error('the read snapshot was lost to an earlier error');
      }
    };
    // After a failed statement: back to the savepoint, so the transaction
    // (and its snapshot) takes the next statement.
    let recover = async () => {
      if (broken) return;
      try {
        await raw('ROLLBACK TO SAVEPOINT read_snapshot');
      } catch (e) {
        broken = true;
        log.warn(`could not recover a read snapshot after an error: ${e}`);
      }
    };
    let signalOf = (own?: AbortSignal) =>
      own && snapshotSignal && own !== snapshotSignal
        ? AbortSignal.any([own, snapshotSignal])
        : (own ?? snapshotSignal);
    let statement = async (sql: string, execOpts?: ExecuteOptions) => {
      let signal = signalOf(execOpts?.signal);
      signal?.throwIfAborted();
      await open();
      log.debug(
        `executing sql in a read snapshot: ${sql}, with bindings: ${loggableBindings(execOpts)}`,
      );
      try {
        return await this.#cancellable(pinned!.client, signal, () =>
          raw(sql, execOpts?.bind),
        );
      } catch (e: any) {
        await recover();
        if (signal?.aborted) {
          throw signal.reason ?? e;
        }
        if (timeoutSet && isStatementTimeout(e)) {
          throw budgetRefusal();
        }
        if (execOpts?.redactBindings) {
          delete e.detail;
          delete e.where;
        }
        console.error(
          `Error executing SQL ${e.message} (${e.hint}):\n${sql}${
            execOpts?.bind
              ? ' with bindings: ' + loggableBindings(execOpts)
              : ''
          }`,
          e,
        );
        throw e;
      }
    };
    // The body runs on the snapshot inside a savepoint that is rolled back
    // when it ends, so its SET LOCALs (a vector read's HNSW settings) end
    // with it.
    // rolled back and released in one round trip
    let endBlock =
      'ROLLBACK TO SAVEPOINT read_snapshot_block; RELEASE SAVEPOINT read_snapshot_block';
    let block = async <R>(body: (q: Querier) => Promise<R>): Promise<R> => {
      let signal = signalOf(undefined);
      signal?.throwIfAborted();
      await open();
      await raw('SAVEPOINT read_snapshot_block');
      let q: Querier = async (expression) => {
        let sql = expressionToSql('pg', expression);
        return await this.#cancellable(pinned!.client, signal, () =>
          raw(sql.text, sql.values),
        );
      };
      let result: R;
      try {
        result = await body(q);
      } catch (e) {
        try {
          await raw(endBlock);
        } catch {
          await recover();
        }
        if (signal?.aborted) throw signal.reason ?? e;
        throw timeoutSet && isStatementTimeout(e) ? budgetRefusal() : e;
      }
      await raw(endBlock);
      return result;
    };
    // Each statement goes through `execute`, with the handle that runs it on
    // the snapshot, so whatever wraps `execute` sees it.
    let handle = {};
    this.#snapshots.set(handle, statement);
    let reader: DBAdapter = {
      kind: 'pg',
      get isClosed() {
        return adapterIsClosed();
      },
      execute: (sql, execOpts) =>
        inTurn(() => this.execute(sql, { ...execOpts, readSnapshot: handle })),
      withTransaction: (body) => inTurn(() => block(body)),
      withReadSnapshot: (inner) => inner(reader),
      close: () => this.close(),
      getColumnNames: (tableName) => this.getColumnNames(tableName),
      notify: (channel, payload) => this.notify(channel, payload),
      withWriteLock: (realmUrl, body) => this.withWriteLock(realmUrl, body),
      withFileWriteLocks: (realmUrl, localPaths, body) =>
        this.withFileWriteLocks(realmUrl, localPaths, body),
      withUserCostLock: (matrixUserId, body) =>
        this.withUserCostLock(matrixUserId, body),
      withSharedWork: (body) => this.withSharedWork(body),
      waitingOnSharedWork: (body) => this.waitingOnSharedWork(body),
      outsideReadSnapshot: (key, start) => this.outsideReadSnapshot(key, start),
    };
    let failed = false;
    try {
      return await snapshotWaits.run(waits, () =>
        holding.run(() => fn(reader)),
      );
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      // Statements `fn` left running finish (or fail) before the end.
      await tail;
      ended = true;
      holding.end();
      if (pinned) {
        let { release, stopRecording } = pinned;
        try {
          if (!broken) {
            await raw(failed ? 'ROLLBACK' : 'COMMIT');
          }
        } catch (e) {
          broken = true;
          log.warn(`could not end a read snapshot: ${e}`);
        } finally {
          stopRecording();
          release(broken ? true : undefined);
        }
      }
    }
  }

  async getColumnNames(tableName: string): Promise<string[]> {
    await this.started;

    let result = await this.execute(
      // Generated columns are left out: no statement may write them.
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = $1 AND is_generated = 'NEVER'`,
      {
        bind: [tableName],
      },
    );
    return result.map((row) => row.column_name) as string[];
  }

  private async migrateDb(enableLogging: boolean) {
    const config = postgresConfig();
    let client = new Client(
      Object.assign({}, config, { database: 'postgres' }),
    );
    recordConnectionErrors(
      client,
      'the migration bootstrap connection',
      'warn',
    );
    try {
      await client.connect();
      let response = await client.query(
        `select count(*)=1 as has_database from pg_database where datname=$1`,
        [config.database],
      );
      if (!response.rows[0].has_database) {
        try {
          await client.query(`create database ${config.database}`);
        } catch (err: any) {
          if (!err.message?.includes('violates unique constraint')) {
            throw err;
          }
          // our read and create are not atomic. If somebody elses created it in
          // between, we're fine with that.
        }
      }
    } finally {
      client.end();
    }

    // Temporary migration-name fix so renamed files don't rerun; remove after all environments
    // have picked up the corrected filenames and run the fix migration.
    await this.fixMigrationNames(config);

    while (true) {
      try {
        await migrate({
          direction: 'up',
          migrationsTable: 'migrations',
          singleTransaction: true,
          checkOrder: false,
          databaseUrl: {
            user: config.user,
            host: config.host,
            database: config.database,
            password: config.password,
            port: config.port,
          },
          count: Infinity,
          dir: join(import.meta.dirname, 'migrations'),
          // Ignore the eslint config and the `package.json` that pins this dir
          // to `type:commonjs` (the CJS migration files use `exports.up`); both
          // sit in the migrations dir but aren't migrations.
          ignorePattern: '.*\\.eslintrc\\.js|package\\.json',
          log: enableLogging ? (...args) => log.info(...args) : () => undefined,
        });
        await this.fixupEnvironmentModePermissions(config);
        return;
      } catch (err: any) {
        if (!err.message?.includes('Another migration is already running')) {
          throw err;
        }
        log.info(`saw another migration running, will retry`);
        await new Promise<void>((resolve) => setTimeout(() => resolve(), 500));
      }
    }
  }

  // In environment mode, migrations seed realm_user_permissions with hardcoded
  // localhost:4201/4202 URLs. Rewrite them to the Traefik hostnames so realm
  // ownership lookups work.
  private async fixupEnvironmentModePermissions(config: Config) {
    let branch = process.env.BOXEL_ENVIRONMENT;
    if (!branch) {
      return;
    }
    let slug = branch
      .toLowerCase()
      .replace(/\//g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    let client = new Client(config);
    recordConnectionErrors(
      client,
      'the environment-mode permission fixup',
      'warn',
    );
    try {
      await client.connect();
      let realmServerUrl = `http://realm-server.${slug}.localhost`;
      let realmTestUrl = `http://realm-test.${slug}.localhost`;
      // Match both http and https canonicals — realm-server speaks HTTPS in
      // local dev now, so a DB seeded after the CS-11114 flip stores
      // `https://localhost:42XX/...` permission rows; older rows can still
      // be on `http://`. The regex collapses both into the env-mode
      // Traefik hostname.
      let result = await client.query(
        `UPDATE realm_user_permissions
         SET realm_url = regexp_replace(realm_url, '^https?://localhost:4201/', $1)
         WHERE realm_url ~ '^https?://localhost:4201/'`,
        [`${realmServerUrl}/`],
      );
      if (result.rowCount && result.rowCount > 0) {
        log.info(
          `Environment mode: rewrote ${result.rowCount} permission URL(s) from localhost:4201 to ${realmServerUrl}`,
        );
      }
      let result2 = await client.query(
        `UPDATE realm_user_permissions
         SET realm_url = regexp_replace(realm_url, '^https?://localhost:4202/', $1)
         WHERE realm_url ~ '^https?://localhost:4202/'`,
        [`${realmTestUrl}/`],
      );
      if (result2.rowCount && result2.rowCount > 0) {
        log.info(
          `Environment mode: rewrote ${result2.rowCount} permission URL(s) from localhost:4202 to ${realmTestUrl}`,
        );
      }
    } finally {
      await client.end();
    }
  }

  private async fixMigrationNames(config: Config) {
    if (!migrationRenames.length) {
      return;
    }

    let client = new Client(config);
    recordConnectionErrors(client, 'the migration-rename fixup', 'warn');
    try {
      await client.connect();
      let { rows } = await client.query(
        'SELECT to_regclass($1) AS table_name',
        ['migrations'],
      );

      if (!rows[0]?.table_name) {
        return;
      }

      await client.query(buildUpdateMigrationSql(migrationRenames));
    } finally {
      await client.end();
    }
  }
}

function safeName(name: string) {
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new Error(`potentially unsafe name in SQL: ${name}`);
  }
  return name;
}
