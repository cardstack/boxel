// Runs at most `max` of the functions it is given at once, in the order given.
export function limiter(max: number) {
  let running = 0;
  let waiting: (() => void)[] = [];
  return async function <T>(run: () => Promise<T>): Promise<T> {
    if (running >= max) {
      // Whoever ends hands its place over, so `running` stays as it is.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      return await run();
    } finally {
      let next = waiting.shift();
      if (next) {
        next();
      } else {
        running--;
      }
    }
  };
}
