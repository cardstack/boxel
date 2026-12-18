import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import LogLevel from 'loglevel';
import type { CapturedLogLine } from '../helpers/log-capture.ts';

// The request log writes its closing `-->` line when the server's response
// emits `finish`. That can happen after the client already has the whole
// body: a streamed file body that declares its Content-Length satisfies the
// client before the source stream has ended, and the stream's end can wait on
// the libuv threadpool (closing the file handle). So a cell waits for the line
// after the response.
//
// A wait that runs out says which of these held, because each one calls for a
// different fix:
// - the server's response never emitted `finish`, or emitted only `close`
//   (destroyed before it ended);
// - it emitted `finish`, but the request logger was below `info` by then, so
//   the line went nowhere;
// - it emitted `finish` late, and how late;
// - the event loop or the threadpool was stalled while the cell waited.

const CHANNEL = 'realm:requests';
const WAIT_MS = 30_000;
// Once the wait has run out, how much longer to watch the server's response
// before failing, to tell a late `finish` from one that never comes.
const AFTER_WAIT_MS = 30_000;
const POLL_MS = 5;
// The threadpool probe's own limit.
const THREADPOOL_PROBE_MS = 5_000;
// How long one cell can spend in `wait` before it throws: the wait, the
// threadpool probe, and the extra watch. A test that sends cells needs this
// much room beyond its own run time, or the test times out first and the
// report arrives after the test has finished.
export const CLOSING_LINE_WORST_CASE_MS =
  WAIT_MS + THREADPOOL_PROBE_MS + AFTER_WAIT_MS;
// loglevel's numeric levels, in order.
const LEVEL_NAMES = ['trace', 'debug', 'info', 'warn', 'error', 'silent'];

interface Seen {
  method: string | undefined;
  url: string | undefined;
  receivedAt: number;
  res: ServerResponse;
  finishedAt?: number;
  closedAt?: number;
}

export interface ClosingLineWatch {
  // Waits for the request log's closing line, given the lines captured so far.
  // Throws, with what the server and the process were doing, when it doesn't
  // come.
  wait(captured: CapturedLogLine[], label: string): Promise<void>;
  stop(): void;
}

