import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { evaluateAttachment } from '../attachments.js';
import { loadConfig } from '../config.js';
import { SseHub } from '../hub.js';
import { ingestParsed, runCleanup } from '../ingest.js';
import { findExpiredTempMailUids, generateGmailTag, isTempMailRecipient, pollGmailOnce, selectMailboxesToPoll, toDisplayAddress } from '../providers/gmail.js';
import { sanitizeEmailHtml } from '../sanitize.js';
import { MemoryStore } from '../store.js';

interface Harness {
  base: string;
  store: MemoryStore;
  cfg: ReturnType<typeof loadConfig>;
  server: Server;
  close: () => Promise<void>;
}

async function start(overrides: Record<string, string> = {}): Promise<Harness> {
  const cfg = loadConfig({
    NODE_ENV: 'test',
    EMAIL_DOMAINS: 'mail.test',
    MAILGUN_SIGNING_KEY: 'mg-signing-key',
    POSTMARK_INBOUND_PASSWORD: 'pm-pass',
    POSTMARK_INBOUND_USERNAME: 'pm-user',
    CLOUDFLARE_WEBHOOK_SECRET: 'cf-secret',
    ALLOW_LOCAL_WEBHOOK: 'true',
    LOCAL_WEBHOOK_SECRET: 'local-secret',
    ALLOW_DEV_TEST_DELIVERY: 'true',
    ADMIN_TOKEN: 'admin-token-123',
    ADMIN_SESSION_SECRET: 'admin-session-secret',
    IP_HASH_SALT: 'test-salt',
    ...overrides,
  } as any);
  const store = new MemoryStore();
  await store.init();
  const app = createApp({ config: cfg, store, hub: new SseHub() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`, store, cfg, server,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function createInbox(h: Harness, body: Record<string, unknown> = {}) {
  const res = await fetch(`${h.base}/api/inboxes`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { res, json };
}

function authHeaders(token: string) {
  return { 'x-inbox-token': token };
}

function signGeneric(secret: string, body: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return { 'content-type': 'application/json', 'x-timestamp': String(ts), 'x-signature': sig };
}

async function deliverLocal(h: Harness, payload: Record<string, unknown>) {
  const body = JSON.stringify(payload);
  return fetch(`${h.base}/api/webhooks/local`, { method: 'POST', headers: signGeneric('local-secret', body), body });
}

describe('unit: sanitization + attachments', () => {
  it('strips scripts, handlers and javascript: links', () => {
    const out = sanitizeEmailHtml(
      '<p onclick="x()">hi</p><script>alert(1)</script><a href="javascript:alert(1)">bad</a><img src="https://tracker.example/pixel.gif" onerror="x()"><img src="cid:logo1" alt="logo">',
    );
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('tracker.example');
    expect(out).toContain('cid:logo1');
  });

  it('blocks executable attachments and traversal names, enforces size', () => {
    const cfg = loadConfig({ NODE_ENV: 'test' } as any);
    const exe = evaluateAttachment(
      { filename: '../../evil.exe', mimeType: 'application/octet-stream', content: Buffer.from('MZ') },
      'msg1', cfg, 0,
    );
    expect(exe.accepted).toBe(false);
    expect(exe.meta.filename).not.toContain('/');
    expect(exe.meta.filename).not.toContain('..');

    const big = evaluateAttachment(
      { filename: 'big.txt', mimeType: 'text/plain', content: Buffer.alloc(cfg.MAX_ATTACHMENT_BYTES + 1) },
      'msg1', cfg, 0,
    );
    expect(big.accepted).toBe(false);
    expect(big.reason).toMatch(/size/i);

    const ok = evaluateAttachment(
      { filename: 'notes.txt', mimeType: 'text/plain', content: Buffer.from('hello') },
      'msg1', cfg, 0,
    );
    expect(ok.accepted).toBe(true);
  });
});

describe('inbox lifecycle + authorization', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('creates an inbox with a random address and token', async () => {
    const { res, json } = await createInbox(h);
    expect(res.status).toBe(201);
    expect(json.inbox.address).toMatch(/^[a-z0-9]+@mail\.test$/);
    expect(json.accessToken.length).toBeGreaterThanOrEqual(32);
    expect(json.inbox.id).toBeTruthy();
    expect(json.inbox.tokenHash).toBeUndefined();
  });

  it('rejects unsupported domain and invalid TTL', async () => {
    expect((await createInbox(h, { domain: 'evil.com' })).res.status).toBe(400);
    expect((await createInbox(h, { ttlMinutes: 999999 })).res.status).toBe(400);
    expect((await createInbox(h, { ttlMinutes: -5 })).res.status).toBe(400);
  });

  it('never serves one inbox to another token holder (and hides existence)', async () => {
    const a = await createInbox(h);
    const b = await createInbox(h);
    const wrong = await fetch(`${h.base}/api/inboxes/${a.json.inbox.id}`, { headers: authHeaders(b.json.accessToken) });
    expect(wrong.status).toBe(404);
    const noToken = await fetch(`${h.base}/api/inboxes/${a.json.inbox.id}`);
    expect(noToken.status).toBe(404);
    const ok = await fetch(`${h.base}/api/inboxes/${a.json.inbox.id}`, { headers: authHeaders(a.json.accessToken) });
    expect(ok.status).toBe(200);
    // Guessing a different (random) public id is also a plain 404.
    const guessed = await fetch(`${h.base}/api/inboxes/${'0'.repeat(32)}`, { headers: authHeaders(a.json.accessToken) });
    expect(guessed.status).toBe(404);
  });

  it('expires inboxes: 410 after expiry, cleanup deletes data', async () => {
    const { json } = await createInbox(h, { ttlMinutes: 10 });
    const inbox = [...h.store.inboxes.values()].find((i) => i.publicId === json.inbox.id)!;
    inbox.expiresAt = new Date(Date.now() - 1000);
    const res = await fetch(`${h.base}/api/inboxes/${json.inbox.id}`, { headers: authHeaders(json.accessToken) });
    expect(res.status).toBe(410);
    // expired inboxes are reaped lazily on access...
    await new Promise((r) => setTimeout(r, 10));
    expect(h.store.inboxes.has(inbox.id)).toBe(false);
    // ...and in bulk by the cleanup job when never accessed again
    const second = await createInbox(h, { ttlMinutes: 10 });
    const secondInternal = [...h.store.inboxes.values()].find((i) => i.publicId === second.json.inbox.id)!;
    secondInternal.expiresAt = new Date(Date.now() - 1000);
    const deleted = await runCleanup(h.store);
    expect(deleted.expiredInboxesDeleted).toBeGreaterThanOrEqual(1);
    expect(h.store.inboxes.has(secondInternal.id)).toBe(false);
  });
});

describe('webhook ingestion: postmark + dedup + attachments', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  const postmark = (harness: Harness, payload: unknown, auth = true) => fetch(`${harness.base}/api/webhooks/postmark`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(auth ? { authorization: `Basic ${Buffer.from('pm-user:pm-pass').toString('base64')}` } : {}),
    },
    body: JSON.stringify(payload),
  });

  it('rejects bad Postmark credentials', async () => {
    const res = await postmark(h, { From: 'a@b.com', To: 'x@mail.test', Subject: 's' }, false);
    expect(res.status).toBe(401);
  });

  it('delivers, sanitizes, deduplicates and restricts attachments', async () => {
    const { json: created } = await createInbox(h);
    const address = created.inbox.address as string;
    const payload = {
      MessageID: 'pm-12345',
      From: 'Sender <sender@example.com>',
      To: address,
      Subject: 'Your code is 123456',
      TextBody: 'Your verification code is 123456.',
      HtmlBody: '<p>Your <b>code</b> is 123456</p><script>alert(1)</script><img src="https://px.example/t.gif">',
      Attachments: [
        { Name: 'hello.txt', ContentType: 'text/plain', Content: Buffer.from('hello attachment').toString('base64') },
        { Name: 'evil.exe', ContentType: 'application/octet-stream', Content: Buffer.from('MZ').toString('base64') },
      ],
    };
    const res = await postmark(h, payload);
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('accepted');

    // duplicate delivery is acknowledged but stored once
    const dup = await postmark(h, payload);
    expect((await dup.json()).status).toBe('duplicate');

    const list = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages`, { headers: authHeaders(created.accessToken) })).json();
    expect(list.total).toBe(1);
    expect(list.messages[0].subject).toBe('Your code is 123456');

    const full = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages/${list.messages[0].id}`, { headers: authHeaders(created.accessToken) })).json();
    expect(full.message.html).not.toContain('<script');
    expect(full.message.html).not.toContain('px.example');
    const txt = full.message.attachments.find((a: any) => a.filename === 'hello.txt');
    const exe = full.message.attachments.find((a: any) => a.filename === 'evil.exe');
    expect(txt.rejected).toBe(false);
    expect(exe.rejected).toBe(true);

    const dl = await fetch(`${h.base}${txt.downloadUrl}`, { headers: authHeaders(created.accessToken) });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('hello attachment');
    expect(dl.headers.get('content-disposition')).toMatch(/attachment/);

    const dlNoAuth = await fetch(`${h.base}${txt.downloadUrl}`);
    expect(dlNoAuth.status).toBe(404);
  });

  it('serves inline cid images via signed URLs that need no inbox token', async () => {
    const { json: created } = await createInbox(h);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const res = await postmark(h, {
      MessageID: 'pm-inline-1',
      From: 'img@example.com',
      To: created.inbox.address,
      Subject: 'with inline image',
      TextBody: 'see image',
      HtmlBody: '<p>logo:</p><img src="cid:logo1" alt="logo">',
      Attachments: [
        { Name: 'logo.png', ContentType: 'image/png', Content: png.toString('base64'), ContentID: '<logo1>' },
      ],
    });
    expect(res.status).toBe(200);
    const list = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages`, { headers: authHeaders(created.accessToken) })).json();
    const full = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages/${list.messages[0].id}`, { headers: authHeaders(created.accessToken) })).json();
    const m = full.message.html.match(/\/api\/inboxes\/[^"']+/);
    expect(m).toBeTruthy();
    expect(m[0]).toContain('sig=');
    const img = await fetch(`${h.base}${m[0]}`); // no token header — signature only
    expect(img.status).toBe(200);
    expect(Buffer.from(await img.arrayBuffer()).equals(png)).toBe(true);
  });

  it('drops mail for unknown inboxes with 200 (no provider retry loop)', async () => {
    const res = await postmark(h, {
      MessageID: 'pm-unknown-1', From: 'a@b.com', To: 'nobody@mail.test', Subject: 'hi', TextBody: 'x',
    });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('dropped_unknown_inbox');
  });
});

describe('webhook ingestion: mailgun signature + cloudflare/local signing', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('accepts a correctly signed Mailgun route delivery', async () => {
    const { json: created } = await createInbox(h);
    const ts = String(Math.floor(Date.now() / 1000));
    const token = 'tok-abc';
    const signature = createHmac('sha256', 'mg-signing-key').update(`${ts}${token}`).digest('hex');
    const form = new FormData();
    form.set('timestamp', ts); form.set('token', token); form.set('signature', signature);
    form.set('recipient', created.inbox.address);
    form.set('sender', 'sender@example.com');
    form.set('subject', 'Mailgun hello');
    form.set('body-plain', 'Hello via Mailgun route');
    const res = await fetch(`${h.base}/api/webhooks/mailgun`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const list = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages`, { headers: authHeaders(created.accessToken) })).json();
    expect(list.total).toBe(1);
    expect(list.messages[0].subject).toBe('Mailgun hello');
  });

  it('rejects a forged Mailgun signature', async () => {
    const form = new FormData();
    form.set('timestamp', String(Math.floor(Date.now() / 1000)));
    form.set('token', 'tok'); form.set('signature', 'deadbeef'.repeat(8));
    form.set('recipient', 'x@mail.test'); form.set('sender', 'a@b.com'); form.set('subject', 's'); form.set('body-plain', 'x');
    const res = await fetch(`${h.base}/api/webhooks/mailgun`, { method: 'POST', body: form });
    expect(res.status).toBe(401);
  });

  it('verifies generic signatures and rejects replays (stale timestamp)', async () => {
    const { json: created } = await createInbox(h);
    const payload = {
      providerMessageId: 'cf-1', from: 'cf-sender@example.com', to: [created.inbox.address],
      subject: 'Cloudflare routed', text: 'via worker', attachments: [],
    };
    const body = JSON.stringify(payload);
    const ok = await fetch(`${h.base}/api/webhooks/cloudflare`, { method: 'POST', headers: signGeneric('cf-secret', body), body });
    expect(ok.status).toBe(200);

    const staleTs = Math.floor(Date.now() / 1000) - 3600;
    const staleBody = JSON.stringify({ ...payload, providerMessageId: 'cf-2', subject: 'replay' });
    const stale = await fetch(`${h.base}/api/webhooks/cloudflare`, {
      method: 'POST', headers: signGeneric('cf-secret', staleBody, staleTs), body: staleBody,
    });
    expect(stale.status).toBe(401);
  });
});

