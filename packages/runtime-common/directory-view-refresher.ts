import type { LocalPath } from './paths.ts';

// Refreshes a realm-server instance's view of the directories that hold a
// path another instance just wrote or deleted.
//
// The realm directory is a shared network filesystem (EFS/NFS) when several
// realm-server instances run at once, and each instance's kernel caches its
// own view of every directory, including "this name is not here" answers from
// earlier lookups. A file a peer just wrote therefore keeps reading as missing
// on this instance until the directory's attribute cache expires, tens of
// seconds later. Reading a directory makes the kernel ask the server whether
// the directory changed, and when it did, the kernel drops the stale "not
// here" answers, so the next lookup of the path sees the file. The refresh
// covers every ancestor, root first, because the peer's write may have created
// the parent directories too, and a stale "not here" for `new-dir` would
// otherwise hide `new-dir/file` even after `new-dir` itself is refreshed.
//
// Reading the start of a directory is enough for that, and the refresh must
// never ask for more. One runs on every instance for every file written, so
// anything that costs an operation per entry, such as a listing with each
// entry's type, grows with the directory times the writes into it. In a
// directory of tens of thousands of files that is enough traffic to use up the
// filesystem's throughput.
//
// A refresh does not always ask the server. For a few seconds after this
// instance itself wrote into a directory, a read of it comes from the cache:
// the stale "not here" for a file a peer created there in the meantime stays,
// and then lasts until the directory's attribute cache expires, up to a
// minute. So when the path still reads as missing after its directories were
// refreshed, they are refreshed again after each of the recheck delays,
// stopping once it appears.
//
// Notifications arrive one per written path, so a batch write into one
// directory would refresh that directory once per file. Refreshes are
// coalesced per directory: while one is running, later requests wait for one
// pending follow-up instead of starting their own (a request that arrives
// after a refresh started cannot know whether that refresh already saw its
// write, so it needs one that starts later). When the pending refresh starts
// it becomes the running one, so a request arriving during it can queue a
// fresh follow-up in turn.
//
// Budget: a single-path notification costs one read of the start of each
// ancestor (realm root included) and one lookup on every instance with the realm mounted. The
// emitting instance receives its own NOTIFY too. A path that still reads as
// missing afterwards (a peer's write this instance cannot see yet, or a
// removal) costs the same again at each recheck delay; rechecks of paths in
// one directory coalesce like any other refreshes, and a path already being
// rechecked is not rechecked twice.
//
// Containment: one ancestor failing does not stop the rest of the chain. The
// immediate parent is the one that matters, and the realm root (first in the
// chain, always present) is the one least worth dying for. A refresh that
// never settles is timed out so it stops occupying the per-directory slot; the
// kernel's own cache TTL remains the backstop either way.
interface DirectoryRefresh {
  running: Promise<void>;
  // Requested but not yet started; becomes `running` when it starts.
  pending?: Promise<void>;
}

// How long after a refresh that left its path missing the refresh reads the
// path's directories again. A read made within about three seconds of the
// instance's own write into the directory can still be answered from its
// cache; the later rechecks cover a longer run of writes into it.
export const DIRECTORY_RECHECK_DELAYS_MS: readonly number[] = [
  3_000, 10_000, 30_000,
];

export class DirectoryViewRefresher {
  #refreshes = new Map<LocalPath, DirectoryRefresh>();
  #rechecking = new Set<LocalPath>();

  #revalidateDirectory: (directory: LocalPath) => Promise<void>;
  #timeoutMs: number;
  #exists: ((path: LocalPath) => Promise<boolean>) | undefined;
  #recheckDelaysMs: readonly number[];

  constructor(
    // Makes the kernel check its cached view of a directory with the server
    // (see `RealmAdapter.revalidateDirectory`).
    revalidateDirectory: (directory: LocalPath) => Promise<void>,
    opts?: {
      timeoutMs?: number;
      // Whether a lookup of a path finds it right now. Without it a refresh
      // never rechecks.
      exists?: (path: LocalPath) => Promise<boolean>;
      recheckDelaysMs?: readonly number[];
    },
  ) {
    this.#revalidateDirectory = revalidateDirectory;
    this.#timeoutMs = opts?.timeoutMs ?? 15_000;
    this.#exists = opts?.exists;
    this.#recheckDelaysMs =
      opts?.recheckDelaysMs ?? DIRECTORY_RECHECK_DELAYS_MS;
  }