// Starts watching the requests `server` receives. Start it before sending the
// cell's request, and stop it once the cell is done.
export function watchClosingLine(server: {
  on(event: 'request', fn: (...args: any[]) => void): unknown;
  off(event: 'request', fn: (...args: any[]) => void): unknown;
}): ClosingLineWatch {
  let seen: Seen[] = [];
  let onRequest = (req: IncomingMessage, res: ServerResponse) => {
    let entry: Seen = {
      method: req.method,
      url: req.url,
      receivedAt: Date.now(),
      res,
    };
    res.once('finish', () => (entry.finishedAt ??= Date.now()));
    res.once('close', () => (entry.closedAt ??= Date.now()));
    seen.push(entry);
  };
  server.on('request', onRequest);
  let definitionsAtStart = logDefinitions();

  return {
    stop() {
      server.off('request', onRequest);
    },
    async wait(captured, label) {
      let ended = () =>
        captured.some(
          (line) => line.channel === CHANNEL && line.message.startsWith('-->'),
        );
      let respondedAt = Date.now();
      let longestGapMs = 0;
      let last = Date.now();
      let fail = async (why: string) =>
        new Error(
          `${label}: the request log's closing line didn't come: ${why}.\n${await report(
            {
              seen,
              captured,
              respondedAt,
              longestGapMs,
              definitionsAtStart,
              ended,
            },
          )}`,
        );
      while (!ended()) {
        // A response that closed before it finished can't emit `finish`
        // anymore, so there's nothing left to wait for.
        let closedUnfinished = seen.find(
          (entry) =>
            entry.closedAt != null &&
            entry.finishedAt == null &&
            !entry.res.writableFinished,
        );
        if (closedUnfinished) {
          throw await fail(
            `the server's response to ${closedUnfinished.method} ${closedUnfinished.url} closed before it finished`,
          );
        }
        if (Date.now() - respondedAt > WAIT_MS) {
          throw await fail(
            `nothing came within ${WAIT_MS / 1000} seconds of the response`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        // A timer callback runs before the I/O callbacks of the same loop
        // turn, which is where the response's `finish` is delivered. Giving
        // them a turn before the next check means a long stall can't use up
        // the wait while `finish` is still queued behind it.
        await new Promise((resolve) => setImmediate(resolve));
        let now = Date.now();
        longestGapMs = Math.max(longestGapMs, now - last);
        last = now;
      }
    },
  };
}

function logDefinitions(): Record<string, unknown> | undefined {
  return (globalThis as any)._logDefinitions;
}

async function report({
  seen,
  captured,
  respondedAt,
  longestGapMs,
  definitionsAtStart,
  ended,
}: {
  seen: Seen[];
  captured: CapturedLogLine[];
  respondedAt: number;
  longestGapMs: number;
  definitionsAtStart: Record<string, unknown> | undefined;
  ended: () => boolean;
}): Promise<string> {
  let threadpoolMs = await threadpoolRoundTrip();
  let levelAtTimeout = LogLevel.getLogger(CHANNEL).getLevel();
  let definitions = logDefinitions();
  let unended = () =>
    seen.filter((entry) => entry.finishedAt == null && entry.closedAt == null);
  let watchedUntil = Date.now() + AFTER_WAIT_MS;
  while (unended().length > 0 && Date.now() < watchedUntil) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  let at = (t: number | undefined) =>
    t == null ? 'never' : `${t - respondedAt}ms after the response`;
  let requests = seen.map(
    (entry) =>
      `  ${entry.method} ${entry.url}: received ${
        entry.receivedAt - respondedAt
      }ms after the response; finish ${at(entry.finishedAt)}; close ${at(
        entry.closedAt,
      )}; headersSent=${entry.res.headersSent} writableEnded=${
        entry.res.writableEnded
      } writableFinished=${entry.res.writableFinished} destroyed=${
        entry.res.destroyed
      }`,
  );
  let resources = new Map<string, number>();
  for (let name of process.getActiveResourcesInfo()) {
    resources.set(name, (resources.get(name) ?? 0) + 1);
  }
  return [
    `closing line captured by the end of the extra watch: ${ended()}`,
    `requests the server received during the cell (${seen.length}):`,
    ...(requests.length ? requests : ['  none']),
    `${CHANNEL} level at the timeout: ${
      LEVEL_NAMES[levelAtTimeout] ?? levelAtTimeout
    }; log definitions entry: ${String(
      definitions?.[CHANNEL],
    )}; same definitions object as at the start: ${
      definitions === definitionsAtStart
    }`,
    `longest event-loop gap while waiting: ${longestGapMs}ms`,
    `threadpool round trip (fs.stat) at the timeout: ${
      threadpoolMs == null
        ? `no answer within ${THREADPOOL_PROBE_MS}ms`
        : `${threadpoolMs}ms`
    }`,
    `active resources: ${[...resources]
      .map(([name, count]) => `${name}=${count}`)
      .join(', ')}`,
    `lines captured during the cell (${captured.length}):`,
    ...captured.map(
      (line) =>
        `  ${line.level} ${line.channel}: ${line.message.slice(0, 300)}`,
    ),
  ].join('\n');
}

// How long one trip through the libuv threadpool takes now, or undefined when
// it takes longer than `THREADPOOL_PROBE_MS`.
async function threadpoolRoundTrip(): Promise<number | undefined> {
  let started = Date.now();
  return await Promise.race([
    stat(tmpdir()).then(() => Date.now() - started),
    new Promise<undefined>((resolve) =>
      setTimeout(() => resolve(undefined), THREADPOOL_PROBE_MS),
    ),
  ]);
}
