import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkUpstashRateLimit,
  UpstashRateLimitError,
} from "../lib/terminal-rate-limit/upstash";

const SHORT = { windowMs: 1_000, maxRequests: 8, blockMs: 5_000 };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("checkUpstashRateLimit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("allows requests under the limit via mocked REST pipeline", async () => {
    const fetchImpl = vi
      .fn()
      // GET block → null
      .mockResolvedValueOnce(jsonResponse([{ result: null }]))
      // INCR → 1
      .mockResolvedValueOnce(jsonResponse([{ result: 1 }]))
      // EXPIRE
      .mockResolvedValueOnce(jsonResponse([{ result: 1 }]));

    const result = await checkUpstashRateLimit({
      restUrl: "https://example-upstash.test",
      restToken: "token",
      clientKey: "client-a",
      policy: SHORT,
      nowMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.allowed).toBe(true);
    expect(fetchImpl).toHaveBeenCalled();
    const url = String(fetchImpl.mock.calls[0]?.[0]);
    expect(url).toContain("https://example-upstash.test/pipeline");
  });

  it("returns Retry-After 5 on the ninth request", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse([{ result: null }]))
      .mockResolvedValueOnce(jsonResponse([{ result: 9 }]))
      .mockResolvedValueOnce(jsonResponse([{ result: "OK" }, { result: 1 }]));

    const result = await checkUpstashRateLimit({
      restUrl: "https://example-upstash.test",
      restToken: "token",
      clientKey: "client-a",
      policy: SHORT,
      nowMs: 1_000,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.allowed).toBe(false);
    expect(result.retryAfterSec).toBe(5);
  });

  it("fails closed on network errors", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(
      checkUpstashRateLimit({
        restUrl: "https://example-upstash.test",
        restToken: "token",
        clientKey: "client-a",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toBeInstanceOf(UpstashRateLimitError);
  });

  it("fails closed on timeout", async () => {
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>(() => {
          /* never resolves */
        })
    );

    await expect(
      checkUpstashRateLimit({
        restUrl: "https://example-upstash.test",
        restToken: "token",
        clientKey: "client-a",
        timeoutMs: 20,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ message: "upstash_timeout" });
  });

  it("fails closed on malformed payloads", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse({ not: "array" }));
    await expect(
      checkUpstashRateLimit({
        restUrl: "https://example-upstash.test",
        restToken: "token",
        clientKey: "client-a",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ message: "upstash_invalid_payload" });
  });

  it("fails closed on command errors", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse([{ error: "ERR unknown" }]));
    await expect(
      checkUpstashRateLimit({
        restUrl: "https://example-upstash.test",
        restToken: "token",
        clientKey: "client-a",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    ).rejects.toMatchObject({ message: "upstash_command_error" });
  });
});
