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
  await globalThis.__tempmailInit;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
}
