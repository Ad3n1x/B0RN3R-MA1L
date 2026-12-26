import Busboy from 'busboy';
import type { Request } from 'express';
import { simpleParser } from 'mailparser';
import { hmacSha256Hex, safeEqualHex } from '../security.js';
import type { ParsedInbound } from '../types.js';

/**
 * Mailgun inbound routes.
 * Verification: signature = hex HMAC-SHA256(signingKey, timestamp + token),
 * sent as form fields timestamp/token/signature. We additionally reject
 * timestamps older than 1 hour (replay window) — duplicate deliveries are
 * also neutralised by the dedup key in the store.
 * Parsing: if the route forwards the MIME message ("body-mime"), mailparser
 * handles headers/attachments. Otherwise we use Mailgun's parsed fields.
 */
export function verifyMailgunSignature(signingKey: string, timestamp: string, token: string, signature: string): boolean {
  const ts = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 3600) return false;
  const expected = hmacSha256Hex(signingKey, `${timestamp}${token}`);
  return safeEqualHex(expected, signature);
}

interface MailgunForm {
  fields: Record<string, string>;
  files: Array<{ filename: string; mimeType: string; content: Buffer }>;
}

export function parseMultipart(req: Request): Promise<MailgunForm> {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { fileSize: 25 * 1024 * 1024, files: 15, fields: 60 } });
    const fields: Record<string, string> = {};
    const files: MailgunForm['files'] = [];
    bb.on('field', (name: string, val: string) => { fields[name] = val; });
    bb.on('file', (name: string, stream: NodeJS.ReadableStream, info: { filename: string; mimeType: string }) => {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        if (info.filename) files.push({ filename: info.filename, mimeType: info.mimeType || 'application/octet-stream', content: Buffer.concat(chunks) });
      });
    });
    bb.on('finish', () => resolve({ fields, files }));
    bb.on('error', reject);
    req.pipe(bb);
  });
}

function parseAddressList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(',').map((s) => {
    const m = s.match(/<([^>]+)>/);
    return (m?.[1] ?? s).trim().toLowerCase();
  }).filter(Boolean);
}

export async function mailgunToParsed(form: MailgunForm): Promise<ParsedInbound> {
  const f = form.fields;
  if (f['body-mime']) {
    const parsed = await simpleParser(Buffer.from(f['body-mime'], 'utf8'));
    const addrList = (v: unknown): Array<{ address: string; name?: string }> => {
      if (!v) return [];
      if (Array.isArray(v)) return v.flatMap((item: any) => addrList(item));
      const obj = v as { value?: Array<{ address: string; name?: string }>; address?: string; name?: string };
      if (Array.isArray(obj.value)) return obj.value;
      return obj.address ? [obj as { address: string; name?: string }] : [];
    };
    const from = addrList(parsed.from)[0];
    return {
      provider: 'mailgun',
      providerMessageId: f['Message-Id'] ?? (typeof parsed.messageId === 'string' ? parsed.messageId : null),
      fromAddress: (from?.address ?? f.sender ?? '').toLowerCase(),
      fromName: from?.name ?? null,
      toAddresses: addrList(parsed.to).map((a) => a.address.toLowerCase()),
      ccAddresses: addrList(parsed.cc).map((a) => a.address.toLowerCase()),
      subject: parsed.subject ?? '(no subject)',
      textBody: parsed.text ?? '',
      htmlBody: typeof parsed.html === 'string' ? parsed.html : null,
      headers: Object.fromEntries((parsed.headerLines ?? []).map((h) => [h.key, h.line])),
      attachments: parsed.attachments.map((a) => ({
        filename: a.filename ?? 'attachment',
        mimeType: a.contentType || 'application/octet-stream',
        content: a.content,
        contentId: a.contentId ?? null,
        isInline: a.contentDisposition === 'inline',
      })),
    };
  }
  return {
    provider: 'mailgun',
    providerMessageId: f['Message-Id'] ?? f['message-id'] ?? null,
    fromAddress: (f.sender ?? '').toLowerCase(),
    fromName: null,
    toAddresses: parseAddressList(f.recipient),
    ccAddresses: [],
    subject: f.subject ?? '(no subject)',
    textBody: f['body-plain'] ?? f['stripped-text'] ?? '',
    htmlBody: f['body-html'] ?? f['stripped-html'] ?? null,
    headers: {},
    attachments: form.files.map((file) => ({ filename: file.filename, mimeType: file.mimeType, content: file.content })),
  };
}
