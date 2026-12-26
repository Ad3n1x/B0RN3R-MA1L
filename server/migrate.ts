import { loadConfig } from './config.js';
import { PgStore } from './pgStore.js';

const cfg = loadConfig();
if (!cfg.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Copy .env.example to .env and set it.');
  process.exit(1);
}
const store = new PgStore(cfg.DATABASE_URL);
await store.init();
console.log('[tempmail] migrations applied (idempotent schema)');
await store.close();
