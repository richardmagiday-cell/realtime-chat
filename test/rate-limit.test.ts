import { test } from "node:test";
import assert from "node:assert/strict";
import { TokenBucket } from "../src/rate-limit.ts";

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test("allows a burst up to capacity, then refuses", () => {
  const c = clock();
  const bucket = new TokenBucket(3, 1, c.now);
  assert.deepEqual([1, 2, 3, 4].map(() => bucket.tryTake()), [true, true, true, false]);
});

test("refills continuously at the given rate", () => {
  const c = clock();
  const bucket = new TokenBucket(2, 2, c.now); // one token per 500 ms
  bucket.tryTake();
  bucket.tryTake();
  assert.equal(bucket.retryAfterMs(), 500);
  c.advance(499);
  assert.equal(bucket.tryTake(), false);
  c.advance(1);
  assert.equal(bucket.tryTake(), true);
});

test("never holds more than capacity", () => {
  const c = clock();
  const bucket = new TokenBucket(2, 10, c.now);
  c.advance(60_000);
  assert.deepEqual([1, 2, 3].map(() => bucket.tryTake()), [true, true, false]);
});

test("a clock stepping backwards does not drain tokens", () => {
  const c = clock(10_000);
  const bucket = new TokenBucket(1, 1, c.now);
  c.advance(-5_000);
  assert.equal(bucket.tryTake(), true);
});

test("rejects nonsense configuration", () => {
  assert.throws(() => new TokenBucket(0, 1));
  assert.throws(() => new TokenBucket(1, 0));
});
