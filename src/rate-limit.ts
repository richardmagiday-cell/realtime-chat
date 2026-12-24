/**
 * Token bucket: holds up to `capacity` tokens and refills continuously at
 * `refillPerSecond`. Each action takes one token. This allows a short burst
 * (pasting a few lines quickly) while capping the sustained rate.
 */
export class TokenBucket {
  private tokens: number;
  private updatedAt: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private readonly now: () => number;

  constructor(capacity: number, refillPerSecond: number, now: () => number = Date.now) {
    if (capacity < 1 || refillPerSecond <= 0) throw new RangeError("capacity >= 1 and refill > 0 required");
    this.capacity = capacity;
    this.refillPerMs = refillPerSecond / 1000;
    this.now = now;
    this.tokens = capacity;
    this.updatedAt = now();
  }

  tryTake(): boolean {
    const now = this.now();
    // max() guards against a clock that steps backwards
    this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, now - this.updatedAt) * this.refillPerMs);
    this.updatedAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Milliseconds until the next token is available (0 if one is ready). */
  retryAfterMs(): number {
    const missing = 1 - this.tokens;
    return missing <= 0 ? 0 : Math.ceil(missing / this.refillPerMs);
  }
}