describe('realtime SSE + dev test delivery', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('pushes message.new over SSE when mail arrives', async () => {
    const { json: created } = await createInbox(h);
    const ctrl = new AbortController();
    const res = await fetch(`${h.base}/api/inboxes/${created.inbox.id}/events`, {
      headers: authHeaders(created.accessToken), signal: ctrl.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const readPromise = (async () => {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let acc = '';
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !acc.includes('message.new')) {
        const { value, done } = await reader.read();
        if (done) break;
        acc += decoder.decode(value);
      }
      return acc;
    })();

    await new Promise((r) => setTimeout(r, 200));
    const delivery = await deliverLocal(h, {
      providerMessageId: 'sse-1', from: 'sse@example.com', to: [created.inbox.address],
      subject: 'Realtime hello', text: 'pushed', attachments: [],
    });
    expect(delivery.status).toBe(200);
    const acc = await readPromise;
    expect(acc).toContain('message.new');
    expect(acc).toContain('Realtime hello');
    ctrl.abort();
  });
});

describe('pagination + all-time counters', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('paginates with cursor and keeps all-time totals after cleanup', async () => {
    const { json: created } = await createInbox(h);
    for (const n of [1, 2]) {
      const body = JSON.stringify({
        providerMessageId: `pg-${n}`, from: 'pg@example.com', to: [created.inbox.address],
        subject: `page ${n}`, text: `body ${n}`, attachments: [],
      });
      const res = await fetch(`${h.base}/api/webhooks/local`, { method: 'POST', headers: signGeneric('local-secret', body), body });
      expect(res.status).toBe(200);
    }
    const page1 = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages?limit=1`, { headers: authHeaders(created.accessToken) })).json();
    expect(page1.messages).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages?limit=1&before=${encodeURIComponent(page1.nextCursor)}`, { headers: authHeaders(created.accessToken) })).json();
    expect(page2.messages).toHaveLength(1);
    expect(page2.messages[0].id).not.toBe(page1.messages[0].id);

    const before = await h.store.stats();
    expect(before.totalInboxes).toBeGreaterThanOrEqual(1);
    expect(before.totalMessages).toBeGreaterThanOrEqual(2);

    // expire + cleanup: retained counts drop, all-time counters persist
    const internal = [...h.store.inboxes.values()].find((i) => i.publicId === created.inbox.id)!;
    internal.expiresAt = new Date(Date.now() - 1000);
    await runCleanup(h.store);
    const after = await h.store.stats();
    expect(after.activeInboxes).toBe(0);
    expect(after.totalInboxes).toBe(before.totalInboxes);
    expect(after.totalMessages).toBe(before.totalMessages);
  });
});

