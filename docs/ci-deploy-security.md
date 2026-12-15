# CI / Cloudflare deploy credential boundary

This repo is **public**. Same-repository pull requests can run workflows that
reference repository secrets, so Cloudflare **deploy** credentials must never
appear in the PR/check job.

## Workflow split

| Job | When | Credentials |
|-----|------|-------------|
| `test` | `pull_request`, `push`, `workflow_dispatch` | **None** for Cloudflare. Wrangler `--dry-run` is local-only. `NEXT_PUBLIC_MAPBOX_TOKEN` may be present (public client build token). |
| `deploy` | **Only** `refs/heads/main` on `push` or `workflow_dispatch` | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` from the **Production** GitHub Environment. Checkout of the exact tested commit (`ref: ${{ github.sha }}`), not a moving `main` tip or PR artifacts. Companion Worker first, then app. |

Do **not** use `pull_request_target` to restore PR access to deploy secrets.

Regression check: `npm run test:ci-boundary` (workflow file + fixture self-test; also run in CI).

## Required GitHub Production environment settings

Repo already has a `Production` environment, but as of the CI security PR it had
**no** protection rules and **no** deployment branch policy. Configure it before
relying on environment isolation:

1. **Settings → Environments → Production**
2. **Deployment branches**: Selected branches → allow only `main`.
3. Optional but recommended: required reviewers and/or wait timer for deploys.
4. Set **Prevent self-review** if using required reviewers.
5. Prefer **disabling admin bypass** for deployment protection rules when your
   plan/settings allow it (`can_admins_bypass` is currently `true`).

### Plan note (enforceability)

`FornaxChemica/chakshu.dev` is a **public** repository under a GitHub **user**
account. For public repos, environment deployment-branch restrictions and
protection rules are supported on GitHub’s free tier for public repositories.

**Blocker until you configure it:** until Deployment branches are restricted to
`main` **and** Cloudflare deploy secrets live only on the Production
environment (not as repo-wide secrets), the workflow `if:` guard is the only
control. The PR check job no longer receives Cloudflare tokens, but a malicious
or mistaken workflow change on `main` could still read a **repo-wide** token.
Do not leave `CLOUDFLARE_API_TOKEN` as a repository secret after rotation.

## Credential rotation handoff (you perform these steps)

Do **not** print token values. Do **not** rotate until the CI security PR is
merged and Production environment branch restrictions are in place—or revoke
immediately if audit evidence shows misuse.

### 1. Create a replacement Cloudflare API token

In the Cloudflare dashboard → My Profile → API Tokens:

- Create a **least-privilege** token for deploying `chakshu-next` and
  `chakshu-terminal-rate-limit` only (Workers Scripts edit, Account read as
  needed, Secrets edit for the hash-key presence check / deploys).
- Do **not** reuse the old token value.

### 2. Store the replacement only on the Production environment

1. GitHub → Settings → Environments → **Production** → Environment secrets:
   - `CLOUDFLARE_API_TOKEN` = new token
   - `CLOUDFLARE_ACCOUNT_ID` = account id (non-secret id is fine as env secret)
2. Confirm **repository** secrets no longer need the deploy token:
   - Delete repo-wide `CLOUDFLARE_API_TOKEN` (and move `CLOUDFLARE_ACCOUNT_ID`
     to the environment if it is still repo-wide).
3. Keep `NEXT_PUBLIC_MAPBOX_TOKEN` as appropriate for builds (public client token).
4. **Do not** rotate or replace `TERMINAL_RATE_LIMIT_HASH_KEY` on the Worker.

### 3. Verify a trusted main deploy + smoke test

1. Merge the CI credential-boundary PR.
2. Confirm Production → Deployment branches = `main` only.
3. Trigger a trusted deploy from `main` (`push` or `workflow_dispatch` **while
   on `main`**). Dispatch from any other branch must skip `deploy`.
4. Smoke-test production `POST /api/terminal` (health / one allowed request).
5. Confirm Actions logs for the deploy job show environment **Production**.

### 4. Revoke the old Cloudflare token promptly

After the new token successfully deploys:

1. Cloudflare → API Tokens → revoke the **old** token immediately.
2. If audit evidence suggests misuse (unexpected Worker edits, token use from
   unknown IPs, or secrets dumped in logs), **revoke first**, then rotate.

### 5. Manual deploy rejection check

From a non-`main` branch, run **Actions → Deploy to Cloudflare Workers → Run
workflow**. Expect:

- `test` may run (credential-free).
- `deploy` is **skipped** (job `if:` fails).

## Audit notes (agent review; not a full security investigation)

### Evidence of exposure (not proof of misuse)

- PR workflow run
  [`49461042808`](https://github.com/FornaxChemica/chakshu.dev/actions/runs/49461042808)
  (`pull_request` on `feat/terminal-durable-object-rate-limit`) executed Wrangler
  dry-run steps that **referenced** `CLOUDFLARE_API_TOKEN` /
  `CLOUDFLARE_ACCOUNT_ID` in the job env. On a public same-repo PR, that is
  **credential exposure to the PR-controlled check job**.
- Repository secrets listing still shows repo-wide `CLOUDFLARE_API_TOKEN`
  (updated 2026-04-23).

### Evidence of actual use / misuse

- **Not established** from available GitHub Actions history alone (successful
  dry-runs do not prove exfiltration).
- Cloudflare account audit / API-token usage history was **not** readable from
  this agent session (no interactive Cloudflare login / API token available
  here). Review Cloudflare **Audit Log** and API token **Last used** yourself
  before deciding whether to revoke immediately vs rotate after cutover.

## Related Worker secret

`TERMINAL_RATE_LIMIT_HASH_KEY` remains a Cloudflare Worker secret on
`chakshu-next`. CI only checks **presence by name**. Do not rotate it as part
of this credential-boundary work.
