import { afterEach, describe, expect, it } from "vitest";
import {
  checkMemoryRateLimit,
  resetMemoryRateLimitBucketsForTests,
} from "../lib/terminal-rate-limit";

const SHORT = { windowMs: 1_000, maxRequests: 8, blockMs: 5_000 };

describe("checkMemoryRateLimit", () => {
  afterEach(() => {
    resetMemoryRateLimitBucketsForTests();
  });

  it("enforces the policy locally for development", () => {
    for (let i = 0; i < 8; i += 1) {
      expect(
        checkMemoryRateLimit("dev-client", { nowMs: 0, policy: SHORT }).allowed
      ).toBe(true);
    }
    const ninth = checkMemoryRateLimit("dev-client", {
      nowMs: 0,
      policy: SHORT,
    });
    expect(ninth.allowed).toBe(false);
    expect(ninth.retryAfterSec).toBe(5);
  });
});
