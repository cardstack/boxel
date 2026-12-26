// The indexing hold: pauses one local stack's worker manager and its workers
// with SIGSTOP, so a write is saved but its indexing waits, and resumes them
// with SIGCONT. A write tool saves first and only then waits for indexing
// within its budget, so a held write answers `pending` (ADR 070 §1.3). The
// queue's own claim hold can't do this: it never delays user-initiated jobs,
// and a write's indexing is one.
//
// Only the stack whose realm server the harness runs against is touched: a
// worker manager is that stack's when its command line names the realm
// server's host and runs the dev realms; the test and base-realm worker
// managers are left alone. A hold always resumes what it paused, however the run ends; a
// harness killed outright leaves them paused, and `harness release` resumes
// them.

import { execFileSync } from 'node:child_process';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  args: string;
}

export function listProcesses(): ProcessInfo[] {
  let out = execFileSync('ps', ['-eo', 'pid=,ppid=,args=', '-ww'], {
    encoding: 'utf8',
  });
  let processes: ProcessInfo[] = [];
  for (let line of out.split('\n')) {
    let match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) {
      processes.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        args: match[3],
      });
    }
  }
  return processes;
}

// The worker managers of the stack whose realm server is at `realmServerHost`,
// and every process under them.
export function stackWorkers(
  processes: readonly ProcessInfo[],
  realmServerHost: string,
): number[] {
  // Of the stack's worker managers (`mise-tasks/services/worker*`), only the
  // dev realms' one passes `--indexingDashboard`; the test and base-realm
  // ones name the same host without it.
  let managers = processes.filter(
    ({ args }) =>
      /\bworker-manager\.ts\b/.test(args) &&
      args.includes(realmServerHost) &&
      args.includes('--indexingDashboard'),
  );
  let pids = new Set(managers.map(({ pid }) => pid));
  let grew = true;
  while (grew) {
    grew = false;
    for (let { pid, ppid } of processes) {
      if (pids.has(ppid) && !pids.has(pid)) {
        pids.add(pid);
        grew = true;
      }
    }
  }
  return [...pids];
}

type Kill = (pid: number, signal: NodeJS.Signals) => void;

export class IndexingHold {
  readonly pids: readonly number[];
  #kill: Kill;
  #paused = false;

  constructor(
    pids: readonly number[],
    kill: Kill = (pid, signal) => process.kill(pid, signal),
  ) {
    this.pids = pids;
    this.#kill = kill;
  }

  get paused(): boolean {
    return this.#paused;
  }

  pause(): void {
    if (!this.pids.length) {
      throw new Error(
        "found no worker processes for this stack's realm server to hold",
      );
    }
    this.#paused = true;
    this.#signal('SIGSTOP');
  }

  // Safe to call more than once, and when nothing was paused.
  resume(): void {
    if (!this.#paused) {
      return;
    }
    this.#paused = false;
    this.#signal('SIGCONT');
  }

  #signal(signal: NodeJS.Signals) {
    for (let pid of this.pids) {
      try {
        this.#kill(pid, signal);
      } catch {
        // The process has gone.
      }
    }
  }
}
