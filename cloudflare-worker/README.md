# B0RN3R MA1L Cloudflare Email Worker

Receives mail via Cloudflare Email Routing, parses it with postal-mime, and forwards signed JSON to the B0RN3R MA1L API (`POST /api/webhooks/cloudflare`, HMAC-SHA256 over `timestamp.body`, 5-minute replay window).

## Deploy

```bash
cd cloudflare-worker
npm install
cp wrangler.toml.example wrangler.toml   # set API_BASE_URL
npx wrangler secret put WEBHOOK_SECRET   # long random value; set the same as CLOUDFLARE_WEBHOOK_SECRET on the API server
npm run deploy
```

Then in Cloudflare dashboard for your domain: **Email → Email Routing → Routing rules → Create catch-all rule → Send to Worker → tempmail-inbound**.

Mail for addresses with no live B0RN3R MA1L inbox is acknowledged and dropped by the API (no retry loop). Duplicate deliveries are deduplicated by Message-ID.
