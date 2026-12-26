import type {
  AdminStats, AttachmentMeta, Inbox, Message, MessageSummary, SystemEventRecord, WebhookEventRecord,
} from './types.js';

export interface Store {
  kind: 'postgres' | 'memory';
  init(): Promise<void>;
  close(): Promise<void>;
  createInbox(inbox: Inbox): Promise<boolean>; // false if address collision
  getInboxByPublicId(publicId: string): Promise<Inbox | null>;
  getInboxByAddress(address: string): Promise<Inbox | null>;
  getInboxById(id: string): Promise<Inbox | null>;
  updateInboxExpiry(id: string, expiresAt: Date): Promise<void>;
  deleteInbox(id: string): Promise<void>;
  /** Deletes inboxes expired before `now`; returns count. */
  deleteExpiredInboxes(now: Date): Promise<number>;
  /** Deletes messages received before `before` (retention purge); returns count. */
  deleteMessagesOlderThan(before: Date): Promise<number>;
  insertMessage(msg: Message, attachmentContents?: Map<string, Buffer>): Promise<'inserted' | 'duplicate'>;
  listMessageSummaries(inboxId: string, limit: number, before?: Date): Promise<MessageSummary[]>;
  getMessage(inboxId: string, publicId: string): Promise<Message | null>;
  markMessageRead(inboxId: string, publicId: string, read: boolean): Promise<Message | null>;
  deleteMessage(inboxId: string, publicId: string): Promise<Message | null>;
  clearInboxMessages(inboxId: string): Promise<Message[]>;
  countMessages(inboxId: string): Promise<{ total: number; unread: number }>;
  putAttachmentContent(attachment: AttachmentMeta, content: Buffer): Promise<void>;
  getAttachmentContent(attachment: AttachmentMeta): Promise<Buffer | null>;
  recordWebhookEvent(e: Omit<WebhookEventRecord, 'id' | 'createdAt'>): Promise<void>;
  recordSystemEvent(type: string, detail?: string | null): Promise<void>;
  purgeOldEvents(before: Date): Promise<void>;
  stats(): Promise<AdminStats>;
}

function toSummary(m: Message): MessageSummary {
  const { textBody, htmlBodySanitized, headers, attachments, ...rest } = m;
  void textBody; void htmlBodySanitized; void headers;
  return {
    ...rest,
    attachmentCount: attachments.filter((a) => !a.rejected).length,
    attachmentNames: attachments.filter((a) => !a.rejected).map((a) => a.filename),
  };
}
export { toSummary };

/** In-memory store for local dev and tests. Not suitable for multi-instance prod. */
export class MemoryStore implements Store {
  kind = 'memory' as const;
  inboxes = new Map<string, Inbox>(); // internal id
  byAddress = new Map<string, string>();
  byPublicId = new Map<string, string>();
  messages = new Map<string, Message>(); // internal id
  dedup = new Set<string>();
  attachmentBlobs = new Map<string, Buffer>();
  webhookEvents: WebhookEventRecord[] = [];
  systemEvents: SystemEventRecord[] = [];
  counters = { inboxesCreated: 0, messagesReceived: 0 };
  private seq = 1;

  async init() {}
  async close() {}

