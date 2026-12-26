# Inbound email providers

B0RN3R MA1L does **not** send or receive mail itself. An inbound provider terminates SMTP at your domain and calls one of B0RN3R MA1L's webhook endpoints. Pick one provider, verify a domain you own, add the DNS records below, then set the matching secret on the server (`EMAIL_DOMAINS` must list that domain).

> Always copy SPF/DKIM hostname/value pairs from the provider's dashboard at setup time — they are account-specific. MX targets below are the providers' published values.

## Option A — Mailgun (recommended starting point)

Webhook: `POST https://YOUR-API/api/webhooks/mailgun` · Server secret: `MAILGUN_SIGNING_KEY` (Mailgun → Settings → API keys → *HTTP webhook signing key*).

1. Mailgun dashboard → **Sending → Domains → Add domain** (e.g. `mail.example.com` — a subdomain works well for temp mail) and verify ownership.
2. Add the DNS records Mailgun shows you. Typical (US region):
   | Type | Host | Value | Priority |
   |---|---|---|---|
   | MX | `@` (or your subdomain) | `mxa.mailgun.org` | 10 |
   | MX | | `mxb.mailgun.org` | 20 |
   | TXT (SPF) | `@` | `v=spf1 include:mailgun.org ~all` (merge with existing SPF if the domain already sends) | — |
   | CNAME ×3 | `pic._domainkey`, `s1._domainkey`, `s2._domainkey` | DKIM keys shown in dashboard | — |
   EU accounts use `mxa.eu.mailgun.org` / `mxb.eu.mailgun.org`.
3. **Receiving → Routes → Create route**: match `*` in recipient (catch-all for the domain) → action **Forward** to `https://YOUR-API/api/webhooks/mailgun` (enable *Store the attachment*, and if offered, forward MIME/multipart).
4. Set `MAILGUN_SIGNING_KEY` on the B0RN3R MA1L server. B0RN3R MA1L verifies `signature = HMAC-SHA256(key, timestamp + token)` and rejects events older than 1 hour; the store also dedupes by Message-Id.

Notes: Mailgun's free/experimental domains can't receive for arbitrary domains — use your own verified domain. Inbound routes count against plan limits; check current pricing for volume.

## Option B — Postmark

Webhook: `POST https://YOUR-API/api/webhooks/postmark` · Server secrets: `POSTMARK_INBOUND_USERNAME` + `POSTMARK_INBOUND_PASSWORD` (HTTP Basic Auth you choose and paste into Postmark), or `POSTMARK_WEBHOOK_SECRET` if you send an `x-webhook-secret` header via a forwarder.

1. Postmark → **Servers → your server → Inbound** → add your domain and set the inbound webhook URL to the endpoint above with Basic Auth credentials.
2. Add the MX record Postmark shows (typically `mail.postmarkapp.com`, priority 10) plus its DKIM CNAME.
3. Postmark POSTs parsed JSON (From/To/Subject/TextBody/HtmlBody/Attachments base64). B0RN3R MA1L validates with Zod, checks credentials in constant time, dedupes by `MessageID`.

Notes: simplest developer experience; inbound processing is a paid add-on per email on most plans — check pricing for expected volume. Confirm the webhook in the Postmark UI shows green deliveries after your first test.

## Option C — Cloudflare Email Routing + bundled Worker (cheapest)

Webhook: `POST https://YOUR-API/api/webhooks/cloudflare`, HMAC-signed by `cloudflare-worker/` (`CLOUDFLARE_WEBHOOK_SECRET` on the server = `WEBHOOK_SECRET` wrangler secret).

1. Add your domain to Cloudflare; enable **Email → Email Routing**. Cloudflare adds MX records automatically (typically `route1.mx.cloudflare.net` 30, `route2.mx.cloudflare.net` 40, `route3.mx.cloudflare.net` 50) and an SPF include.
2. Deploy `cloudflare-worker/` (see its README): set `API_BASE_URL`, `wrangler secret put WEBHOOK_SECRET`, `npm run deploy`.
3. Email Routing → **Routing rules → Catch-all** → *Send to Worker* → `tempmail-inbound`. (Address-based rules also work; catch-all is what disposable mail needs.)
4. Signature scheme: `x-signature = hex HMAC-SHA256(secret, "${timestamp}.${rawBody}")`, 5-minute replay window, dedup by Message-ID.

