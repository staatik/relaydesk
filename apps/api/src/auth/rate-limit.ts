import { fail } from '../errors.js';

interface Bucket {
  used: number;
  resetAt: number;
}

/**
 * Bounded, multi-dimensional sliding-window counter limiter.
 * Protects against single-bucket login DoS by isolating IP, account, and actor dimensions.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxEntries: number;

  constructor(maxEntries = 20_000) {
    this.maxEntries = maxEntries;
  }

  public consume(key: string, limit: number, windowMs = 60_000): void {
    const now = Date.now();
    let entry = this.buckets.get(key);

    if (!entry || entry.resetAt <= now) {
      if (this.buckets.size >= this.maxEntries) {
        this.evictExpiredOrOldest(now);
      }
      entry = { used: 0, resetAt: now + windowMs };
      this.buckets.set(key, entry);
    }

    entry.used += 1;
    if (entry.used > limit) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      fail(
        429,
        `Request limit reached. Retry in ${retrySec}s.`,
        'RATE_LIMITED',
      );
    }
  }

  private evictExpiredOrOldest(now: number): void {
    for (const [k, v] of this.buckets) {
      if (v.resetAt <= now) this.buckets.delete(k);
    }
    if (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }
  }
}