  // Resolves once the path's directories have been refreshed. Rechecks, when the
  // path has not appeared, run on their own afterwards.
  async refresh(path: LocalPath): Promise<void> {
    let error = await this.#refreshAncestors(path);
    void this.#recheckUntilAppeared(path);
    if (error) {
      throw error;
    }
  }

  async #recheckUntilAppeared(path: LocalPath): Promise<void> {
    if (!this.#exists || this.#rechecking.has(path)) {
      return;
    }
    this.#rechecking.add(path);
    try {
      if (await this.#appeared(path)) {
        return;
      }
      for (let delayMs of this.#recheckDelaysMs) {
        await sleepUnref(delayMs);
        // After a failed refresh the path most likely still reads as missing,
        // which leaves the next recheck, and the kernel's own cache expiry,
        // to catch up.
        await this.#refreshAncestors(path);
        if (await this.#appeared(path)) {
          return;
        }
      }
    } finally {
      this.#rechecking.delete(path);
    }
  }

  // Whether a lookup of the path finds it. A lookup that fails stops the
  // rechecks rather than repeating them against an adapter that cannot answer.
  async #appeared(path: LocalPath): Promise<boolean> {
    try {
      return await this.#exists!(path);
    } catch {
      return true;
    }
  }

  // Refreshes every directory that leads to `path`, root first. Resolves with
  // the failure of any refresh in the chain.
  async #refreshAncestors(path: LocalPath): Promise<unknown> {
    let errors: unknown[] = [];
    for (let directory of ancestorDirectories(path)) {
      try {
        await this.#refreshDirectory(directory);
      } catch (err) {
        errors.push(err);
      }
    }
    let error: unknown;
    if (errors.length === 1) {
      error = errors[0];
    } else if (errors.length > 1) {
      let messages = errors
        .map((err) => (err instanceof Error ? err.message : String(err)))
        .join('; ');
      error = new Error(`directory refresh partially failed: ${messages}`);
    }
    return error;
  }

  #refreshDirectory(directory: LocalPath): Promise<void> {
    let refresh = this.#refreshes.get(directory);
    if (!refresh) {
      return this.#startRefresh(directory);
    }
    if (!refresh.pending) {
      refresh.pending = refresh.running
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => this.#startRefresh(directory));
    }
    // The pending refresh has not started yet, so it is guaranteed to observe
    // the write behind this request.
    return refresh.pending;
  }

  #startRefresh(directory: LocalPath): Promise<void> {
    // The timeout does not cancel the underlying read. It releases the
    // per-directory slot, so a hung filesystem call stops blocking every
    // later refresh of this directory for the life of the process. A fresh
    // read may then overlap the hung one; overlapping reads are safe.
    let running = this.#withTimeout(
      this.#revalidateDirectory(directory),
      directory,
    );
    let refresh: DirectoryRefresh = { running };
    // Replaces any predecessor (whose `pending` was this very refresh), so a
    // request arriving from here on queues behind this refresh instead of
    // sharing it.
    this.#refreshes.set(directory, refresh);
    let cleanup = () => {
      if (this.#refreshes.get(directory) === refresh && !refresh.pending) {
        this.#refreshes.delete(directory);
      }
    };
    running.then(cleanup, cleanup);
    return running;
  }

  #withTimeout(read: Promise<void>, directory: LocalPath): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(() => {
        reject(
          new Error(
            `timed out reading "${directory}" after ${this.#timeoutMs}ms`,
          ),
        );
      }, this.#timeoutMs);
      // In Node, don't let a pending timer hold the process open.
      (timer as { unref?: () => void }).unref?.();
      read.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let timer = setTimeout(resolve, ms);
    // In Node, don't let a pending recheck hold the process open.
    (timer as { unref?: () => void }).unref?.();
  });
}

// The directories that lead to `path`, realm root first: for `a/b/c.json`
// this is `''`, `a`, `a/b`.
export function ancestorDirectories(path: LocalPath): LocalPath[] {
  let directories: LocalPath[] = [''];
  let segments = path.split('/');
  for (let i = 1; i < segments.length; i++) {
    directories.push(segments.slice(0, i).join('/'));
  }
  return directories;
}
