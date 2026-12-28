// The harness's steps that run where realm-historian runs: on the staging
// historian task over ECS Exec, or locally beside the dev stack. It needs the
// task's database settings (`PG*`) and its view of the EFS file system, which
// the laptop has neither of.
//
// It is copied onto the task as a single file, so it resolves the package's
// dependencies from `RH_PACKAGE_DIR` (the realm-historian package directory)
// rather than from where it sits.
//
//   node remote.ts deploy-scan <realm url> <files> <bytes each>
//   node remote.ts repo-stats <realm url> ...
//   node remote.ts lag <realm url> <since epoch seconds>
//   node remote.ts state <realm url> ...
//
// Every command prints one JSON document on a line starting `RH-RESULT `, so
// the caller can find it among the session's own output.

import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

let packageDir = process.env.RH_PACKAGE_DIR ?? process.cwd();
let historyRoot = process.env.RH_HISTORY_ROOT ?? '/persistent/realm-history';
let realmsRoot = process.env.RH_REALMS_ROOT ?? '/persistent/realms';
let require = createRequire(join(packageDir, 'package.json'));
let load = (name: string) => import(pathToFileURL(require.resolve(name)).href);

let postgres = await load('@cardstack/postgres');
let db = new postgres.PgAdapter();

function result(value: unknown): void {
  console.log('RH-RESULT ' + JSON.stringify(value));
}

async function realmRow(url: string) {
  let [row] = await db.execute(
    `SELECT registry.id, registry.kind, registry.disk_id, state.enabled,
            state.cursor_seq::text AS cursor_seq, state.head, state.status,
            state.recorded_at
     FROM realm_registry registry
     LEFT JOIN realm_history_state state ON state.realm_id = registry.id
     WHERE registry.url = $1`,
    { bind: [url] },
  );
  if (!row) {
    throw new Error(`no realm is registered at ${url}`);
  }
  return row;
}

