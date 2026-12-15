import {
  env,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  expiryAlarmAt,
  PRODUCTION_RATE_LIMIT_POLICY,
} from "../../lib/terminal-rate-limit/policy";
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

  it("legacy deleteAlarm wipe without recovery strands a fresh bucket", async () => {
    // Property the old path violated: late deleteAlarm with no ensureExpiryAlarm
    // leaves an active row with no expiry.
    const stub = stubFor(`legacy-race-${crypto.randomUUID()}`);
    const hitNow = Date.now();

    await stub.seedState({
      count: 1,
      windowStart: 0,
      blockedUntil: 0,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`DELETE FROM bucket WHERE id = 1`);
      await state.storage.deleteAlarm();
    });

    await stub.hit({ ...SHORT, nowMs: hitNow });
    const afterHit = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(afterHit).toEqual(expect.any(Number));

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
    });

    expect(await stub.getState()).not.toBeNull();
    const stranded = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(stranded).toBeNull();
  });

  it("forces deleteAlarm interleave and keeps a correctly timed expiry alarm", async () => {
    const stub = stubFor(`alarm-keep-${crypto.randomUUID()}`);
    const hitNow = Date.now();

    await stub.seedState({
      count: 1,
      windowStart: 0,
      blockedUntil: 0,
    });

    // Deterministic race: concurrent hit runs during deleteAlarm's await so the
    // completing deleteAlarm wipes the fresh alarm. Without post-await recovery
    // the bucket would be stranded (see legacy test above).
    const purgeResult = await runInDurableObject(
      stub,
      async (instance: TerminalRateLimiter, state) => {
        const originalDeleteAlarm = state.storage.deleteAlarm.bind(state.storage);
        let interleaved = false;
        state.storage.deleteAlarm = async () => {
          const deleting = originalDeleteAlarm();
          await instance.hit({ ...SHORT, nowMs: hitNow });
          interleaved = true;
          await deleting;
        };

        instance.setPurgeTestHooks({ allowInterleavingForTest: true });
        try {
          const result = await instance.purgeExpired(hitNow, SHORT.windowMs);
          expect(interleaved).toBe(true);
          return result;
        } finally {
          instance.setPurgeTestHooks(null);
          state.storage.deleteAlarm = originalDeleteAlarm;
        }
      }
    );

    expect(purgeResult.deleted).toBe(false);

    const bucket = await stub.getState();
    expect(bucket).not.toBeNull();
    expect(bucket?.windowStart).toBe(hitNow);

    const alarm = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarm).toEqual(expect.any(Number));

    // Reschedule must use a fresh wall-clock baseline, not stale pre-await nowMs.
    const logicalExpiry = expiryAlarmAt(bucket!, SHORT.windowMs) + 1;
    const delayFromFresh = Math.max(1, logicalExpiry - Date.now());
    const delayFromStale = Math.max(1, logicalExpiry - (hitNow - 5_000));
    expect(delayFromStale).toBeGreaterThan(delayFromFresh);
    expect(alarm).toBeLessThanOrEqual(Date.now() + delayFromFresh + 2_000);
  });

  it("ensureExpiryAlarm recovery restores alarm after interrupted wipe", async () => {
    const stub = stubFor(`recover-${crypto.randomUUID()}`);
    const t0 = Date.now();
    await stub.hit({ ...SHORT, nowMs: t0 });

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // Non-expired row: purge must still restore the alarm (durable recovery).
    await stub.purgeExpired(t0 + 100, SHORT.windowMs);

    const alarm = await runInDurableObject(
      stub,
      async (_instance, state) => state.storage.getAlarm()
    );
    expect(alarm).toEqual(expect.any(Number));
    expect(await stub.getState()).not.toBeNull();
  });
});
