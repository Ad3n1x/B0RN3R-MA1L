# Deployment

B0RN3R MA1L runs in two supported shapes. **Option A (Render Docker)** is the recommended production setup: one long-lived service serves the API, the built frontend, SSE realtime, and the cleanup timer. **Option B (Vercel + Supabase)** works serverlessly, with polling instead of SSE.

Both need: (1) a PostgreSQL database, (2) a domain you own with MX records pointed at an inbound provider (`docs/PROVIDERS.md`), (3) secrets from `.env.example`.

## Database (Supabase)

1. Create a Supabase project (region near your users).
2. Either paste `db/migrations/001_init.sql` into **SQL Editor → Run**, or just boot the app once with `DATABASE_URL` set — schema creation is idempotent — or run `npm run db:migrate`.
3. Get the **Session pooler** connection string (port 5432) from the dashboard's
   Connect dialog, e.g.
   `postgresql://postgres.<project-ref>:<db-password>@<pooler-host>:5432/postgres`.
   Copy the host **exactly** as shown — projects are assigned to either an
   `aws-0-<region>` or an `aws-1-<region>` pooler cluster. Using the wrong one
   fails at connect time with `(ENOTFOUND) tenant/user postgres.<ref> not found`
   even though the password is correct. (The transaction pooler on 6543 also
   works, but the session pooler is safest for this app's explicit transactions.)

## Option A — Render (Docker, recommended)

1. Push the repo; in Render create a **Web Service** from it. The included `render.yaml` blueprint (Dockerfile, health check `/api/health`) does the rest, or configure manually: build `docker build -t tempmail .`, start `node dist-server/server/index.js`, port from `$PORT`.
2. Set env vars: `NODE_ENV=production` (Render sets it at runtime; the Dockerfile installs devDependencies explicitly for the build), `EMAIL_DOMAINS=mail.yourdomain.com`, `DATABASE_URL`, one provider secret (`MAILGUN_SIGNING_KEY` / Postmark pair / `CLOUDFLARE_WEBHOOK_SECRET`), `ADMIN_TOKEN` + `ADMIN_SESSION_SECRET` (long random values, e.g. `openssl rand -hex 32`), `IP_HASH_SALT`, `TRUST_PROXY=true`.
3. Point your provider webhook at `https://<your-render-service>/api/webhooks/<provider>` (see `docs/PROVIDERS.md`).
4. Verify: `curl https://<service>/api/health` → `inboundConfigured: true`.

Persistent disk is **not** required: attachments live in Postgres, inboxes are ephemeral by design.

## Option B — Vercel (frontend + serverless API) + Supabase

1. Create the Supabase database above.
2. Import the repo as a Vercel project. `vercel.json` sets framework/build/output, SPA rewrites (excluding `/api`), the `api/index.ts` function, and a daily cron to `/api/cron/cleanup`.
3. Set the same env vars as Option A in Vercel (Production + Preview). `VITE_API_URL` is **not** needed for same-origin deploys (leave unset) — set it only if the frontend and API are deployed separately.
4. **Disable Deployment Protection** (Project → Settings → Deployment Protection → *None*). B0RN3R MA1L is a public service: with Vercel's default SSO protection on, visitors get a login wall and — critically — provider webhooks cannot reach `/api/webhooks/*` at all.
5. Point your provider webhook at `https://<your-vercel-domain>/api/webhooks/<provider>`.
6. Caveats: SSE streaming isn't available in serverless functions — the UI automatically uses 20s polling, so mail still appears promptly. Vercel Hobby cron frequency is limited (daily); expiry is also enforced lazily on every inbox access, so stale data never remains readable. For stricter cleanup cadence use Option A or an external scheduler hitting `POST /api/cron/cleanup` with `Authorization: Bearer $CRON_SECRET`.

## No extra domain? Use `vercel-wrapped.com` (already in your Vercel account)

Your Vercel account already has **vercel-wrapped.com** and **vercel-wrapped.app** verified, but their nameservers still point at the TLD defaults — no DNS zone exists yet, so nothing can receive mail there. The deployment's `EMAIL_DOMAINS` is already set to `vercel-wrapped.com`. To make it receive mail (recommended path — Cloudflare Email Routing is free and needs no second provider account):

1. **Put DNS on Cloudflare (free):** create a Cloudflare account → *Websites → Add a domain* → `vercel-wrapped.com` (Free plan) → Cloudflare shows you two nameservers → at the registrar where you bought vercel-wrapped.com, replace the nameservers with those two → wait for the zone to become *Active* (minutes to a few hours).
2. **Deploy the bundled Worker:** in `cloudflare-worker/`: `npm install`, copy `wrangler.toml.example` to `wrangler.toml` and set `API_BASE_URL = "https://tempmail-ad3n1x.vercel.app"`, run `npx wrangler login`, `openssl rand -hex 32` and `npx wrangler secret put WEBHOOK_SECRET` (paste the generated value, save a copy), then `npm run deploy`.
3. **Route mail:** Cloudflare dashboard for vercel-wrapped.com → *Email → Email Routing* → enable (Cloudflare adds the MX records) → *Routing rules → Catch-all* → **Send to Worker** → `tempmail-inbound`.
4. **Tell B0RN3R MA1L the secret:** Vercel project `tempmail` → Settings → Environment Variables → add `CLOUDFLARE_WEBHOOK_SECRET` = the same value from step 2 → redeploy. (`EMAIL_DOMAINS=vercel-wrapped.com` is already set.)
5. **Verify:** generate an address on the site, send it a real email from Gmail/another account — it should appear in the inbox, and Admin should show a `cloudflare / accepted` webhook event.

Alternatives on the same domain: Mailgun (add domain `mail.vercel-wrapped.com`, MX `mxa/mxb.mailgun.org`, route `*` → `POST /api/webhooks/mailgun`, set `MAILGUN_SIGNING_KEY`) or Postmark (inbound domain + MX `mail.postmarkapp.com`, set `POSTMARK_INBOUND_*`). Full record tables: `docs/PROVIDERS.md`. Note that MX records on the apex don't conflict with a website on the same domain; using `.com` for mail while `.app` serves the wrapped site is a clean split.

## Environment checklist

| Var | Required | Notes |
|---|---|---|
| `EMAIL_DOMAINS` | ✅ | Must match domains whose MX you control (ignored when Gmail mode is on) |
| `DATABASE_URL` | ✅ prod | Without it: in-memory store, data lost on restart |
| `MAILGUN_SIGNING_KEY` / `POSTMARK_*` / `CLOUDFLARE_WEBHOOK_SECRET` | one ✅ | Provider secret(s) |
| `GMAIL_USER` + `GMAIL_APP_PASSWORD` | alternative ✅ | No-domain mode: plus-addresses on Gmail via IMAP polling (see `docs/PROVIDERS.md` Option E); overrides `EMAIL_DOMAINS` |
| `ADMIN_TOKEN`, `ADMIN_SESSION_SECRET` | ✅ prod | Admin disabled without `ADMIN_TOKEN` |
| `IP_HASH_SALT` | ✅ prod | Random string; hashes logged IPs |
| `CRON_SECRET` | optional | Defaults to `ADMIN_TOKEN` for cron auth |
| `ALLOW_LOCAL_WEBHOOK`, `ALLOW_DEV_TEST_DELIVERY` | ❌ | Dev only — must remain off/false in production |

## Post-deploy verification

1. Open the site → generate address → copy.
2. Send a real email from an external account → appears without manual refresh (Render) or ≤20s (Vercel polling).
3. Open it → HTML renders, attachments download, forged links are neutered.
4. Try opening the inbox URL with a tampered token → 404.
5. `#/admin` with your `ADMIN_TOKEN` → stats show the accepted webhook; provider status green.
6. Wait for/force expiry (short TTL) → inbox 410s and data is deleted; admin cleanup count confirms.
