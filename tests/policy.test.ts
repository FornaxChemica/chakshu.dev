import { describe, expect, it } from "vitest";
import {
  applyRateLimitHit,
  emptyBucket,
  isBucketFullyExpired,
  PRODUCTION_RATE_LIMIT_POLICY,
} from "../lib/terminal-rate-limit/policy";

const SHORT = { windowMs: 1_000, maxRequests: 8, blockMs: 5_000 };

describe("applyRateLimitHit", () => {
  it("allows the first eight requests in a window", () => {
    let state = emptyBucket(0);
    for (let i = 1; i <= 8; i += 1) {
      const result = applyRateLimitHit(state, 10, SHORT);
      expect(result.allowed).toBe(true);
      state = result.state;
      expect(state.count).toBe(i);
    }
  });

  it("blocks the ninth request with full cooldown Retry-After", () => {
    let state = emptyBucket(0);
    for (let i = 0; i < 8; i += 1) {
      state = applyRateLimitHit(state, 10, SHORT).state;
    }
    const ninth = applyRateLimitHit(state, 20, SHORT);
    expect(ninth.allowed).toBe(false);
    expect(ninth.retryAfterSec).toBe(5);
    expect(ninth.state.blockedUntil).toBe(20 + SHORT.blockMs);
  });

  it("returns decreasing Retry-After without extending cooldown", () => {
    let state = emptyBucket(0);
    for (let i = 0; i < 8; i += 1) {
      state = applyRateLimitHit(state, 0, SHORT).state;
    }
    const blockedAt = applyRateLimitHit(state, 0, SHORT);
    state = blockedAt.state;
    const mid = applyRateLimitHit(state, 2_000, SHORT);
    expect(mid.allowed).toBe(false);
    expect(mid.retryAfterSec).toBe(3);
    expect(mid.state.blockedUntil).toBe(blockedAt.state.blockedUntil);

    const later = applyRateLimitHit(mid.state, 4_500, SHORT);
    expect(later.allowed).toBe(false);
    expect(later.retryAfterSec).toBe(1);
    expect(later.state.blockedUntil).toBe(blockedAt.state.blockedUntil);
  });

  it("resets after cooldown expires", () => {
    let state = emptyBucket(0);
    for (let i = 0; i < 9; i += 1) {
      state = applyRateLimitHit(state, 0, SHORT).state;
    }
    const after = applyRateLimitHit(state, SHORT.blockMs + 1, SHORT);
    expect(after.allowed).toBe(true);
    expect(after.state.count).toBe(1);
    expect(after.state.blockedUntil).toBe(0);
  });

  it("resets after an under-limit window expires", () => {
    let state = emptyBucket(0);
    state = applyRateLimitHit(state, 0, SHORT).state;
    state = applyRateLimitHit(state, 100, SHORT).state;
    expect(state.count).toBe(2);

    const nextWindow = applyRateLimitHit(state, SHORT.windowMs + 1, SHORT);
    expect(nextWindow.allowed).toBe(true);
    expect(nextWindow.state.count).toBe(1);
  });

  it("keeps production defaults at 8 / 60s / 5min", () => {
    expect(PRODUCTION_RATE_LIMIT_POLICY).toEqual({
      windowMs: 60_000,
      maxRequests: 8,
      blockMs: 300_000,
    });
  });
});

describe("isBucketFullyExpired", () => {
  it("does not treat an active counter as expired", () => {
    const state = { count: 3, windowStart: 1_000, blockedUntil: 0 };
    expect(isBucketFullyExpired(state, 1_500, 1_000)).toBe(false);
  });

  it("does not treat an active cooldown as expired", () => {
    const state = { count: 9, windowStart: 0, blockedUntil: 10_000 };
    expect(isBucketFullyExpired(state, 5_000, 1_000)).toBe(false);
  });

  it("expires only when window and cooldown are done", () => {
    const state = { count: 2, windowStart: 0, blockedUntil: 0 };
    expect(isBucketFullyExpired(state, 1_000, 1_000)).toBe(true);
  });
});
