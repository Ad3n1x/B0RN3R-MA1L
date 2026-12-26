-- TempMail all-time counters (admin "generated / received" totals that
-- survive inbox expiry). Apply to databases created from 001_init.sql;
-- the server also creates this table idempotently at boot.
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value BIGINT NOT NULL DEFAULT 0
);
