// Promise.race with a cleared timer: the losing work keeps running (we cannot
// cancel it), but the caller settles and reports. That means timed-out work may
// still commit its side effects later, and a retry can then double-apply:
// idempotent for a re-write of the same value, a genuine duplicate for a tool
// that creates something. Real cancellation needs an abort signal threaded
// through the work.
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return await withExtendableTimeout(() => promise, ms, label);
}

// The same, for work that may learn it needs longer once it has started:
// `extend` pushes the end out by that many ms.
export async function withExtendableTimeout<T>(
  run: (extend: (ms: number) => void) => Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let total = ms;
  let reject: (error: Error) => void;
  let arm = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => reject(new Error(`${label} did not complete within ${total}ms`)),
      delay,
    );
  };
  let started = Date.now();
  let timedOut = new Promise<never>((_, r) => {
    reject = r;
  });
  arm(ms);
  try {
    return await Promise.race([
      run((extra) => {
        if (extra > 0) {
          total += extra;
          arm(total - (Date.now() - started));
        }
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer!);
  }
}
