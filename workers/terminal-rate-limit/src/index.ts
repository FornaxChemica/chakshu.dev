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

/**
 * One Durable Object instance per HMAC'd client identity.
 * SQLite stores a single bucket row; requests are serialized by the DO runtime.
 */
export class TerminalRateLimiter extends DurableObject {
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
   * Alarm deletion must re-check storage after any `await`: a concurrent
   * `hit()` can schedule a new alarm between "deleted expired row" and
   * `deleteAlarm()`, and clearing that alarm would leave an active bucket
   * without expiry.
   */
  async purgeExpired(
    nowMs: number = Date.now(),
    windowMs: number = PRODUCTION_RATE_LIMIT_POLICY.windowMs
  ): Promise<{ deleted: boolean }> {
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
      const state = this.readState();
      if (state) {
        await this.scheduleExpiry(state, windowMs, nowMs);
      }
      return { deleted: false };
    }

    // Recheck after the sync write — and again conceptually after awaits —
    // so a fresh hit that landed on the empty object keeps its alarm.
    const stateAfterDelete = this.readState();
    if (stateAfterDelete) {
      await this.scheduleExpiry(stateAfterDelete, windowMs, nowMs);
      return { deleted: false };
    }

    await this.ctx.storage.deleteAlarm();
    const stateAfterAlarmDelete = this.readState();
    if (stateAfterAlarmDelete) {
      await this.scheduleExpiry(stateAfterAlarmDelete, windowMs, nowMs);
      return { deleted: false };
    }

    return { deleted: true };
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
