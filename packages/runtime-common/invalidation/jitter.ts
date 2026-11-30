// Points in the refresh and write paths where a test can hold one step back,
// or where the process can be made to wait a random moment, so that rare
// interleavings of two refreshers and the writes between them come up on
// purpose rather than by luck.
//
// Off unless a test sets a hook, or the process is started with
// DERIVED_FIELD_JITTER_MS set to the longest wait, in milliseconds
// (DERIVED_FIELD_COMMIT_JITTER_MS, given, for the wait before an index pass's
// commit). With nothing set, `pause` resolves at once and costs nothing else.

const env = (globalThis as { process?: { env?: Record<string, unknown> } })
  .process?.env;

const jitterMs = Number(env?.DERIVED_FIELD_JITTER_MS ?? 0) || 0;
// The longest wait before an index pass tries its commit, when it should
// differ from the others: a longer one lets more writes land between a
// pass's validation rounds, so passes run out of rounds and commit stale.
const commitJitterMs =
  Number(env?.DERIVED_FIELD_COMMIT_JITTER_MS ?? 0) || jitterMs;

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
  | 'db.statement'
  // A look at a realm's rules has lowered them, and has not yet taken up
  // what they change: the kept versions of refused rules, and whether the
  // realm's rules are all known again.
  | 'rules.lowered'
  // An index pass is about to try its commit: the first try, or the one
  // after a validation round re-visited what a peer's commit made stale.
  | 'index.commit';

export interface PauseInfo {
  // The refresher pausing, for a hook that holds one of two back.
  who?: object;
  ownerUrl?: string;
  field?: string;
  urls?: string[];
  // For `index.commit`, the validation rounds the pass has run so far.
  round?: number;
  // For `db.statement`, the statement's text without its parameters.
  statement?: string;
  // For `rules.lowered`, whether the look found a type it could not learn.
  degraded?: boolean;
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
  let longest = point === 'index.commit' ? commitJitterMs : jitterMs;
  if (longest > 0) {
    // Mostly short, sometimes long, so that most steps keep their usual
    // order and a few fall far behind the others.
    let ms = Math.random() < 0.8 ? Math.random() * 2 : Math.random() * longest;
    return new Promise((resolve) => setTimeout(resolve, Math.floor(ms)));
  }
  return Promise.resolve();
}

// How many validation rounds an index pass runs before it commits stale, when
// a hunt wants fewer than the index writer's own: with DERIVED_FIELD_COMMIT_ROUNDS
// set, passes run out of rounds far more often. Undefined when it is not set.
const commitRounds = env?.DERIVED_FIELD_COMMIT_ROUNDS;
export const validationRounds: number | undefined =
  commitRounds !== undefined &&
  commitRounds !== '' &&
  !isNaN(Number(commitRounds))
    ? Number(commitRounds)
    : undefined;

export const pausing = (): boolean =>
  jitterMs > 0 || commitJitterMs > 0 || hook !== undefined;

// One log line a step, for reading back how two refreshers and the writes
// between them interleaved. Off unless the process is started with
// DERIVED_FIELD_TRACE set.
export const tracing = Boolean(env?.DERIVED_FIELD_TRACE);

export function trace(event: string, data: Record<string, unknown>): void {
  if (!tracing) {
    return;
  }

  console.log(
    `DERIVED-FIELD-TRACE ${performance.now().toFixed(1)} ${event} ${JSON.stringify(data)}`,
  );
}
