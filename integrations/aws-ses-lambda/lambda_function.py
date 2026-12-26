"""
TempMail × Amazon SES receiving forwarder.

SES Receipt Rule stores the raw message in S3; an S3 ObjectCreated event
invokes this Lambda. It parses the MIME message, builds the signed-JSON
payload TempMail expects (see server/providers/generic.ts), HMAC-signs it,
and POSTs to {API_BASE_URL}/api/webhooks/cloudflare.

Environment:
  API_BASE_URL          e.g. https://tempmail-ad3n1x.vercel.app  (no trailing slash needed)
  WEBHOOK_SECRET        same value as CLOUDFLARE_WEBHOOK_SECRET on the TempMail server
  DELETE_AFTER_DELIVERY "true" (default) deletes the S3 object after a 200

IAM needed: s3:GetObject + s3:DeleteObject on the mail bucket.
"""
import base64
import hashlib
import hmac as hmac_lib
import json
import os
import time
import urllib.parse
import urllib.request
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses, parseaddr

API_BASE_URL = os.environ["API_BASE_URL"].rstrip("/")
WEBHOOK_SECRET = os.environ["WEBHOOK_SECRET"]
DELETE_AFTER_DELIVERY = os.environ.get("DELETE_AFTER_DELIVERY", "true").lower() == "true"

_KEEP_HEADERS = {"authentication-results", "x-mailgun-spam-score", "x-spam-score", "x-precedence", "list-id"}


def _addresses(header_value):
    if not header_value:
        return []
    return [addr.strip().lower() for _name, addr in getaddresses([str(header_value)]) if addr.strip()]


def parse_raw_message(raw: bytes) -> dict:
    """Parse an RFC822 message into the TempMail generic-webhook payload.
    Pure function — unit-tested in test_parse.py without AWS."""
    msg = BytesParser(policy=policy.default).parsebytes(raw)

    from_name, from_addr = parseaddr(str(msg["From"] or ""))
    text_parts, html_parts, attachments = [], [], []

    if msg.is_multipart():
        parts = msg.walk()
        next(parts)  # skip container
    else:
        parts = [msg]

    for part in parts:
        if part.is_multipart():
            continue
        disposition = str(part.get_content_disposition() or "")
        filename = part.get_filename()
        content_type = part.get_content_type()
        payload_bytes = part.get_payload(decode=True) or b""
        if disposition == "attachment" or filename:
            content_id = part.get("Content-ID")
            attachments.append({
                "filename": filename or "attachment",
                "mediaType": content_type,
                "contentBase64": base64.b64encode(payload_bytes).decode("ascii"),
                "contentId": str(content_id).strip().strip("<>") if content_id else None,
                "isInline": disposition == "inline",
            })
        elif content_type == "text/plain":
            text_parts.append(payload_bytes.decode(part.get_content_charset() or "utf-8", errors="replace"))
        elif content_type == "text/html":
            html_parts.append(payload_bytes.decode(part.get_content_charset() or "utf-8", errors="replace"))

    headers = {}
    for name in msg.keys():
        lname = name.lower()
        if (lname in _KEEP_HEADERS or lname.startswith("x-mailgun-")) and lname not in headers:
            headers[lname] = str(msg[name])[:1000]

    payload = {
        "providerMessageId": str(msg["Message-ID"]).strip() if msg["Message-ID"] else None,
        "from": from_addr.lower(),
        "fromName": from_name or None,
        "to": _addresses(msg["To"]),
        "cc": _addresses(msg["Cc"]),
        "subject": str(msg["Subject"] or "(no subject)"),
        "text": "\n".join(text_parts),
        "headers": headers,
        "attachments": attachments,
    }
    if html_parts:
        payload["html"] = "\n".join(html_parts)
    return payload


def post_payload(payload: dict) -> tuple:
    body = json.dumps(payload).encode("utf-8")
    timestamp = str(int(time.time()))
    signature = hmac_lib.new(
        WEBHOOK_SECRET.encode("utf-8"),
        f"{timestamp}.".encode("utf-8") + body,
        hashlib.sha256,
    ).hexdigest()
    req = urllib.request.Request(
        f"{API_BASE_URL}/api/webhooks/cloudflare",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-timestamp": timestamp,
            "x-signature": signature,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")


def handler(event, context):
    import boto3  # available in the Lambda runtime

    s3 = boto3.client("s3")
    results = []
    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        key = urllib.parse.unquote_plus(record["s3"]["object"]["key"])
        obj = s3.get_object(Bucket=bucket, Key=key)
        raw = obj["Body"].read()
        payload = parse_raw_message(raw)
        status, response_body = post_payload(payload)
        if status == 200 and DELETE_AFTER_DELIVERY:
            s3.delete_object(Bucket=bucket, Key=key)
        results.append({"key": key, "status": status, "response": response_body[:200]})
    return {"ok": all(r["status"] == 200 for r in results), "results": results}