function directoryOf(row: Record<string, unknown>): string {
  return row.kind === 'bootstrap'
    ? (row.disk_id as string)
    : join(realmsRoot, row.disk_id as string);
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['--no-pager', `--git-dir=${repo}`, ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

function duBytes(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  let walk = (d: string) => {
    for (let entry of readdirSync(d, { withFileTypes: true })) {
      let p = join(d, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else {
        files++;
        bytes += statSync(p).size;
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

let [command, ...rest] = process.argv.slice(2);
try {
  switch (command) {
    // What a deploy does: copy files straight into the realm directory, then
    // append a `scan` event, as scripts/scan.ts does for the bootstrap
    // realms. Only for the harness's own test realms.
    case 'deploy-scan': {
      let [url, filesArg, bytesArg] = rest;
      let row = await realmRow(url);
      if (!new URL(url).pathname.includes('/rh-load-')) {
        throw new Error(`${url} is not a harness test realm`);
      }
      let dir = join(directoryOf(row), 'deploy');
      mkdirSync(dir, { recursive: true });
      let started = performance.now();
      let files = Number(filesArg);
      for (let i = 0; i < files; i++) {
        let body = randomBytes(Math.ceil(Number(bytesArg) / 2)).toString('hex');
        writeFileSync(join(dir, `file-${i}.txt`), body);
      }
      let copyMs = Math.round(performance.now() - started);
      let runtime = await load('@cardstack/runtime-common');
      let journal = new postgres.PostgresChangeJournal();
      let written = await runtime.appendStandaloneChangeEvent(
        (expression: unknown) => runtime.query(db, expression),
        journal,
        {
          realmURL: url,
          author: runtime.SYSTEM_AUTHOR,
          channel: 'deploy',
          intent: {
            kind: 'scan',
            source: 'rh-load-harness',
            commit: randomBytes(20).toString('hex'),
          },
          changes: [],
        },
      );
      result({ url, files, copyMs, scanAppendedAt: Date.now(), written });
      break;
    }
    case 'repo-stats': {
      let stats = [];
      for (let url of rest) {
        let row = await realmRow(url);
        let repo = join(historyRoot, `${row.id}.git`);
        let count = Object.fromEntries(
          git(repo, ['count-objects', '-v'])
            .trim()
            .split('\n')
            .map((line) => line.split(': '))
            .map(([k, v]) => [k, Number(v)]),
        );
        let commits = Number(
          git(repo, ['rev-list', '--count', 'refs/heads/main']).trim(),
        );
        let realm = duBytes(directoryOf(row));
        stats.push({
          url,
          id: row.id,
          commits,
          repo: duBytes(repo),
          count,
          realm,
        });
      }
      result(stats);
      break;
    }
    // Recording lag as the spec defines it: committer date minus author date
    // (the last write the revision covers), per revision since a time.
    case 'lag': {
      let [url, since] = rest;
      let row = await realmRow(url);
      let repo = join(historyRoot, `${row.id}.git`);
      let lines = git(repo, [
        'log',
        'refs/heads/main',
        `--since=${since}`,
        '--format=%at %ct %(trailers:key=Boxel-Write-Count,valueonly,separator=)',
      ])
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ').map(Number));
      result({
        url,
        revisions: lines.map(([at, ct, writes]) => ({
          at,
          ct,
          writes: writes || 0,
        })),
      });
      break;
    }
    case 'state': {
      let rows = [];
      for (let url of rest) {
        let row = await realmRow(url);
        let [backlog] = await db.execute(
          `SELECT count(*)::int AS events,
                  (extract(epoch FROM now() - min(occurred_at)) * 1000)::float8 AS oldest_ms
           FROM realm_change_events WHERE realm_id = $1 AND seq > $2`,
          { bind: [row.id, Number(row.cursor_seq ?? 0)] },
        );
        rows.push({ url, ...row, backlog });
      }
      result(rows);
      break;
    }
    // Sets a stalled harness test realm's status back to ok. It records
    // again when a task next starts or takes over its shard.
    case 'reset-stalled': {
      let reset = [];
      for (let url of rest) {
        if (!new URL(url).pathname.includes('/rh-load-')) {
          throw new Error(`${url} is not a harness test realm`);
        }
        let row = await realmRow(url);
        let rows = await db.execute(
          `UPDATE realm_history_state SET status = 'ok', stalled_reason = NULL
           WHERE realm_id = $1 AND status = 'stalled' RETURNING realm_id`,
          { bind: [row.id] },
        );
        reset.push({ url, reset: rows.length === 1 });
      }
      result(reset);
      break;
    }
    // A SELECT from queries.sql, base64-encoded, run in a read-only
    // transaction so the task's read-write credentials can't change
    // anything.
    case 'query': {
      // One client, not the adapter's pool, so the transaction and the
      // query share a connection.
      let sql = Buffer.from(rest[0], 'base64').toString('utf8');
      let pg = createRequire(require.resolve('@cardstack/postgres'))('pg');
      let client = new pg.Client();
      await client.connect();
      try {
        await client.query('BEGIN READ ONLY');
        result((await client.query(sql)).rows);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end();
      }
      break;
    }
    // What holds the visibility horizon back: every interval for a while,
    // the transactions older than a second, as JSON lines on stdout as they
    // are seen, so a session cut short keeps what it saw.
    case 'watch-horizon': {
      let [seconds, intervalMs] = rest.map(Number);
      let pg = createRequire(require.resolve('@cardstack/postgres'))('pg');
      let client = new pg.Client({ application_name: 'rh-load-harness' });
      await client.connect();
      let until = Date.now() + seconds * 1000;
      let seen = 0;
      try {
        while (Date.now() < until) {
          let { rows } = await client.query(
            `SELECT now() AS at, pid, usename, application_name, state,
                    extract(epoch FROM now() - xact_start)::float8 AS xact_s,
                    backend_xid::text, backend_xmin::text,
                    wait_event_type, wait_event, left(query, 160) AS query
             FROM pg_stat_activity
             WHERE xact_start < now() - interval '1 second'
               AND pid <> pg_backend_pid()
             ORDER BY xact_start`,
          );
          for (let row of rows) {
            seen++;
            console.log('RH-HORIZON ' + JSON.stringify(row));
          }
          await new Promise((r) => setTimeout(r, intervalMs));
        }
      } finally {
        await client.end();
      }
      result({ seen });
      break;
    }
    default:
      throw new Error(`unknown command ${command}`);
  }
} catch (error) {
  result({ error: String(error) });
  process.exitCode = 1;
} finally {
  await db.close();
}