describe('dev test delivery endpoint', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('delivers to the authenticated inbox only', async () => {
    const { json: created } = await createInbox(h);
    const res = await fetch(`${h.base}/api/inboxes/${created.inbox.id}/dev-test-delivery`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders(created.accessToken) },
      body: JSON.stringify({ subject: 'dev hello', text: 'via dev endpoint' }),
    });
    expect(res.status).toBe(200);
    const list = await (await fetch(`${h.base}/api/inboxes/${created.inbox.id}/messages`, { headers: authHeaders(created.accessToken) })).json();
    expect(list.total).toBe(1);
    expect(list.messages[0].subject).toBe('dev hello');

    const noAuth = await fetch(`${h.base}/api/inboxes/${created.inbox.id}/dev-test-delivery`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(noAuth.status).toBe(404);
  });
});

describe('rate limiting', () => {
  let h: Harness;
  beforeAll(async () => { h = await start({ RATE_LIMIT_CREATE_PER_MIN: '2' }); });
  afterAll(async () => { await h.close(); });

  it('returns 429 after the creation budget is exhausted', async () => {
    expect((await createInbox(h)).res.status).toBe(201);
    expect((await createInbox(h)).res.status).toBe(201);
    const third = await createInbox(h);
    expect(third.res.status).toBe(429);
  });
});

