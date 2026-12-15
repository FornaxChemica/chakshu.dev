import { PRODUCTION_RATE_LIMIT_POLICY } from "./policy";
import type {
  RateLimitHitResult,
  RateLimitPolicy,
  TerminalRateLimiterNamespace,
} from "./types";

export class DurableRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DurableRateLimitError";
  }
}

export type DurableRateLimitEnv = {
  TERMINAL_RATE_LIMITER?: TerminalRateLimiterNamespace;
};

function isHitPayload(
  value: unknown
): value is { allowed: boolean; retryAfterSec: number } {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.allowed === "boolean" &&
    typeof record.retryAfterSec === "number" &&
    Number.isFinite(record.retryAfterSec) &&
    record.retryAfterSec >= 0
  );
}

/**
 * Invoke the SQLite Durable Object for a single rate-limit check.
 * Object name must already be an HMAC (never pass a raw IP).
 */
export async function checkDurableRateLimit(options: {
  namespace: TerminalRateLimiterNamespace;
  objectName: string;
  policy?: RateLimitPolicy;
  nowMs?: number;
  timeoutMs?: number;
}): Promise<RateLimitHitResult> {
  const policy = options.policy ?? PRODUCTION_RATE_LIMIT_POLICY;
  const timeoutMs = options.timeoutMs ?? 5_000;

  let stub: ReturnType<TerminalRateLimiterNamespace["get"]>;
  try {
    const id = options.namespace.idFromName(options.objectName);
    stub = options.namespace.get(id);
  } catch {
    throw new DurableRateLimitError("durable_stub_error");
  }

  const hitPromise = stub.hit({
    nowMs: options.nowMs,
    windowMs: policy.windowMs,
    maxRequests: policy.maxRequests,
    blockMs: policy.blockMs,
  });

  let result: unknown;
  try {
    result = await Promise.race([
      hitPromise,
      new Promise((_, reject) => {
        setTimeout(
          () => reject(new DurableRateLimitError("durable_timeout")),
          timeoutMs
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof DurableRateLimitError) throw error;
    throw new DurableRateLimitError("durable_rpc_error");
  }

  if (!isHitPayload(result)) {
    throw new DurableRateLimitError("durable_invalid_response");
  }

  return {
    allowed: result.allowed,
    retryAfterSec: Math.max(0, Math.ceil(result.retryAfterSec)),
    state: {
      count: 0,
      windowStart: options.nowMs ?? Date.now(),
      blockedUntil: result.allowed
        ? 0
        : (options.nowMs ?? Date.now()) + result.retryAfterSec * 1000,
    },
  };
}
