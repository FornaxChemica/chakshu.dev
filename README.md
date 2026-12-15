# chakshu.dev
My personal portfolio. Live at https://chakshu.dev

Stack: **Next.js 15** (App Router) → **OpenNext** → **Cloudflare Workers**, with D1, R2, a SQLite Durable Object rate limiter (Upstash Redis as optional standby), and Better Auth.

### Run locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

---

## Architecture

```mermaid
flowchart LR
  subgraph Edge["Visitors"]
    Web["Browser"]
    Admin["/admin<br/>Google OAuth"]
  end

  subgraph App["chakshu-next · Cloudflare Worker"]
    direction TB
    Pages["Pages<br/>/ · /trails · /projects · /admin"]
    APIs["APIs<br/>/api/terminal · /api/music · /api/admin/* · /api/auth/*"]
    Pages --- APIs
  end

  subgraph Store["Cloudflare data"]
    D1[("D1<br/>hikes · featured projects")]
    R2[("R2<br/>GPX · media")]
    DO["Durable Object<br/>terminal rate limit"]
    Static["Assets<br/>+ JSON fallbacks"]
  end

  subgraph Services["External"]
    Upstash[("Upstash<br/>optional standby")]
    Profile["terminal-profile.json<br/>verified facts"]
    LLM["LLMs<br/>Anthropic · OpenAI · Groq · Gemini"]
    GH["GitHub API"]
    Map["Mapbox"]
    LB["ListenBrainz"]
  end

  CI["GitHub Actions<br/>test → DO worker → app"] -.-> App

  Web --> Pages
  Admin --> Pages
  APIs --> D1
  APIs --> R2
  APIs --> Static
  APIs --> DO
  APIs -.-> Upstash
  APIs --> Profile
  APIs --> LLM
  APIs --> GH
  APIs --> LB
  Web --> Map
  R2 --> CDN["assets.chakshu.dev"]
  Web --> CDN
```

**How it fits together:** OpenNext runs the Next.js 15 app on a Cloudflare Worker. Trails/projects read D1 (JSON fallback locally); admin writes to D1 + R2 behind Better Auth. The homepage terminal hits `/api/terminal` → Durable Object rate limit → privacy gates → verified `data/terminal-profile.json` → LLM waterfall (Supermemory paused). Mapbox is called from the browser; music widgets hit `/api/music`, which proxies ListenBrainz with a proper User-Agent and short cache. Deploy is `main` → GitHub Actions → companion DO worker → app Worker; runtime secrets live on Cloudflare (`NEXT_PUBLIC_MAPBOX_TOKEN` is build-time only).

---

## Terminal API Setup

The portfolio terminal calls `POST /api/terminal` (`src/app/api/terminal/route.ts`).

### Knowledge source

Answers are grounded on [`data/terminal-profile.json`](data/terminal-profile.json) (sanitized master profile, phone stripped), [`data/terminal-courses.json`](data/terminal-courses.json) (semester coursework), and [`data/hikes.json`](data/hikes.json) for trail questions. **Supermemory is paused** and not called.

### 1. Configure environment variables

Local: `.env.local`. Production: Cloudflare Worker secrets / vars.

- `AI_PROVIDER=anthropic`, `openai`, `groq`, or `gemini`
- If using Anthropic:
	- `ANTHROPIC_API_KEY`
	- Optional: `ANTHROPIC_MODEL` (default: `claude-sonnet-4-20250514`)
- If using OpenAI:
	- `OPENAI_API_KEY`
	- Optional: `OPENAI_MODEL` (default: `gpt-4o-mini`)
- If using Groq:
	- `GROQ_API_KEY`
	- Optional: `GROQ_MODEL` (default: `llama-3.1-8b-instant`)
	- Optional: `GROQ_FALLBACK_TO_GEMINI=true`
- If using Gemini:
	- `GEMINI_API_KEY`
	- Optional: `GEMINI_MODEL` (default: `gemini-1.5-flash`)

Groq fallback behavior:

- When `AI_PROVIDER=groq`, the API tries Groq first.
- If Groq responds with HTTP 429 and `GROQ_FALLBACK_TO_GEMINI=true`, it automatically retries with Gemini.
- On the next request, it tries Groq first again.

