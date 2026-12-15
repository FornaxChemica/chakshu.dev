import { afterEach, describe, expect, it, vi } from "vitest";
import { logTerminalRateLimitFailure } from "../lib/terminal-rate-limit/diagnostics";
import { handleTerminalPost } from "../lib/terminal-api";
import { NextRequest } from "next/server";

describe("logTerminalRateLimitFailure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits only sanitized backend/reason fields", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logTerminalRateLimitFailure({
      reason: "missing_binding",
      backend: "durable",
    });
    expect(error).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(String(error.mock.calls[0]?.[0]));
    expect(payload).toEqual({
      event: "terminal_rate_limit_unavailable",
      backend: "durable",
      reason: "missing_binding",
    });
    expect(JSON.stringify(payload)).not.toMatch(/203\.0\.113|prompt|sk-|hmac/i);
  });

  it("scrubs unsafe reason strings", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logTerminalRateLimitFailure({
      reason: "ip=1.2.3.4 secret=abc",
      backend: "durable",
    });
    const payload = JSON.parse(String(error.mock.calls[0]?.[0]));
    expect(payload.reason).toBe("rate_limit_error");
  });
});

describe("handleTerminalPost diagnostics", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs sanitized failure reason on 503 without calling the model", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const getModelReply = vi.fn(async () => "nope");
    const response = await handleTerminalPost(
      new NextRequest("http://localhost/api/terminal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.9",
        },
        body: JSON.stringify({ query: "hello" }),
      }),
      {
        enforce: async () => ({
          status: "unavailable",
          reason: "missing_hash_secret",
        }),
        getModelReply,
      }
    );
    expect(response.status).toBe(503);
    expect(getModelReply).not.toHaveBeenCalled();
    const payload = JSON.parse(String(error.mock.calls[0]?.[0]));
    expect(payload.reason).toBe("missing_hash_secret");
    expect(JSON.stringify(payload)).not.toContain("203.0.113.9");
  });
});
