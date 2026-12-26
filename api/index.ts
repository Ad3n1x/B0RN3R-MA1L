/**
 * Vercel serverless entry point. The same Express app used by the long-lived
 * Node server (server/index.ts) is exposed as a serverless handler.
 *
 * All imports of server modules are lazy (dynamic, inside the handler) so
 * that any load/setup failure in the Vercel runtime is caught and logged
 * with a proper JSON 500 instead of an opaque platform error. Append
 * `?probe=html` to any /api URL for an operator diagnostics page (setup
 * steps, store kind, init result, env var hosts — no secrets).
 *
 * Notes for serverless deployments:
 * - PostgreSQL (Supabase) is required — the in-memory store would not persist
 *   between invocations. Set DATABASE_URL.
 * - SSE streaming is unavailable on Vercel; the frontend automatically falls
 *   back to polling. Use Render/a long-lived host for realtime push.
 * - Expiry cleanup runs lazily on inbox access, via /api/admin/cleanup, and
 *   via the Vercel Cron job configured in vercel.json (/api/cron/cleanup).
 * - Schema init is raced against a short timeout so a slow/unreachable
 *   database never stalls non-DB routes (health/config). The schema SQL is
 *   idempotent and also applied via migrations.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

type AnyApp = (req: IncomingMessage, res: ServerResponse) => void;

interface SetupResult {
  app: AnyApp;
  storeKind: string;
  dbHost: string;
  domains: string[];
  initState: string;
  gmailConfigured: boolean;
  gmailLocalPart: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __tempmailSetup: Promise<SetupResult> | undefined;
}

const steps: string[] = [];

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

function dbHostOf(): string {
  try {
    return new URL(process.env.DATABASE_URL ?? '').host || '(unset)';
  } catch {
    return '(unparseable)';
  }
}

async function setup(): Promise<SetupResult> {
  steps.push('import server/app.js …');
  const { createApp } = await import('../server/app.js');
  steps.push('import server/config.js …');
  const { loadConfig } = await import('../server/config.js');
  steps.push('import server/hub.js …');
  const { SseHub } = await import('../server/hub.js');
  steps.push('import server/store.js + pgStore.js …');
  const { MemoryStore } = await import('../server/store.js');
  const { PgStore } = await import('../server/pgStore.js');
  steps.push('imports OK; building config/app …');

  const cfg = loadConfig();
  const store = cfg.DATABASE_URL ? new PgStore(cfg.DATABASE_URL) : new MemoryStore();
  if (!cfg.DATABASE_URL) {
    console.warn('[tempmail] DATABASE_URL not set on serverless entry — in-memory store (non-persistent)');
  }
  const app = createApp({ config: cfg, store, hub: new SseHub() });
  steps.push(`app created (store=${store.kind}); racing schema init (8s) …`);

  let initState = 'ok';
  const initPromise = store.init().then(
    () => { initState = 'ok'; },
    (e) => { initState = `failed: ${e instanceof Error ? e.message : String(e)}`; },
  );
  await Promise.race([
    initPromise,
    new Promise<void>((resolve) => setTimeout(() => { if (initState === 'ok') initState = 'timeout-still-running'; resolve(); }, 8000)),
  ]);
  steps.push(`init: ${initState}`);

  return {
    app: app as unknown as AnyApp,
    storeKind: store.kind,
    dbHost: dbHostOf(),
    domains: cfg.domains,
    initState,
    gmailConfigured: cfg.providers.gmail,
    gmailLocalPart: cfg.gmailLocalPart,
  };
}

function getSetup(): Promise<SetupResult> {
  if (!globalThis.__tempmailSetup) {
    globalThis.__tempmailSetup = setup().catch((e) => {
      console.error('[tempmail] serverless setup failed (will retry next request)', e);
      globalThis.__tempmailSetup = undefined;
      throw e;
    });
  }
  return globalThis.__tempmailSetup;
}

function errorPage(title: string, detail: string): string {
  return (
    `<!doctype html><title>${escapeHtml(title)}</title>` +
    `<h1>${escapeHtml(title)}</h1>` +
    `<p>NODE_ENV=${escapeHtml(process.env.NODE_ENV ?? '(unset)')} · DATABASE_URL host=${escapeHtml(dbHostOf())} · EMAIL_DOMAINS=${escapeHtml(process.env.EMAIL_DOMAINS ?? '(unset)')}</p>` +
    `<h2>Steps</h2><pre>${escapeHtml(steps.join('\n'))}</pre>` +
    `<h2>Error</h2><pre>${escapeHtml(detail)}</pre>`
  );
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawUrl = req.url ?? '/';
  const wantsProbe = rawUrl.includes('probe=html');
  try {
    const result = await getSetup();
    if (wantsProbe) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(errorPage(
        'TempMail diagnostics',
        `Setup OK\nstore=${result.storeKind}\ninit=${result.initState}\ndomains=${result.domains.join(', ')}\ndbHost=${result.dbHost}\ngmailConfigured=${result.gmailConfigured} gmailLocalPart=${result.gmailLocalPart || '(none)'}`,
      ));
      return;
    }
    // Vercel rewrites /api/* to this function as /api/index.ts?path=<rest>.
    // Restore the original /api/<rest> path (keeping any other query params)
    // so Express routing sees the URL the client actually requested. When
    // Vercel already preserves the original URL this is a no-op.
    try {
      const url = new URL(rawUrl, 'http://localhost');
      const pathParam = url.searchParams.get('path');
      if ((url.pathname === '/api/index.ts' || url.pathname === '/api/index') && pathParam !== null) {
        url.pathname = `/api/${pathParam}`.replace(/\/{2,}/g, '/');
        url.searchParams.delete('path');
        req.url = `${url.pathname}${url.search}`;
      }
    } catch { /* keep original url */ }
    result.app(req, res);
  } catch (e) {
    console.error('[tempmail] unhandled serverless error', e);
    if (!res.headersSent) {
      if (wantsProbe) {
        const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(errorPage('TempMail API failed to start', detail));
      } else {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'server_error', message: 'Internal server error.' } }));
      }
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
