import {
  hashClientIdentity,
  resolveProductionClientIp,
} from "./identity";
import { checkDurableRateLimit, DurableRateLimitError } from "./durable";
import { checkMemoryRateLimit } from "./memory";
import { PRODUCTION_RATE_LIMIT_POLICY } from "./policy";
import type {
  EnforceOutcome,
  RateLimitBackendName,
  RateLimitPolicy,
  TerminalRateLimiterNamespace,
} from "./types";
import { checkUpstashRateLimit, UpstashRateLimitError } from "./upstash";

export type EnforceRateLimitRequest = {
  headers: Headers | { get(name: string): string | null };
};

export type EnforceRateLimitDeps = {
  env?: {
    TERMINAL_RATE_LIMITER?: TerminalRateLimiterNamespace;
    TERMINAL_RATE_LIMIT_HASH_KEY?: string;
    TERMINAL_RATE_LIMIT_BACKEND?: string;
    UPSTASH_REDIS_REST_URL?: string;
    UPSTASH_REDIS_REST_TOKEN?: string;
    NODE_ENV?: string;
  };
  /** process.env-style overrides (Next.js injects these). */
  processEnv?: NodeJS.ProcessEnv;
  nowMs?: number;
  policy?: RateLimitPolicy;
  /** Override fetch for Upstash tests. */
  fetchImpl?: typeof fetch;
  /** Force backend selection in tests. */
  backendOverride?: RateLimitBackendName;
};

function readEnv(
  deps: EnforceRateLimitDeps,
  key: string
): string | undefined {
  const fromBinding = deps.env?.[key as keyof NonNullable<EnforceRateLimitDeps["env"]>];
  if (typeof fromBinding === "string" && fromBinding.length > 0) {
    return fromBinding;
  }
  const fromProcess = deps.processEnv?.[key] ?? process.env[key];
  return typeof fromProcess === "string" && fromProcess.length > 0
    ? fromProcess
    : undefined;
}

function isDevelopment(deps: EnforceRateLimitDeps): boolean {
  const nodeEnv =
    readEnv(deps, "NODE_ENV") ??
    deps.env?.NODE_ENV ??
    process.env.NODE_ENV ??
    "production";
  return nodeEnv === "development";
}

export function resolveRateLimitBackend(
  deps: EnforceRateLimitDeps = {}
): RateLimitBackendName {
  if (deps.backendOverride) return deps.backendOverride;

  const configured = (
    readEnv(deps, "TERMINAL_RATE_LIMIT_BACKEND") ?? ""
  ).toLowerCase();

  if (configured === "upstash") return "upstash";
  if (configured === "memory") {
    // Explicit memory is only honored in development.
    if (isDevelopment(deps)) return "memory";
    return "durable";
  }
  if (configured === "durable" || configured === "") {
    if (isDevelopment(deps) && !deps.env?.TERMINAL_RATE_LIMITER) {
      return "memory";
    }
    return "durable";
  }

  // Unknown value — fail closed at enforce time by treating as durable.
  return "durable";
}

async function resolveCloudflareEnv(
  deps: EnforceRateLimitDeps
): Promise<NonNullable<EnforceRateLimitDeps["env"]> | null> {
  if (deps.env) return deps.env;

  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const context = await getCloudflareContext({ async: true });
    return (context?.env as NonNullable<EnforceRateLimitDeps["env"]>) ?? null;
  } catch {
    return null;
  }
}

/**
 * Enforce terminal rate limits. Production default is the Durable Object backend.
 * Upstash is opt-in only. Memory is development-only. Never dual-writes or fails over.
 */
export async function enforceTerminalRateLimit(
  req: EnforceRateLimitRequest,
  deps: EnforceRateLimitDeps = {}
): Promise<EnforceOutcome> {
  const policy = deps.policy ?? PRODUCTION_RATE_LIMIT_POLICY;
  const cfEnv = await resolveCloudflareEnv(deps);
  const merged: EnforceRateLimitDeps = {
    ...deps,
    env: {
      ...cfEnv,
      ...deps.env,
    },
  };

  const backend = resolveRateLimitBackend(merged);
  const { material } = resolveProductionClientIp(req.headers);

  try {
    if (backend === "memory") {
      if (!isDevelopment(merged)) {
        return { status: "unavailable", reason: "memory_not_allowed_in_production" };
      }
      const result = checkMemoryRateLimit(material, {
        nowMs: deps.nowMs,
        policy,
      });
      if (!result.allowed) {
        return { status: "rate_limited", retryAfterSec: result.retryAfterSec };
      }
      return { status: "allowed" };
    }

    if (backend === "upstash") {
      const restUrl = readEnv(merged, "UPSTASH_REDIS_REST_URL");
      const restToken = readEnv(merged, "UPSTASH_REDIS_REST_TOKEN");
      if (!restUrl || !restToken) {
        return { status: "unavailable", reason: "upstash_misconfigured" };
      }
      const result = await checkUpstashRateLimit({
        restUrl,
        restToken,
        clientKey: material,
        policy,
        nowMs: deps.nowMs,
        fetchImpl: deps.fetchImpl,
      });
      if (!result.allowed) {
        return { status: "rate_limited", retryAfterSec: result.retryAfterSec };
      }
      return { status: "allowed" };
    }

    // durable (production default)
    const hashKey =
      (typeof merged.env?.TERMINAL_RATE_LIMIT_HASH_KEY === "string"
        ? merged.env.TERMINAL_RATE_LIMIT_HASH_KEY
        : undefined) ?? readEnv(merged, "TERMINAL_RATE_LIMIT_HASH_KEY");

    if (!hashKey) {
      return { status: "unavailable", reason: "missing_hash_secret" };
    }

    const namespace = merged.env?.TERMINAL_RATE_LIMITER;
    if (!namespace) {
      return { status: "unavailable", reason: "missing_binding" };
    }

    const objectName = await hashClientIdentity(material, hashKey);
    const result = await checkDurableRateLimit({
      namespace,
      objectName,
      policy,
      nowMs: deps.nowMs,
    });

    if (!result.allowed) {
      return { status: "rate_limited", retryAfterSec: result.retryAfterSec };
    }
    return { status: "allowed" };
  } catch (error) {
    if (
      error instanceof UpstashRateLimitError ||
      error instanceof DurableRateLimitError
    ) {
      return { status: "unavailable", reason: error.message };
    }
    return { status: "unavailable", reason: "rate_limit_error" };
  }
}
