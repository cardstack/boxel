// The writes a connection made, by writeId, so that `boxel_check` and a read
// after a write can ask the realm about one: a writeId alone doesn't say which
// workspace it wrote, and the realm reports on a write one workspace at a time
// (`RealmAccess.indexingErrors` with `touchedBy`).
//
// A writeId resolves only for the connection that made the write, so one
// connection's ids never reveal another's writes. The in-memory log is per
// process and forgets on restart; a writeId it doesn't know is told apart from
// one it does, so the model is told the write isn't one it can check, never
// that it is clean.

import type { McpCaller } from './types.ts';

// Where a write went.
export interface WrittenTo {
  // The workspace's URL, ending in `/`.
  workspace: string;
}

export interface WriteLog<C extends McpCaller = McpCaller> {
  // Records a write the caller's connection made.
  record(caller: C, writeId: string, write: WrittenTo): void;
  // The writes among `writeIds` that the caller's connection made and the log
  // still holds. A writeId it doesn't hold is left out.
  find(caller: C, writeIds: readonly string[]): Map<string, WrittenTo>;
}

// How long the in-memory log keeps a write, and how many it keeps.
export const WRITE_LOG_TTL_MS = 24 * 60 * 60 * 1000;
export const WRITE_LOG_MAX_WRITES = 10_000;

// A log kept in this process. `connectionOf` names the caller's connection:
// the realm server gives the OAuth grant, so a writeId resolves only for the
// connection that made the write. The oldest writes go first once it holds
// `maxWrites`.
export function inMemoryWriteLog<C extends McpCaller>({
  connectionOf,
  ttlMs = WRITE_LOG_TTL_MS,
  maxWrites = WRITE_LOG_MAX_WRITES,
  now = Date.now,
}: {
  connectionOf: (caller: C) => string;
  ttlMs?: number;
  maxWrites?: number;
  now?: () => number;
}): WriteLog<C> {
  // Oldest first, as a `Map` keeps its keys in the order they were set.
  let writes = new Map<string, WrittenTo & { at: number }>();
  let keyOf = (caller: C, writeId: string) =>
    JSON.stringify([connectionOf(caller), writeId]);
  let forgetExpired = () => {
    let oldest = now() - ttlMs;
    for (let [key, write] of writes) {
      if (write.at > oldest) {
        break;
      }
      writes.delete(key);
    }
  };
  return {
    record(caller, writeId, { workspace }) {
      let key = keyOf(caller, writeId);
      writes.delete(key);
      writes.set(key, { workspace, at: now() });
      forgetExpired();
      while (writes.size > maxWrites) {
        let [oldest] = writes.keys();
        writes.delete(oldest);
      }
    },
    find(caller, writeIds) {
      forgetExpired();
      let found = new Map<string, WrittenTo>();
      for (let writeId of writeIds) {
        let write = writes.get(keyOf(caller, writeId));
        if (write) {
          found.set(writeId, { workspace: write.workspace });
        }
      }
      return found;
    },
  };
}

// A log that holds no write: what a handler built without one checks against.
export function noWrites<C extends McpCaller>(): WriteLog<C> {
  return {
    record() {},
    find() {
      return new Map();
    },
  };
}
