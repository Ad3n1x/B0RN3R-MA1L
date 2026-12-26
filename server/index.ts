import { loadConfig, inboundConfigured } from './config.js';
import { createApp } from './app.js';
import { SseHub } from './hub.js';
import { runCleanup } from './ingest.js';
import { pollGmail } from './providers/gmail.js';
import { PgStore } from './pgStore.js';
import { MemoryStore, type Store } from './store.js';

async function main() {
  const cfg = loadConfig();
  let store: Store;
  if (cfg.DATABASE_URL && cfg.ATTACHMENT_STORE !== 'memory') {
    store = new PgStore(cfg.DATABASE_URL);
    await store.init();
    console.log('[b0rn3r-ma1l] using Postgres store');
  } else {
    store = new MemoryStore();
    await store.init();
    console.warn('[b0rn3r-ma1l] DATABASE_URL not set — using in-memory store (data lost on restart; dev/test only)');
  }

  const hub = new SseHub();
  const app = createApp({ config: cfg, store, hub });

  const cleanupTimer = setInterval(() => {
    void runCleanup(store, hub, cfg.messageRetentionMs).catch((e) => console.error('[b0rn3r-ma1l] cleanup failed', e));
  }, 60_000);
  cleanupTimer.unref?.();

  // Gmail plus-addressing mode polls IMAP on an interval (long-lived hosts).
  // On serverless hosts the same poller runs via POST/GET /api/cron/gmail-poll.
  if (cfg.providers.gmail) {
    const poll = (): void => {
      void pollGmail(cfg, store, hub)
        .then((r) => {
          if (r.fetched > 0) {
            console.log(`[b0rn3r-ma1l] gmail poll: fetched=${r.fetched} accepted=${r.accepted} duplicates=${r.duplicates} dropped=${r.dropped} ignored=${r.ignored}`);
          }
        })
        .catch((e) => console.error('[b0rn3r-ma1l] gmail poll failed', e instanceof Error ? e.message : e));
    };
    const gmailTimer = setInterval(poll, 45_000);
    gmailTimer.unref?.();
    setTimeout(poll, 5_000).unref?.();
    console.log('[b0rn3r-ma1l] gmail plus-addressing poller enabled (45s interval)');
  }

  const server = app.listen(cfg.PORT, '0.0.0.0', () => {
    console.log(`[b0rn3r-ma1l] ${cfg.APP_NAME} listening on 0.0.0.0:${cfg.PORT} (env=${cfg.NODE_ENV})`);
    console.log(`[b0rn3r-ma1l] domains=${cfg.domains.join(',')} inboundConfigured=${inboundConfigured(cfg)} providers=${JSON.stringify(cfg.providers)}`);
    if (!inboundConfigured(cfg)) {
      console.warn('[b0rn3r-ma1l] WARNING: no real inbound provider configured — generated addresses cannot receive external mail yet. See docs/PROVIDERS.md');
    }
  });

  const shutdown = async (signal: string) => {
    console.log(`[b0rn3r-ma1l] ${signal} received, shutting down…`);
    clearInterval(cleanupTimer);
    server.close(async () => {
      await store.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref?.();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  console.error('[b0rn3r-ma1l] fatal startup error', e);
  process.exit(1);
});
