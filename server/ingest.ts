import { createHash, createHmac } from 'node:crypto';
import type { LoadedConfig } from './config.js';
import { evaluateAttachment, attachmentWarnings } from './attachments.js';
import { escapeHtml, makePreview, sanitizeEmailHtml } from './sanitize.js';
import { newId, newPublicId } from './security.js';
import type { Store } from './store.js';
import type { Message, MessageWarning, ParsedInbound } from './types.js';
import type { SseHub } from './hub.js';

export function dedupKeyFor(p: ParsedInbound): string {
  if (p.providerMessageId) return `${p.provider}:${p.providerMessageId.trim().toLowerCase()}`;
  const basis = [p.fromAddress, p.toAddresses.join(','), p.subject, p.textBody.slice(0, 500)].join('|');
  return `${p.provider}:hash:${createHash('sha256').update(basis).digest('hex')}`;
}

const SAFE_HEADERS = ['x-mailgun-spam-score', 'authentication-results', 'x-spam-score', 'x-precedence', 'list-id'];

function suspiciousWarnings(p: ParsedInbound, headers: Record<string, string>): MessageWarning[] {
  const warnings: MessageWarning[] = [];
  const auth = (headers['authentication-results'] ?? '').toLowerCase();
  if (auth.includes('dkim=fail') || auth.includes('spf=fail') || auth.includes('dmarc=fail')) {
    warnings.push({ code: 'auth_failed', detail: 'Sender authentication (SPF/DKIM/DMARC) reported a failure for this message.' });
  }
  const subj = p.subject.toLowerCase();
  if (/\b(password|verify your account|account suspended|confirm your identity|urgent payment)\b/.test(subj)) {
    warnings.push({ code: 'suspicious_subject', detail: 'Subject resembles a phishing lure. Check links carefully before clicking.' });
  }
  const body = `${p.textBody}\n${p.htmlBody ?? ''}`;
  const ipUrl = body.match(/https?:\/\/(\d{1,3}\.){3}\d{1,3}/i);
  if (ipUrl) warnings.push({ code: 'ip_literal_link', detail: 'Message contains a link to a raw IP address, which is unusual for legitimate mail.' });
  return warnings;
}