Notes: Email Routing itself is included free on Cloudflare free plans for most domains; Workers have free-tier request limits — disposable-mail volume is typically far below them. The worker preserves attachments (base64) within the API's size caps.

## Option D — Amazon SES receiving (via S3 + Lambda forwarder)

Webhook: reuse `POST /api/webhooks/cloudflare` (same signed-JSON contract; provider field will read `cloudflare` — or change the route name in `server/app.ts`).

1. SES → verify your domain (DKIM CNAMEs + MAIL FROM), then **Verified identities / domains** ready for receiving in your region.
2. Point the domain's **MX** to `inbound-smtp.<region>.amazonaws.com` priority 10.
3. Create an S3 bucket for raw mail and a **Receipt Rule** (active rule set) that stores mail to S3. Add an S3 `ObjectCreated` trigger → Lambda.
4. Deploy the included forwarder: [`integrations/aws-ses-lambda/lambda_function.py`](../integrations/aws-ses-lambda/lambda_function.py) (S3 ObjectCreated → Lambda) reads the raw MIME, parses it, builds the signed-JSON payload (`from`, `to[]`, `subject`, `text`, `html`, `attachments[].contentBase64`, `providerMessageId`), signs with the shared `CLOUDFLARE_WEBHOOK_SECRET`, and POSTs to B0RN3R MA1L, deleting the S3 object after a 200. See `integrations/aws-ses-lambda/README.md`; its parser is unit-tested (`python3 test_parse.py`).
5. Set `CLOUDFLARE_WEBHOOK_SECRET` on the server.

Notes: most moving parts (IAM, S3 lifecycle, Lambda) but SES receiving is inexpensive at scale. You may alternatively forward SNS notifications — you still need the raw MIME from S3, so the Lambda above is unavoidable.

## Option E — Gmail plus-addressing (no domain at all)

If you have no domain (or don't want one), mail can still be received:
Gmail delivers anything sent to `<your-address>+<tag>@gmail.com` into your
inbox. B0RN3R MA1L generates addresses in exactly that form
(`you+<random-tag>@gmail.com`), then polls the mailbox over IMAP and ingests
only messages matching the generated-address pattern — your real mail is ignored.

1. Use a Gmail account as the receiving mailbox (a dedicated one is cleaner:
   all temp mail lands there first). In Gmail settings enable IMAP, and under
   Google Account → Security create an **App Password** (requires 2-Step
   Verification on the account).
2. Set on the server: `GMAIL_USER=you@gmail.com`, `GMAIL_APP_PASSWORD=<app password>`.
   This makes the app generate `you+<random>@gmail.com` addresses and overrides
   `EMAIL_DOMAINS`.
3. Polling cadence:
   - **Render/Docker (long-lived):** automatic every 45 seconds — nothing to do.
   - **Vercel (serverless):** Vercel Hobby cron only runs daily, so point a
     free external cron (e.g. cron-job.org) at
     `GET https://YOUR-API/api/cron/gmail-poll` every minute with header
     `Authorization: Bearer <CRON_SECRET>`.

Tradeoffs vs a domain provider: mail physically sits in that Gmail inbox
first (its copy there is deleted automatically once it passes the retention window; real mail in that box is never touched), latency is up to
one poll interval instead of instant webhooks, one mailbox = one deployment
identity, and the address visibly is a Gmail plus-address. Volume/abuse limits
are Gmail's. Dots in the local part are ignored by Gmail delivery, and the
poller matches accordingly (`op.erator+<tag>@gmail.com` still lands).

## After connecting any provider — verify end-to-end

1. `GET /api/health` shows `inboundConfigured: true` and your provider `true`.
2. Generate an address in the UI; `dig MX your-domain` shows the provider.
3. From an external account (Gmail etc.) send mail to that address.
4. It appears in the inbox **without refreshing** (SSE) — or within one poll cycle (20 s).
5. Admin (`#/admin`) shows the webhook event as `accepted` with your provider name. Unknown-address mail shows as `dropped_unknown_inbox` (expected).

If mail doesn't arrive: check DNS propagation, then the provider's delivery logs (Mailgun *Logs*, Postmark *Activity*, Cloudflare *Email Routing → Overview/Status*, SES receipt rule executions), then B0RN3R MA1L's admin webhook events.