describe('admin protection', () => {
  let h: Harness;
  beforeAll(async () => { h = await start(); });
  afterAll(async () => { await h.close(); });

  it('denies stats without auth, accepts the admin token login', async () => {
    expect((await fetch(`${h.base}/api/admin/stats`)).status).toBe(401);
    const bad = await fetch(`${h.base}/api/admin/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'wrong' }),
    });
    expect(bad.status).toBe(401);
    const good = await fetch(`${h.base}/api/admin/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'admin-token-123' }),
    });
    expect(good.status).toBe(200);
    const cookie = good.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('tm_admin=');
    const stats = await fetch(`${h.base}/api/admin/stats`, { headers: { cookie: cookie.split(';')[0]! } });
    expect(stats.status).toBe(200);
    const json = await stats.json();
    expect(json.stats).toHaveProperty('totalInboxes');
    expect(json.providers.mailgun).toBe(true);
  });

  it('runs cleanup via GET cron (Vercel Cron sends GET) with bearer auth', async () => {
    const noAuth = await fetch(`${h.base}/api/cron/cleanup`);
    expect(noAuth.status).toBe(401);
    const ok = await fetch(`${h.base}/api/cron/cleanup`, { headers: { authorization: 'Bearer admin-token-123' } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).ok).toBe(true);
  });
});

