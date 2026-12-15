import type { BucketState, RateLimitHitResult, RateLimitPolicy } from "./types";

/** Production defaults — tests may pass shorter windows; never change these for CI green. */
export const PRODUCTION_RATE_LIMIT_POLICY: RateLimitPolicy = {
  windowMs: 60_000,
  maxRequests: 8,
  blockMs: 300_000,
};

export const RATE_LIMIT_KEY_PREFIX = "terminal_rl";

export function emptyBucket(nowMs: number): BucketState {
  return { count: 0, windowStart: nowMs, blockedUntil: 0 };
}

/**
 * Pure check-and-update for one request against a stored bucket.
 * Callers must persist `result.state` atomically with the read.
 */
export function applyRateLimitHit(
  previous: BucketState | null,
  nowMs: number,
  policy: RateLimitPolicy = PRODUCTION_RATE_LIMIT_POLICY
): RateLimitHitResult {
  const windowMs = Math.max(1, policy.windowMs);
  const maxRequests = Math.max(1, policy.maxRequests);
  const blockMs = Math.max(1, policy.blockMs);

  let state = previous ? { ...previous } : emptyBucket(nowMs);

  if (state.blockedUntil > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((state.blockedUntil - nowMs) / 1000)),
      state,
    };
  }

  if (state.blockedUntil > 0 && state.blockedUntil <= nowMs) {
    state = emptyBucket(nowMs);
  }

  if (nowMs - state.windowStart >= windowMs) {
    state = emptyBucket(nowMs);
  }

  state.count += 1;

  if (state.count > maxRequests) {
    state.blockedUntil = nowMs + blockMs;
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil(blockMs / 1000)),
      state,
    };
  }

  return { allowed: true, retryAfterSec: 0, state };
}

/** True when the bucket has no active window and no cooldown (safe to delete). */
export function isBucketFullyExpired(
  state: BucketState,
  nowMs: number,
  windowMs: number
): boolean {
  if (state.blockedUntil > nowMs) return false;
  if (nowMs - state.windowStart < windowMs) return false;
  return true;
}

export function expiryAlarmAt(
  state: BucketState,
  windowMs: number
): number {
  const windowEnd = state.windowStart + windowMs;
  return Math.max(state.blockedUntil, windowEnd);
}
