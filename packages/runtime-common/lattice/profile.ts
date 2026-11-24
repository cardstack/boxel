// Timing marks for working out where a write's time goes, off unless the
// process is started with LATTICE_PROFILE set. Each mark is one log line:
// `LATTICE-PROFILE <epoch ms> <event> <json>`, read back by a script that
// lines the marks up against the request that caused them.

const env = (globalThis as { process?: { env?: Record<string, unknown> } })
  .process?.env;

export const profiling = Boolean(env?.LATTICE_PROFILE);

export function profileMark(
  event: string,
  data?: Record<string, unknown>,
): void {
  if (!profiling) {
    return;
  }
  // eslint-disable-next-line no-console
  console.log(
    `LATTICE-PROFILE ${Date.now()} ${event}${data ? ` ${JSON.stringify(data)}` : ''}`,
  );
}

// The time since `start`, in milliseconds to a tenth.
export function since(start: number): number {
  return Math.round((performance.now() - start) * 10) / 10;
}

// Running totals a mark can take and reset, for time spent where the mark
// cannot see it: inside the realm's search, for one.
let totals: Record<string, number> = {};

export function profileAdd(key: string, amount: number): void {
  if (profiling) {
    totals[key] = (totals[key] ?? 0) + amount;
  }
}

export function profileTake(): Record<string, number> {
  let taken = totals;
  totals = {};
  return taken;
}