describe('gmail plus-addressing (no domain)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await start({ GMAIL_USER: 'operator@gmail.com', GMAIL_APP_PASSWORD: 'app-pass', GMAIL_POLL_ON_READ: 'false' });
  });
  afterAll(async () => { await h.close(); });

  function rawMail(to: string, subject: string, messageId: string): Buffer {
    return Buffer.from([
      'From: Sender <sender@service.example>',
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <${messageId}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Your verification code is 123456.',
    ].join('\r\n'));
  }

  it('serves hardening headers and no-store on API responses', async () => {
    const res = await fetch(`${h.base}/api/config`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-powered-by')).toBeNull();
  });

  it('brand name is fixed in code — a stale APP_NAME env var cannot override it', async () => {
    const h2 = await start({ APP_NAME: 'TempMail' });
    try {
      const res = await fetch(`${h2.base}/api/config`);
      const json = await res.json();
      expect(json.appName).toBe('B0RN3R MA1L');
    } finally {
      await h2.close();
    }
  });

  it('isTempMailRecipient matches generated plus-addresses (legacy +tm and random tags)', () => {
    // Legacy +tm addresses (inboxes generated before randomized tags) still match.
    expect(isTempMailRecipient('operator+tmabc123@gmail.com', 'operator')).toBe(true);
    expect(isTempMailRecipient('op.erator+tmabc123@gmail.com', 'operator')).toBe(true);
    expect(isTempMailRecipient('OPERATOR+TMABCDEFGH@GMAIL.COM', 'operator')).toBe(true);
    // Randomized tags match too.
    expect(isTempMailRecipient('operator+kivorun4821taze@gmail.com', 'operator')).toBe(true);
    expect(isTempMailRecipient('operator@gmail.com', 'operator')).toBe(false);
    expect(isTempMailRecipient('operator+other@gmail.com', 'operator')).toBe(false); // tag too short
    expect(isTempMailRecipient('someone+kivorun4821taze@gmail.com', 'operator')).toBe(false);
    expect(isTempMailRecipient('operator+kivorun4821taze@example.com', 'operator')).toBe(false);
  });

  it('selectMailboxesToPoll reads every folder except the All Mail aggregate view', () => {
    const boxes = [
      { path: 'INBOX' },
      { path: '[Gmail]/Spam', specialUse: '\\Junk' },
      { path: '[Gmail]/Trash', specialUse: '\\Trash' },
      { path: '[Gmail]/All Mail', specialUse: '\\All' },
      { path: '[Gmail]/Sent Mail', specialUse: '\\Sent' },
      { path: 'Work/Temp' },
      { path: '[Gmail]/Important', specialUse: '\\Important' },
      { path: 'Archive/2025' },
    ];
    expect(selectMailboxesToPoll(boxes)).toEqual([
      'INBOX', '[Gmail]/Spam', '[Gmail]/Trash', '[Gmail]/Sent Mail', 'Work/Temp', '[Gmail]/Important', 'Archive/2025',
    ]);
    // Name-based exclusion works even without the special-use flag.
    expect(selectMailboxesToPoll([{ path: 'INBOX' }, { path: '[Gmail]/All Mail' }])).toEqual(['INBOX']);
  });

  it('same message seen in two folders ingests once (dedup across folders)', async () => {
    const { json } = await createInbox(h);
    const address: string = json.inbox.address;
    const raw = rawMail(address, 'same everywhere', 'msg-same@test');
    const ingestOne = (p: Parameters<typeof ingestParsed>[0]) => ingestParsed(p, h.store, h.cfg);
    const r = await pollGmailOnce({
      fetchRaw: async () => [
        { uid: 11, source: raw },
        { uid: 12, source: raw },
      ],
      ingestOne, gmailLocalPart: 'operator', lastUid: 0,
    });
    expect(r).toMatchObject({ fetched: 2, accepted: 1, duplicates: 1 });
  });

  it('findExpiredTempMailUids only flags old temp mail, never real mail', () => {
    const cutoff = new Date('2026-01-02T00:00:00Z');
    const before = new Date('2026-01-01T12:00:00Z');
    const uids = findExpiredTempMailUids([
      { uid: 1, internalDate: before, recipients: ['operator+kivorun4821taze@gmail.com'] }, // old temp -> delete
      { uid: 2, internalDate: before, recipients: ['operator@gmail.com'] }, // old real mail -> keep
      { uid: 3, internalDate: new Date('2026-01-02T01:00:00Z'), recipients: ['operator+kivorun4821taze@gmail.com'] }, // fresh temp -> keep
      { uid: 4, internalDate: before, recipients: ['operator+tmabc1234567@gmail.com'] }, // legacy +tm -> delete
      { uid: 5, internalDate: cutoff, recipients: ['operator+kivorun4821taze@gmail.com'] }, // exactly at cutoff -> keep
      { uid: 6, internalDate: before, recipients: ['someone+tmabc1234567@gmail.com'] }, // other user -> keep
      { uid: 7, internalDate: before, recipients: [] }, // no recipients -> keep
    ], cutoff, 'operator');
    expect(uids).toEqual([1, 4]);
  });

  it('toDisplayAddress shows a generic variant while the backend canonical form stays put', () => {
    const canonical = 'operator+kivorun4821taze@gmail.com';
    const display = toDisplayAddress(canonical, 'seed-1');
    // Deterministic per inbox, deliverable to the same mailbox, same inbox after normalization.
    expect(toDisplayAddress(canonical, 'seed-1')).toBe(display);
    const normalizeLocal = (a: string) => { const i = a.indexOf('@'); return a.slice(0, i).toLowerCase().replace(/\./g, '') + a.slice(i); };
    expect(normalizeLocal(display)).toBe(normalizeLocal(canonical));
    expect(isTempMailRecipient(display, 'operator')).toBe(true);
    // Sane email shape: no leading/trailing/double dots, no dot next to + or @.
    const local = display.slice(0, display.indexOf('@'));
    expect(local.startsWith('.') || local.endsWith('.') || local.includes('..') || local.includes('.+') || local.includes('+.')).toBe(false);
    expect(display.endsWith('@gmail.com')).toBe(true);
    // Non-Gmail / tagless addresses pass through untouched.
    expect(toDisplayAddress('someone@example.com', 'seed')).toBe('someone@example.com');
    expect(toDisplayAddress('operator@gmail.com', 'seed-1')).toBe('operator@gmail.com');
  });

  it('generateGmailTag produces varied random tags that pass the recipient gate', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const tag = generateGmailTag();
      expect(tag).toMatch(/^[a-z0-9]{14,22}$/);
      expect(isTempMailRecipient(`operator+${tag}@gmail.com`, 'operator')).toBe(true);
      seen.add(tag);
    }
    expect(seen.size).toBeGreaterThan(190); // effectively never repeats
  });

  it('config advertises gmail.com with the gmail provider configured', async () => {
    const cfg = await (await fetch(`${h.base}/api/config`)).json();
    expect(cfg.domains).toEqual([{ domain: 'gmail.com', placeholder: false }]);
    expect(cfg.inboundConfigured).toBe(true);
    expect(cfg.providersConfigured).toContain('gmail');
  });

  it('generates plus-addresses; poller ingests matching mail, ignores personal mail, dedups', async () => {
    const { res, json } = await createInbox(h);
    expect(res.status).toBe(201);
    const address: string = json.inbox.address;
    expect(address).toMatch(/^operator\+[0-9a-z]{14,22}@gmail\.com$/);
    // The UI shows/copies a generic-looking variant of the same deliverable address.
    const display: string = json.inbox.displayAddress;
    expect(display.slice(0, display.indexOf('@')).toLowerCase().replace(/\./g, '') + display.slice(display.indexOf('@'))).toBe(address);
    expect(isTempMailRecipient(display, 'operator')).toBe(true);

    const ingestOne = (p: Parameters<typeof ingestParsed>[0]) => ingestParsed(p, h.store, h.cfg);
    const mailRaw = rawMail(address, 'Your code is 123456', 'msg-1@test');
    const personalRaw = rawMail('operator@gmail.com', 'Lunch?', 'msg-2@test');

    const r1 = await pollGmailOnce({
      fetchRaw: async () => [
        { uid: 501, source: mailRaw },
        { uid: 502, source: personalRaw },
      ],
      ingestOne, gmailLocalPart: 'operator', lastUid: 500,
    });
    expect(r1).toMatchObject({ fetched: 2, accepted: 1, ignored: 1, lastUid: 502 });

    const list = await (await fetch(`${h.base}/api/inboxes/${json.inbox.id}/messages`, {
      headers: authHeaders(json.accessToken),
    })).json();
    expect(list.messages).toHaveLength(1);
    expect(list.messages[0].subject).toBe('Your code is 123456');

    // Re-polling the same message must not double-deliver.
    const r2 = await pollGmailOnce({
      fetchRaw: async () => [{ uid: 501, source: mailRaw }],
      ingestOne, gmailLocalPart: 'operator', lastUid: 500,
    });
    expect(r2.accepted).toBe(0);
    expect(r2.duplicates).toBe(1);

    // Gmail ignores dots in the local part: op.erator+tm… still matches.
    const dotted = address.replace('operator', 'op.erator');
    const r3 = await pollGmailOnce({
      fetchRaw: async () => [{ uid: 503, source: rawMail(dotted, 'Second code', 'msg-3@test') }],
      ingestOne, gmailLocalPart: 'operator', lastUid: 502,
    });
    expect(r3.accepted).toBe(1);
  });

  it('retention: mail older than the retention window is purged on read and by cleanup', async () => {
    const { json } = await createInbox(h);
    const address: string = json.inbox.address;
    const base = {
      provider: 'gmail', fromAddress: 'sender@test', fromName: null,
      toAddresses: [address], ccAddresses: [], htmlBody: null, headers: {}, attachments: [],
    };
    const old = await ingestParsed(
      { ...base, providerMessageId: 'ret-old@test', subject: 'ancient', textBody: 'old', receivedAt: new Date(Date.now() - 25 * 3600_000) },
      h.store, h.cfg,
    );
    expect(old.status).toBe('accepted');
    const fresh = await ingestParsed(
      { ...base, providerMessageId: 'ret-new@test', subject: 'fresh', textBody: 'new', receivedAt: new Date() },
      h.store, h.cfg,
    );
    expect(fresh.status).toBe('accepted');

    // Listing the inbox purges the over-age message first.
    const list = await (await fetch(`${h.base}/api/inboxes/${json.inbox.id}/messages`, {
      headers: authHeaders(json.accessToken),
    })).json();
    expect(list.messages.map((m: { subject: string }) => m.subject)).toEqual(['fresh']);
    expect(list.total).toBe(1);

    // The cleanup job reports retention purges too.
    await ingestParsed(
      { ...base, providerMessageId: 'ret-old2@test', subject: 'ancient2', textBody: 'old2', receivedAt: new Date(Date.now() - 26 * 3600_000) },
      h.store, h.cfg,
    );
    const cleanup = await runCleanup(h.store, undefined, h.cfg.messageRetentionMs);
    expect(cleanup.messagesPurged).toBeGreaterThanOrEqual(1);
    const inbox = (await h.store.getInboxByPublicId(json.inbox.id))!;
    expect((await h.store.countMessages(inbox.id)).total).toBe(1);
  });

  it('admin gmail-poll: 401 unauthenticated, 400 when gmail not configured', async () => {
    expect((await fetch(`${h.base}/api/admin/gmail-poll`, { method: 'POST' })).status).toBe(401);
    const plain = await start({ GMAIL_USER: '', GMAIL_APP_PASSWORD: '' });
    try {
      const login = await fetch(`${plain.base}/api/admin/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'admin-token-123' }),
      });
      expect(login.status).toBe(200);
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
      const res = await fetch(`${plain.base}/api/admin/gmail-poll`, { method: 'POST', headers: { cookie } });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('gmail_not_configured');
    } finally {
      await plain.close();
    }
  });

  it('gmail-poll cron: 401 without auth, 400 when gmail not configured', async () => {
    expect((await fetch(`${h.base}/api/cron/gmail-poll`)).status).toBe(401);
    const plain = await start({ GMAIL_USER: '', GMAIL_APP_PASSWORD: '' });
    try {
      const res = await fetch(`${plain.base}/api/cron/gmail-poll`, {
        headers: { authorization: 'Bearer admin-token-123' },
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe('gmail_not_configured');
    } finally {
      await plain.close();
    }
  });
});
