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
 */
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
}

function getApp() {
  if (globalThis.__tempmailApp) return globalThis.__tempmailApp;
  const cfg = loadConfig();
  let store: Store;
  if (cfg.DATABASE_URL) {
    store = new PgStore(cfg.DATABASE_URL);
  } else {
    store = new MemoryStore();
    console.warn('[tempmail] DATABASE_URL not set on serverless entry — in-memory store (non-persistent)');
  }
  globalThis.__tempmailStore = store;
  void store.init().catch((e) => console.error('[tempmail] schema init failed', e));
  const app = createApp({ config: cfg, store, hub: new SseHub() });
  globalThis.__tempmailApp = app;
  return app;
}

export default getApp();
