import pg from 'pg';
import type { Store } from './store.js';
import type {
  AdminStats, AttachmentMeta, Inbox, Message, WebhookEventRecord,
} from './types.js';

/** Idempotent schema — also shipped as db/migrations/001_init.sql for Supabase. */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inboxes (
  id UUID PRIMARY KEY,
  public_id UUID NOT NULL UNIQUE,
  address TEXT NOT NULL UNIQUE,
  local_part TEXT NOT NULL,
  domain TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_inboxes_expires_at ON inboxes(expires_at);
CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY,
  public_id UUID NOT NULL UNIQUE,
  inbox_id UUID NOT NULL REFERENCES inboxes(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  dedup_key TEXT NOT NULL UNIQUE,
  from_address TEXT NOT NULL,
  from_name TEXT,
  to_addresses JSONB NOT NULL DEFAULT '[]',
  cc_addresses JSONB NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  text_body TEXT NOT NULL DEFAULT '',
  html_body_sanitized TEXT,
  preview TEXT NOT NULL DEFAULT '',
  headers JSONB NOT NULL DEFAULT '{}',
  warnings JSONB NOT NULL DEFAULT '[]',
  received_at TIMESTAMPTZ NOT NULL,
  read_at TIMESTAMPTZ,
  size_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_inbox_received ON messages(inbox_id, received_at DESC);
CREATE TABLE IF NOT EXISTS attachments (
  id UUID PRIMARY KEY,
  public_id UUID NOT NULL UNIQUE,
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  storage_key TEXT NOT NULL,
  content_id TEXT,
  is_inline BOOLEAN NOT NULL DEFAULT FALSE,
  rejected BOOLEAN NOT NULL DEFAULT FALSE,
  reject_reason TEXT,
  content BYTEA,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
CREATE TABLE IF NOT EXISTS webhook_events (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  dedup_key TEXT,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_created ON webhook_events(created_at DESC);
CREATE TABLE IF NOT EXISTS system_events (
  id BIGSERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_system_events_created ON system_events(created_at DESC);
CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value BIGINT NOT NULL DEFAULT 0
);
`;

type Row = Record<string, any>;

function toInbox(r: Row): Inbox {
  return {
    id: r.id, publicId: r.public_id, address: r.address, localPart: r.local_part,
    domain: r.domain, tokenHash: r.token_hash,
    createdAt: new Date(r.created_at), expiresAt: new Date(r.expires_at),
    createdIpHash: r.created_ip_hash ?? null,
  };
}
function toAttachment(r: Row): AttachmentMeta {
  return {
    id: r.id, publicId: r.public_id, messageId: r.message_id, filename: r.filename,
    mimeType: r.mime_type, size: r.size, storageKey: r.storage_key,
    contentId: r.content_id ?? null, isInline: r.is_inline, rejected: r.rejected,
    rejectReason: r.reject_reason ?? null,
  };
}
function toMessage(r: Row, atts: AttachmentMeta[]): Message {
  return {
    id: r.id, publicId: r.public_id, inboxId: r.inbox_id, provider: r.provider,
    providerMessageId: r.provider_message_id ?? null, dedupKey: r.dedup_key,
    fromAddress: r.from_address, fromName: r.from_name ?? null,
    toAddresses: r.to_addresses ?? [], ccAddresses: r.cc_addresses ?? [],
    subject: r.subject ?? '', textBody: r.text_body ?? '',
    htmlBodySanitized: r.html_body_sanitized ?? null, preview: r.preview ?? '',
    headers: r.headers ?? {}, warnings: r.warnings ?? [],
    receivedAt: new Date(r.received_at),
    readAt: r.read_at ? new Date(r.read_at) : null,
    sizeBytes: r.size_bytes ?? 0, attachments: atts,
  };
}

export class PgStore implements Store {
  kind = 'postgres' as const;
  readonly pool: pg.Pool;
  constructor(connectionString: string, pool?: pg.Pool) {
    // Optional injected pool exists so tests can run against an in-process
    // Postgres-compatible engine (pg-mem) without a live server.
    this.pool = pool ?? new pg.Pool({
      connectionString,
      max: process.env.PG_POOL_MAX ? Number.parseInt(process.env.PG_POOL_MAX, 10) : 5,
      ssl: connectionString.includes('supabase') || connectionString.includes('sslmode=require')
        ? { rejectUnauthorized: false }
        : undefined,
      connectionTimeoutMillis: 10000,
    });
  }
  async init() { await this.pool.query(SCHEMA_SQL); }
  private async bumpCounter(name: string) {
    await this.pool.query(
      `INSERT INTO counters (name, value) VALUES ($1, 1)
       ON CONFLICT (name) DO UPDATE SET value = counters.value + 1`,
      [name],
    ).catch((e) => console.error('[tempmail] counter update failed', name, e));
  }
  private async readCounters(): Promise<Record<string, number>> {
    try {
      const { rows } = await this.pool.query('SELECT name, value FROM counters');
      return Object.fromEntries(rows.map((r: Row) => [r.name, Number(r.value)]));
    } catch { return {}; }
  }
  async close() { await this.pool.end(); }

  async createInbox(inbox: Inbox): Promise<boolean> {
    try {
      await this.pool.query(
        `INSERT INTO inboxes (id, public_id, address, local_part, domain, token_hash, created_at, expires_at, created_ip_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [inbox.id, inbox.publicId, inbox.address, inbox.localPart, inbox.domain, inbox.tokenHash,
         inbox.createdAt.toISOString(), inbox.expiresAt.toISOString(), inbox.createdIpHash],
      );
      await this.bumpCounter('inboxes_created');
      return true;
    } catch (e: any) {
      if (e?.code === '23505') return false;
      throw e;
    }
  }
  private async inboxBy(sql: string, val: string): Promise<Inbox | null> {
    const { rows } = await this.pool.query(sql, [val]);
    return rows[0] ? toInbox(rows[0]) : null;
  }
  async getInboxByPublicId(publicId: string) { return this.inboxBy('SELECT * FROM inboxes WHERE public_id=$1', publicId); }
  async getInboxByAddress(address: string) { return this.inboxBy('SELECT * FROM inboxes WHERE address=$1', address.toLowerCase()); }
  async getInboxById(id: string) { return this.inboxBy('SELECT * FROM inboxes WHERE id=$1', id); }
  async updateInboxExpiry(id: string, expiresAt: Date) {
    await this.pool.query('UPDATE inboxes SET expires_at=$2 WHERE id=$1', [id, expiresAt.toISOString()]);
  }
  async deleteInbox(id: string) { await this.pool.query('DELETE FROM inboxes WHERE id=$1', [id]); }
  async deleteExpiredInboxes(now: Date): Promise<number> {
    const { rowCount } = await this.pool.query('DELETE FROM inboxes WHERE expires_at <= $1', [now.toISOString()]);
    return rowCount ?? 0;
  }
  async deleteMessagesOlderThan(before: Date): Promise<number> {
    // Attachment rows (and their bytes) cascade via the FK ON DELETE CASCADE.
    const { rowCount } = await this.pool.query('DELETE FROM messages WHERE received_at < $1', [before.toISOString()]);
    return rowCount ?? 0;
  }

  async insertMessage(msg: Message, attachmentContents?: Map<string, Buffer>): Promise<'inserted' | 'duplicate'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query(
        `INSERT INTO messages (id, public_id, inbox_id, provider, provider_message_id, dedup_key, from_address, from_name,
          to_addresses, cc_addresses, subject, text_body, html_body_sanitized, preview, headers, warnings, received_at, size_bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
         ON CONFLICT (dedup_key) DO NOTHING RETURNING id`,
        [msg.id, msg.publicId, msg.inboxId, msg.provider, msg.providerMessageId, msg.dedupKey,
         msg.fromAddress, msg.fromName, JSON.stringify(msg.toAddresses), JSON.stringify(msg.ccAddresses),
         msg.subject, msg.textBody, msg.htmlBodySanitized, msg.preview, JSON.stringify(msg.headers),
         JSON.stringify(msg.warnings), msg.receivedAt.toISOString(), msg.sizeBytes],
      );
      if (!ins.rows[0]) { await client.query('ROLLBACK'); return 'duplicate'; }
      for (const a of msg.attachments) {
        await client.query(
          `INSERT INTO attachments (id, public_id, message_id, filename, mime_type, size, storage_key, content_id, is_inline, rejected, reject_reason, content)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [a.id, a.publicId, msg.id, a.filename, a.mimeType, a.size, a.storageKey, a.contentId,
           a.isInline, a.rejected, a.rejectReason,
           a.rejected ? null : (attachmentContents?.get(a.id) ?? '')],
        );
      }
      await client.query('COMMIT');
      await this.bumpCounter('messages_received');
      return 'inserted';
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  private async attachmentsFor(messageIds: string[]): Promise<Map<string, AttachmentMeta[]>> {
    const map = new Map<string, AttachmentMeta[]>();
    if (!messageIds.length) return map;
    // Expanded placeholders instead of an array parameter: universally
    // supported by drivers/poolers. Ids come from DB rows and are bound as
    // parameters, never interpolated.
    const placeholders = messageIds.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await this.pool.query(
      `SELECT id, public_id, message_id, filename, mime_type, size, storage_key, content_id,
              is_inline, rejected, reject_reason
       FROM attachments WHERE message_id IN (${placeholders}) ORDER BY filename`,
      messageIds,
    );
    for (const r of rows) {
      const a = toAttachment(r);
      const arr = map.get(a.messageId) ?? [];
      arr.push(a); map.set(a.messageId, arr);
    }
    return map;
  }

  async listMessageSummaries(inboxId: string, limit: number, before?: Date) {
    const { rows } = await this.pool.query(
      `SELECT * FROM messages WHERE inbox_id=$1 AND ($2::timestamptz IS NULL OR received_at < $2)
       ORDER BY received_at DESC LIMIT $3`,
      [inboxId, before?.toISOString() ?? null, limit],
    );
    const attMap = await this.attachmentsFor(rows.map((r: Row) => r.id));
    const { toSummary } = await import('./store.js');
    return rows.map((r: Row) => toSummary(toMessage(r, attMap.get(r.id) ?? [])));
  }
  async getMessage(inboxId: string, publicId: string) {
    const { rows } = await this.pool.query('SELECT * FROM messages WHERE inbox_id=$1 AND public_id=$2', [inboxId, publicId]);
    if (!rows[0]) return null;
    const attMap = await this.attachmentsFor([rows[0].id]);
    return toMessage(rows[0], attMap.get(rows[0].id) ?? []);
  }
  async markMessageRead(inboxId: string, publicId: string, read: boolean) {
    await this.pool.query(
      'UPDATE messages SET read_at = CASE WHEN $3 THEN now() ELSE NULL END WHERE inbox_id=$1 AND public_id=$2',
      [inboxId, publicId, read],
    );
    return this.getMessage(inboxId, publicId);
  }
  async deleteMessage(inboxId: string, publicId: string) {
    const existing = await this.getMessage(inboxId, publicId);
    if (existing) await this.pool.query('DELETE FROM messages WHERE inbox_id=$1 AND public_id=$2', [inboxId, publicId]);
    return existing;
  }
  async clearInboxMessages(inboxId: string): Promise<Message[]> {
    const { rows } = await this.pool.query('SELECT * FROM messages WHERE inbox_id=$1', [inboxId]);
    const attMap = await this.attachmentsFor(rows.map((r: Row) => r.id));
    await this.pool.query('DELETE FROM messages WHERE inbox_id=$1', [inboxId]);
    return rows.map((r: Row) => toMessage(r, attMap.get(r.id) ?? []));
  }
  async countMessages(inboxId: string) {
    const { rows } = await this.pool.query(
      'SELECT count(*)::int AS total, count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM messages WHERE inbox_id=$1',
      [inboxId],
    );
    return { total: rows[0]?.total ?? 0, unread: rows[0]?.unread ?? 0 };
  }
  async putAttachmentContent(a: AttachmentMeta, content: Buffer) {
    await this.pool.query('UPDATE attachments SET content=$2 WHERE id=$1', [a.id, content]);
  }
  async getAttachmentContent(a: AttachmentMeta) {
    const { rows } = await this.pool.query('SELECT content FROM attachments WHERE id=$1', [a.id]);
    const c = rows[0]?.content;
    return c ? Buffer.from(c) : null;
  }
  async recordWebhookEvent(e: Omit<WebhookEventRecord, 'id' | 'createdAt'>) {
    await this.pool.query('INSERT INTO webhook_events (provider, status, dedup_key, detail) VALUES ($1,$2,$3,$4)',
      [e.provider, e.status, e.dedupKey, e.detail]);
  }
  async recordSystemEvent(type: string, detail?: string | null) {
    await this.pool.query('INSERT INTO system_events (type, detail) VALUES ($1,$2)', [type, detail ?? null]);
  }
  async purgeOldEvents(before: Date) {
    await this.pool.query('DELETE FROM webhook_events WHERE created_at < $1', [before.toISOString()]);
    await this.pool.query('DELETE FROM system_events WHERE created_at < $1', [before.toISOString()]);
  }
  async stats(): Promise<AdminStats> {
    const q = async (sql: string, params: unknown[] = []) => (await this.pool.query(sql, params)).rows;
    const [counts] = await q(`SELECT
      (SELECT count(*)::int FROM inboxes) AS total_inboxes,
      (SELECT count(*)::int FROM inboxes WHERE expires_at > now()) AS active_inboxes,
      (SELECT count(*)::int FROM inboxes WHERE expires_at <= now()) AS expired_pending,
      (SELECT count(*)::int FROM messages) AS total_messages,
      (SELECT count(*)::int FROM messages WHERE read_at IS NULL) AS unread_messages,
      (SELECT count(*)::int FROM attachments WHERE NOT rejected) AS total_attachments,
      (SELECT COALESCE(sum(size),0)::bigint FROM attachments WHERE NOT rejected) AS storage_bytes`);
    const hooks = await q("SELECT status, count(*)::int AS n FROM webhook_events WHERE created_at > now() - interval '24 hours' GROUP BY status");
    const failed = await q("SELECT count(*)::int AS n FROM webhook_events WHERE created_at > now() - interval '24 hours' AND status LIKE 'rejected%'");
    const rl = await q("SELECT count(*)::int AS n FROM system_events WHERE created_at > now() - interval '24 hours' AND type='rate_limit'");
    const recentHooks = await q('SELECT * FROM webhook_events ORDER BY created_at DESC LIMIT 30');
    const recentSys = await q('SELECT * FROM system_events ORDER BY created_at DESC LIMIT 30');
    const byStatus: Record<string, number> = {};
    for (const h of hooks) byStatus[h.status] = h.n;
    const counters = await this.readCounters();
    return {
      totalInboxes: Math.max(counters['inboxes_created'] ?? 0, counts.total_inboxes), activeInboxes: counts.active_inboxes,
      expiredInboxesPendingCleanup: counts.expired_pending, totalMessages: Math.max(counters['messages_received'] ?? 0, counts.total_messages),
      unreadMessages: counts.unread_messages, totalAttachments: counts.total_attachments,
      storageBytes: Number(counts.storage_bytes ?? 0),
      webhooks24h: byStatus, failedWebhooks24h: failed[0]?.n ?? 0,
      rateLimitEvents24h: rl[0]?.n ?? 0,
      recentWebhookEvents: recentHooks.map((r: Row) => ({
        id: Number(r.id), provider: r.provider, status: r.status, dedupKey: r.dedup_key ?? null,
        detail: r.detail ?? null, createdAt: new Date(r.created_at),
      })),
      recentSystemEvents: recentSys.map((r: Row) => ({
        id: Number(r.id), type: r.type, detail: r.detail ?? null, createdAt: new Date(r.created_at),
      })),
    };
  }
}
