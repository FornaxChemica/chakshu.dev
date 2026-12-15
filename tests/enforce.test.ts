import { afterEach, describe, expect, it, vi } from "vitest";
import {
  enforceTerminalRateLimit,
  resolveRateLimitBackend,
  resetMemoryRateLimitBucketsForTests,
} from "../lib/terminal-rate-limit";
import type {
  TerminalRateLimiterNamespace,
  TerminalRateLimiterRpc,
} from "../lib/terminal-rate-limit/types";

const SHORT = { windowMs: 1_000, maxRequests: 8, blockMs: 5_000 };

function mockNamespace(
  hit: TerminalRateLimiterRpc["hit"]
): TerminalRateLimiterNamespace {
  return {
    idFromName: (name: string) => ({ toString: () => name }) as DurableObjectId,
    get: () =>
      ({
        hit,
      }) as TerminalRateLimiterNamespace extends {
        get(id: DurableObjectId): infer S;
      }
        ? S
        : never,
  };
}

describe("resolveRateLimitBackend", () => {
  afterEach(() => {
    resetMemoryRateLimitBucketsForTests();
  });

  it("defaults to durable outside development", () => {
    expect(
      resolveRateLimitBackend({
        processEnv: { NODE_ENV: "production" },
      })
    ).toBe("durable");
  });

  it("uses memory only in development without a DO binding", () => {
    expect(
      resolveRateLimitBackend({
        processEnv: { NODE_ENV: "development" },
      })
    ).toBe("memory");
  });

  it("selects upstash only when explicitly configured", () => {
    expect(
      resolveRateLimitBackend({
        processEnv: {
          NODE_ENV: "production",
          TERMINAL_RATE_LIMIT_BACKEND: "upstash",
        },
      })
    ).toBe("upstash");
  });
});

describe("enforceTerminalRateLimit", () => {
  afterEach(() => {
    resetMemoryRateLimitBucketsForTests();
    vi.restoreAllMocks();
  });

  it("default durable path never calls Upstash", async () => {
    const fetchImpl = vi.fn();
    let count = 0;
    const hit = vi.fn(async () => {
      count += 1;
      return { allowed: count <= 8, retryAfterSec: count <= 8 ? 0 : 300 };
    });

    const outcome = await enforceTerminalRateLimit(
      { headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }) },
      {
        backendOverride: "durable",
        processEnv: {
          NODE_ENV: "production",
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
        },
        env: {
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
          TERMINAL_RATE_LIMITER: mockNamespace(hit),
        },
        fetchImpl: fetchImpl as unknown as typeof fetch,
        policy: SHORT,
      }
    );

    expect(outcome.status).toBe("allowed");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(hit).toHaveBeenCalledTimes(1);
  });

  it("returns unavailable when the hash secret is missing", async () => {
    const outcome = await enforceTerminalRateLimit(
      { headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }) },
      {
        backendOverride: "durable",
        processEnv: { NODE_ENV: "production" },
        env: {
          TERMINAL_RATE_LIMITER: mockNamespace(async () => ({
            allowed: true,
            retryAfterSec: 0,
          })),
        },
      }
    );
    expect(outcome).toEqual({
      status: "unavailable",
      reason: "missing_hash_secret",
      backend: "durable",
    });
  });

  it("returns unavailable when the DO binding is missing", async () => {
    const outcome = await enforceTerminalRateLimit(
      { headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }) },
      {
        backendOverride: "durable",
        processEnv: {
          NODE_ENV: "production",
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
        },
        env: { TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret" },
      }
    );
    expect(outcome).toEqual({
      status: "unavailable",
      reason: "missing_binding",
      backend: "durable",
    });
  });

  it("returns unavailable on invalid durable responses", async () => {
    const outcome = await enforceTerminalRateLimit(
      { headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }) },
      {
        backendOverride: "durable",
        env: {
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
          TERMINAL_RATE_LIMITER: mockNamespace(async () => ({
            allowed: "yes",
          }) as unknown as { allowed: boolean; retryAfterSec: number }),
        },
      }
    );
    expect(outcome.status).toBe("unavailable");
  });

  it("ignores untrusted forwarding headers for durable identity", async () => {
    const names: string[] = [];
    const namespace: TerminalRateLimiterNamespace = {
      idFromName: (name: string) => {
        names.push(name);
        return { toString: () => name } as DurableObjectId;
      },
      get: () =>
        ({
          hit: async () => ({ allowed: true, retryAfterSec: 0 }),
        }) as TerminalRateLimiterNamespace extends {
          get(id: DurableObjectId): infer S;
        }
          ? S
          : never,
    };

    await enforceTerminalRateLimit(
      {
        headers: new Headers({
          "cf-connecting-ip": "203.0.113.10",
          "x-forwarded-for": "198.51.100.1",
        }),
      },
      {
        backendOverride: "durable",
        env: {
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
          TERMINAL_RATE_LIMITER: namespace,
        },
      }
    );

    await enforceTerminalRateLimit(
      {
        headers: new Headers({
          "cf-connecting-ip": "203.0.113.10",
          "x-forwarded-for": "203.0.113.99",
        }),
      },
      {
        backendOverride: "durable",
        env: {
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
          TERMINAL_RATE_LIMITER: namespace,
        },
      }
    );

    expect(names[0]).toBe(names[1]);

    await enforceTerminalRateLimit(
      {
        headers: new Headers({
          "x-forwarded-for": "198.51.100.1",
        }),
      },
      {
        backendOverride: "durable",
        env: {
          TERMINAL_RATE_LIMIT_HASH_KEY: "unit-test-secret",
          TERMINAL_RATE_LIMITER: namespace,
        },
      }
    );

    expect(names[2]).not.toBe(names[0]);
  });

  it("manual upstash mode fails closed without falling back to memory", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("offline"));
    const outcome = await enforceTerminalRateLimit(
      { headers: new Headers({ "cf-connecting-ip": "203.0.113.9" }) },
      {
        backendOverride: "upstash",
        processEnv: {
          NODE_ENV: "production",
          UPSTASH_REDIS_REST_URL: "https://example-upstash.test",
          UPSTASH_REDIS_REST_TOKEN: "token",
        },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }
    );
    expect(outcome.status).toBe("unavailable");
  });
});
