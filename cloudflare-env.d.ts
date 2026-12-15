/** Minimal Cloudflare binding types used by the Next.js app (avoid global workers-types). */
interface DurableObjectId {
  toString(): string;
  equals(other: DurableObjectId): boolean;
}

interface DurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface CloudflareEnv {
  HIKES_DB?: D1Database;
  HIKES_ASSETS?: R2Bucket;
  ASSETS?: Fetcher;
  IMAGES?: unknown;
  WORKER_SELF_REFERENCE?: Fetcher;
  USE_D1_HIKES?: string;
  BETTER_AUTH_URL?: string;
  ADMIN_EMAIL_ALLOWLIST?: string;
  PUBLIC_ASSETS_BASE_URL?: string;
  /** SQLite Durable Object namespace for terminal rate limiting. */
  TERMINAL_RATE_LIMITER?: import("./lib/terminal-rate-limit/types").TerminalRateLimiterNamespace;
  /** HMAC key for Durable Object identity names. Set via `wrangler secret put`. */
  TERMINAL_RATE_LIMIT_HASH_KEY?: string;
  /** `durable` (default) | `upstash` (manual standby). */
  TERMINAL_RATE_LIMIT_BACKEND?: string;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}
