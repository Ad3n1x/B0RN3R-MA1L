import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, ApiError, downloadAttachment, subscribeInboxEvents,
  type AdminStats, type InboxInfo, type MessageDetail, type MessageSummary, type PublicConfig,
} from './api';

const SESSION_KEY = 'tempmail.v1.session';
const SETTINGS_KEY = 'tempmail.v1.settings';

interface Session { inboxId: string; token: string }
interface Settings { domain: string; ttlMinutes: number; theme: 'dark' | 'light' }
interface Toast { id: number; kind: 'success' | 'error' | 'info'; text: string }

function loadJson<T>(key: string): T | null {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) as T : null; } catch { return null; }
}
function saveJson(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}
function clearJson(key: string) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

const FALLBACK_CONFIG: PublicConfig = {
  appName: 'B0RN3R MA1L',
  domains: [{ domain: 'tempmail.local', placeholder: true }],
  allowedTtlMinutes: [10, 30, 60, 180, 720, 1440],
  defaultTtlMinutes: 60,
  maxTtlMinutes: 1440,
  messageRetentionHours: 24,
  inboundConfigured: false,
  providersConfigured: [],
  devTestDelivery: false,
  limits: { maxAttachmentBytes: 10 * 1024 * 1024, maxAttachmentsPerMessage: 10 },
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
function formatDuration(ms: number): string {
  if (ms <= 0) return 'expired';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}
function ttlLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes} min`;
}
function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 45_000) return 'just now';
  if (diff < 3600_000) return `${Math.max(1, Math.floor(diff / 60_000))}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

type View = 'inbox' | 'admin' | 'guide';
function viewFromHash(): View {
  if (window.location.hash.startsWith('#/admin')) return 'admin';
  if (window.location.hash.startsWith('#/guide')) return 'guide';
  return 'inbox';
}

