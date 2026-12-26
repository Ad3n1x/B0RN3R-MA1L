# B0RN3R MA1L × Amazon SES forwarder

SES receiving stores raw mail in S3; this Lambda parses it and POSTs signed JSON to B0RN3R MA1L's generic webhook (`/api/webhooks/cloudflare`, HMAC-SHA256 over `timestamp.body`). Full provider comparison and DNS steps: `docs/PROVIDERS.md` (Option D).

## Setup

1. **SES**: verify your domain (DKIM), point its **MX** to `inbound-smtp.<region>.amazonaws.com` (priority 10).
2. **S3**: create a bucket for raw mail (block public access; enable a lifecycle rule to expire objects after e.g. 7 days as a safety net).
3. **Lambda**: create a Python 3.12 function from `lambda_function.py` with env vars:
   - `API_BASE_URL` — public B0RN3R MA1L API base, e.g. `https://tempmail-ad3n1x.vercel.app`
   - `WEBHOOK_SECRET` — same value as `CLOUDFLARE_WEBHOOK_SECRET` on the B0RN3R MA1L server
   - `DELETE_AFTER_DELIVERY` — optional, default `true`
   
   IAM policy: `s3:GetObject`, `s3:DeleteObject` on the bucket.
4. **Trigger**: S3 → Properties → Event notifications → `ObjectCreated` (PUT) → Lambda.
5. **Receipt Rule** (active rule set): recipients `*@your-domain` → action *Deliver to S3 bucket*.

## Test the parser locally (no AWS needed)

```bash
python3 test_parse.py
```

Mail for unknown/expired B0RN3R MA1L inboxes is acknowledged and dropped by the API (200), so the Lambda deletes the S3 object — no retry loops. Non-200 responses surface in the Lambda logs and will not delete the object.