/** Rewrite cid: image references to signed, expiring same-origin URLs. */
function rewriteCidImages(
  html: string, msgPublicId: string, inboxPublicId: string,
  cidMap: Map<string, string>, secret: string, expiresAt: Date,
): string {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  return html.replace(/src\s*=\s*(["'])cid:([^"']+)\1/gi, (_m, q: string, cid: string) => {
    const attPublicId = cidMap.get(cid.replace(/^<|>$/g, '').toLowerCase());
    if (!attPublicId) return 'src=""';
    return `src=${q}/api/inboxes/${inboxPublicId}/messages/${msgPublicId}/attachments/${attPublicId}/download?exp=${exp}&sig=${signInline(secret, inboxPublicId, msgPublicId, attPublicId, exp)}${q}`;
  });
}

function signInline(secret: string, inboxPublicId: string, msgPublicId: string, attPublicId: string, exp: number): string {
  return createHmac('sha256', secret).update(`${inboxPublicId}.${msgPublicId}.${attPublicId}.${exp}`).digest('hex');
}

export interface IngestResult {
  status: 'accepted' | 'duplicate' | 'dropped_unknown_inbox' | 'dropped_expired';
  messagePublicId?: string;
  inboxPublicId?: string;
}

/**
 * Core ingestion path shared by every provider.
 * - Recipient must match a live inbox; unknown/expired mail is dropped
 *   (acknowledged so the provider does not retry forever).
 * - Attachments are validated; blocked ones are excluded with a warning.
 * - HTML is sanitized server-side; cid: images are rewritten to authed URLs.
 */
export async function ingestParsed(
  parsed: ParsedInbound,
  store: Store,
  cfg: LoadedConfig,
  hub?: SseHub,
): Promise<IngestResult> {
  const recipients = [...parsed.toAddresses, ...parsed.ccAddresses].map((a) => a.toLowerCase().trim());
  const now = new Date();
  let targetInbox: Awaited<ReturnType<Store['getInboxByAddress']>> = null;
  for (const r of recipients) {
    let candidate = await store.getInboxByAddress(r);
    if (!candidate) {
      // Gmail ignores dots in the local part (and some senders/MTAs strip
      // them), so also try the dot-stripped variant before giving up.
      const at = r.lastIndexOf('@');
      if (at > 0) {
        const variant = `${r.slice(0, at).replace(/\./g, '')}${r.slice(at)}`;
        if (variant !== r) candidate = await store.getInboxByAddress(variant);
      }
    }
    if (candidate) { targetInbox = candidate; break; }
  }
  if (!targetInbox) {
    await store.recordWebhookEvent({ provider: parsed.provider, status: 'dropped_unknown_inbox', dedupKey: dedupKeyFor(parsed), detail: `No inbox for ${recipients[0] ?? '(none)'}` });
    return { status: 'dropped_unknown_inbox' };
  }
  if (targetInbox.expiresAt <= now) {
    await store.recordWebhookEvent({ provider: parsed.provider, status: 'dropped_expired', dedupKey: dedupKeyFor(parsed), detail: `Inbox expired: ${targetInbox.address}` });
    return { status: 'dropped_expired', inboxPublicId: targetInbox.publicId };
  }

  const messageId = newId();
  const messagePublicId = newPublicId();
  const warnings: MessageWarning[] = [...suspiciousWarnings(parsed, parsed.headers)];

  const verdicts = [];
  let runningBytes = 0;
  const limited = parsed.attachments.slice(0, cfg.MAX_ATTACHMENTS_PER_MESSAGE + 5);
  for (const att of limited) {
    const v = evaluateAttachment(att, messageId, cfg, runningBytes);
    verdicts.push(v);
    if (v.accepted) runningBytes += att.content.length;
  }
  if (parsed.attachments.length > cfg.MAX_ATTACHMENTS_PER_MESSAGE) {
    warnings.push({ code: 'attachment_limit', detail: `Only the first ${cfg.MAX_ATTACHMENTS_PER_MESSAGE} attachments were kept.` });
  }
  warnings.push(...attachmentWarnings(verdicts));

  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed.headers)) {
    const lk = k.toLowerCase();
    if (SAFE_HEADERS.includes(lk) || lk.startsWith('x-mailgun-')) safeHeaders[lk] = String(v).slice(0, 500);
  }

  let htmlSanitized: string | null = parsed.htmlBody ? sanitizeEmailHtml(parsed.htmlBody) : null;
  if (!parsed.htmlBody && parsed.textBody) {
    htmlSanitized = `<pre style="white-space:pre-wrap">${escapeHtml(parsed.textBody)}</pre>`;
  }
  const cidMap = new Map<string, string>();
  for (const v of verdicts) {
    if (v.accepted && v.meta.contentId) cidMap.set(v.meta.contentId.toLowerCase(), v.meta.publicId);
    if (v.accepted && v.meta.isInline) cidMap.set(v.meta.filename.toLowerCase(), v.meta.publicId);
  }
  if (htmlSanitized) {
    const secret = cfg.ADMIN_SESSION_SECRET || cfg.CLOUDFLARE_WEBHOOK_SECRET || cfg.IP_HASH_SALT;
    htmlSanitized = rewriteCidImages(htmlSanitized, messagePublicId, targetInbox.publicId, cidMap, secret, targetInbox.expiresAt);
  }

  const message: Message = {
    id: messageId, publicId: messagePublicId, inboxId: targetInbox.id,
    provider: parsed.provider, providerMessageId: parsed.providerMessageId,
    dedupKey: dedupKeyFor(parsed),
    fromAddress: parsed.fromAddress.slice(0, 320), fromName: parsed.fromName?.slice(0, 200) ?? null,
    toAddresses: parsed.toAddresses, ccAddresses: parsed.ccAddresses,
    subject: (parsed.subject || '(no subject)').slice(0, 500),
    textBody: parsed.textBody.slice(0, 200_000),
    htmlBodySanitized: htmlSanitized,
    preview: makePreview(parsed.textBody || parsed.subject),
    headers: safeHeaders, warnings,
    receivedAt: parsed.receivedAt ?? now, readAt: null,
    sizeBytes: parsed.textBody.length + (parsed.htmlBody?.length ?? 0) + runningBytes,
    attachments: verdicts.map((v) => v.meta),
  };

  const contents = new Map<string, Buffer>();
  for (let i = 0; i < verdicts.length; i++) {
    if (verdicts[i]!.accepted) contents.set(verdicts[i]!.meta.id, limited[i]!.content);
  }
  const outcome = await store.insertMessage(message, contents);
  if (outcome === 'duplicate') {
    await store.recordWebhookEvent({ provider: parsed.provider, status: 'duplicate', dedupKey: message.dedupKey, detail: 'Duplicate webhook delivery ignored' });
    return { status: 'duplicate', inboxPublicId: targetInbox.publicId };
  }
  // persist accepted attachment bytes
  for (let i = 0; i < verdicts.length; i++) {
    const v = verdicts[i]!;
    if (v.accepted) await store.putAttachmentContent(v.meta, limited[i]!.content);
  }
  await store.recordWebhookEvent({ provider: parsed.provider, status: 'accepted', dedupKey: message.dedupKey, detail: message.subject.slice(0, 200) });
  const counts = await store.countMessages(targetInbox.id);
  hub?.publish(targetInbox.publicId, 'message.new', {
    messageId: messagePublicId,
    from: message.fromAddress, subject: message.subject, receivedAt: message.receivedAt.toISOString(),
    ...counts,
  });
  return { status: 'accepted', messagePublicId, inboxPublicId: targetInbox.publicId };
}

/**
 * Housekeeping: delete expired inboxes, purge messages past the
 * retention window (default 24h, so storage stays bounded), and prune
 * old webhook/system events. Returns counts for admin reporting.
 */
export async function runCleanup(
  store: Store,
  hub?: SseHub,
  retentionMs = 24 * 3600_000,
): Promise<{ expiredInboxesDeleted: number; messagesPurged: number }> {
  void hub;
  const now = new Date();
  const expired = await store.deleteExpiredInboxes(now);
  const messagesPurged = await store.deleteMessagesOlderThan(new Date(now.getTime() - retentionMs));
  await store.purgeOldEvents(new Date(now.getTime() - 30 * 24 * 3600_000));
  return { expiredInboxesDeleted: expired, messagesPurged };
}
