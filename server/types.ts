export interface Inbox {
  /** internal id — never sent to clients */
  id: string;
  /** opaque public id shown to clients */
  publicId: string;
  address: string; // full lower-case address
  localPart: string;
  domain: string;
  tokenHash: string;
  createdAt: Date;
  expiresAt: Date;
  createdIpHash: string | null;
}

export interface AttachmentMeta {
  id: string; // internal
  publicId: string;
  messageId: string; // internal inbox-message id
  filename: string;
  mimeType: string;
  size: number;
  storageKey: string;
  contentId: string | null;
  isInline: boolean;
  rejected: boolean;
  rejectReason: string | null;
}

export interface MessageWarning {
  code: string;
  detail: string;
}

export interface Message {
  id: string; // internal
  publicId: string;
  inboxId: string; // internal
  provider: string;
  providerMessageId: string | null;
  dedupKey: string;
  fromAddress: string;
  fromName: string | null;
  toAddresses: string[];
  ccAddresses: string[];
  subject: string;
  textBody: string;
  htmlBodySanitized: string | null;
  preview: string;
  headers: Record<string, string>;
  warnings: MessageWarning[];
  receivedAt: Date;
  readAt: Date | null;
  sizeBytes: number;
  attachments: AttachmentMeta[];
}

export type MessageSummary = Omit<Message, 'textBody' | 'htmlBodySanitized' | 'headers' | 'attachments'> & {
  attachmentCount: number;
  attachmentNames: string[];
};

export interface WebhookEventRecord {
  id: number;
  provider: string;
  status: string; // accepted | duplicate | dropped_unknown_inbox | dropped_expired | rejected_signature | rejected_parse | rejected_replay
  dedupKey: string | null;
  detail: string | null;
  createdAt: Date;
}

export interface SystemEventRecord {
  id: number;
  type: string;
  detail: string | null;
  createdAt: Date;
}

export interface AdminStats {
  totalInboxes: number;
  activeInboxes: number;
  expiredInboxesPendingCleanup: number;
  totalMessages: number;
  unreadMessages: number;
  totalAttachments: number;
  storageBytes: number;
  webhooks24h: Record<string, number>;
  failedWebhooks24h: number;
  rateLimitEvents24h: number;
  recentWebhookEvents: WebhookEventRecord[];
  recentSystemEvents: SystemEventRecord[];
}

export interface InboundAttachmentInput {
  filename: string;
  mimeType: string;
  content: Buffer;
  contentId?: string | null;
  isInline?: boolean;
}

export interface ParsedInbound {
  provider: string;
  providerMessageId: string | null;
  fromAddress: string;
  fromName: string | null;
  toAddresses: string[];
  ccAddresses: string[];
  subject: string;
  textBody: string;
  htmlBody: string | null;
  headers: Record<string, string>;
  receivedAt?: Date;
  attachments: InboundAttachmentInput[];
}
