import { DurableObject } from "cloudflare:workers";
import {
  applyRateLimitHit,
  expiryAlarmAt,
  isBucketFullyExpired,
  PRODUCTION_RATE_LIMIT_POLICY,
} from "../../../lib/terminal-rate-limit/policy";
import type {
  BucketState,
  RateLimitPolicy,
} from "../../../lib/terminal-rate-limit/types";

type HitOptions = {
  nowMs?: number;
  windowMs?: number;
  maxRequests?: number;
  blockMs?: number;
};

type PurgeOptions = {
  /**
   * Test-only: skip the input gate so tests can interleave a concurrent hit
   * at the `deleteAlarm` await boundary. Production always holds the gate.
   */
  allowInterleavingForTest?: boolean;
};

/**
 * One Durable Object instance per HMAC'd client identity.
 * SQLite stores a single bucket row; requests are serialized by the DO runtime.
 */
export class TerminalRateLimiter extends DurableObject {
  /** Test-only hooks; never set in production. */
  private purgeTestHooks: PurgeOptions | null = null;

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS bucket (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          count INTEGER NOT NULL,
          window_start INTEGER NOT NULL,
          blocked_until INTEGER NOT NULL
        )
      `);
    });
  }

  /** Test helper: install purge interleave hooks on the live instance. */
  setPurgeTestHooks(hooks: PurgeOptions | null): void {
    this.purgeTestHooks = hooks;
  }

  private readState(): BucketState | null {
    const rows = this.ctx.storage.sql
      .exec<{
        count: number;
        window_start: number;
        blocked_until: number;
      }>(
        `SELECT count, window_start, blocked_until FROM bucket WHERE id = 1`
      )
      .toArray();
    const row = rows[0];
    if (!row) return null;
    return {
      count: row.count,
      windowStart: row.window_start,
      blockedUntil: row.blocked_until,
    };
  }

  private writeState(state: BucketState): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO bucket (id, count, window_start, blocked_until)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         count = excluded.count,
         window_start = excluded.window_start,
         blocked_until = excluded.blocked_until`,
      state.count,
      state.windowStart,
      state.blockedUntil
    );
  }

  private deleteState(): void {
    this.ctx.storage.sql.exec(`DELETE FROM bucket WHERE id = 1`);
  }

  private resolvePolicy(options?: HitOptions): RateLimitPolicy {
    return {
      windowMs: options?.windowMs ?? PRODUCTION_RATE_LIMIT_POLICY.windowMs,
      maxRequests:
        options?.maxRequests ?? PRODUCTION_RATE_LIMIT_POLICY.maxRequests,
      blockMs: options?.blockMs ?? PRODUCTION_RATE_LIMIT_POLICY.blockMs,
    };
  }

  /**
   * Alarms always use wall-clock time. When callers pass a fake `nowMs` for
   * tests, convert the logical remaining TTL into a wall-clock deadline so a
   * past fake timestamp cannot fire immediately and wipe newer state.
   */
  private async scheduleExpiry(
    state: BucketState,
    windowMs: number,
    nowMs: number
  ): Promise<void> {
    const logicalExpiry = expiryAlarmAt(state, windowMs) + 1;
    const delayMs = Math.max(1, logicalExpiry - nowMs);
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
  }

  /**
   * Durable recovery: any active bucket must have an expiry alarm scheduled
   * from a fresh wall-clock baseline (never a stale pre-await timestamp).
   */
  private async ensureExpiryAlarm(windowMs: number): Promise<void> {
    const state = this.readState();
    if (!state) return;
    await this.scheduleExpiry(state, windowMs, Date.now());
  }

  private async withPurgeGate(
    allowInterleavingForTest: boolean | undefined,
    fn: () => Promise<void>
  ): Promise<void> {
    if (allowInterleavingForTest) {
      await fn();
      return;
    }
    await this.ctx.blockConcurrencyWhile(fn);
  }

  /**
   * Atomic check-and-update. Optional timing overrides are for tests only;
   * production callers omit them and get PRODUCTION_RATE_LIMIT_POLICY.
   */
  async hit(
    options?: HitOptions
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const nowMs = options?.nowMs ?? Date.now();
    const policy = this.resolvePolicy(options);

    const outcome = this.ctx.storage.transactionSync(() => {
      const previous = this.readState();
      const result = applyRateLimitHit(previous, nowMs, policy);
      this.writeState(result.state);
      return result;
    });

    await this.scheduleExpiry(outcome.state, policy.windowMs, nowMs);

    return {
      allowed: outcome.allowed,
      retryAfterSec: outcome.retryAfterSec,
    };
  }

  async getState(): Promise<BucketState | null> {
    return this.readState();
  }

  /**
   * Deletes storage only when the bucket is fully expired at `nowMs`.
   * A newer write that races ahead of cleanup keeps the row because the
   * transaction re-reads before deleting.
   *
   * Alarm cleanup holds the DO input gate around `deleteAlarm` so a concurrent
   * `hit()` cannot schedule an alarm that we then wipe. A post-delete recheck
   * alone is not enough if cleanup is interrupted after `deleteAlarm` and
   * before reschedule — so we always finish with `ensureExpiryAlarm` using a
   * fresh `Date.now()` baseline.
   */
  async purgeExpired(
    nowMs: number = Date.now(),
    windowMs: number = PRODUCTION_RATE_LIMIT_POLICY.windowMs
  ): Promise<{ deleted: boolean }> {
    const hooks = this.purgeTestHooks;

    const removedExpired = this.ctx.storage.transactionSync(() => {
      const state = this.readState();
      if (!state) return false;
      if (!isBucketFullyExpired(state, nowMs, windowMs)) {
        return false;
      }
      this.deleteState();
      return true;
    });

    if (!removedExpired) {
      await this.ensureExpiryAlarm(windowMs);
      return { deleted: false };
    }

    let deleted = true;

    await this.withPurgeGate(hooks?.allowInterleavingForTest, async () => {
      const stateAfterDelete = this.readState();
      if (stateAfterDelete) {
        // Fresh write already present — use wall clock, not a stale pre-await nowMs.
        await this.scheduleExpiry(stateAfterDelete, windowMs, Date.now());
        deleted = false;
        return;
      }

      await this.ctx.storage.deleteAlarm();

      // Recheck after the await: a concurrent hit (test interleave / gate off)
      // may have written a fresh bucket whose alarm we just cleared.
      const stateAfterAlarmDelete = this.readState();
      if (stateAfterAlarmDelete) {
        await this.scheduleExpiry(stateAfterAlarmDelete, windowMs, Date.now());
        deleted = false;
      }
    });

    // Durable recovery if cleanup was interrupted after wiping an alarm, or
    // if a fresh bucket exists for any other reason without a pending alarm.
    await this.ensureExpiryAlarm(windowMs);

    if (this.readState()) {
      deleted = false;
    }

    return { deleted };
  }

  async alarm(): Promise<void> {
    await this.purgeExpired(Date.now(), PRODUCTION_RATE_LIMIT_POLICY.windowMs);
  }

  /** Test helper: seed state without going through hit(). */
  async seedState(state: BucketState): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.writeState(state);
    });
  }

  /** Test helper: force-empty after eviction simulations. */
  async clearState(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.deleteState();
    });
    await this.ctx.storage.deleteAlarm();
  }
}

/** Private companion: no public routes. */
export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;
