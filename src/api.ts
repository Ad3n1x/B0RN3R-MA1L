const API_BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ?? '';

export interface PublicConfig {
  appName: string;
  domains: Array<{ domain: string; placeholder: boolean }>;
  allowedTtlMinutes: number[];
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  messageRetentionHours: number;
  inboundConfigured: boolean;
  providersConfigured: string[];
  devTestDelivery: boolean;
  limits: { maxAttachmentBytes: number; maxAttachmentsPerMessage: number };
}

export interface InboxInfo {
  id: string;
  address: string;
  displayAddress?: string;
  domain: string;
  createdAt: string;
  expiresAt: string;
}

export interface MessageSummary {
  id: string;
  from: string;
  fromName: string | null;
  to: string[];
  subject: string;
  preview: string;
  receivedAt: string;
  read: boolean;
  hasAttachments: boolean;
  attachmentNames: string[];
  warnings: Array<{ code: string; detail: string }>;
}

export interface MessageDetail {
  id: string;
  from: string;
  fromName: string | null;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  html: string | null;
  receivedAt: string;
  read: boolean;
  warnings: Array<{ code: string; detail: string }>;
  attachments: Array<{
    id: string; filename: string; mimeType: string; size: number;
    rejected: boolean; rejectReason: string | null; downloadUrl: string | null;
  }>;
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
  recentWebhookEvents: Array<{ id: number; provider: string; status: string; dedupKey: string | null; detail: string | null; createdAt: string }>;
  recentSystemEvents: Array<{ id: number; type: string; detail: string | null; createdAt: string }>;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}, token?: string): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (token) headers['x-inbox-token'] = token;
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { ...init, headers, credentials: 'include' });
  } catch {
    throw new ApiError(0, 'network_error', 'Could not reach the B0RN3R MA1L server. Check your connection and try again.');
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    throw new ApiError(res.status, data?.error?.code ?? 'request_failed', data?.error?.message ?? 'Request failed. Please try again.');
  }
  return data as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  getConfig: () => request<PublicConfig>('/api/config'),
  createInbox: (body: { domain?: string; ttlMinutes?: number }) =>
    request<{ inbox: InboxInfo; accessToken: string }>('/api/inboxes', json(body)),
  getInbox: (id: string, token: string) =>
    request<{ inbox: InboxInfo; total: number; unread: number }>(`/api/inboxes/${id}`, {}, token),
  renewInbox: (id: string, token: string, ttlMinutes?: number) =>
    request<{ inbox: InboxInfo }>(`/api/inboxes/${id}/renew`, json({ ttlMinutes }), token),
  deleteInbox: (id: string, token: string) =>
    request<void>(`/api/inboxes/${id}`, { method: 'DELETE' }, token),
  listMessages: (id: string, token: string, before?: string) =>
    request<{ messages: MessageSummary[]; total: number; unread: number; nextCursor: string | null }>(
      `/api/inboxes/${id}/messages?limit=30${before ? `&before=${encodeURIComponent(before)}` : ''}`, {}, token),
  getMessage: (id: string, token: string, mid: string) =>
    request<{ message: MessageDetail }>(`/api/inboxes/${id}/messages/${mid}`, {}, token),
  markRead: (id: string, token: string, mid: string, read = true) =>
    request<{ read: boolean; total: number; unread: number }>(`/api/inboxes/${id}/messages/${mid}/read`, json({ read }), token),
  deleteMessage: (id: string, token: string, mid: string) =>
    request<void>(`/api/inboxes/${id}/messages/${mid}`, { method: 'DELETE' }, token),
  clearMessages: (id: string, token: string) =>
    request<void>(`/api/inboxes/${id}/messages`, { method: 'DELETE' }, token),
  deliverDevTest: (id: string, token: string) =>
    request<{ ok: boolean; status: string }>(`/api/inboxes/${id}/dev-test-delivery`, json({}), token),
  adminLogin: (token: string) => request<{ ok: boolean }>('/api/admin/login', json({ token })),
  adminStats: () => request<{ stats: AdminStats; providers: Record<string, boolean>; inboundConfigured: boolean; store: string }>('/api/admin/stats'),
  adminCleanup: () => request<{ ok: boolean; expiredInboxesDeleted: number; messagesPurged: number }>('/api/admin/cleanup', json({})),
  adminGmailPoll: () => request<{ ok: boolean; fetched: number; accepted: number; duplicates: number; dropped: number; ignored: number; gmailDeleted: number; lastUid: number }>('/api/admin/gmail-poll', json({})),
};

export async function downloadAttachment(url: string, token: string, filename: string): Promise<void> {
  const res = await fetch(`${API_BASE}${url}`, { headers: { 'x-inbox-token': token }, credentials: 'include' }).catch(() => null);
  if (!res || !res.ok) throw new ApiError(res?.status ?? 0, 'download_failed', 'Download failed. The attachment may have expired with the inbox.');
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
}

/**
 * SSE via fetch (not EventSource) so the inbox token can travel in a header
 * instead of a URL query string. onStatus reports live/reconnecting/offline.
 */
export function subscribeInboxEvents(
  inboxId: string,
  token: string,
  onEvent: (event: string, data: any) => void,
  onStatus: (status: 'live' | 'reconnecting' | 'offline') => void,
): () => void {
  let stopped = false;
  let ctrl: AbortController | null = null;
  let retryTimer: number | undefined;
  let retryDelayMs = 3000;

  const loop = async () => {
    while (!stopped) {
      ctrl = new AbortController();
      try {
        const res = await fetch(`${API_BASE}/api/inboxes/${inboxId}/events`, {
          headers: { 'x-inbox-token': token }, signal: ctrl.signal, credentials: 'include',
        });
        if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
        onStatus('live');
        retryDelayMs = 3000; // healthy connection resets backoff
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let event = 'message';
            let data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (data) {
              try { onEvent(event, JSON.parse(data)); } catch { /* ignore malformed frames */ }
            }
          }
        }
        if (!stopped) onStatus('reconnecting');
      } catch {
        if (!stopped) onStatus('reconnecting');
      }
      if (stopped) break;
      const wait = retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, 30000);
      await new Promise((r) => { retryTimer = window.setTimeout(r, wait); });
    }
    onStatus('offline');
  };

  void loop();
  return () => {
    stopped = true;
    if (retryTimer) window.clearTimeout(retryTimer);
    ctrl?.abort();
  };
}
