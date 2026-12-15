# Sourcery PR #1 triage (15 inline findings)

Automated summary / reviewer’s guide items are **not** counted as findings.

| # | Finding | Decision | Reason |
|---|---------|----------|--------|
| 1 | PR checks expose Cloudflare deploy credentials | **Fix** | Handled in `fix/ci-credential-boundary` (PR #2): credential-free PR job; main-only Production deploy. |
| 2 | Branch `workflow_dispatch` can overwrite production | **Fix** | Same CI PR: deploy `if:` requires `refs/heads/main`; shared production concurrency group. |
| 3 | Upstash INCR/SET can leave keys without TTL | **Defer** | Upstash stays manual/inactive. Before any enablement: atomic counter+expiry (Lua/`SET` with EX). Do not use archived Redis. |
| 4 | Concurrent Upstash over-limit overwrites cooldown | **Defer** | Before enablement: set block key only if absent (`SET NX` / equivalent) so cooldowns do not extend or shrink races. |
| 5 | Active DO buckets lose expiry alarms | **Fix** | This PR: purge holds the input gate around `deleteAlarm`, reschedules with fresh `Date.now()`, and always ends with `ensureExpiryAlarm` so an interrupted wipe cannot strand a fresh bucket. |
| 6 | Upstash keys embed raw IPs | **Defer** | Before enablement: HMAC client identity for Redis key names (same secret as DO naming). |
| 7 | Preview test can leave `.dev.vars` behind | **Defer** | Test-only hygiene; track as follow-up when next touching preview script. |
| 8 | Terminal UI shows offline fallback on 503 | **Defer** | UX polish in `public/terminal.js`; not a limiter correctness/security blocker. |
| 9 | Preview readiness treats startup 503 as ready | **Defer** | Test harness robustness; follow-up with preview script. |
| 10 | Backend helpers return fabricated `state` | **Defer** | Callers currently use `allowed` / `retryAfterSec` only; tighten return types when next editing backends. |
| 11 | Rate-limit outages lack diagnostics | **Fix** | This PR: sanitized `terminal_rate_limit_unavailable` logs (reason/backend only). |
| 12 | Durable `Promise.race` leaves timeout timers | **Defer** | Low severity under current traffic; clear timeout in `finally` when next editing `durable.ts`. |
| 13 | Alarm behavior untested (`purgeExpired` only) | **Fix** | This PR: `runDurableObjectAlarm` asserts purge; interleaved hit keeps alarm. |
| 14 | Persistence test may reuse in-memory instance | **Defer** | Vitest/Miniflare does not expose a first-class eviction API here; strengthen when pool helpers allow forced hibernation. |
| 15 | Preview `Retry-After` accepts any value ≤ 300 | **Defer** | Tighten lower bound in preview script when next editing that harness. |

## Upstash enablement gate (not in this PR)

Keep `TERMINAL_RATE_LIMIT_BACKEND` unset/`durable`. Before setting `upstash`:

1. Atomic counter + TTL updates  
2. Non-extending cooldown (`SET NX` / equivalent)  
3. HMAC-derived Redis keys (never raw IPs)  
4. Never point at the archived Upstash database  