export default function App() {
  const [view, setView] = useState<View>(() => viewFromHash());
  const [config, setConfig] = useState<PublicConfig>(FALLBACK_CONFIG);
  const [configError, setConfigError] = useState(false);
  const [session, setSession] = useState<Session | null>(() => loadJson<Session>(SESSION_KEY));
  const [inbox, setInbox] = useState<InboxInfo | null>(null);
  const [settings, setSettings] = useState<Settings>(() => loadJson<Settings>(SETTINGS_KEY) ?? { domain: '', ttlMinutes: 0, theme: 'dark' });
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [unread, setUnread] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MessageDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [bodyMode, setBodyMode] = useState<'html' | 'text'>('html');
  const [creating, setCreating] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [connection, setConnection] = useState<'live' | 'reconnecting' | 'offline'>('offline');
  const [showSettings, setShowSettings] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [expiredNotice, setExpiredNotice] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(1);
  const readerRef = useRef<HTMLDivElement>(null);

  const toast = useCallback((kind: Toast['kind'], text: string) => {
    const id = toastId.current++;
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveJson(SETTINGS_KEY, next);
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
  }, [settings.theme]);

  useEffect(() => {
    const onHash = () => setView(viewFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let cancelled = false;
    api.getConfig()
      .then((cfg) => {
        if (cancelled) return;
        setConfig(cfg);
        setSettings((prev) => ({
          ...prev,
          domain: prev.domain && cfg.domains.some((d) => d.domain === prev.domain) ? prev.domain : cfg.domains[0]?.domain ?? '',
          ttlMinutes: prev.ttlMinutes || cfg.defaultTtlMinutes,
        }));
      })
      .catch(() => { if (!cancelled) setConfigError(true); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const loadMessages = useCallback(async (silent = false) => {
    if (!session) return;
    if (!silent) setLoadingMessages(true);
    setListError(null);
    try {
      const res = await api.listMessages(session.inboxId, session.token);
      setMessages(res.messages);
      setTotal(res.total);
      setUnread(res.unread);
      setNextCursor(res.nextCursor);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 410 || e.status === 404)) {
        clearJson(SESSION_KEY);
        setSession(null); setInbox(null); setMessages([]); setSelectedId(null); setDetail(null); setNextCursor(null);
        setExpiredNotice(true);
        toast('info', 'This inbox has expired and its messages were deleted. Generate a new address to continue.');
        return;
      }
      setListError(e instanceof Error ? e.message : 'Could not load messages.');
      if (!silent) toast('error', 'Could not refresh the inbox. Your messages are safe — try again in a moment.');
    } finally {
      if (!silent) setLoadingMessages(false);
    }
  }, [session, toast]);

  const loadOlderMessages = async () => {
    if (!session || !nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.listMessages(session.inboxId, session.token, nextCursor);
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...res.messages.filter((m) => !seen.has(m.id))];
      });
      setNextCursor(res.nextCursor);
      setTotal(res.total);
      setUnread(res.unread);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not load older messages.');
    } finally {
      setLoadingMore(false);
    }
  };

  // Validate restored session + subscribe to realtime once per inbox.
  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;

    (async () => {
      try {
        const res = await api.getInbox(session.inboxId, session.token);
        if (cancelled) return;
        setInbox(res.inbox);
        setTotal(res.total); setUnread(res.unread);
        void loadMessages(true);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && (e.status === 410 || e.status === 404)) {
          clearJson(SESSION_KEY);
          setSession(null); setExpiredNotice(true);
          toast('info', 'Your previous inbox has expired. Generate a new address below.');
          return;
        }
        if (e instanceof ApiError && e.status === 0) {
          toast('error', 'Server unreachable — your saved inbox token is kept. Reconnect and refresh.');
          return;
        }
      }
      unsubscribe = subscribeInboxEvents(
        session.inboxId, session.token,
        (event, data) => {
          if (event === 'message.new') {
            void loadMessages(true);
            if (typeof data?.total === 'number') setTotal(data.total);
            if (typeof data?.unread === 'number') setUnread(data.unread);
            toast('success', `New email: ${data?.subject ?? 'New message'}`);
          } else if (event === 'message.deleted' || event === 'inbox.cleared' || event === 'message.read') {
            void loadMessages(true);
            if (typeof data?.total === 'number') setTotal(data.total);
            if (typeof data?.unread === 'number') setUnread(data.unread);
          } else if (event === 'inbox.renewed' && data?.expiresAt) {
            setInbox((prev) => (prev ? { ...prev, expiresAt: data.expiresAt } : prev));
          }
        },
        (status) => { if (!cancelled) setConnection(status); },
      );
    })();

    const poll = window.setInterval(() => { if (document.visibilityState === 'visible') void loadMessages(true); }, 20000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      unsubscribe?.();
      setConnection('offline');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.inboxId]);

  // Countdown expiry while the page is open.
  useEffect(() => {
    if (!inbox || !session) return;
    if (new Date(inbox.expiresAt).getTime() <= now) {
      clearJson(SESSION_KEY);
      setSession(null); setInbox(null); setMessages([]); setSelectedId(null); setDetail(null); setNextCursor(null);
      setExpiredNotice(true);
      toast('info', 'This inbox just expired — its messages were permanently deleted.');
    }
  }, [now, inbox, session, toast]);

  const generate = async () => {
    if (creating) return;
    setCreating(true);
    setExpiredNotice(false);
    try {
      if (session) {
        // replacement address: retire the old inbox first
        await api.deleteInbox(session.inboxId, session.token).catch(() => {});
      }
      const res = await api.createInbox({
        domain: settings.domain || undefined,
        ttlMinutes: settings.ttlMinutes || config.defaultTtlMinutes,
      });
      const next: Session = { inboxId: res.inbox.id, token: res.accessToken };
      saveJson(SESSION_KEY, next);
      setSession(next);
      setInbox(res.inbox);
      setMessages([]); setSelectedId(null); setDetail(null); setNextCursor(null); setTotal(0); setUnread(0);
      toast('success', 'New disposable address created.');
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not generate an address. Please try again.');
    } finally {
      setCreating(false);
    }
  };

  const copyAddress = async () => {
    if (!inbox) return;
    try {
      await navigator.clipboard.writeText(inbox.displayAddress ?? inbox.address);
      toast('success', 'Email address copied.');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = inbox.displayAddress ?? inbox.address;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('success', 'Email address copied.');
    }
  };

  const openMessage = async (id: string) => {
    if (!session) return;
    setSelectedId(id);
    setDetail(null);
    setDetailLoading(true);
    setBodyMode('html');
    try {
      const res = await api.getMessage(session.inboxId, session.token, id);
      setDetail(res.message);
      if (!res.message.read) {
        const readRes = await api.markRead(session.inboxId, session.token, id).catch(() => null);
        if (readRes) { setUnread(readRes.unread); setTotal(readRes.total); }
        setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, read: true } : m)));
      }
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not open this message.');
    } finally {
      setDetailLoading(false);
    }
    if (window.innerWidth < 900) {
      window.setTimeout(() => readerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
    }
  };

  const deleteSelected = async () => {
    if (!session || !selectedId) return;
    try {
      await api.deleteMessage(session.inboxId, session.token, selectedId);
      setDetail(null); setSelectedId(null);
      await loadMessages(true);
      toast('success', 'Message deleted.');
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not delete this message.');
    }
  };

  const renew = async () => {
    if (!session || !inbox) return;
    try {
      const res = await api.renewInbox(session.inboxId, session.token, settings.ttlMinutes || config.defaultTtlMinutes);
      setInbox(res.inbox);
      toast('success', `Inbox extended until ${formatWhen(res.inbox.expiresAt)}.`);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not renew this inbox.');
    }
  };

  const deleteInbox = async () => {
    if (!session) return;
    try {
      await api.deleteInbox(session.inboxId, session.token);
    } catch { /* delete locally regardless */ }
    clearJson(SESSION_KEY);
    setSession(null); setInbox(null); setMessages([]); setSelectedId(null); setDetail(null); setNextCursor(null);
    toast('info', 'Inbox deleted. All of its messages were permanently removed.');
  };

  const clearInbox = async () => {
    if (!session) return;
    try {
      await api.clearMessages(session.inboxId, session.token);
      setDetail(null); setSelectedId(null);
      await loadMessages(true);
      toast('success', 'Inbox cleared.');
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Could not clear the inbox.');
    }
  };

  const remainingMs = inbox ? new Date(inbox.expiresAt).getTime() - now : 0;
  const totalMs = inbox ? new Date(inbox.expiresAt).getTime() - new Date(inbox.createdAt).getTime() : 0;
  const remainingPct = totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;
  const placeholderDomain = config.domains.some((d) => d.placeholder);

  const readerHtml = useMemo(() => {
    if (!detail?.html) return null;
    return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>body{margin:0;padding:4px 2px;font:15px/1.65 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1c2430;background:#fff;overflow-wrap:anywhere}img{max-width:100%;height:auto}a{color:#0f766e}table{border-collapse:collapse;max-width:100%}td,th{border:1px solid #d7dee8;padding:4px 8px}</style></head><body>${detail.html}</body></html>`;
  }, [detail]);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/" aria-label="B0RN3R MA1L home">
          <span className="brand-mark" aria-hidden="true">@</span>
          <span>{config.appName}<small>disposable inbox</small></span>
        </a>
        <nav className="topnav" aria-label="Primary">
          <a href="#/" className={view === 'inbox' ? 'active' : ''}>Inbox</a>
          <a href="#how" className={view === 'inbox' ? '' : ''}>How it works</a>
          <a href="#/guide" className={view === 'guide' ? 'active' : ''}>Operators</a>
        </nav>
        <div className="topbar-actions">
          {session && view === 'inbox' && (
            <span className={`conn conn-${connection}`} role="status" aria-label={`Realtime connection ${connection}`}>
              <i />{connection === 'live' ? 'Live' : connection === 'reconnecting' ? 'Reconnecting…' : 'Polling'}
            </span>
          )}
          <button
            className="icon-btn" type="button"
            aria-label={`Switch to ${settings.theme === 'dark' ? 'light' : 'dark'} theme`}
            onClick={() => updateSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' })}
          >
            {settings.theme === 'dark' ? '☀' : '☾'}
          </button>
        </div>
      </header>

      {view === 'admin' ? (
        <AdminView toast={toast} />
      ) : view === 'guide' ? (
        <GuideView config={config} />
      ) : (
        <main>
          <section className="hero">
            <p className="eyebrow">No sign-up · nothing to confirm · gone when you&apos;re done</p>
            <h1>Your address for everything<br />you <em>don&apos;t</em> want mail from.</h1>
            <p className="hero-sub">
              Generate a disposable address, paste it anywhere, and read incoming mail here.
              When the timer runs out, the inbox and everything in it are permanently deleted — and mail older than {config.messageRetentionHours} hours is purged automatically.
            </p>
          </section>

          {configError && (
            <div className="notice notice-error" role="alert">
              Could not reach the B0RN3R MA1L server. The inbox below will not work until the API is up — check that the backend is running.
            </div>
          )}
          {!configError && !config.inboundConfigured && (
            <div className="notice notice-warn" role="status">
              <strong>Inbound mail is not configured on this deployment yet.</strong>{' '}
              Addresses can be generated and the inbox works, but external email will not arrive until the operator
              connects a receiving provider (Mailgun, Postmark, Cloudflare Email Routing, or Gmail plus-addressing — which needs no domain at all) and, for domain providers, points the domain&apos;s MX records at it.{' '}
              <a href="#/guide">See the operator guide</a>.
              {config.devTestDelivery && ' A clearly-labelled dev test-delivery button is available below for verifying the inbox.'}
            </div>
          )}
          {expiredNotice && (
            <div className="notice notice-info" role="status">
              That inbox expired and was permanently deleted. Generate a new address to continue.
              <button type="button" className="notice-close" aria-label="Dismiss" onClick={() => setExpiredNotice(false)}>×</button>
            </div>
          )}

          <section className="address-card" aria-label="Your temporary email address">
            {inbox ? (
              <>
                <div className="address-row">
                  <div className="address-main">
                    <span className="tiny-label">Your disposable address</span>
                    <button type="button" className="address-value" onClick={copyAddress} title="Copy address" aria-label={`Copy ${inbox.displayAddress ?? inbox.address}`}>
                      {inbox.displayAddress ?? inbox.address}
                    </button>
                    <span className="address-sub">
                      Created {formatWhen(inbox.createdAt)} · expires {formatWhen(inbox.expiresAt)}
                    </span>
                  </div>
                  <div className="address-actions">
                    <button type="button" className="btn btn-primary" onClick={copyAddress}>Copy address</button>
                    <button type="button" className="btn" onClick={() => void renew()}>Renew</button>
                    <button type="button" className="btn btn-ghost-danger" onClick={() => void deleteInbox()}>Delete inbox</button>
                  </div>
                </div>
                <div className="countdown" aria-label={`Inbox expires in ${formatDuration(remainingMs)}`}>
                  <div className="countdown-bar"><span className={remainingPct < 25 ? 'low' : ''} style={{ width: `${remainingPct}%` }} /></div>
                  <span className={`countdown-text${remainingPct < 25 ? ' low' : ''}`}>{formatDuration(remainingMs)} left</span>
                  <span className="countdown-n">· {unread} unread / {total} total</span>
                </div>
                <p className="retention-note">Mail older than {config.messageRetentionHours} hours is deleted automatically to keep storage tidy.</p>
              </>
            ) : session ? (
              <div className="no-inbox">
                <div>
                  <span className="tiny-label">Reconnecting…</span>
                  <p className="no-inbox-text">Your saved inbox token is still in this browser, but the server hasn&apos;t confirmed it yet (offline or restarting). Your address appears here as soon as it responds.</p>
                </div>
                <button type="button" className="btn" onClick={() => window.location.reload()}>Retry connection</button>
              </div>
            ) : (
              <div className="no-inbox">
                <div>
                  <span className="tiny-label">No active inbox</span>
                  <p className="no-inbox-text">Generate an address to start receiving mail. It works instantly — no account, no password.</p>
                </div>
                <button type="button" className="btn btn-primary btn-big" onClick={() => void generate()} disabled={creating}>
                  {creating ? 'Generating…' : 'Get a disposable address'}
                </button>
              </div>
            )}

            <div className="address-controls">
              <label>
                <span>Domain</span>
                <select
                  value={settings.domain}
                  onChange={(e) => updateSettings({ domain: e.target.value })}
                  aria-label="Email domain"
                >
                  {config.domains.map((d) => (
                    <option key={d.domain} value={d.domain}>@{d.domain}{d.placeholder ? ' (placeholder)' : ''}</option>
                  ))}
                </select>
              </label>
              <label>
                <span>Lifetime</span>
                <select
                  value={settings.ttlMinutes || config.defaultTtlMinutes}
                  onChange={(e) => updateSettings({ ttlMinutes: Number(e.target.value) })}
                  aria-label="Inbox lifetime"
                >
                  {config.allowedTtlMinutes.map((m) => (
                    <option key={m} value={m}>{ttlLabel(m)}</option>
                  ))}
                </select>
              </label>
              <button type="button" className="btn" onClick={() => setShowSettings((s) => !s)} aria-expanded={showSettings}>
                {showSettings ? 'Hide tools' : 'Inbox tools'}
              </button>
              {inbox && (
                <button type="button" className="btn btn-primary" onClick={() => void generate()} disabled={creating}>
                  {creating ? 'Generating…' : 'Generate new address'}
                </button>
              )}
            </div>

            {showSettings && (
              <div className="tools-row">
                <button type="button" className="btn" onClick={() => void loadMessages()} disabled={!session || loadingMessages}>
                  {loadingMessages ? 'Refreshing…' : 'Refresh inbox'}
                </button>
                <button type="button" className="btn" onClick={() => void clearInbox()} disabled={!session || total === 0}>Clear all mail</button>
                {config.devTestDelivery && session && (
                  <button
                    type="button" className="btn btn-dev"
                    onClick={async () => {
                      try {
                        await api.deliverDevTest(session.inboxId, session.token);
                        toast('info', 'Dev test email delivered through the local test endpoint (not real external mail).');
                        void loadMessages(true);
                      } catch (e) {
                        toast('error', e instanceof Error ? e.message : 'Dev delivery failed.');
                      }
                    }}
                  >
                    Deliver dev test email
                  </button>
                )}
                <span className="tools-note">
                  Tip: pick a lifetime, generate, copy the address, then paste it where a throwaway email is needed.
                </span>
              </div>
            )}
          </section>

          <section className="mail-layout">
            <div className="mail-list panel" aria-label="Inbox messages">
              <div className="panel-head">
                <strong>Inbox</strong>
                <span className="panel-head-right">
                  {unread > 0 && <span className="badge">{unread} new</span>}
                  <button type="button" className="mini-btn" onClick={() => void loadMessages()} disabled={!session || loadingMessages} aria-label="Refresh messages">↻</button>
                </span>
              </div>
              {!session ? (
                <EmptyState
                  title="No inbox yet"
                  text="Generate an address above and any mail sent to it will appear here in real time."
                />
              ) : loadingMessages && messages.length === 0 ? (
                <div className="skeletons" aria-label="Loading messages">
                  {[0, 1, 2].map((i) => <div key={i} className="skeleton" />)}
                </div>
              ) : listError ? (
                <EmptyState title="Couldn’t load messages" text={listError} action={{ label: 'Try again', onClick: () => void loadMessages() }} />
              ) : messages.length === 0 ? (
                <EmptyState
                  title="Waiting for mail…"
                  text={config.inboundConfigured
                    ? 'Nothing has arrived yet. Send a test email to your address from another account and it will show up here automatically.'
                    : 'This deployment has no inbound provider connected yet, so external mail cannot arrive. Operators: see the guide. Dev deployments can use the dev test-delivery button.'}
                />
              ) : (
                <ul className="msg-list">
                  {messages.map((m) => (
                    <li key={m.id}>
                      <button
                        type="button"
                        className={`msg-row ${m.id === selectedId ? 'selected' : ''} ${m.read ? '' : 'unread'}`}
                        onClick={() => void openMessage(m.id)}
                        aria-current={m.id === selectedId ? 'true' : undefined}
                      >
                        <span className="msg-avatar" aria-hidden="true">{(m.fromName || m.from).trim().charAt(0).toUpperCase() || '?'}</span>
                        <span className="msg-main">
                          <span className="msg-top">
                            <strong>{m.fromName || m.from}</strong>
                            <time>{timeAgo(m.receivedAt)}</time>
                          </span>
                          <span className="msg-subject">{m.subject}{m.hasAttachments ? ' 📎' : ''}</span>
                          <span className="msg-preview">{m.preview}</span>
                        </span>
                        {!m.read && <span className="unread-dot" aria-label="Unread" />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {session && nextCursor && (
                <div className="load-more">
                  <button type="button" className="btn" onClick={() => void loadOlderMessages()} disabled={loadingMore}>
                    {loadingMore ? 'Loading…' : 'Load older messages'}
                  </button>
                </div>
              )}
            </div>

            <div className="reader panel" ref={readerRef} aria-label="Email reader">
              <div className="panel-head">
                <strong>Message</strong>
                {detail && (
                  <span className="panel-head-actions">
                    {detail.html && (
                      <>
                        <button type="button" className={`mini-btn ${bodyMode === 'html' ? 'on' : ''}`} onClick={() => setBodyMode('html')}>HTML</button>
                        <button type="button" className={`mini-btn ${bodyMode === 'text' ? 'on' : ''}`} onClick={() => setBodyMode('text')}>Text</button>
                      </>
                    )}
                    <button type="button" className="mini-btn danger" onClick={() => void deleteSelected()}>Delete</button>
                  </span>
                )}
              </div>
              {!selectedId ? (
                <EmptyState title="Select a message" text="Choose a message to read it here. HTML mail is sanitized and opened in a locked-down viewer — scripts and tracking pixels from senders never run." />
              ) : detailLoading ? (
                <div className="skeletons pad" aria-label="Loading message"><div className="skeleton tall" /><div className="skeleton" /></div>
              ) : detail ? (
                <article className="reader-body">
                  {detail.warnings.length > 0 && (
                    <div className="warnings">
                      {detail.warnings.map((w, i) => (
                        <p key={i} className="warning"><strong>Heads up:</strong> {w.detail}</p>
                      ))}
                    </div>
                  )}
                  <h2>{detail.subject}</h2>
                  <dl className="meta-grid">
                    <div><dt>From</dt><dd>{detail.fromName ? `${detail.fromName} <${detail.from}>` : detail.from}</dd></div>
                    <div><dt>To</dt><dd>{[...detail.to, ...detail.cc].join(', ')}</dd></div>
                    <div><dt>Received</dt><dd>{formatWhen(detail.receivedAt)}</dd></div>
                  </dl>
                  {detail.attachments.length > 0 && (
                    <div className="attachments">
                      <h3>Attachments</h3>
                      <ul>
                        {detail.attachments.map((a) => (
                          <li key={a.id} className={a.rejected ? 'rejected' : ''}>
                            <span className="att-name">{a.filename}</span>
                            <span className="att-size">{formatBytes(a.size)}</span>
                            {a.rejected ? (
                              <span className="att-reason">Blocked — {a.rejectReason ?? 'unsafe file type'}</span>
                            ) : a.downloadUrl && session ? (
                              <button
                                type="button" className="mini-btn"
                                onClick={() => void downloadAttachment(a.downloadUrl!, session.token, a.filename).catch((e) => toast('error', e instanceof Error ? e.message : 'Download failed.'))}
                              >
                                Download
                              </button>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {bodyMode === 'html' && readerHtml ? (
                    <iframe
                      className="mail-frame"
                      title={`Email content: ${detail.subject}`}
                      sandbox="allow-popups"
                      srcDoc={readerHtml}
                    />
                  ) : (
                    <pre className="mail-text">{detail.text || '(empty body)'}</pre>
                  )}
                  <p className="reader-note">Remote images from senders are blocked to stop tracking pixels. Links open in a new tab.</p>
                </article>
              ) : (
                <EmptyState title="Message unavailable" text="It may have been deleted or the inbox expired." />
              )}
            </div>
          </section>

          <section id="how" className="how">
            <h2>How B0RN3R MA1L works</h2>
            <div className="how-grid">
              <div><span>1</span><h3>Generate</h3><p>Random, unguessable addresses on verified domains. No account, no password — your access token never leaves this browser except to your own inbox.</p></div>
              <div><span>2</span><h3>Receive</h3><p>Mail arrives through a real inbound provider webhook, is parsed, deduplicated, and pushed to your open inbox in real time over SSE (with polling fallback).</p></div>
              <div><span>3</span><h3>Read safely</h3><p>HTML is sanitized on the server, remote tracking images are stripped, scripts can never run, and dangerous attachments are blocked.</p></div>
              <div><span>4</span><h3>Disappear</h3><p>When the countdown ends, the inbox and all messages are deleted automatically — and any mail older than a day is purged even sooner. Don&apos;t use a temporary address for anything you need to keep.</p></div>
            </div>
            <p className="how-note">
              Honest limits: temporary email is for sign-up verification and one-off messages — not privacy or anonymity guarantees,
              and not for password resets on accounts you care about. Anyone with your inbox token can read the inbox, so treat the page like a mailbox key.
              {placeholderDomain ? ' Some domains listed here may be placeholders until an operator connects a real domain.' : ''}
            </p>
          </section>
        </main>
      )}

      <footer className="footer">
        <span>{config.appName} — disposable inboxes, deleted on schedule · mail auto-deletes after {config.messageRetentionHours}h.</span>
        <span>
          {config.inboundConfigured
            ? `Receiving via: ${config.providersConfigured.join(', ') || 'configured provider'}`
            : 'Inbound provider: not configured'}
          {placeholderDomain ? ' · placeholder domain in use' : ''}
        </span>
      </footer>

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role="status">{t.text}</div>
        ))}
      </div>
    </div>
  );
}

function EmptyState({ title, text, action }: { title: string; text: string; action?: { label: string; onClick: () => void } }) {
  return (
    <div className="empty">
      <div className="empty-icon" aria-hidden="true">
        <svg viewBox="0 0 48 48" width="44" height="44" fill="none"><rect x="6" y="12" width="36" height="26" rx="4" stroke="currentColor" strokeWidth="2.4"/><path d="M7 15l17 12L41 15" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round"/></svg>
      </div>
      <strong>{title}</strong>
      <p>{text}</p>
      {action && <button type="button" className="btn" onClick={action.onClick}>{action.label}</button>}
    </div>
  );
}

function AdminView({ toast }: { toast: (kind: Toast['kind'], text: string) => void }) {
  const [token, setToken] = useState('');
  const [authed, setAuthed] = useState(false);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [meta, setMeta] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const res = await api.adminStats();
      setStats(res.stats); setMeta(res); setAuthed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load admin stats.');
      setAuthed(false);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const login = async () => {
    try {
      await api.adminLogin(token);
      setToken('');
      await load();
      toast('success', 'Admin session started.');
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Login failed.');
    }
  };

  if (!authed) {
    return (
      <main className="narrow">
        <section className="panel pad-panel">
          <p className="eyebrow">Restricted</p>
          <h1>Admin sign-in</h1>
          <p className="muted">Enter the server&apos;s <code>ADMIN_TOKEN</code>. If login is unavailable, the operator hasn&apos;t configured an admin token on this deployment.</p>
          {error && <div className="notice notice-error">{error}</div>}
          <form className="admin-form" onSubmit={(e) => { e.preventDefault(); void login(); }}>
            <label>
              <span>Admin token</span>
              <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="current-password" required />
            </label>
            <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? 'Checking…' : 'Sign in'}</button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="admin-main">
      <section className="admin-head">
        <div>
          <p className="eyebrow">Protected area</p>
          <h1>Administration</h1>
          <p className="muted">Store: <code>{meta?.store}</code> · Receiving: <strong>{meta?.inboundConfigured ? 'configured' : 'NOT configured'}</strong></p>
        </div>
        <div className="admin-head-actions">
          <button type="button" className="btn" onClick={() => void load()} disabled={loading}>Refresh</button>
          <button
            type="button"
            className="btn"
            disabled={loading}
            onClick={async () => {
              try {
                const r = await api.adminGmailPoll();
                toast('success', `Gmail check complete: fetched=${r.fetched} new=${r.accepted} duplicates=${r.duplicates} ignored=${r.ignored}, ${r.gmailDeleted} expired Gmail copies deleted.`);
                await load();
              } catch (e) { toast('error', e instanceof Error ? e.message : 'Gmail check failed.'); }
            }}
          >
            Check Gmail now
          </button>
          <button
            type="button" className="btn btn-primary"
            onClick={async () => {
              try {
                const r = await api.adminCleanup();
                toast('success', `Cleanup complete: ${r.expiredInboxesDeleted} expired inbox(es) deleted, ${r.messagesPurged} old message(s) purged.`);
                await load();
              } catch (e) { toast('error', e instanceof Error ? e.message : 'Cleanup failed.'); }
            }}
          >
            Run cleanup now
          </button>
        </div>
      </section>

      {stats && (
        <>
          <section className="stat-grid" aria-label="System statistics">
            <StatCard label="Inboxes generated (all-time)" value={stats.totalInboxes} />
            <StatCard label="Active inboxes" value={stats.activeInboxes} />
            <StatCard label="Expired, awaiting cleanup" value={stats.expiredInboxesPendingCleanup} />
            <StatCard label="Messages received (all-time)" value={stats.totalMessages} />
            <StatCard label="Unread messages" value={stats.unreadMessages} />
            <StatCard label="Attachments" value={stats.totalAttachments} />
            <StatCard label="Attachment storage" value={formatBytes(stats.storageBytes)} />
            <StatCard label="Failed webhooks (24h)" value={stats.failedWebhooks24h} />
            <StatCard label="Rate-limit events (24h)" value={stats.rateLimitEvents24h} />
          </section>

          <section className="panel pad-panel">
            <h2>Provider &amp; domain status</h2>
            <ul className="status-list">
              {Object.entries(meta.providers ?? {}).map(([name, on]) => (
                <li key={name}><span>{name}</span><strong className={on ? 'ok' : 'off'}>{on ? 'configured' : 'not configured'}</strong></li>
              ))}
              {(meta.domains ?? []).map((d: any) => (
                <li key={d.domain}><span>@{d.domain}</span><strong className={d.placeholder ? 'off' : 'ok'}>{d.placeholder ? 'placeholder — cannot receive mail' : 'real domain'}</strong></li>
              ))}
            </ul>
            <h3>Webhook outcomes (24h)</h3>
            {Object.keys(stats.webhooks24h).length === 0 ? (
              <p className="muted">No webhook deliveries recorded yet.</p>
            ) : (
              <ul className="status-list">
                {Object.entries(stats.webhooks24h).map(([k, v]) => <li key={k}><span>{k}</span><strong>{v}</strong></li>)}
              </ul>
            )}
          </section>

          <section className="panel pad-panel">
            <h2>Recent webhook events</h2>
            {stats.recentWebhookEvents.length === 0 ? <p className="muted">None yet.</p> : (
              <div className="table-wrap"><table>
                <thead><tr><th>When</th><th>Provider</th><th>Status</th><th>Detail</th></tr></thead>
                <tbody>{stats.recentWebhookEvents.map((e) => (
                  <tr key={e.id}><td>{formatWhen(e.createdAt)}</td><td>{e.provider}</td><td><code>{e.status}</code></td><td>{e.detail ?? ''}</td></tr>
                ))}</tbody>
              </table></div>
            )}
            <h3>Recent system events</h3>
            {stats.recentSystemEvents.length === 0 ? <p className="muted">None yet.</p> : (
              <div className="table-wrap"><table>
                <thead><tr><th>When</th><th>Type</th><th>Detail</th></tr></thead>
                <tbody>{stats.recentSystemEvents.map((e) => (
                  <tr key={e.id}><td>{formatWhen(e.createdAt)}</td><td><code>{e.type}</code></td><td>{e.detail ?? ''}</td></tr>
                ))}</tbody>
              </table></div>
            )}
          </section>
        </>
      )}
    </main>
  );
}

function StatCard({ label, value }: { label: string; value: string | number }) {
  return <div className="stat-card"><span>{label}</span><strong>{value}</strong></div>;
}

function GuideView({ config }: { config: PublicConfig }) {
  return (
    <main className="guide">
      <p className="eyebrow">For operators</p>
      <h1>Connecting real inbound email</h1>
      <p className="hero-sub">
        B0RN3R MA1L generates addresses on your domains, but mail can only arrive once a receiving provider is
        connected and that domain&apos;s MX records point at it. Pick <strong>one</strong> provider below — Gmail plus-addressing needs no domain at all; the others need a domain you own, verified with MX records — then set the matching secrets on the server. Full step-by-step DNS values live in <code>docs/PROVIDERS.md</code> in the repository.
      </p>
      <p className={`notice ${config.inboundConfigured ? 'notice-info' : 'notice-warn'}`} role="status">
        This deployment: <strong>{config.inboundConfigured ? `receiving via ${config.providersConfigured.join(', ') || 'configured provider'}` : 'no inbound provider configured yet'}</strong>
        {config.domains.some((d) => d.placeholder) ? ' · at least one placeholder domain is listed (it cannot receive mail).' : '.'}
      </p>

      <div className="how-grid guide-grid">
        <article className="panel pad-panel">
          <h2>Mailgun <span className="tag">recommended for speed</span></h2>
          <ol>
            <li>Add &amp; verify your domain in Mailgun (SPF/DKIM records it gives you).</li>
            <li>Point the domain&apos;s <strong>MX</strong> records at Mailgun&apos;s inbound hosts.</li>
            <li>Create an inbound <em>Route</em> matching <code>*@your-domain</code> that forwards to <code>POST https://YOUR-API/api/webhooks/mailgun</code>.</li>
            <li>Set <code>MAILGUN_SIGNING_KEY</code> on the server (Mailgun → Settings → API keys → HTTP webhook signing key).</li>
          </ol>
          <p className="muted">Signatures are verified (HMAC-SHA256) with a 1-hour replay window; duplicates are deduplicated.</p>
        </article>
        <article className="panel pad-panel">
          <h2>Postmark</h2>
          <ol>
            <li>Create a <em>Server</em> in Postmark and add your domain as an <em>Inbound Domain</em>.</li>
            <li>Point <strong>MX</strong> at Postmark&apos;s inbound host and verify.</li>
            <li>Set the inbound webhook URL to <code>https://YOUR-API/api/webhooks/postmark</code> with HTTP Basic Auth credentials.</li>
            <li>Set <code>POSTMARK_INBOUND_USERNAME</code> + <code>POSTMARK_INBOUND_PASSWORD</code> (or <code>POSTMARK_WEBHOOK_SECRET</code>) on the server.</li>
          </ol>
          <p className="muted">Postmark parses mail for you (JSON + base64 attachments) — the simplest integration.</p>
        </article>
        <article className="panel pad-panel">
          <h2>Cloudflare Email Routing</h2>
          <ol>
            <li>Add your domain to Cloudflare and enable <strong>Email Routing</strong> (it adds MX records).</li>
            <li>Deploy the bundled Worker in <code>cloudflare-worker/</code> with <code>API_BASE_URL</code> and a shared <code>WEBHOOK_SECRET</code>.</li>
            <li>Route <code>*@your-domain</code> (catch-all) to that Worker.</li>
            <li>Set the same secret as <code>CLOUDFLARE_WEBHOOK_SECRET</code> on the server.</li>
          </ol>
          <p className="muted">Cheapest at scale (Cloudflare routing is free on most plans; Workers parse with postal-mime). Deliveries are HMAC-signed with a 5-minute replay window.</p>
        </article>
        <article className="panel pad-panel">
          <h2>Amazon SES (via forwarder)</h2>
          <ol>
            <li>Verify your domain in SES and create a Receipt Rule set pointing MX at SES.</li>
            <li>Store raw mail in S3, trigger a Lambda that parses it (or forwards the raw MIME) to <code>POST /api/webhooks/cloudflare</code> using the same signed-JSON format as the Cloudflare Worker.</li>
            <li>Set <code>CLOUDFLARE_WEBHOOK_SECRET</code> on the server.</li>
          </ol>
          <p className="muted">SES receiving is powerful but the most moving parts (S3 + Lambda + SNS). The generic signed endpoint keeps B0RN3R MA1L unchanged.</p>
        </article>
        <article className="panel pad-panel">
          <h2>Gmail plus-addressing <span className="tag">no domain needed</span></h2>
          <ol>
            <li>Use a Gmail account as the receiving mailbox (your own, or a dedicated one). Enable IMAP in Gmail settings and create an <em>App Password</em> (your Google account needs 2-Step Verification).</li>
            <li>Set <code>GMAIL_USER</code> + <code>GMAIL_APP_PASSWORD</code> on the server. Generated addresses look like <code>yo.urname+kivorun4821taze@gmail.com</code> — Gmail delivers mail sent to them into that inbox.</li>
            <li>On Render/Docker the server polls IMAP every 45s automatically. On Vercel, point a free external cron (e.g. cron-job.org, every minute) at <code>GET /api/cron/gmail-poll</code> with the <code>CRON_SECRET</code> bearer.</li>
          </ol>
          <p className="muted">Tradeoffs: mail lands in that Gmail inbox first, and its copy there is deleted automatically once it passes the retention window — real mail in that inbox is never touched, delivery waits for the next poll, and one mailbox serves the whole deployment. Only mail to the generated <code>+…</code> addresses is ingested — your real mail is ignored.</p>
        </article>
      </div>

      <section className="panel pad-panel">
        <h2>Required server configuration</h2>
        <ul className="env-list">
          <li><code>EMAIL_DOMAINS</code> — comma-separated domains matching your verified MX setup, e.g. <code>mail.your-domain.com</code></li>
          <li><code>GMAIL_USER</code> + <code>GMAIL_APP_PASSWORD</code> — Gmail plus-addressing mode (addresses become <code>you+randomtag@gmail.com</code>; overrides <code>EMAIL_DOMAINS</code>)</li>
          <li><code>DATABASE_URL</code> — Postgres connection string (Supabase pooler URL recommended)</li>
          <li><code>ADMIN_TOKEN</code> — long random secret for the admin panel (unset = admin disabled)</li>
          <li><code>ADMIN_SESSION_SECRET</code> — random secret used to sign admin sessions &amp; inline-image URLs</li>
          <li>Provider secret(s) from above. Never commit these — use your host&apos;s env vars.</li>
        </ul>
        <p className="muted">Then verify end-to-end: generate an address, send a real email from an external account (e.g. Gmail), and confirm it appears in the inbox within seconds. See <code>docs/DEPLOYMENT.md</code>.</p>
      </section>
    </main>
  );
}
