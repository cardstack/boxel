import { logger } from '@cardstack/runtime-common';
import type {
  CgroupMemory,
  ChromeProcessMemory,
  MemoryLimit,
} from './chrome-memory.ts';

const log = logger('prerenderer');

// Keeps one renderer from taking the whole prerender task to its memory limit.
//
// Card code can grow its tab's renderer far past anything a render needs:
// memory held outside the V8 heap (native ICU formatter state, decoded
// buffers, layout) is invisible to the garbage collector, so a render that
// builds such objects in a loop grows its renderer by hundreds of MB a second
// until the render timeout retires the tab. By then the renderer can hold most
// of the task's memory. The browser process, every other tab and the Node
// server share what is left, and a browser starved that far can stop
// answering CDP altogether, which fails every render on the task, not just the
// one that grew.
//
// So the guard reads the container's cgroup every `intervalMs`, and walks the
// browser's processes in `/proc` only once the cgroup nears its limit (no CDP
// either way, so a hung renderer cannot delay it). When the
// container's working set reaches `limitFraction` of its limit and the largest
// renderer holds at least `minRendererMB`, it SIGKILLs that renderer. The
// render on it fails at once as a crashed renderer (`withTimeout` in utils.ts),
// its tab is retired like a timed-out one, and the browser and every other tab
// carry on: each affinity renders in its own BrowserContext, so a renderer
// belongs to one realm's session. A task that is merely busy with many
// ordinary renderers never trips it, since no single renderer is large.
//
// The renderer is chosen from the processes descended from the browser this
// server launched (`readChromeProcessMemory`), so the guard never touches a
// process it did not start.

// Reading every 1 s keeps the margin above the fastest growth seen in
// production (about 320 MB/s in a single renderer): from 75% of a 16 GB task to
// its limit is about 4 GB, or more than ten readings.
export const RENDERER_MEMORY_GUARD_INTERVAL_MS = 1_000;
export const RENDERER_MEMORY_GUARD_LIMIT_FRACTION = 0.75;
// Ordinary renderers in production sit in the low hundreds of MB, and the
// largest renders that finish stay under about 1.5 GB, so a renderer this size
// in a task near its limit is the one consuming it.
export const RENDERER_MEMORY_GUARD_MIN_RENDERER_MB = 2_048;

const LIMIT_SOURCE_LABELS: Record<MemoryLimit['source'], string> = {
  cgroup: "container's cgroup limit",
  task: "task's memory (--taskMemoryMb)",
  machine: "machine's memory",
};

export interface RendererKill {
  pid: number;
  rendererMB: number;
  workingSetMB: number;
  limitMB: number;
}

export class RendererMemoryGuard {
  #readCgroup: () => Promise<CgroupMemory | null>;
  #readMemory: () => Promise<ChromeProcessMemory | null>;
  #readLimit: () => Promise<MemoryLimit>;
  #kill: (pid: number) => void;
  #onKill: ((kill: RendererKill) => void) | undefined;
  #intervalMs: number;
  #limitFraction: number;
  #minRendererMB: number;
  #limitMB: number | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #checking = false;
  #killed = new Set<number>();

  constructor(options: {
    readCgroup: () => Promise<CgroupMemory | null>;
    readMemory: () => Promise<ChromeProcessMemory | null>;
    readLimit: () => Promise<MemoryLimit>;
    kill?: (pid: number) => void;
    onKill?: (kill: RendererKill) => void;
    intervalMs?: number;
    limitFraction?: number;
    minRendererMB?: number;
  }) {
    this.#readCgroup = options.readCgroup;
    this.#readMemory = options.readMemory;
    this.#readLimit = options.readLimit;
    this.#kill = options.kill ?? ((pid) => process.kill(pid, 'SIGKILL'));
    this.#onKill = options.onKill;
    this.#intervalMs = options.intervalMs ?? RENDERER_MEMORY_GUARD_INTERVAL_MS;
    this.#limitFraction =
      options.limitFraction ?? RENDERER_MEMORY_GUARD_LIMIT_FRACTION;
    this.#minRendererMB =
      options.minRendererMB ?? RENDERER_MEMORY_GUARD_MIN_RENDERER_MB;
  }

  start(): void {
    if (this.#timer) {
      return;
    }
    this.#timer = setInterval(() => {
      void this.check();
    }, this.#intervalMs);
    this.#timer.unref?.();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  // One reading, and the kill it calls for. Returns the renderer it killed, if
  // any. A reading still in progress when the next tick fires makes that tick
  // a no-op, so a slow filesystem cannot stack readings up.
  async check(): Promise<RendererKill | undefined> {
    if (this.#checking) {
      return undefined;
    }
    this.#checking = true;
    try {
      if (this.#limitMB === undefined) {
        let { limitMB, source } = await this.#readLimit();
        this.#limitMB = limitMB;
        // Logged once: the guard acts relative to this limit, so a wrong one
        // makes it act too early or never, and this line is what shows it.
        log.info(
          `prerender-memory-guard limitMB=${limitMB} (from the ${LIMIT_SOURCE_LABELS[source]}); acts at ${Math.round(limitMB * this.#limitFraction)}MB on a renderer of at least ${this.#minRendererMB}MB`,
        );
      }
      let threshold = this.#limitMB * this.#limitFraction;
      let cgroup = await this.#readCgroup();
      if (!cgroup || cgroup.workingSetMB < threshold) {
        return undefined;
      }
      let memory = await this.#readMemory();
      let workingSetMB = memory?.cgroup?.workingSetMB;
      let pid = memory?.rendererMaxPid;
      if (
        !memory ||
        workingSetMB === undefined ||
        pid == null ||
        workingSetMB < threshold ||
        memory.rendererMaxMB < this.#minRendererMB ||
        // A killed renderer can still be listed for a reading or two while
        // the kernel reclaims it; killing it again would only log twice.
        this.#killed.has(pid)
      ) {
        return undefined;
      }
      let kill: RendererKill = {
        pid,
        rendererMB: memory.rendererMaxMB,
        workingSetMB,
        limitMB: this.#limitMB,
      };
      log.warn(
        `prerender-memory-guard killing renderer pid=${pid} rendererMB=${kill.rendererMB} cgroupWorkingSetMB=${workingSetMB} limitMB=${kill.limitMB}: the task is at ${Math.round((workingSetMB / kill.limitMB) * 100)}% of its memory limit and this is its largest renderer`,
      );
      try {
        this.#kill(pid);
      } catch (e) {
        // The renderer exited between the reading and the kill.
        log.debug(`prerender-memory-guard could not kill pid ${pid}:`, e);
      }
      this.#killed.add(pid);
      // The set only has to outlive a renderer's last listing; pids are
      // reused eventually, so it is kept small.
      if (this.#killed.size > 64) {
        this.#killed.delete(this.#killed.values().next().value!);
      }
      this.#onKill?.(kill);
      return kill;
    } catch (e) {
      log.warn('prerender-memory-guard reading failed:', e);
      return undefined;
    } finally {
      this.#checking = false;
    }
  }
}
