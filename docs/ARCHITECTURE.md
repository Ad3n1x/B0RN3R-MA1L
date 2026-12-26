# B0RN3R MA1L architecture

## Overview

```
                ┌──────────────────────────── browser ────────────────────────────┐
                │  React + Vite SPA (src/)                                        │
                │  session {inboxId, token} in localStorage · SSE via fetch       │
                │  polling fallback (20s) · sandboxed iframe for HTML mail        │
                └───────────────▲──────────────────────────────┬──────────────────┘
                                │ REST + SSE (X-Inbox-Token)    │
┌───────────────────────────────┴──────────────────────────────▼──────────────────┐
│  Node + Express API (server/) — runs long-lived (Render/Docker) or serverless   │
│  (api/index.ts on Vercel)                                                       │
│                                                                                 │
│  POST /api/inboxes            create address (hashed token returned once)       │
│  GET/DELETE /api/inboxes/:id  meta · renew · delete                             │
│  GET/POST/DELETE messages     list (cursor) · read · mark-read · clear          │
│  GET .../attachments/:id/download  authed (or signed URL for inline images)    │
│  GET /api/inboxes/:id/events  SSE stream (fetch-based, header auth)             │
│  POST /api/webhooks/*         mailgun | postmark | cloudflare | local (dev)     │
│  POST /api/inboxes/:id/dev-test-delivery  dev-only, disabled in production                  │
│  /api/admin/*                 stats, webhook log, manual cleanup (ADMIN_TOKEN)  │
│  POST /api/cron/cleanup       bearer CRON_SECRET (Vercel Cron / schedulers)     │
└──────┬───────────────────────────────────────────▲───────────────────┬──────────┘
       │ Store interface                            │ signed webhooks   │
       ▼                                            │                   ▼
┌─────────────────────┐              ┌──────────────────────────┐  ┌─────────────────────┐
│ PostgreSQL          │              │ Inbound providers        │  │ Cleanup job         │
│ (Supabase) prod     │              │ Mailgun routes · Postmark│  │ every 60s (long-    │
│ MemoryStore dev/test│              │ Cloudflare Worker · SES→ │  │ lived) + lazy on    │
│ attachments: BYTEA  │              │ Lambda forwarder         │  │ access + cron API   │
└─────────────────────┘              └──────────────────────────┘  └─────────────────────┘
```

## Key design decisions

- **No accounts.** An inbox = `{address, publicId, tokenHash}`. The 256-bit access token is shown once at creation and stored only as SHA-256 hash. Clients address inboxes by random `publicId`, never the DB id. Wrong-token and missing-inbox both return identical `404` (no enumeration oracle). Tokens live in `localStorage` — anyone holding the token owns the inbox; the UI says so.
- **Provider modularity.** Every provider normalizes to one `ParsedInbound` shape (`server/providers/*`), then a single `ingestParsed()` path handles inbox lookup, dedup (`provider:providerMessageId` unique — also our replay backstop), attachment policy, HTML sanitization, suspicious-mail warnings, persistence, webhook-event logging and SSE publish. Swapping providers never touches the rest.
- **Signatures.** Mailgun HMAC(timestamp+token) + 1h window; Postmark Basic-Auth/shared-secret (constant-time); generic/Cloudflare HMAC over `timestamp.rawBody` + 5min window. Failures are logged as `rejected_signature` admin-visible events and return 401.
- **HTML safety, defense in depth.** Server sanitizes with an allowlist (no scripts/styles/handlers/`javascript:`), strips remote images (tracking pixels), rewrites `cid:` images to signed expiring URLs, and the client still renders inside `<iframe sandbox="allow-popups">` with no `allow-scripts`/`allow-same-origin`. Attachments are always served as downloads with `Content-Security-Policy: sandbox`, `nosniff`, and executable/active types (`.exe`, `.html`, `.svg`, `.js`, …) plus oversize files are rejected at ingest with a reader-visible warning. Filenames are basename-sanitized.
- **Storage.** One `Store` interface, two implementations: `PgStore` (parameterized SQL, `ON CONFLICT` dedup in a transaction, attachments as BYTEA capped at 10 MB/file) and `MemoryStore` (dev/tests). Schema applies idempotently at boot and is also in `db/migrations/001_init.sql` for Supabase. For very large attachment volumes, swap BYTEA for S3 behind the same `putAttachmentContent/getAttachmentContent` methods — no API change.
- **Realtime.** SSE per inbox via fetch-stream (EventSource can't send headers). Heartbeat 25s. If SSE is unavailable (serverless, proxies), the client polls every 20s. Connection state is shown in the header.
- **Expiry.** `expires_at` checked on every authed request (410 + lazy delete), by the 60s cleanup interval on long-lived servers, by `POST /api/cron/cleanup` (Vercel Cron), and manually in Admin. Webhook events/system events are purged after 30 days.
- **Rate limiting/abuse.** Fixed-window limiter per IP (create-inbox and general API buckets); hits recorded as `rate_limit` system events. Client IPs are stored only as salted SHA-256 hashes. **Multi-instance caveat:** limits and SSE fan-out are per-process — put Redis-backed counters/pubsub (or sticky sessions) in front before running >1 replica. Documented rather than hidden.
- **Errors.** All client errors are `{error:{code,message}}`; 500s never leak internals (logged server-side without bodies/tokens). Unknown/expired-recipient webhooks return 200 `dropped_*` so providers don't retry-loop; duplicates return 200 `duplicate`.

## Database schema (summary)

`inboxes(id, public_id UNIQUE, address UNIQUE, …, token_hash, expires_at)` · `messages(…, dedup_key UNIQUE, html_body_sanitized, warnings JSONB)` FK cascade · `attachments(…, content BYTEA)` FK cascade · `webhook_events`, `system_events` (admin/audit). Indexes on `inboxes.expires_at`, `messages(inbox_id, received_at DESC)`, both event tables by `created_at`.

## API contract

See `src/api.ts` (typed client) and route definitions in `server/app.ts`. Public config (`GET /api/config`) reports whether inbound is *actually* configured and which domains are placeholders — the UI uses it to avoid claiming mail can arrive when it can't.

## Testing

`npm test` (Vitest, ephemeral in-memory server + real HTTP): address generation/validation, cross-inbox authorization & enumeration resistance, all three webhook providers (valid + forged signatures, replay window), dedup, unknown-inbox drops, sanitization, attachment blocks/size/traversal, expiry + cleanup, rate limiting, SSE push, admin auth. `npm run typecheck` covers app + server + serverless entry.
