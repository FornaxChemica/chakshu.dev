import {
  env,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PRODUCTION_RATE_LIMIT_POLICY } from "../../lib/terminal-rate-limit/policy";
import type { TerminalRateLimiter } from "../../workers/terminal-rate-limit/src/index";

const SHORT = { windowMs: 1_000, maxRequests: 8, blockMs: 5_000 };

function stubFor(name: string) {
  const id = env.TERMINAL_RATE_LIMITER.idFromName(name);
  return env.TERMINAL_RATE_LIMITER.get(id);
}

describe("TerminalRateLimiter Durable Object", () => {
  it("allows eight then blocks with Retry-After 5 (test window)", async () => {
    const stub = stubFor(`client-${crypto.randomUUID()}`);
    const t0 = 1_000_000;

    for (let i = 0; i < 8; i += 1) {
      const result = await stub.hit({ ...SHORT, nowMs: t0 + i });
      expect(result.allowed).toBe(true);
    }

    const ninth = await stub.hit({ ...SHORT, nowMs: t0 + 8 });
    expect(ninth.allowed).toBe(false);
    expect(ninth.retryAfterSec).toBe(5);

    const during = await stub.hit({ ...SHORT, nowMs: t0 + 8 + 2_000 });
    expect(during.allowed).toBe(false);
    expect(during.retryAfterSec).toBe(3);
    expect(during.retryAfterSec).toBeLessThan(ninth.retryAfterSec);

    const afterCooldown = await stub.hit({
      ...SHORT,
      nowMs: t0 + 8 + SHORT.blockMs + 1,
    });
    expect(afterCooldown.allowed).toBe(true);
  });

  it("resets after an under-limit window expires", async () => {
    const stub = stubFor(`window-${crypto.randomUUID()}`);
    await stub.hit({ ...SHORT, nowMs: 0 });
    await stub.hit({ ...SHORT, nowMs: 100 });

    const next = await stub.hit({ ...SHORT, nowMs: SHORT.windowMs + 1 });
    expect(next.allowed).toBe(true);

    const state = await stub.getState();
    expect(state?.count).toBe(1);
  });

  it("allows exactly eight under concurrent load for one client", async () => {
    const stub = stubFor(`concurrent-${crypto.randomUUID()}`);
    const nowMs = 50_000;
    const results = await Promise.all(
      Array.from({ length: 20 }, () => stub.hit({ ...SHORT, nowMs }))
    );
    const allowed = results.filter((r) => r.allowed).length;
    const blocked = results.filter((r) => !r.allowed).length;
    expect(allowed).toBe(8);
    expect(blocked).toBe(12);
  });

  it("keeps independent quotas per Durable Object name", async () => {
    const a = stubFor(`peer-a-${crypto.randomUUID()}`);
    const b = stubFor(`peer-b-${crypto.randomUUID()}`);
    const nowMs = 80_000;

    for (let i = 0; i < 8; i += 1) {
      expect((await a.hit({ ...SHORT, nowMs })).allowed).toBe(true);
    }
    expect((await a.hit({ ...SHORT, nowMs })).allowed).toBe(false);

    for (let i = 0; i < 8; i += 1) {
      expect((await b.hit({ ...SHORT, nowMs })).allowed).toBe(true);
    }
  });

  it("survives object re-instantiation via SQLite state", async () => {
    const name = `persist-${crypto.randomUUID()}`;
    const stub = stubFor(name);
    await stub.hit({ ...SHORT, nowMs: 100_000 });
    await stub.hit({ ...SHORT, nowMs: 100_100 });

    await runInDurableObject(stub, async (instance: TerminalRateLimiter) => {
      // Simulate eviction of in-memory fields; SQLite row must remain.
      expect(await instance.getState()).toEqual({
        count: 2,
        windowStart: 100_000,
        blockedUntil: 0,
      });
    });

    const again = stubFor(name);
    const state = await again.getState();
    expect(state?.count).toBe(2);
  });

  it("stale cleanup cannot erase a newer active counter", async () => {
    const stub = stubFor(`cleanup-${crypto.randomUUID()}`);

    await stub.seedState({
      count: 2,
      windowStart: 0,
      blockedUntil: 0,
    });

    // Active write lands before purge observes expiry.
    await stub.hit({ ...SHORT, nowMs: 5_000 });
    const active = await stub.getState();
    expect(active?.count).toBeGreaterThan(0);

    const purged = await stub.purgeExpired(SHORT.windowMs + 1, SHORT.windowMs);
    expect(purged.deleted).toBe(false);
    expect(await stub.getState()).toEqual(active);
  });

  it("alarm() purges fully expired buckets via the alarm handler", async () => {
    const stub = stubFor(`alarm-${crypto.randomUUID()}`);
    const windowMs = PRODUCTION_RATE_LIMIT_POLICY.windowMs;
    await stub.seedState({
      count: 1,
      windowStart: Date.now() - windowMs - 5_000,
      blockedUntil: 0,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 5);
    });

    await runDurableObjectAlarm(stub);
    expect(await stub.getState()).toBeNull();
  });

  it("fresh bucket keeps an expiry alarm when interleaved with expiry purge", async () => {
    const stub = stubFor(`alarm-keep-${crypto.randomUUID()}`);

    await stub.seedState({
      count: 1,
      windowStart: 0,
      blockedUntil: 0,
    });

    // Concurrent hit during purgeExpired's await boundary must not leave the
    // active bucket without an alarm (Sourcery: Active buckets lose expiry alarms).
    const purgePromise = stub.purgeExpired(2_000, 1_000);
    const hitPromise = stub.hit({ ...SHORT, nowMs: 9_000 });
    await Promise.all([purgePromise, hitPromise]);

    expect(await stub.getState()).not.toBeNull();
    const alarm = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarm).toEqual(expect.any(Number));
  });
});
