import type { RateLimitBackendName } from "./types";

const KNOWN_BACKENDS = new Set<string>(["durable", "upstash", "memory"]);

const KNOWN_REASONS = new Set<string>([
  "missing_binding",
  "missing_hash_secret",
  "memory_not_allowed_in_production",
  "rate_limit_error",
  "durable_stub_error",
  "durable_timeout",
  "durable_rpc_error",
  "durable_invalid_response",
  "upstash_misconfigured",
  "upstash_timeout",
  "upstash_network_error",
  "upstash_http_error",
  "upstash_invalid_json",
  "upstash_invalid_payload",
  "upstash_invalid_entry",
  "upstash_command_error",
  "upstash_invalid_block_value",
  "upstash_invalid_count",
]);

export const DEFAULT_DIAGNOSTIC_BACKEND = "unknown";
export const DEFAULT_DIAGNOSTIC_REASON = "rate_limit_error";

export function sanitizeDiagnosticBackend(
  backend: string | undefined
): string {
  if (backend && KNOWN_BACKENDS.has(backend)) return backend;
  return DEFAULT_DIAGNOSTIC_BACKEND;
}

export function sanitizeDiagnosticReason(reason: string): string {
  if (KNOWN_REASONS.has(reason)) return reason;
  return DEFAULT_DIAGNOSTIC_REASON;
}

/**
 * Server-side diagnostic for rate-limit outages.
 * Never logs raw IPs, prompts, HMAC digests, tokens, secrets, or arbitrary text.
 * Only allowlisted backend/reason codes are emitted.
 */
export function logTerminalRateLimitFailure(input: {
  reason: string;
  backend?: string | RateLimitBackendName;
}): void {
  const reason = sanitizeDiagnosticReason(input.reason);
  const backend = sanitizeDiagnosticBackend(input.backend);

  console.error(
    JSON.stringify({
      event: "terminal_rate_limit_unavailable",
      backend,
      reason,
    })
  );
}