### Rate limiting

`POST /api/terminal` enforces **8 requests per client per 60-second window**. The 9th request starts a **5-minute cooldown** and returns `429` with `Retry-After: 300`. Requests during cooldown return the remaining time (rounded up) and do **not** extend the cooldown.

| Mode | When | Backend |
|------|------|---------|
| Production default | `TERMINAL_RATE_LIMIT_BACKEND` unset or `durable` | SQLite Durable Object (`chakshu-terminal-rate-limit`) |
| Manual standby | `TERMINAL_RATE_LIMIT_BACKEND=upstash` | Upstash Redis REST (single backend — no dual writes / no auto-failover) |
| Local development | `NODE_ENV=development` without a DO binding | In-memory only (never a production fallback) |

Production identity uses **`CF-Connecting-IP` only** (never `X-Forwarded-For` / `X-Real-IP`). The IP is HMAC'd with `TERMINAL_RATE_LIMIT_HASH_KEY` for Durable Object naming. Raw IPs, prompts, hashes, and secrets are not logged. Missing IP uses a shared sentinel bucket (no bypass). If the selected production backend is missing, times out, or returns invalid data, the API returns **503** and does **not** call an AI provider.

#### Setup (Durable Object — production default)

1. Deploy the private companion Worker (no public routes; `workers_dev` / preview URLs off):

```bash
npm run deploy:rate-limit
```

2. Set the HMAC secret on the **app** Worker (name only is checked in CI — value is never printed):

```bash
npx wrangler secret put TERMINAL_RATE_LIMIT_HASH_KEY
```

3. Deploy the app (CI does companion → app on `main`):

```bash
npm run deploy
```

Wrangler binding (already in `wrangler.jsonc`): `TERMINAL_RATE_LIMITER` → class `TerminalRateLimiter` on script `chakshu-terminal-rate-limit`.

#### Manual Upstash activation (standby only)

Keep `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` configured if you want Redis as an emergency switch. To use it:

```bash
npx wrangler secret put TERMINAL_RATE_LIMIT_BACKEND
# value: upstash
```

Only Upstash handles limits in that mode. Failures return 503 (no memory fallback, no Durable Object calls). Switch back by deleting the var or setting `durable`.

Do **not** point tests or health checks at an archived Upstash database.

#### Rollback

Deploy order is companion Worker first, then the app Worker.

- **Only the companion deploy succeeded:** production traffic still hits the previous app Worker. There is nothing to roll back; leave the new companion in place or redeploy the previous companion version if you prefer a clean account state.
- **New app Worker is live and misbehaving:** roll back **`chakshu-next`** to the prior deployment (Cloudflare dashboard version history or `wrangler deployments`). Do **not** switch `TERMINAL_RATE_LIMIT_BACKEND` to Upstash as a rollback — especially not to an archived Redis database.
- In-memory limiting must not be used to “fix” production.

### 2. Run locally

```bash
npm run dev
```

Rate-limit tests:

```bash
npm test
npm run test:preview-terminal   # OpenNext/Wrangler local preview of /api/terminal
```

### 3. Deploy

Deploy via GitHub Actions on `main` only (credential-free PR checks → companion DO Worker → app). See [`docs/ci-deploy-security.md`](docs/ci-deploy-security.md) for the Production environment settings and Cloudflare token rotation handoff.

Locally:

```bash
npm run deploy
```

Set runtime secrets on the Cloudflare Worker (`npx wrangler secret put …`), including `TERMINAL_RATE_LIMIT_HASH_KEY`. The terminal UI calls `/api/terminal` on the deployed Worker automatically.

## Featured Projects + `/projects`

Homepage featured cards are curated in D1 (`featured_projects`) via `/admin` → **projects**.

- Public archive: `/projects` (all public GitHub repos for `FornaxChemica`, searchable/filterable)
- Featured source: D1 when `USE_D1_HIKES=1` + binding available, else `data/projects.json`
- Admin API: `GET`/`PUT` `/api/admin/projects`

### 1. Migrate + seed D1

```bash
npx wrangler d1 execute chakshu-core-prod --remote --file=db/migrations/0002_create_featured_projects.sql
npx wrangler d1 execute chakshu-core-prod --remote --file=db/seed-featured-projects.sql
```

