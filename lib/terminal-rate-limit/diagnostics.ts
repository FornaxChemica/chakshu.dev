const SAFE_REASON = /^[a-z][a-z0-9_]{0,64}$/i;

/**
 * Server-side diagnostic for rate-limit outages.
 * Never logs raw IPs, prompts, HMAC digests, tokens, or secrets.
 */
export function logTerminalRateLimitFailure(input: {
  reason: string;
  backend?: string;
}): void {
  const reason = SAFE_REASON.test(input.reason)
    ? input.reason
    : "rate_limit_error";
  const backend =
    input.backend && SAFE_REASON.test(input.backend)
      ? input.backend
      : "unknown";

  console.error(
    JSON.stringify({
      event: "terminal_rate_limit_unavailable",
      backend,
      reason,
    })
  );
}
