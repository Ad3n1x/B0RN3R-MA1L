/**
 * Vercel serverless entry point. The same Express app used by the long-lived
 * Node server (server/index.ts) is exported as a serverless handler.
 *
 * Notes for serverless deployments:
 * - PostgreSQL (Supabase) is required — the in-memory store would not persist
 *   between invocations. Set DATABASE_URL.
 * - SSE streaming is unavailable on Vercel; the frontend automatically falls
 *   back to polling. Use Render/a long-lived host for realtime push.
 * - Expiry cleanup runs lazily on inbox access, via /api/admin/cleanup, and
 *   via the Vercel Cron job configured in vercel.json (/api/cron/cleanup).
 * - Schema init is awaited once per warm instance before the first request
 *   is handled (no fire-and-forget race on cold starts).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { SseHub } from '../server/hub.js';
import { PgStore } from '../server/pgStore.js';
import { MemoryStore, type Store } from '../server/store.js';

declare global {
  // eslint-disable-next-line no-var
  var __tempmailStore: Store | undefined;
  // eslint-disable-next-line no-var
  var __tempmailApp: ReturnType<typeof createApp> | undefined;
  // eslint-disable-next-line no-var
  var __tempmailInit: Promise<void> | undefined;
}

function getApp(): { app: ReturnType<typeof createApp>; store: Store } {
  if (globalThis.__tempmailApp && globalThis.__tempmailStore) {
    return { app: globalThis.__tempmailApp, store: globalThis.__tempmailStore };
  }
  const cfg = loadConfig();
  let store: Store;
  if (cfg.DATABASE_URL) {
    store = new PgStore(cfg.DATABASE_URL);
  } else {
    store = new MemoryStore();
    console.warn('[tempmail] DATABASE_URL not set on serverless entry — in-memory store (non-persistent)');
  }
  const app = createApp({ config: cfg, store, hub: new SseHub() });
  globalThis.__tempmailStore = store;
  globalThis.__tempmailApp = app;
  return { app, store };
}

async function ensureInitialized(): Promise<void> {
  if (!globalThis.__tempmailInit) {
    const { store } = getApp();
    globalThis.__tempmailInit = store.init().catch((e) => {
      console.error('[tempmail] schema init failed (will retry next request)', e);
      globalThis.__tempmailInit = undefined;
    });
  }
  // Never let a slow/unreachable database stall non-DB routes (health,
  // config): race init against a short timeout and proceed regardless.
  // The schema is idempotent and also applied via migrations, and DB-backed
  // routes surface their own errors if init has not completed.
  await Promise.race([
    globalThis.__tempmailInit,
    new Promise<void>((resolve) => setTimeout(resolve, 8000)),
  ]).catch(() => undefined);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
  await ensureInitialized();
  const { app } = getApp();
  // Vercel rewrites /api/* to this function as /api/index.ts?path=<rest>.
  // Restore the original /api/<rest> path (keeping any other query params)
  // so Express routing sees the URL the client actually requested. When
  // Vercel already preserves the original URL this is a no-op.
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathParam = url.searchParams.get('path');
    if ((url.pathname === '/api/index.ts' || url.pathname === '/api/index') && pathParam !== null) {
      url.pathname = `/api/${pathParam}`.replace(/\/{2,}/g, '/');
      url.searchParams.delete('path');
      req.url = `${url.pathname}${url.search}`;
    }
  } catch { /* keep original url */ }
  app(req, res);
  } catch (e) {
    // Last-resort error page (HTML so it is readable in a browser/logs).
    // Never let a setup failure surface as an opaque platform 500.
    console.error('[tempmail] unhandled serverless error', e);
    if (!res.headersSent) {
      const detail = e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ''}` : String(e);
      const dbHost = (() => {
        try { return new URL(process.env.DATABASE_URL ?? '').host || '(unset)'; } catch { return '(unparseable)'; }
      })();
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><title>TempMail API error</title>` +
        `<h1>TempMail API failed to start</h1>` +
        `<p>NODE_ENV=${escapeHtml(process.env.NODE_ENV ?? '(unset)')} · DATABASE_URL host=${escapeHtml(dbHost)}</p>` +
        `<pre>${escapeHtml(detail)}</pre>`,
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