  async createInbox(inbox: Inbox): Promise<boolean> {
    if (this.byAddress.has(inbox.address)) return false;
    this.counters.inboxesCreated += 1;
    this.inboxes.set(inbox.id, inbox);
    this.byAddress.set(inbox.address, inbox.id);
    this.byPublicId.set(inbox.publicId, inbox.id);
    return true;
  }
  async getInboxByPublicId(publicId: string) {
    const id = this.byPublicId.get(publicId);
    return id ? this.inboxes.get(id) ?? null : null;
  }
  async getInboxByAddress(address: string) {
    const id = this.byAddress.get(address.toLowerCase());
    return id ? this.inboxes.get(id) ?? null : null;
  }
  async getInboxById(id: string) { return this.inboxes.get(id) ?? null; }
  async updateInboxExpiry(id: string, expiresAt: Date) {
    const i = this.inboxes.get(id); if (i) i.expiresAt = expiresAt;
  }
  async deleteInbox(id: string) {
    const inbox = this.inboxes.get(id); if (!inbox) return;
    for (const m of [...this.messages.values()].filter((m) => m.inboxId === id)) this.removeMessage(m);
    this.inboxes.delete(id); this.byAddress.delete(inbox.address); this.byPublicId.delete(inbox.publicId);
  }
  private removeMessage(m: Message) {
    for (const a of m.attachments) this.attachmentBlobs.delete(a.id);
    this.dedup.delete(m.dedupKey);
    this.messages.delete(m.id);
  }
  async deleteExpiredInboxes(now: Date): Promise<number> {
    const expired = [...this.inboxes.values()].filter((i) => i.expiresAt <= now);
    for (const i of expired) await this.deleteInbox(i.id);
    return expired.length;
  }
  async deleteMessagesOlderThan(before: Date): Promise<number> {
    const old = [...this.messages.values()].filter((m) => m.receivedAt < before);
    old.forEach((m) => this.removeMessage(m));
    return old.length;
  }
  async insertMessage(msg: Message, attachmentContents?: Map<string, Buffer>): Promise<'inserted' | 'duplicate'> {
    if (this.dedup.has(msg.dedupKey)) return 'duplicate';
    this.dedup.add(msg.dedupKey);
    this.messages.set(msg.id, msg);
    this.counters.messagesReceived += 1;
    if (attachmentContents) {
      for (const [attId, bytes] of attachmentContents) this.attachmentBlobs.set(attId, bytes);
    }
    return 'inserted';
  }
  async listMessageSummaries(inboxId: string, limit: number, before?: Date): Promise<MessageSummary[]> {
    return [...this.messages.values()]
      .filter((m) => m.inboxId === inboxId && (!before || m.receivedAt < before))
      .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
      .slice(0, limit)
      .map(toSummary);
  }
  async getMessage(inboxId: string, publicId: string) {
    return [...this.messages.values()].find((m) => m.inboxId === inboxId && m.publicId === publicId) ?? null;
  }
  async markMessageRead(inboxId: string, publicId: string, read: boolean) {
    const m = await this.getMessage(inboxId, publicId); if (!m) return null;
    m.readAt = read ? new Date() : null; return m;
  }
  async deleteMessage(inboxId: string, publicId: string) {
    const m = await this.getMessage(inboxId, publicId); if (!m) return null;
    this.removeMessage(m); return m;
  }
  async clearInboxMessages(inboxId: string): Promise<Message[]> {
    const removed = [...this.messages.values()].filter((m) => m.inboxId === inboxId);
    removed.forEach((m) => this.removeMessage(m));
    return removed;
  }
  async countMessages(inboxId: string) {
    const ms = [...this.messages.values()].filter((m) => m.inboxId === inboxId);
    return { total: ms.length, unread: ms.filter((m) => !m.readAt).length };
  }
  async putAttachmentContent(a: AttachmentMeta, content: Buffer) { this.attachmentBlobs.set(a.id, content); }
  async getAttachmentContent(a: AttachmentMeta) { return this.attachmentBlobs.get(a.id) ?? null; }
  async recordWebhookEvent(e: Omit<WebhookEventRecord, 'id' | 'createdAt'>) {
    this.webhookEvents.unshift({ ...e, id: this.seq++, createdAt: new Date() });
    this.webhookEvents = this.webhookEvents.slice(0, 500);
  }
  async recordSystemEvent(type: string, detail?: string | null) {
    this.systemEvents.unshift({ id: this.seq++, type, detail: detail ?? null, createdAt: new Date() });
    this.systemEvents = this.systemEvents.slice(0, 500);
  }
  async purgeOldEvents(before: Date) {
    this.webhookEvents = this.webhookEvents.filter((e) => e.createdAt >= before);
    this.systemEvents = this.systemEvents.filter((e) => e.createdAt >= before);
  }
  async stats(): Promise<AdminStats> {
    const now = Date.now();
    const day = now - 24 * 3600_000;
    const inboxes = [...this.inboxes.values()];
    const messages = [...this.messages.values()];
    const hooks24 = this.webhookEvents.filter((e) => e.createdAt.getTime() >= day);
    const byStatus: Record<string, number> = {};
    for (const h of hooks24) byStatus[h.status] = (byStatus[h.status] ?? 0) + 1;
    return {
      totalInboxes: Math.max(this.counters.inboxesCreated, inboxes.length),
      activeInboxes: inboxes.filter((i) => i.expiresAt.getTime() > now).length,
      expiredInboxesPendingCleanup: inboxes.filter((i) => i.expiresAt.getTime() <= now).length,
      totalMessages: Math.max(this.counters.messagesReceived, messages.length),
      unreadMessages: messages.filter((m) => !m.readAt).length,
      totalAttachments: messages.reduce((n, m) => n + m.attachments.filter((a) => !a.rejected).length, 0),
      storageBytes: messages.reduce((n, m) => n + m.attachments.reduce((s, a) => s + (a.rejected ? 0 : a.size), 0), 0),
      webhooks24h: byStatus,
      failedWebhooks24h: hooks24.filter((e) => e.status.startsWith('rejected')).length,
      rateLimitEvents24h: this.systemEvents.filter((e) => e.type === 'rate_limit' && e.createdAt.getTime() >= day).length,
      recentWebhookEvents: this.webhookEvents.slice(0, 30),
      recentSystemEvents: this.systemEvents.slice(0, 30),
    };
  }
}
