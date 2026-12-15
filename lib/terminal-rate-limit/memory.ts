import {
  applyRateLimitHit,
  PRODUCTION_RATE_LIMIT_POLICY,
  RATE_LIMIT_KEY_PREFIX,
} from "./policy";
import type { BucketState, RateLimitHitResult, RateLimitPolicy } from "./types";

/**
 * Process-local rate limiter for development only.
 * Never used as a production fallback (would split quotas across isolates).
 */
const buckets = new Map<string, BucketState>();

export function resetMemoryRateLimitBucketsForTests(): void {
  buckets.clear();
}

export function checkMemoryRateLimit(
  clientKey: string,
  options?: {
    nowMs?: number;
    policy?: RateLimitPolicy;
  }
): RateLimitHitResult {
  const nowMs = options?.nowMs ?? Date.now();
  const policy = options?.policy ?? PRODUCTION_RATE_LIMIT_POLICY;
  const key = `${RATE_LIMIT_KEY_PREFIX}:${clientKey}`;
  const previous = buckets.get(key) ?? null;
  const result = applyRateLimitHit(previous, nowMs, policy);
  buckets.set(key, result.state);
  return result;
}
