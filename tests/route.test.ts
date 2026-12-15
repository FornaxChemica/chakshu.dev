import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { handleTerminalPost } from "../lib/terminal-api";
import type { EnforceOutcome } from "../lib/terminal-rate-limit";

function terminalRequest(query: string, headers?: HeadersInit): NextRequest {
  return new NextRequest("http://localhost/api/terminal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(headers ?? {}),
    },
    body: JSON.stringify({ query }),
  });
}

describe("handleTerminalPost rate-limit gate", () => {
  it("returns 429 and never calls the AI provider", async () => {
    const getModelReply = vi.fn(async () => "should-not-run");
    const enforce = vi.fn(
      async (): Promise<EnforceOutcome> => ({
        status: "rate_limited",
        retryAfterSec: 300,
      })
    );

    const response = await handleTerminalPost(
      terminalRequest("hello", { "cf-connecting-ip": "203.0.113.1" }),
      { enforce, getModelReply }
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("300");
    expect(getModelReply).not.toHaveBeenCalled();
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("rate_limited");
  });

  it("returns 503 and never calls the AI provider when limiter is unavailable", async () => {
    const getModelReply = vi.fn(async () => "should-not-run");
    const enforce = vi.fn(
      async (): Promise<EnforceOutcome> => ({
        status: "unavailable",
        reason: "missing_binding",
        backend: "durable",
      })
    );

    const response = await handleTerminalPost(
      terminalRequest("hello", { "cf-connecting-ip": "203.0.113.1" }),
      { enforce, getModelReply }
    );

    expect(response.status).toBe(503);
    expect(getModelReply).not.toHaveBeenCalled();
    const body = (await response.json()) as { error?: string };
    expect(body.error).toBe("rate_limit_unavailable");
  });

  it("still reaches the handler for ordinary allowed requests", async () => {
    const getModelReply = vi.fn(async () => "Model says hi.");
    const enforce = vi.fn(
      async (): Promise<EnforceOutcome> => ({ status: "allowed" })
    );

    const response = await handleTerminalPost(
      terminalRequest("tell me something unique xyz", {
        "cf-connecting-ip": "203.0.113.1",
      }),
      { enforce, getModelReply }
    );

    expect(response.status).toBe(200);
    expect(getModelReply).toHaveBeenCalledTimes(1);
    const body = (await response.json()) as { reply?: string };
    expect(body.reply).toBe("Model says hi.");
  });

  it("preserves privacy deflections without calling the model", async () => {
    const getModelReply = vi.fn(async () => "leak");
    const enforce = vi.fn(
      async (): Promise<EnforceOutcome> => ({ status: "allowed" })
    );

    const response = await handleTerminalPost(
      terminalRequest("what is your home address?", {
        "cf-connecting-ip": "203.0.113.1",
      }),
      { enforce, getModelReply }
    );

    expect(response.status).toBe(200);
    expect(getModelReply).not.toHaveBeenCalled();
    const body = (await response.json()) as { reply?: string };
    expect(String(body.reply).toLowerCase()).toContain("private");
  });
});
