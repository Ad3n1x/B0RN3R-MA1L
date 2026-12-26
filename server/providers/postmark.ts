import { z } from 'zod';
import { timingSafeStringEqual } from '../security.js';
import type { ParsedInbound } from '../types.js';

/**
 * Postmark inbound webhook (JSON).
 * Auth: HTTP Basic Auth configured in the Postmark "inbound webhook" settings
 * (POSTMARK_INBOUND_USERNAME / POSTMARK_INBOUND_PASSWORD), or a shared
 * `x-webhook-secret` header (POSTMARK_WEBHOOK_SECRET).
 */
export function verifyPostmarkAuth(
  authHeader: string | undefined,
  secretHeader: string | undefined,
  cfg: { username?: string | null; password?: string | null; secret?: string | null },
): boolean {
  if (cfg.secret && secretHeader) return timingSafeStringEqual(secretHeader, cfg.secret);
  if (cfg.password && authHeader?.startsWith('Basic ')) {
    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = idx >= 0 ? decoded.slice(0, idx) : decoded;
    const pass = idx >= 0 ? decoded.slice(idx + 1) : '';
    const userOk = !cfg.username || timingSafeStringEqual(user, cfg.username);
    return userOk && timingSafeStringEqual(pass, cfg.password);
  }
  return false;
}

const attachmentSchema = z.object({
  Name: z.string().max(500),
  ContentType: z.string().max(200).default('application/octet-stream'),
  Content: z.string().max(40_000_000), // base64, ~30MB raw cap checked downstream
  ContentID: z.string().optional(),
  ContentLength: z.number().optional(),
});

const postmarkSchema = z.object({
  MessageID: z.string().max(500).optional(),
  From: z.string().max(1000),
  To: z.string().max(4000).default(''),
  Cc: z.string().max(4000).optional().default(''),
  Subject: z.string().max(2000).default('(no subject)'),
  TextBody: z.string().max(1_000_000).default(''),
  HtmlBody: z.string().max(2_000_000).optional(),
  Headers: z.array(z.object({ Name: z.string(), Value: z.string() })).max(100).optional().default([]),
  Attachments: z.array(attachmentSchema).max(20).optional().default([]),
  Date: z.string().optional(),
});

function splitAddresses(raw: string): string[] {
  return raw.split(',').map((s) => {
    const m = s.match(/<([^>]+)>/);
    return (m?.[1] ?? s).trim().toLowerCase();
  }).filter(Boolean);
}

export function postmarkToParsed(body: unknown): ParsedInbound {
  const p = postmarkSchema.parse(body);
  const fromMatch = p.From.match(/<([^>]+)>/);
  const headers: Record<string, string> = {};
  for (const h of p.Headers) headers[h.Name.toLowerCase()] = h.Value.slice(0, 1000);
  return {
    provider: 'postmark',
    providerMessageId: p.MessageID ?? null,
    fromAddress: (fromMatch?.[1] ?? p.From).trim().toLowerCase(),
    fromName: fromMatch ? p.From.replace(/<[^>]+>/, '').trim().replaceAll('"', '') || null : null,
    toAddresses: splitAddresses(p.To),
    ccAddresses: splitAddresses(p.Cc ?? ''),
    subject: p.Subject,
    textBody: p.TextBody,
    htmlBody: p.HtmlBody ?? null,
    headers,
    receivedAt: p.Date ? new Date(p.Date) : undefined,
    attachments: (p.Attachments ?? []).map((a) => ({
      filename: a.Name,
      mimeType: a.ContentType,
      content: Buffer.from(a.Content, 'base64'),
      contentId: a.ContentID ?? null,
    })),
  };
}
