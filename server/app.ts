import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { inboundConfigured, isPlaceholderDomain, type LoadedConfig } from './config.js';
import { SseHub } from './hub.js';
import { ingestParsed, runCleanup } from './ingest.js';
import { mailgunToParsed, parseMultipart, verifyMailgunSignature } from './providers/mailgun.js';
import { generateGmailTag, pollGmail, toDisplayAddress } from './providers/gmail.js';
import { genericPayloadSchema, genericToParsed, verifyGenericSignature } from './providers/generic.js';
import { postmarkToParsed, verifyPostmarkAuth } from './providers/postmark.js';
import { clientIp, RateLimiter, rateLimitMiddleware } from './rateLimit.js';
import {
  generateLocalPart, hashIp, hashToken, newId, newPublicId, randomToken,
  signAdminSession, timingSafeStringEqual, verifyAdminSession, verifyTokenHash,
} from './security.js';
import type { Store } from './store.js';
import type { Inbox } from './types.js';

export interface AppDeps {
  config: LoadedConfig;
  store: Store;
  hub: SseHub;
}

declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
      inbox?: Inbox;
    }
  }
}

const err = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ error: { code, message } });

export function inlineUrlSecret(cfg: LoadedConfig): string {
  return cfg.ADMIN_SESSION_SECRET || cfg.CLOUDFLARE_WEBHOOK_SECRET || cfg.IP_HASH_SALT;
}

export function signInlineDownload(cfg: LoadedConfig, inboxPublicId: string, msgPublicId: string, attPublicId: string, expEpochSec: number): string {
  return crypto.createHmac('sha256', inlineUrlSecret(cfg))
    .update(`${inboxPublicId}.${msgPublicId}.${attPublicId}.${expEpochSec}`)
    .digest('hex');
}