Use the same files with `--local` if you develop against local D1.

### 2. Optional GitHub token

Unauthenticated GitHub API works, but rate limits are low. For production:

```bash
npx wrangler secret put GITHUB_TOKEN
```

Also set `GITHUB_TOKEN` in `.env.local` for local `/projects` fetches.

Match `repo_name` in admin/D1 to the exact GitHub repository name so featured badges join correctly.

Optional `logo_url` overrides the card mark. Otherwise live `homepage`/`homepage_url` uses the site favicon; GitHub-only repos use the GitHub logo.

If `0002` already ran without `logo_url`:

```bash
npx wrangler d1 execute chakshu-core-prod --remote --file=db/migrations/0003_add_featured_project_logo_url.sql
```

## D1 + R2 Trails Data (Cloudflare)

The app supports a dual-source trails loader:

- Primary: Cloudflare D1 table data (`HIKES_DB` binding)
- Fallback: local `data/hikes.json` + `data/gpx-data.json`

So local/dev still works even before D1 is fully configured.

### 1. Create D1 database

```bash
npx wrangler d1 create chakshu-hikes
```

Copy the returned `database_id`, then uncomment/update `d1_databases` in `wrangler.jsonc` with:

- `binding`: `HIKES_DB`
- `database_name`: `chakshu-hikes`
- `database_id`: your real ID

### 2. Apply schema

```bash
npx wrangler d1 execute chakshu-hikes --file=db/migrations/0001_create_hikes_tables.sql
```

### 3. Generate seed SQL from current JSON

```bash
npm run d1:seed:generate
```

This writes `db/seed.sql`.

### 4. Seed D1

```bash
npx wrangler d1 execute chakshu-hikes --file=db/seed.sql
```

### 5. R2 asset base URL (optional but recommended)

When your R2 custom domain is ready (for example `https://assets.chakshu.dev`), set:

- `PUBLIC_ASSETS_BASE_URL` in `wrangler.jsonc` (non-secret)

or set env-specific vars in Cloudflare dashboard.

This lets D1 store relative object paths while the app serves full asset URLs.

### 6. Enable D1 reads in app runtime

Set:

- `USE_D1_HIKES=1`

Keep it `0` until D1 binding + seed are complete.

## Admin Upload Flow (`/admin`)

The repo includes a private admin uploader that lets you publish hikes without editing JSON files in git:

- Route: `/admin`
- API: `POST /api/admin/hikes`
- Uploads GPX + photos to R2
- Writes hike + snapshot records to D1
- Computes GPX geometry/elevation/profile and trail stats
- Placement priority:
  1. manual `at`
  2. manual `lat/lon`
  3. embedded GPS metadata (JPEG EXIF + QuickTime ISO6709 videos)
  4. timestamp interpolation
  5. neighbor interpolation
  6. even distribution fallback
- Spreads media with identical placement so stacked files at one spot remain clickable

### Required Cloudflare bindings

In `wrangler.jsonc`, set:

- D1 binding: `HIKES_DB` -> `chakshu-core-prod`
- R2 binding: `HIKES_ASSETS` -> `chakshu-assets`
- Optional var: `PUBLIC_ASSETS_BASE_URL=https://assets.chakshu.dev`

### Admin auth (BetterAuth + Google OAuth)

Admin now uses BetterAuth Google sign-in:

- Login page: `/admin/login`
- BetterAuth handler: `/api/auth/[...all]`
- Protected pages/API: `/admin`, `/api/admin/*`

Required env vars:

- `BETTER_AUTH_URL=https://chakshu.dev`
- `BETTER_AUTH_SECRET=<long-random-secret>`
- `GOOGLE_CLIENT_ID=<google-oauth-client-id>`
- `GOOGLE_CLIENT_SECRET=<google-oauth-client-secret>`
- `ADMIN_EMAIL_ALLOWLIST=chakshuvinayjain@gmail.com`

Google OAuth redirect URIs:

- `https://chakshu.dev/api/auth/callback/google`
- `https://www.chakshu.dev/api/auth/callback/google`
- `http://localhost:3000/api/auth/callback/google`
