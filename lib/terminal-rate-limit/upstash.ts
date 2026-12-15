import {
  PRODUCTION_RATE_LIMIT_POLICY,
  RATE_LIMIT_KEY_PREFIX,
} from "./policy";
import type { RateLimitHitResult, RateLimitPolicy } from "./types";

export class UpstashRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstashRateLimitError";
  }
}

type UpstashPipelineEntry = {
  result?: unknown;
  error?: string;
};

type UpstashFetch = (
  url: string,
  init: RequestInit
) => Promise<Response>;

export type UpstashRateLimitConfig = {
  restUrl: string;
  restToken: string;
  clientKey: string;
  policy?: RateLimitPolicy;
  nowMs?: number;
  fetchImpl?: UpstashFetch;
  timeoutMs?: number;
};

async function fetchWithTimeout(
  fetchImpl: UpstashFetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const abortPromise = new Promise<never>((_, reject) => {
      const onAbort = () => {
        reject(new UpstashRateLimitError("upstash_timeout"));
      };
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      abortPromise,
    ]);
  } catch (error) {
    if (error instanceof UpstashRateLimitError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new UpstashRateLimitError("upstash_timeout");
    }
    throw new UpstashRateLimitError("upstash_network_error");
  } finally {
    clearTimeout(timer);
  }
}

async function upstashPipeline(
  config: UpstashRateLimitConfig,
  commands: unknown[][]
): Promise<UpstashPipelineEntry[]> {
  const base = config.restUrl.replace(/\/$/, "");
  if (!base || !config.restToken) {
    throw new UpstashRateLimitError("upstash_misconfigured");
  }

  const fetchImpl = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 5_000;

  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      `${base}/pipeline`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.restToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(commands),
      },
      timeoutMs
    );
  } catch (error) {
    if (error instanceof UpstashRateLimitError) throw error;
    throw new UpstashRateLimitError("upstash_network_error");
  }

  if (!response.ok) {
    throw new UpstashRateLimitError("upstash_http_error");
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new UpstashRateLimitError("upstash_invalid_json");
  }

  if (!Array.isArray(data)) {
    throw new UpstashRateLimitError("upstash_invalid_payload");
  }

  const entries = data as UpstashPipelineEntry[];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      throw new UpstashRateLimitError("upstash_invalid_entry");
    }
    if (typeof entry.error === "string" && entry.error.length > 0) {
      throw new UpstashRateLimitError("upstash_command_error");
    }
  }

  return entries;
}

/**
 * Manual standby backend. Callers must only invoke this when
 * TERMINAL_RATE_LIMIT_BACKEND=upstash. Failures throw — never fall back.
 */
export async function checkUpstashRateLimit(
  config: UpstashRateLimitConfig
): Promise<RateLimitHitResult> {
  const policy = config.policy ?? PRODUCTION_RATE_LIMIT_POLICY;
  const nowMs = config.nowMs ?? Date.now();
  const windowKey = `${RATE_LIMIT_KEY_PREFIX}:${config.clientKey}:win`;
  const blockKey = `${RATE_LIMIT_KEY_PREFIX}:${config.clientKey}:block`;
  const windowSec = Math.max(1, Math.ceil(policy.windowMs / 1000));
  const blockSec = Math.max(1, Math.ceil(policy.blockMs / 1000));

  const blocked = await upstashPipeline(config, [["GET", blockKey]]);
  const blockVal = blocked[0]?.result;
  if (typeof blockVal === "string" && blockVal) {
    const blockedUntil = Number(blockVal);
    if (!Number.isFinite(blockedUntil)) {
      throw new UpstashRateLimitError("upstash_invalid_block_value");
    }
    if (blockedUntil > nowMs) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((blockedUntil - nowMs) / 1000)),
        state: {
          count: policy.maxRequests + 1,
          windowStart: nowMs,
          blockedUntil,
        },
      };
    }
  } else if (blockVal !== null && blockVal !== undefined && blockVal !== "") {
    throw new UpstashRateLimitError("upstash_invalid_block_value");
  }

  const counted = await upstashPipeline(config, [["INCR", windowKey]]);
  const countRaw = counted[0]?.result;
  const count = Number(countRaw);
  if (!Number.isFinite(count) || count < 1) {
    throw new UpstashRateLimitError("upstash_invalid_count");
  }

  if (count === 1) {
    await upstashPipeline(config, [["EXPIRE", windowKey, windowSec]]);
  }

  if (count > policy.maxRequests) {
    const blockedUntil = nowMs + policy.blockMs;
    await upstashPipeline(config, [
      ["SET", blockKey, String(blockedUntil)],
      ["EXPIRE", blockKey, blockSec],
    ]);
    return {
      allowed: false,
      retryAfterSec: blockSec,
      state: {
        count,
        windowStart: nowMs,
        blockedUntil,
      },
    };
  }

  return {
    allowed: true,
    retryAfterSec: 0,
    state: {
      count,
      windowStart: nowMs,
      blockedUntil: 0,
    },
  };
}