export function createApp({ config: cfg, store, hub }: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);

  // ---- security headers -------------------------------------------------
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (cfg.isProduction) {
      res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    }
    if (req.path.startsWith('/api/')) {
      // Authenticated API responses must never sit in a shared cache.
      // (The SSE route overrides this with its own Cache-Control.)
      res.setHeader('Cache-Control', 'no-store');
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    next();
  });

  // ---- CORS (allowlist only; same-origin needs no CORS) -----------------
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && cfg.corsOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Inbox-Token, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') return res.status(204).end();
    }
    return next();
  });

  // ---- raw body capture for signed webhooks (not multipart) -------------
  app.use('/api/webhooks', (req, res, next) => {
    const ct = req.headers['content-type'] ?? '';
    if (ct.includes('multipart/form-data')) return next();
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 32 * 1024 * 1024) { res.status(413).json({ error: { code: 'too_large', message: 'Payload too large' } }); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { req.rawBody = Buffer.concat(chunks); next(); });
    req.on('error', next);
  });
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req, res, next) => {
    // Webhook routes already consumed the stream into req.rawBody above.
    if (req.rawBody) return next();
    return jsonParser(req, res, next);
  });

  const recordRateLimit = (key: string) => { void store.recordSystemEvent('rate_limit', key.split(':')[0] ?? key); };
  const limiter = new RateLimiter(recordRateLimit);
  const createLimiter = rateLimitMiddleware(limiter, 'create-inbox', cfg.RATE_LIMIT_CREATE_PER_MIN);
  const apiLimiter = rateLimitMiddleware(limiter, 'api', cfg.RATE_LIMIT_API_PER_MIN);

  // ---- helpers ----------------------------------------------------------
  const publicInbox = (inbox: Inbox) => ({
    id: inbox.publicId,
    address: inbox.address,
    // What the UI shows/copies: a generic-looking variant of the same
    // deliverable address. The canonical `address` above is what the
    // backend stores and matches mail against.
    displayAddress: toDisplayAddress(inbox.address, inbox.publicId),
    domain: inbox.domain,
    createdAt: inbox.createdAt.toISOString(),
    expiresAt: inbox.expiresAt.toISOString(),
  });

  async function requireInbox(req: Request, res: Response, next: NextFunction) {
    const publicId = req.params.inboxId as string;
    const token = (req.headers['x-inbox-token'] as string | undefined)
      ?? (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined);
    const inbox = publicId ? await store.getInboxByPublicId(publicId) : null;
    // Same response for missing inbox and bad token: no enumeration oracle.
    if (!inbox || !token || !verifyTokenHash(token, inbox.tokenHash)) {
      return err(res, 404, 'not_found', 'Inbox not found.');
    }
    if (inbox.expiresAt <= new Date()) {
      void store.deleteInbox(inbox.id).catch(() => {});
      return err(res, 410, 'inbox_expired', 'This inbox has expired and its messages were deleted.');
    }
    req.inbox = inbox;
    return next();
  }

  const adminSecret = () => cfg.ADMIN_SESSION_SECRET || cfg.ADMIN_TOKEN || '';
  function isAdmin(req: Request): boolean {
    if (!cfg.ADMIN_TOKEN) return false;
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
    if (bearer && timingSafeStringEqual(bearer, cfg.ADMIN_TOKEN)) return true;
    const cookieVal = (req.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((c) => c.startsWith('tm_admin='))
      ?.slice('tm_admin='.length);
    return Boolean(cookieVal && adminSecret() && verifyAdminSession(adminSecret(), decodeURIComponent(cookieVal)));
  }
  function requireAdmin(req: Request, res: Response, next: NextFunction) {
    if (!cfg.ADMIN_TOKEN) return err(res, 503, 'admin_disabled', 'Admin API is not configured (ADMIN_TOKEN is unset).');
    if (!isAdmin(req)) return err(res, 401, 'unauthorized', 'Admin authentication required.');
    return next();
  }

  // Retention housekeeping: mail older than MESSAGE_RETENTION_HOURS is
  // purged on inbox reads so storage stays bounded even between
  // scheduled cleanups. Cheap indexed delete; failures never break reads.
  const purgeOldMail = async (): Promise<void> => {
    try {
      await store.deleteMessagesOlderThan(new Date(Date.now() - cfg.messageRetentionMs));
    } catch {
      // best-effort housekeeping only
    }
  };

  // Poll-on-read: serverless has no long-lived timer to poll Gmail
  // IMAP, and external schedules can lag. So when an inbox is read,
  // first (throttled to once per 20s per instance, single-flight
  // inside pollGmail, time-boxed to 4s) check Gmail for new mail.
  // The SPA refreshes every ~20s, so mail appears promptly while
  // viewing; scheduled pings remain a background backstop.
  let lastReadPollAt = 0;
  const pollGmailOnRead = async (): Promise<void> => {
    if (!cfg.providers.gmail || !cfg.GMAIL_POLL_ON_READ) return;
    const now = Date.now();
    if (now - lastReadPollAt < 20_000) return;
    lastReadPollAt = now;
    try {
      const r = await Promise.race([
        pollGmail(cfg, store, hub),
        new Promise<null>((resolve) => { setTimeout(() => resolve(null), 4_000); }),
      ]);
      if (r && r.fetched > 0) {
        await store.recordSystemEvent('gmail_poll', `read fetched=${r.fetched} accepted=${r.accepted} duplicates=${r.duplicates} dropped=${r.dropped} ignored=${r.ignored} gmailDeleted=${r.gmailDeleted}`);
      }
    } catch {
      // best-effort: reads must not fail because Gmail did
    }
  };

  const ttlSchema = z.number().int().positive().optional();
  function validateTtl(ttl: number | undefined): number | null {
    const minutes = ttl ?? cfg.DEFAULT_TTL_MINUTES;
    if (!cfg.allowedTtlMinutes.includes(minutes) && minutes > cfg.MAX_TTL_MINUTES) return null;
    if (minutes <= 0 || minutes > cfg.MAX_TTL_MINUTES) return null;
    return minutes;
  }

  // ---- public endpoints -------------------------------------------------
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      store: store.kind,
      inboundConfigured: inboundConfigured(cfg),
      providers: cfg.providers,
      domains: cfg.domains,
      placeholderDomain: cfg.domains.some(isPlaceholderDomain),
      time: new Date().toISOString(),
    });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      appName: cfg.APP_NAME,
      domains: cfg.domains.map((d) => ({ domain: d, placeholder: isPlaceholderDomain(d) })),
      allowedTtlMinutes: cfg.allowedTtlMinutes,
      defaultTtlMinutes: cfg.DEFAULT_TTL_MINUTES,
      maxTtlMinutes: cfg.MAX_TTL_MINUTES,
      messageRetentionHours: cfg.MESSAGE_RETENTION_HOURS,
      inboundConfigured: inboundConfigured(cfg),
      providersConfigured: Object.entries(cfg.providers).filter(([, v]) => v).map(([k]) => k),
      devTestDelivery: cfg.ALLOW_DEV_TEST_DELIVERY && !cfg.isProduction,
      limits: {
        maxAttachmentBytes: cfg.MAX_ATTACHMENT_BYTES,
        maxAttachmentsPerMessage: cfg.MAX_ATTACHMENTS_PER_MESSAGE,
      },
    });
  });

  // ---- inbox lifecycle --------------------------------------------------
  const createInboxSchema = z.object({
    domain: z.string().max(253).optional(),
    ttlMinutes: ttlSchema,
  }).strict();

  app.post('/api/inboxes', createLimiter, apiLimiter, async (req, res, next) => {
    try {
      const parsed = createInboxSchema.safeParse(req.body ?? {});
      if (!parsed.success) return err(res, 400, 'validation_error', 'Invalid request body.');
      const domain = (parsed.data.domain ?? cfg.domains[0]!).toLowerCase();
      if (!cfg.domains.includes(domain)) return err(res, 400, 'validation_error', 'Unsupported domain.');
      const ttl = validateTtl(parsed.data.ttlMinutes);
      if (ttl === null) return err(res, 400, 'validation_error', `TTL must be between 1 and ${cfg.MAX_TTL_MINUTES} minutes.`);
      const now = new Date();
      const token = randomToken(32);
      for (let attempt = 0; attempt < 12; attempt++) {
        // Gmail mode: random plus-address on the operator's Gmail (no
        // domain needed). The poller pattern-matches <user>+<tag>.
        const localPart = cfg.providers.gmail
          ? `${cfg.gmailLocalPart}+${generateGmailTag()}`
          : generateLocalPart();
        const inbox: Inbox = {
          id: newId(), publicId: newPublicId(),
          address: `${localPart}@${domain}`, localPart, domain,
          tokenHash: hashToken(token),
          createdAt: now, expiresAt: new Date(now.getTime() + ttl * 60_000),
          createdIpHash: hashIp(clientIp(req), cfg.IP_HASH_SALT),
        };
        if (await store.createInbox(inbox)) {
          return res.status(201).json({ inbox: publicInbox(inbox), accessToken: token });
        }
      }
      return err(res, 500, 'address_collision', 'Could not allocate a unique address. Please try again.');
    } catch (e) { return next(e); }
  });

  app.get('/api/inboxes/:inboxId', requireInbox, async (req, res, next) => {
    try {
      await pollGmailOnRead();
      await purgeOldMail();
      const counts = await store.countMessages(req.inbox!.id);
      return res.json({ inbox: publicInbox(req.inbox!), ...counts });
    } catch (e) { return next(e); }
  });

  app.post('/api/inboxes/:inboxId/renew', requireInbox, async (req, res, next) => {
    try {
      const parsed = z.object({ ttlMinutes: ttlSchema }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return err(res, 400, 'validation_error', 'Invalid request body.');
      const ttl = validateTtl(parsed.data.ttlMinutes);
      if (ttl === null) return err(res, 400, 'validation_error', 'Invalid TTL.');
      const now = new Date();
      const base = Math.max(req.inbox!.expiresAt.getTime(), now.getTime());
      const newExpiry = new Date(Math.min(base + ttl * 60_000, now.getTime() + cfg.MAX_TTL_MINUTES * 60_000));
      await store.updateInboxExpiry(req.inbox!.id, newExpiry);
      hub.publish(req.inbox!.publicId, 'inbox.renewed', { expiresAt: newExpiry.toISOString() });
      return res.json({ inbox: { ...publicInbox(req.inbox!), expiresAt: newExpiry.toISOString() } });
    } catch (e) { return next(e); }
  });

  app.delete('/api/inboxes/:inboxId', requireInbox, async (req, res, next) => {
    try {
      await store.deleteInbox(req.inbox!.id);
      hub.publish(req.inbox!.publicId, 'inbox.deleted', {});
      return res.status(204).end();
    } catch (e) { return next(e); }
  });

  // ---- messages ---------------------------------------------------------
  app.get('/api/inboxes/:inboxId/messages', requireInbox, async (req, res, next) => {
    try {
      await pollGmailOnRead();
      await purgeOldMail();
      const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? '30'), 10) || 30, 1), 100);
      const beforeRaw = typeof req.query.before === 'string' ? new Date(req.query.before) : undefined;
      const before = beforeRaw && !Number.isNaN(beforeRaw.getTime()) ? beforeRaw : undefined;
      const messages = await store.listMessageSummaries(req.inbox!.id, limit, before);
      const counts = await store.countMessages(req.inbox!.id);
      return res.json({
        messages: messages.map((m) => ({
          id: m.publicId, from: m.fromAddress, fromName: m.fromName,
          to: m.toAddresses, subject: m.subject, preview: m.preview,
          receivedAt: m.receivedAt.toISOString(), read: Boolean(m.readAt),
          hasAttachments: m.attachmentCount > 0, attachmentNames: m.attachmentNames,
          warnings: m.warnings,
        })),
        ...counts,
        nextCursor: messages.length === limit ? messages[messages.length - 1]!.receivedAt.toISOString() : null,
      });
    } catch (e) { return next(e); }
  });

  app.get('/api/inboxes/:inboxId/messages/:messageId', requireInbox, async (req, res, next) => {
    try {
      const m = await store.getMessage(req.inbox!.id, req.params.messageId as string);
      if (!m) return err(res, 404, 'not_found', 'Message not found.');
      return res.json({
        message: {
          id: m.publicId, from: m.fromAddress, fromName: m.fromName,
          to: m.toAddresses, cc: m.ccAddresses, subject: m.subject,
          text: m.textBody, html: m.htmlBodySanitized,
          receivedAt: m.receivedAt.toISOString(), read: Boolean(m.readAt),
          warnings: m.warnings,
          attachments: m.attachments.map((a) => ({
            id: a.publicId, filename: a.filename, mimeType: a.mimeType, size: a.size,
            rejected: a.rejected, rejectReason: a.rejectReason,
            downloadUrl: a.rejected ? null : `/api/inboxes/${req.inbox!.publicId}/messages/${m.publicId}/attachments/${a.publicId}/download`,
          })),
        },
      });
    } catch (e) { return next(e); }
  });

  app.post('/api/inboxes/:inboxId/messages/:messageId/read', requireInbox, async (req, res, next) => {
    try {
      const parsed = z.object({ read: z.boolean().default(true) }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return err(res, 400, 'validation_error', 'Invalid request body.');
      const m = await store.markMessageRead(req.inbox!.id, req.params.messageId as string, parsed.data.read);
      if (!m) return err(res, 404, 'not_found', 'Message not found.');
      const counts = await store.countMessages(req.inbox!.id);
      hub.publish(req.inbox!.publicId, 'message.read', { messageId: m.publicId, ...counts });
      return res.json({ read: Boolean(m.readAt), ...counts });
    } catch (e) { return next(e); }
  });

  app.delete('/api/inboxes/:inboxId/messages/:messageId', requireInbox, async (req, res, next) => {
    try {
      const m = await store.deleteMessage(req.inbox!.id, req.params.messageId as string);
      if (!m) return err(res, 404, 'not_found', 'Message not found.');
      const counts = await store.countMessages(req.inbox!.id);
      hub.publish(req.inbox!.publicId, 'message.deleted', { messageId: m.publicId, ...counts });
      return res.status(204).end();
    } catch (e) { return next(e); }
  });

  app.delete('/api/inboxes/:inboxId/messages', requireInbox, async (req, res, next) => {
    try {
      await store.clearInboxMessages(req.inbox!.id);
      hub.publish(req.inbox!.publicId, 'inbox.cleared', {});
      return res.status(204).end();
    } catch (e) { return next(e); }
  });

  app.get('/api/inboxes/:inboxId/messages/:messageId/attachments/:attachmentId/download', async (req, res, next) => {
    try {
      const inbox = await store.getInboxByPublicId(req.params.inboxId as string);
      if (!inbox) return err(res, 404, 'not_found', 'Not found.');
      const token = (req.headers['x-inbox-token'] as string | undefined)
        ?? (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined);
      const sig = typeof req.query.sig === 'string' ? req.query.sig : undefined;
      const exp = typeof req.query.exp === 'string' ? Number.parseInt(req.query.exp, 10) : NaN;
      let authed = Boolean(token && verifyTokenHash(token, inbox.tokenHash));
      if (!authed && sig && Number.isFinite(exp) && exp > Date.now() / 1000) {
        const expected = signInlineDownload(cfg, inbox.publicId, req.params.messageId as string, req.params.attachmentId as string, exp);
        authed = timingSafeStringEqual(expected, sig);
      }
      if (!authed) return err(res, 404, 'not_found', 'Not found.');
      if (inbox.expiresAt <= new Date()) return err(res, 410, 'inbox_expired', 'This inbox has expired.');
      const m = await store.getMessage(inbox.id, req.params.messageId as string);
      const att = m?.attachments.find((a) => a.publicId === req.params.attachmentId);
      if (!m || !att || att.rejected) return err(res, 404, 'not_found', 'Attachment not found.');
      const content = await store.getAttachmentContent(att);
      if (!content) return err(res, 404, 'not_found', 'Attachment not found.');
      res.setHeader('Content-Type', att.mimeType);
      res.setHeader('Content-Length', String(content.length));
      res.setHeader('Content-Disposition', `attachment; filename="${att.filename.replaceAll('"', '')}"`);
      // Downloads are always attachments, never inline HTML/script execution.
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.send(content);
    } catch (e) { return next(e); }
  });

  // ---- realtime (SSE over fetch, so the token travels in a header) ------
  app.get('/api/inboxes/:inboxId/events', requireInbox, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(`event: ready\ndata: ${JSON.stringify({ inboxId: req.inbox!.publicId })}\n\n`);
    hub.add(req.inbox!.publicId, res);
  });

  // ---- inbound webhooks ---------------------------------------------------
  async function handleParsed(parsed: Awaited<ReturnType<typeof genericToParsed>>, res: Response) {
    const result = await ingestParsed(parsed, store, cfg, hub);
    return res.json({ ok: true, status: result.status });
  }

  app.post('/api/webhooks/mailgun', async (req, res, next) => {
    try {
      if (!cfg.providers.mailgun) return err(res, 503, 'provider_not_configured', 'Mailgun inbound is not configured.');
      const form = await parseMultipart(req);
      const { timestamp = '', token = '', signature = '' } = form.fields;
      if (!verifyMailgunSignature(cfg.MAILGUN_SIGNING_KEY!, timestamp, token, signature)) {
        await store.recordWebhookEvent({ provider: 'mailgun', status: 'rejected_signature', dedupKey: null, detail: 'Invalid Mailgun signature' });
        return err(res, 401, 'invalid_signature', 'Invalid signature.');
      }
      const parsed = await mailgunToParsed(form);
      return await handleParsed(parsed, res);
    } catch (e: any) {
      if (e?.name === 'ZodError') return err(res, 400, 'validation_error', 'Malformed webhook payload.');
      return next(e);
    }
  });

  app.post('/api/webhooks/postmark', async (req, res, next) => {
    try {
      if (!cfg.providers.postmark) return err(res, 503, 'provider_not_configured', 'Postmark inbound is not configured.');
      const ok = verifyPostmarkAuth(req.headers.authorization, req.headers['x-webhook-secret'] as string | undefined, {
        username: cfg.POSTMARK_INBOUND_USERNAME, password: cfg.POSTMARK_INBOUND_PASSWORD, secret: cfg.POSTMARK_WEBHOOK_SECRET,
      });
      if (!ok) {
        await store.recordWebhookEvent({ provider: 'postmark', status: 'rejected_signature', dedupKey: null, detail: 'Failed Postmark inbound auth' });
        return err(res, 401, 'invalid_signature', 'Invalid credentials.');
      }
      const body = req.rawBody ? JSON.parse(req.rawBody.toString('utf8')) : req.body;
      return await handleParsed(postmarkToParsed(body), res);
    } catch (e: any) {
      if (e?.name === 'ZodError') return err(res, 400, 'validation_error', 'Malformed webhook payload.');
      return next(e);
    }
  });

  const signedJsonRoute = (providerName: string, secret: string | undefined, enabled: boolean) =>
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        if (!enabled || !secret) return err(res, 503, 'provider_not_configured', 'Provider is not configured.');
        const ts = req.headers['x-timestamp'] as string | undefined;
        const sig = req.headers['x-signature'] as string | undefined;
        if (!req.rawBody || !verifyGenericSignature(secret, ts, sig, req.rawBody)) {
          await store.recordWebhookEvent({ provider: providerName, status: 'rejected_signature', dedupKey: null, detail: 'Invalid signed-webhook signature or stale timestamp' });
          return err(res, 401, 'invalid_signature', 'Invalid signature.');
        }
        const parsedCheck = genericPayloadSchema.safeParse(JSON.parse(req.rawBody.toString('utf8')));
        if (!parsedCheck.success) return err(res, 400, 'validation_error', 'Malformed webhook payload.');
        return await handleParsed(genericToParsed(parsedCheck.data, providerName), res);
      } catch (e) { return next(e); }
    };

  app.post('/api/webhooks/cloudflare', signedJsonRoute('cloudflare', cfg.CLOUDFLARE_WEBHOOK_SECRET, cfg.providers.cloudflare));
  app.post('/api/webhooks/local', signedJsonRoute('local', cfg.LOCAL_WEBHOOK_SECRET, cfg.providers.local));

  // Generic alias so SES forwarders etc. can target one stable URL.
  app.post('/api/webhooks/generic', signedJsonRoute('generic', cfg.CLOUDFLARE_WEBHOOK_SECRET, cfg.providers.cloudflare));

  // ---- dev-only test delivery (never in production) -----------------------
  app.post('/api/inboxes/:inboxId/dev-test-delivery', requireInbox, async (req, res, next) => {
    try {
      if (!cfg.ALLOW_DEV_TEST_DELIVERY || cfg.isProduction) return err(res, 404, 'not_found', 'Not found.');
      const parsed = z.object({
        subject: z.string().max(300).optional(),
        text: z.string().max(10000).optional(),
      }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return err(res, 400, 'validation_error', 'Invalid request body.');
      const result = await ingestParsed({
        provider: 'dev-test',
        providerMessageId: `dev-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
        fromAddress: 'dev-sender@example.com', fromName: 'Dev test sender',
        toAddresses: [req.inbox!.address], ccAddresses: [],
        subject: parsed.data.subject ?? '[Dev test] Hello from B0RN3R MA1L dev delivery',
        textBody: parsed.data.text ?? 'This message was delivered through the dev-only test endpoint (ALLOW_DEV_TEST_DELIVERY=true). In production, mail arrives via your configured inbound provider webhook.',
        htmlBody: null, headers: {}, attachments: [],
      }, store, cfg, hub);
      return res.json({ ok: true, status: result.status });
    } catch (e) { return next(e); }
  });

  // ---- admin ----------------------------------------------------------------
  app.post('/api/admin/login', async (req, res, next) => {
    try {
      if (!cfg.ADMIN_TOKEN) return err(res, 503, 'admin_disabled', 'Admin API is not configured (ADMIN_TOKEN is unset).');
      const parsed = z.object({ token: z.string().min(1).max(500) }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return err(res, 400, 'validation_error', 'Invalid request body.');
      if (!timingSafeStringEqual(parsed.data.token, cfg.ADMIN_TOKEN)) {
        await store.recordSystemEvent('admin_login_failed', clientIp(req));
        return err(res, 401, 'unauthorized', 'Invalid admin token.');
      }
      const session = signAdminSession(adminSecret());
      res.setHeader('Set-Cookie', `tm_admin=${encodeURIComponent(session)}; HttpOnly; Path=/api/admin; Max-Age=43200; SameSite=Strict${cfg.isProduction ? '; Secure' : ''}`);
      return res.json({ ok: true });
    } catch (e) { return next(e); }
  });

  app.post('/api/admin/logout', (_req, res) => {
    res.setHeader('Set-Cookie', `tm_admin=; HttpOnly; Path=/api/admin; Max-Age=0; SameSite=Strict${cfg.isProduction ? '; Secure' : ''}`);
    return res.json({ ok: true });
  });

  app.get('/api/admin/stats', requireAdmin, async (_req, res, next) => {
    try {
      const stats = await store.stats();
      return res.json({
        stats: {
          ...stats,
          recentWebhookEvents: stats.recentWebhookEvents.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
          recentSystemEvents: stats.recentSystemEvents.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
        },
        providers: cfg.providers,
        inboundConfigured: inboundConfigured(cfg),
        domains: cfg.domains.map((d) => ({ domain: d, placeholder: isPlaceholderDomain(d) })),
        store: store.kind,
        appName: cfg.APP_NAME,
      });
    } catch (e) { return next(e); }
  });

  app.post('/api/admin/cleanup', requireAdmin, async (_req, res, next) => {
    try {
      const { expiredInboxesDeleted, messagesPurged } = await runCleanup(store, hub, cfg.messageRetentionMs);
      await store.recordSystemEvent('manual_cleanup', `deleted=${expiredInboxesDeleted} purged=${messagesPurged}`);
      return res.json({ ok: true, expiredInboxesDeleted, messagesPurged });
    } catch (e) { return next(e); }
  });

  // Manual Gmail poll from the admin UI (same poller as /api/cron/gmail-poll,
  // but authenticated with the admin session instead of the cron bearer).
  app.post('/api/admin/gmail-poll', requireAdmin, async (_req, res, next) => {
    try {
      if (!cfg.providers.gmail) {
        return err(res, 400, 'gmail_not_configured', 'Gmail plus-addressing is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD.');
      }
      const result = await pollGmail(cfg, store, hub);
      await store.recordSystemEvent('gmail_poll', `manual fetched=${result.fetched} accepted=${result.accepted} duplicates=${result.duplicates} dropped=${result.dropped} ignored=${result.ignored} gmailDeleted=${result.gmailDeleted}`);
      return res.json({ ok: true, ...result });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'unknown error';
      await store.recordSystemEvent('gmail_poll_failed', msg.slice(0, 300)).catch(() => undefined);
      return err(res, 502, 'gmail_poll_failed', `Gmail check failed: ${msg.slice(0, 200)}`);
    }
  });

  // Vercel Cron (GET only, with CRON_SECRET bearer) and external schedulers
  // (POST) both hit this. Auth-gated either way.
  app.all('/api/cron/cleanup', async (req, res, next) => {
    try {
      const expected = cfg.CRON_SECRET || cfg.ADMIN_TOKEN;
      const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
      if (!expected || !bearer || !timingSafeStringEqual(bearer, expected)) {
        return err(res, 401, 'unauthorized', 'Unauthorized.');
      }
      const { expiredInboxesDeleted, messagesPurged } = await runCleanup(store, hub, cfg.messageRetentionMs);
      return res.json({ ok: true, expiredInboxesDeleted, messagesPurged });
    } catch (e) { return next(e); }
  });

  // Gmail plus-addressing poll. Long-lived hosts poll on a timer
  // (server/index.ts); on Vercel, point an external cron (e.g. cron-job.org,
  // every minute) at this endpoint with the CRON_SECRET bearer — Vercel's
  // own Hobby cron only runs daily. Auth-gated either way.
  app.all('/api/cron/gmail-poll', async (req, res, next) => {
    try {
      const expected = cfg.CRON_SECRET || cfg.ADMIN_TOKEN;
      const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
      if (!expected || !bearer || !timingSafeStringEqual(bearer, expected)) {
        return err(res, 401, 'unauthorized', 'Unauthorized.');
      }
      if (!cfg.providers.gmail) {
        return err(res, 400, 'gmail_not_configured', 'Gmail plus-addressing is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD.');
      }
      try {
        const result = await pollGmail(cfg, store, hub);
        await store.recordSystemEvent('gmail_poll', `fetched=${result.fetched} accepted=${result.accepted} duplicates=${result.duplicates} dropped=${result.dropped} ignored=${result.ignored} gmailDeleted=${result.gmailDeleted}`);
        return res.json({ ok: true, ...result });
      } catch (e) {
        await store.recordSystemEvent('gmail_poll_failed', e instanceof Error ? e.message.slice(0, 300) : 'unknown error').catch(() => undefined);
        return next(e);
      }
    } catch (e) { return next(e); }
  });

  // ---- static frontend + SPA fallback ---------------------------------------
  const distDir = path.resolve(process.cwd(), 'dist');
  const indexHtml = path.join(distDir, 'index.html');
  if (cfg.SERVE_STATIC && fs.existsSync(indexHtml)) {
    app.use(express.static(distDir, { index: false }));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      return res.sendFile(indexHtml);
    });
  }

  app.use('/api', (_req, res) => err(res, 404, 'not_found', 'Endpoint not found.'));

  // ---- error handler (never leak internals) ----------------------------------
  app.use((e: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = e instanceof Error ? e.message : 'Unknown error';
    if (message.includes('Unexpected token') || message.includes('JSON')) {
      return err(res, 400, 'validation_error', 'Malformed JSON body.');
    }
    console.error('[tempmail] unhandled error:', message);
    if (res.headersSent) return;
    return err(res, 500, 'internal_error', 'Something went wrong. Please try again.');
  });

  return app;
}
