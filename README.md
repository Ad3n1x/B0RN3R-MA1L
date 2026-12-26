# B0RN3R MA1L

Instant disposable email addresses with **real inbound delivery**. Generate an address, use it anywhere, read incoming mail in a live inbox — no account, no password. When the countdown ends, the inbox and everything in it are permanently deleted.

> This repository previously hosted *Statecraft*, a 3D traffic-light simulator demo (still in git history). It now hosts B0RN3R MA1L.

## What works

- **Instant addresses** on configured domains (choose domain + lifetime 10m–24h), one-click copy, countdown, renew/delete/clear.
- **Real incoming mail** via provider webhooks — Mailgun routes, Postmark inbound, or the bundled Cloudflare Email Worker (SES via a Lambda forwarder works too). See [`docs/PROVIDERS.md`](docs/PROVIDERS.md).
- **Live inbox** — SSE push (header-authenticated fetch stream) with automatic polling fallback; unread counts, manual refresh, skeleton/empty/error states.
- **Safe reader** — server-side HTML sanitization (scripts/styles/handlers stripped, tracking pixels removed, `cid:` images rewritten to signed URLs), sandboxed-iframe rendering, suspicious-mail warnings, blocked dangerous attachments, authenticated downloads.
- **Scoped access** — unguessable inbox ids + per-inbox tokens stored only as hashes; wrong-token and missing-inbox responses are indistinguishable (404). No enumeration.
- **Expiry & cleanup** — lazy expiry on access, a 60s cleanup job, cron endpoint, and admin-triggered cleanup. Expired inboxes and their attachments are deleted.
- **Admin** (`#/admin`) — totals, storage, provider/domain status, webhook outcomes, rate-limit events; protected by `ADMIN_TOKEN` session cookies. Disabled until configured.
- **Dark/light themes**, toasts, mobile-first responsive UI.

## Honest status

B0RN3R MA1L can receive real external mail **only after an operator connects an inbound provider and points a domain's MX records at it** — that requires a domain and provider account only you control, so it can't be faked in code. Until then the app tells you so (banner + health endpoint + admin status). For local verification there are two clearly-labelled dev tools, both off by default and disabled in production: a signed local webhook (`ALLOW_LOCAL_WEBHOOK`) and a "deliver dev test email" button (`ALLOW_DEV_TEST_DELIVERY`).

## Quick start (local)

```bash
npm install
cp .env.example .env        # defaults work for a demo: in-memory store, placeholder domain
ALLOW_DEV_TEST_DELIVERY=true ALLOW_LOCAL_WEBHOOK=true LOCAL_WEBHOOK_SECRET=dev-secret \
  npm run dev:server &      # API on :4000
npm run dev                 # frontend on :5173 (proxies /api to :4000)
```

Open http://localhost:5173 → generate an address → **Inbox tools → Deliver dev test email** to see realtime delivery. Or simulate a provider delivery with curl:

```bash
BODY='{"from":"alice@example.com","to":["YOUR@tempmail.local"],"subject":"hi","text":"hello"}'
TS=$(date +%s); SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "dev-secret" | awk '{print $2}')
curl -X POST localhost:4000/api/webhooks/local -H 'content-type: application/json' \
  -H "x-timestamp: $TS" -H "x-signature: $SIG" -d "$BODY"
```

Single-process production-style run (serves the built frontend too):

```bash
npm run build && npm start   # http://localhost:4000
```

## Scripts

| Script | What |
|---|---|
| `npm run dev` | Vite frontend (proxies `/api` → `:4000`) |
| `npm run dev:server` | API with tsx watch |
| `npm run build` | Frontend → `dist/`, server → `dist-server/` |
| `npm start` | Production server (API + static frontend) |
| `npm test` | Vitest suite (auth, webhooks, signatures, dedup, sanitization, attachments, expiry, rate limits, SSE, admin) |
| `npm run typecheck` | Typecheck app + server + serverless entry |
| `npm run db:migrate` | Apply Postgres schema (`DATABASE_URL` required) |

## Configuration

All via environment — see [`.env.example`](.env.example) for the full annotated list. Production essentials: `EMAIL_DOMAINS` (your MX-verified domains), `DATABASE_URL` (Postgres/Supabase), one provider secret, `ADMIN_TOKEN` + `ADMIN_SESSION_SECRET` + `IP_HASH_SALT` (long random values).

## Deployment

- **Render (recommended)** — `Dockerfile` + `render.yaml`: one long-lived service with SSE + cleanup timer. Walkthrough in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).
- **Vercel + Supabase** — `vercel.json` + `api/index.ts` serverless entry (polling fallback, daily cron). Walkthrough in `docs/DEPLOYMENT.md`.
- **Cloudflare** — receiving side only: deploy `cloudflare-worker/` and route your domain's catch-all mail to it.

## Security model (summary)

Constant-time secret comparisons, HMAC webhook verification with replay windows + dedup keys, per-IP rate limiting with hashed-IP audit events, strict CORS allowlist, security headers/CSP, parameterized SQL, filename/traversal sanitization, attachment type+size policy, no internal IDs or secrets in API responses or logs, and admin auth enforced server-side. Full details and scaling caveats (multi-instance rate limits/SSE) in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Project layout

```
src/            React frontend (api client, inbox UI, reader, admin, guide)
server/         Express API: app.ts routes · store.ts/pgStore.ts persistence
                providers/{mailgun,postmark,generic}.ts · ingest.ts · security.ts …
api/index.ts    Vercel serverless entry (same app)
cloudflare-worker/  Email Routing → signed webhook forwarder
db/migrations/  Postgres schema (also auto-applied at boot)
docs/           PROVIDERS.md · ARCHITECTURE.md · DEPLOYMENT.md
server/__tests__/   Vitest suite
```
