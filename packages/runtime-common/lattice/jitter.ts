// Points in the refresh and write paths where a test can hold one step back,
// or where the process can be made to wait a random moment, so that rare
// interleavings of two refreshers and the writes between them come up on
// purpose rather than by luck.
//
// Off unless a test sets a hook, or the process is started with
// LATTICE_JITTER_MS set to the longest wait, in milliseconds. With nothing
// set, `pause` resolves at once and costs nothing else.

const env = (globalThis as { process?: { env?: Record<string, unknown> } })
  .process?.env;

const jitterMs = Number(env?.LATTICE_JITTER_MS ?? 0) || 0;

export type PausePoint =
  // A refresh has read the due watches, and not yet the realm's generation.
  | 'refresh.read'
  // A refresh has read the realm's generation, and not yet searched.
  | 'refresh.generation'
  // A refresh has run one owner's search, and not yet stored anything.
  | 'refresh.searched'
  // A refresh is about to store the values that moved.
  | 'refresh.store'
  // A refresh has stored its values, and not yet marked the level above.
  | 'refresh.stored'
  // A step has taken its changes, and not yet matched them.
  | 'step.taken'
  // A write's row patch has committed, and its changes are not yet handed
  // to a refresher.
  | 'write.patched'
  // A statement on the watch table or the index is about to run.
  | 'db.statement';

export interface PauseInfo {
  // The refresher pausing, for a hook that holds one of two back.
  who?: object;
  ownerUrl?: string;
  field?: string;
  urls?: string[];
}

type Hook = (point: PausePoint, info: PauseInfo) => Promise<void> | void;

let hook: Hook | undefined;

// Sets what runs at each pause point, for a test. Returns what undoes it.
export function setPauseHook(next: Hook | undefined): () => void {
  let before = hook;
  hook = next;
  return () => {
    hook = before;
  };
}

export function pause(point: PausePoint, info: PauseInfo = {}): Promise<void> {
  if (hook) {
    return Promise.resolve(hook(point, info));
  }
  if (jitterMs > 0) {
    // Mostly short, sometimes long, so that most steps keep their usual
    // order and a few fall far behind the others.
    let ms = Math.random() < 0.8 ? Math.random() * 2 : Math.random() * jitterMs;
    return new Promise((resolve) => setTimeout(resolve, Math.floor(ms)));
  }
  return Promise.resolve();
}

export const pausing = (): boolean => jitterMs > 0 || hook !== undefined;

// One log line a step, for reading back how two refreshers and the writes
// between them interleaved. Off unless the process is started with
// LATTICE_TRACE set.
export const tracing = Boolean(env?.LATTICE_TRACE);

export function trace(event: string, data: Record<string, unknown>): void {
  if (!tracing) {
    return;
  }
  // eslint-disable-next-line no-console
  console.log(
    `LATTICE-TRACE ${performance.now().toFixed(1)} ${event} ${JSON.stringify(data)}`,
  );
}
