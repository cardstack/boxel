// The memory a request BXL thread (`request-bxl-thread.ts`) shares with the
// process it runs in (`request-bxl-host.ts`): where the thread waits for the
// answer to a `resolve`, and the clock of the job it is running, which the
// process reads to charge the program only for the time the thread spent on
// it.
export const RequestBxlClock = {
  bytes: 40,
  // Int32 slots.
  // Where the thread waits for the answer to a `resolve`: the pool sets it to
  // 1 once the answer is on the thread's port.
  answered: 0,
  // The id of the job the thread last took, or -1 before its first.
  job: 1,
  // What the thread is doing with that job: one of the states below.
  state: 2,
  // Float64 slots, from byte 16, in milliseconds since the epoch or spans of
  // milliseconds.
  float64Offset: 16,
  startedAt: 0,
  waited: 1,
  waitingSince: 2,
  // States.
  done: 0,
  running: 1,
  waiting: 2,
} as const;
