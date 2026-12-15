import { describe, expect, it } from "vitest";
import {
  hashClientIdentity,
  MISSING_CLIENT_IP_SENTINEL,
  resolveProductionClientIp,
} from "../lib/terminal-rate-limit/identity";

describe("resolveProductionClientIp", () => {
  it("uses CF-Connecting-IP and ignores forwarding headers", () => {
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      "x-forwarded-for": "198.51.100.1",
      "x-real-ip": "198.51.100.2",
    });
    expect(resolveProductionClientIp(headers)).toEqual({
      material: "203.0.113.10",
      fromCfConnectingIp: true,
    });
  });

  it("does not trust X-Forwarded-For when CF-Connecting-IP is missing", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.1, 10.0.0.1",
      "x-real-ip": "198.51.100.2",
    });
    expect(resolveProductionClientIp(headers)).toEqual({
      material: MISSING_CLIENT_IP_SENTINEL,
      fromCfConnectingIp: false,
    });
  });

  it("uses a shared sentinel for missing IP (no bypass)", () => {
    expect(resolveProductionClientIp(new Headers()).material).toBe(
      MISSING_CLIENT_IP_SENTINEL
    );
  });
});

describe("hashClientIdentity", () => {
  it("produces a stable HMAC hex digest", async () => {
    const a = await hashClientIdentity("203.0.113.10", "test-secret");
    const b = await hashClientIdentity("203.0.113.10", "test-secret");
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes when the IP or secret changes", async () => {
    const base = await hashClientIdentity("203.0.113.10", "test-secret");
    const otherIp = await hashClientIdentity("203.0.113.11", "test-secret");
    const otherSecret = await hashClientIdentity("203.0.113.10", "other-secret");
    expect(otherIp).not.toBe(base);
    expect(otherSecret).not.toBe(base);
  });
});
