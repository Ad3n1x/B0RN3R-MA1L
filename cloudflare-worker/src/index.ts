/**
 * TempMail Cloudflare Email Worker.
 *
 * Cloudflare Email Routing delivers incoming mail to this Worker. We parse
 * the raw MIME message with postal-mime, then POST normalized JSON to the
 * TempMail API's signed webhook:
 *
 *   POST {API_BASE_URL}/api/webhooks/cloudflare
 *   x-timestamp: <unix seconds>
 *   x-signature: hex HMAC-SHA256(WEBHOOK_SECRET, `${timestamp}.${body}`)
 *
 * The API verifies the signature, rejects timestamps older than 5 minutes,
 * deduplicates by Message-ID, stores the message, and pushes it to the
 * owner's inbox over SSE.
 */
import PostalMime from 'postal-mime';

export interface Env {
  API_BASE_URL: string;
  WEBHOOK_SECRET: string;
}

function bufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async email(message: any, env: Env): Promise<void> {
    const parsed = await PostalMime.parse(message.raw);

    const toAddresses = (parsed.to ?? []).map((a: any) => a.address).filter(Boolean);
    const ccAddresses = (parsed.cc ?? []).map((a: any) => a.address).filter(Boolean);
    const from = parsed.from ?? { address: message.from ?? '', name: '' };

    const headers: Record<string, string> = {};
    for (const h of parsed.headers ?? []) {
      const key = String(h.key).toLowerCase();
      if (key === 'raw' || headers[key]) continue;
      headers[key] = String(h.value).slice(0, 1000);
    }

    const payload = {
      providerMessageId: parsed.messageId ?? headers['message-id'] ?? null,
      from: from.address ?? '',
      fromName: from.name ?? null,
      to: toAddresses.length ? toAddresses : [message.to].filter(Boolean),
      cc: ccAddresses,
      subject: parsed.subject ?? '(no subject)',
      text: parsed.text ?? '',
      html: parsed.html ?? undefined,
      headers,
      receivedAt: new Date().toISOString(),
      attachments: (parsed.attachments ?? []).map((a: any) => ({
        filename: a.filename ?? 'attachment',
        mediaType: a.mimeType ?? 'application/octet-stream',
        contentBase64: bufferToBase64(a.content),
        contentId: a.contentId ?? undefined,
        isInline: a.disposition === 'inline',
      })),
    };

    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await hmacHex(env.WEBHOOK_SECRET, `${timestamp}.${body}`);

    const res = await fetch(`${env.API_BASE_URL.replace(/\/$/, '')}/api/webhooks/cloudflare`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-timestamp': timestamp,
        'x-signature': signature,
      },
      body,
    });

    if (!res.ok) {
      // Throwing makes Cloudflare treat delivery as failed and retry later,
      // which is what we want for transient API outages.
      throw new Error(`TempMail webhook failed: ${res.status} ${await res.text().catch(() => '')}`);
    }
  },
};
