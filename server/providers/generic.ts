import { z } from 'zod';
import { hmacSha256Hex, safeEqualHex } from '../security.js';
import type { ParsedInbound } from '../types.js';

/**
 * Generic signed JSON webhook — used by the bundled Cloudflare Email Worker
 * (cloudflare-worker/) and usable by any forwarder (e.g. an SES→Lambda→HTTPS
 * forwarder, a postal-mime based Worker, etc.).
 *
 * Headers:
 *   x-timestamp: unix seconds
 *   x-signature: hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`)
 * Timestamps older than 5 minutes are rejected (replay protection); the
 * store's dedup key provides a second layer.
 */
export function verifyGenericSignature(secret: string, timestamp: string | undefined, signature: string | undefined, rawBody: Buffer): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const expected = hmacSha256Hex(secret, `${timestamp}.`);
  void expected;
  const bodyHmac = hmacSha256Hex(secret, Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]));
  return safeEqualHex(bodyHmac, signature);
}

const attachmentSchema = z.object({
  filename: z.string().max(500),
  mediaType: z.string().max(200).default('application/octet-stream'),
  contentBase64: z.string().max(40_000_000),
  contentId: z.string().max(200).optional(),
  isInline: z.boolean().optional(),
});

export const genericPayloadSchema = z.object({
  providerMessageId: z.string().max(500).optional(),
  from: z.string().max(1000),
  fromName: z.string().max(500).optional(),
  to: z.array(z.string().max(320)).min(1).max(20),
  cc: z.array(z.string().max(320)).max(20).optional().default([]),
  subject: z.string().max(2000).default('(no subject)'),
  text: z.string().max(1_000_000).default(''),
  html: z.string().max(2_000_000).optional(),
  headers: z.record(z.string(), z.string().max(1000)).optional().default({}),
  receivedAt: z.string().optional(),
  attachments: z.array(attachmentSchema).max(20).optional().default([]),
});

export function genericToParsed(body: unknown, provider: string): ParsedInbound {
  const p = genericPayloadSchema.parse(body);
  const fromMatch = p.from.match(/<([^>]+)>/);
  return {
    provider,
    providerMessageId: p.providerMessageId ?? null,
    fromAddress: (fromMatch?.[1] ?? p.from).trim().toLowerCase(),
    fromName: p.fromName ?? null,
    toAddresses: p.to.map((a) => a.toLowerCase()),
    ccAddresses: p.cc.map((a) => a.toLowerCase()),
    subject: p.subject,
    textBody: p.text,
    htmlBody: p.html ?? null,
    headers: Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k.toLowerCase(), v])),
    receivedAt: p.receivedAt ? new Date(p.receivedAt) : undefined,
    attachments: p.attachments.map((a) => ({
      filename: a.filename,
      mimeType: a.mediaType,
      content: Buffer.from(a.contentBase64, 'base64'),
      contentId: a.contentId ?? null,
      isInline: Boolean(a.isInline),
    })),
  };
}
