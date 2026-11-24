// A card read that asks for its filled fields to be current.
//
// A field whose rule waits for a read is refreshed by nothing else, so a
// reader that wants it current says so with a request header, and the realm
// refreshes the card's fields, and everything they read, before it answers.
// The wait is bounded: past the budget the read answers with what is kept and
// says so in a response header. The refresh carries on and the next read
// finds its result.

export const LATTICE_FRESH_HEADER = 'x-boxel-lattice-fresh';
export const LATTICE_BEHIND_HEADER = 'x-boxel-lattice-behind';
export const FRESH_READ_BUDGET_MS = 5000;

export function asksForFresh(request: Request): boolean {
  return request.headers.get(LATTICE_FRESH_HEADER)?.toLowerCase() === 'true';
}

// Runs `refresh` and waits for it up to `budgetMs`. Answers whether the read
// is behind: the refresh did not finish in time, or failed.
export async function refreshedWithin(
  refresh: () => Promise<unknown>,
  budgetMs: number,
  logError: (message: string, error: unknown) => void,
): Promise<{ behind: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = refresh().then(
    () => ({ behind: false }),
    (error: unknown) => {
      logError('Lattice could not refresh a card for a read', error);
      return { behind: true };
    },
  );
  let late = new Promise<{ behind: boolean }>((resolve) => {
    timer = setTimeout(() => resolve({ behind: true }), budgetMs);
  });
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}
