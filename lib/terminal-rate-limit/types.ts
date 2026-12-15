export type RateLimitPolicy = {
  windowMs: number;
  maxRequests: number;
  blockMs: number;
};

export type BucketState = {
  count: number;
  windowStart: number;
  blockedUntil: number;
};

export type RateLimitHitResult = {
  allowed: boolean;
  retryAfterSec: number;
  /** Updated bucket after applying this hit (useful for storage backends). */
  state: BucketState;
};

export type EnforceOutcome =
  | { status: "allowed" }
  | { status: "rate_limited"; retryAfterSec: number }
  | { status: "unavailable"; reason: string };

export type RateLimitBackendName = "durable" | "upstash" | "memory";

export type TerminalRateLimiterRpc = {
  hit(options?: {
    nowMs?: number;
    windowMs?: number;
    maxRequests?: number;
    blockMs?: number;
  }): Promise<{ allowed: boolean; retryAfterSec: number }>;
  getState(): Promise<BucketState | null>;
  purgeExpired(
    nowMs?: number,
    windowMs?: number
  ): Promise<{ deleted: boolean }>;
};

/** Untyped DO namespace — avoids DurableObjectBranded constraint in app code. */
export type TerminalRateLimiterNamespace = {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub & TerminalRateLimiterRpc;
};
