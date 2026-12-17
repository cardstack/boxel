import type {
  BudgetOutcome,
  RateLimitStore,
  TokenBucketOutcome,
} from '@cardstack/runtime-common';

// A store that can't be reached, as `DBRateLimitStore` answers when its
// database is down. Only that answer is hard to bring about for real.
export class UnavailableStore implements RateLimitStore {
  async take(): Promise<TokenBucketOutcome> {
    return { admitted: false, unavailable: true };
  }
  async peek(): Promise<TokenBucketOutcome> {
    return { admitted: false, unavailable: true };
  }
  async spend(): Promise<BudgetOutcome> {
    return { admitted: false, unavailable: true };
  }
  async budget(): Promise<BudgetOutcome> {
    return { admitted: false, unavailable: true };
  }
  async refund(): Promise<boolean> {
    return false;
  }
  async unspend(): Promise<boolean> {
    return false;
  }
}
