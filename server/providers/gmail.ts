import { randomInt } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { LoadedConfig } from '../config.js';
import type { SseHub } from '../hub.js';
import { ingestParsed } from '../ingest.js';
import type { Store } from '../store.js';
import type { ParsedInbound } from '../types.js';

/**
 * Gmail plus-addressing inbound provider — needs NO custom domain.
 *
 * How it works: anyone on the internet can send mail to
 * `<gmail-user>+<random-tag>@gmail.com` and Gmail delivers it into that
 * account's inbox (plus-addressing is standard Gmail behaviour; dots in
 * the local part are ignored too). TempMail generates inboxes with such
 * addresses, then polls the operator's Gmail inbox over IMAP, picks out
 * messages addressed to `<user>+<random-tag>@gmail.com`, and feeds them into the
 * shared ingest pipeline. Everything else in the mailbox (the operator's
 * real mail) is ignored by the generated-address pattern gate.
 *
 * Honest tradeoffs vs a real domain provider:
 * - Mail physically lands in the operator's Gmail inbox first (visible
 *   there, counts against storage; a Gmail filter can auto-label it).
 * - Polling latency: up to one poll interval (45s on long-lived hosts;
 *   on Vercel, however often your external cron pings the poll endpoint).
 * - Every folder is read (INBOX, Spam, Trash, custom labels — the
 *   [Gmail]/All Mail aggregate view excepted), so temp mail arrives
 *   wherever Gmail files it. Mailbox copies are deleted once they pass
 *   the retention window (MESSAGE_RETENTION_HOURS, default 24h);
 *   real mail in that box is never touched.
 * - Requires IMAP enabled + an app password (Google account with
 *   2-Step Verification). One mailbox serves the whole deployment.
 * - The address is recognisably a Gmail plus-address.
 *
 * On long-lived hosts (Render/Docker) server/index.ts polls every 45s.
 * On Vercel, point any free external cron (e.g. cron-job.org, every
 * minute) at `GET /api/cron/gmail-poll` with the CRON_SECRET bearer —
 * Vercel's own Hobby cron only runs daily, which is too slow for mail.
 */

export interface RawMailMessage {
  uid: number;
  source: Buffer;
}

export interface GmailPollResult {
  fetched: number;
  accepted: number;
  duplicates: number;
  dropped: number;
  ignored: number;
  /** Mailbox copies deleted from Gmail by the retention sweep. */
  gmailDeleted: number;
  lastUid: number;
}

type Addr = { address: string; name?: string };

function addrList(v: unknown): Addr[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.flatMap((item: any) => addrList(item));
  const obj = v as { value?: Addr[]; address?: string; name?: string };
  if (Array.isArray(obj.value)) return obj.value;
  return obj.address ? [obj as Addr] : [];
}

/**
 * True when `address` is one of our generated plus-addresses:
 * `<gmailLocalPart>+<randomTag>@gmail.com` (case-insensitive; dots
 * anywhere in the local part are ignored, matching Gmail's delivery
 * rules). Older `+tm…` addresses still match. The tag must be a
 * reasonably long alphanumeric string: generated tags are random
 * syllables/digits (see generateGmailTag), so addresses look like
 * ordinary human plus-addresses instead of a fixed `+tm<token>`
 * template — while ingest still requires an exact match with a live
 * generated inbox, so loose pattern-matching here is safe.
 */
export function isTempMailRecipient(address: string, gmailLocalPart: string): boolean {
  const m = address.toLowerCase().trim().match(/^([^@\s]+)@gmail\.com$/);
  if (!m) return false;
  const local = m[1]!.replace(/\./g, '');
  const base = gmailLocalPart.toLowerCase().replace(/\./g, '');
  if (!local.startsWith(`${base}+`)) return false;
  const tag = local.slice(base.length + 1);
  return /^[a-z0-9]{8,40}$/.test(tag);
}

export interface GmailCopyCandidate {
  uid: number;
  internalDate: Date;
  recipients: string[];
}

/**
 * Which mailbox copies may be deleted: temp mail (generated +tag
 * recipients only — real/system mail to the base address is never
 * touched) that arrived before the retention cutoff.
 */
export function findExpiredTempMailUids(
  candidates: GmailCopyCandidate[],
  cutoff: Date,
  gmailLocalPart: string,
): number[] {
  const cutoffMs = cutoff.getTime();
  return candidates
    .filter((c) => c.internalDate.getTime() < cutoffMs
      && c.recipients.some((r) => isTempMailRecipient(r, gmailLocalPart)))
    .map((c) => c.uid);
}

const TAG_SYLLABLES = [
  'ba', 'bo', 'de', 'fi', 'ga', 'ho', 'ju', 'ka', 'ke', 'ko', 'lo', 'lu',
  'ma', 'mi', 'mo', 'na', 'no', 'nu', 'pi', 'po', 'qu', 'ra', 're', 'ri',
  'ru', 'sa', 'se', 'so', 'ta', 'ti', 'to', 'tu', 'va', 've', 'vi', 'vo',
  'wa', 'xa', 'yo', 'yu', 'ze', 'zu',
] as const;
const TAG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Random plus-tag for a new Gmail-mode inbox, e.g. `kivorun4821taze`.
 * Pronounceable syllables + digits + a random suffix, with a variable
 * length (14–22 chars), so generated addresses look like ordinary
 * human plus-addresses rather than a fixed `+tm<token>` template.
 * The mechanism underneath is unchanged: Gmail delivers any
 * `<user>+<tag>@gmail.com` into the same mailbox.
 */
export function generateGmailTag(): string {
  let tag = '';
  const syllables = 4 + randomInt(3); // 4–6
  for (let i = 0; i < syllables; i++) tag += TAG_SYLLABLES[randomInt(TAG_SYLLABLES.length)];
  const digits = 3 + randomInt(3); // 3–5
  for (let i = 0; i < digits; i++) tag += String(randomInt(10));
  const suffix = 3 + randomInt(3); // 3–5
  for (let i = 0; i < suffix; i++) tag += TAG_ALPHABET[randomInt(TAG_ALPHABET.length)];
  return tag;
}

/**
 * UI-facing variant of a generated Gmail address: the same deliverable
 * mailbox, dressed to look like an ordinary human address instead of
 * the backend's canonical `<user>+<tag>@gmail.com` (which stays stored
 * and is what ingest matches against). Gmail ignores dots and case in
 * the local part, so the dotted/capitalized display form delivers to
 * the identical inbox, and ingest already bridges both forms.
 * Deterministic per seed (the inbox public id), so an inbox always
 * shows the same variant without storing it. Non-Gmail addresses are
 * returned unchanged.
 */
function seededRandom(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sprinkleDotsSeeded(s: string, maxDots: number, rand: () => number): string {
  const dotCount = Math.floor(rand() * (maxDots + 1));
  if (dotCount === 0 || s.length < 4) return s;
  const positions = new Set<number>();
  let guard = 0;
  while (positions.size < dotCount && guard++ < 24) {
    positions.add(1 + Math.floor(rand() * (s.length - 1)));
  }
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (positions.has(i)) out += '.';
    out += s[i];
  }
  return out;
}

export function toDisplayAddress(address: string, seed: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return address;
  const domain = address.slice(at + 1);
  if (domain.toLowerCase() !== 'gmail.com') return address;
  const local = address.slice(0, at);
  const plus = local.indexOf('+');
  if (plus <= 0) return address;
  const rand = seededRandom(seed);
  let base = sprinkleDotsSeeded(local.slice(0, plus), 3, rand);
  if (rand() < 0.25) base = base.charAt(0).toUpperCase() + base.slice(1);
  let tag = sprinkleDotsSeeded(local.slice(plus + 1), 1, rand);
  if (rand() < 0.25) tag = tag.charAt(0).toUpperCase() + tag.slice(1);
  return `${base}+${tag}@${domain}`;
}

export async function rawToParsed(
  source: Buffer,
  uid: number,
): Promise<{ parsed: ParsedInbound; deliveredTo: string | null }> {
  const mail = await simpleParser(source);
  const from = addrList(mail.from)[0];
  const headers: Record<string, string> = Object.fromEntries(
    (mail.headerLines ?? []).map((h) => [h.key, h.line]),
  );
  const deliveredHeader = headers['delivered-to'] ?? '';
  const deliveredTo =
    deliveredHeader.match(/<([^>]+)>/)?.[1] ??
    (deliveredHeader.includes('@') ? deliveredHeader.trim().toLowerCase() : null);
  return {
    parsed: {
      provider: 'gmail',
      // Message-ID is stable across re-polls (ingest dedups on it); the
      // UID fallback is also stable per mailbox.
      providerMessageId: typeof mail.messageId === 'string' ? mail.messageId : `gmail-uid-${uid}`,
      fromAddress: (from?.address ?? '').toLowerCase(),
      fromName: from?.name ?? null,
      toAddresses: addrList(mail.to).map((a) => a.address.toLowerCase()),
      ccAddresses: addrList(mail.cc).map((a) => a.address.toLowerCase()),
      subject: mail.subject ?? '(no subject)',
      textBody: mail.text ?? '',
      htmlBody: typeof mail.html === 'string' ? mail.html : null,
      headers,
      receivedAt: mail.date ?? undefined,
      attachments: mail.attachments.map((a) => ({
        filename: a.filename ?? 'attachment',
        mimeType: a.contentType || 'application/octet-stream',
        content: a.content,
        contentId: a.contentId ?? null,
        isInline: a.contentDisposition === 'inline',
      })),
    },
    deliveredTo,
  };
}

/**
 * One poll round with injectable fetch/ingest (unit-testable without IMAP).
 * Only messages whose recipients match our generated-address pattern are ingested;
 * the rest of the mailbox is counted as `ignored` and left untouched.
 * (Bodies are fetched with BODY.PEEK, so \Seen state is not modified.)
 */
export async function pollGmailOnce(opts: {
  fetchRaw: () => Promise<RawMailMessage[]>;
  ingestOne: (p: ParsedInbound) => Promise<{ status: string }>;
  gmailLocalPart: string;
  lastUid: number;
}): Promise<GmailPollResult> {
  const raws = await opts.fetchRaw();
  const result: GmailPollResult = {
    fetched: raws.length,
    accepted: 0,
    duplicates: 0,
    dropped: 0,
    ignored: 0,
    gmailDeleted: 0,
    lastUid: opts.lastUid,
  };
  for (const raw of raws) {
    result.lastUid = Math.max(result.lastUid, raw.uid);
    const { parsed, deliveredTo } = await rawToParsed(raw.source, raw.uid);
    const candidates = [...parsed.toAddresses, ...parsed.ccAddresses, ...(deliveredTo ? [deliveredTo] : [])];
    if (!candidates.some((a) => isTempMailRecipient(a, opts.gmailLocalPart))) {
      result.ignored += 1;
      continue;
    }
    const r = await opts.ingestOne(parsed);
    if (r.status === 'accepted') result.accepted += 1;
    else if (r.status === 'duplicate') result.duplicates += 1;
    else result.dropped += 1;
  }
  return result;
}

const FIRST_POLL_WINDOW = 100;
const MAX_PER_POLL = 50;
/** Bound total work per poll round across all folders (INBOX goes first). */
const POLL_TOTAL_CAP = 150;

/**
 * Which mailboxes to read. Gmail files mail well beyond INBOX (Spam,
 * Trash, custom labels created by filters, ...), so read everywhere
 * mail can land. The only exclusion is the "All Mail" aggregate view
 * (matched by name or the \All special-use flag): it merges the other
 * folders, so reading those covers everything in it without fetching
 * every message several times. Dedup on Message-ID makes any overlap
 * harmless anyway. INBOX is returned first.
 */
export function selectMailboxesToPoll(
  boxes: Array<{ path: string; specialUse?: string }>,
): string[] {
  const paths = boxes
    .filter((b) => b.specialUse !== '\\All' && !/(^|\/)all mail$/i.test(b.path))
    .map((b) => b.path);
  return paths.sort((a, b) => {
    if (a === 'INBOX') return -1;
    if (b === 'INBOX') return 1;
    return 0;
  });
}

interface MailboxFetchResult {
  mails: RawMailMessage[];
  uidNext: number;
  deletedCopies: number;
}

/** Fetch new mail (and run the retention sweep) in one folder on an open connection. */
async function fetchFromMailbox(
  client: ImapFlow,
  mailbox: string,
  lastUid: number,
  retentionMs: number,
  gmailLocalPart: string,
): Promise<MailboxFetchResult> {
  const lock = await client.getMailboxLock(mailbox);
  try {
    const status = await client.status(mailbox, { uidNext: true });
    const uidNext = status && status.uidNext ? status.uidNext : 1;
    // First poll of this folder on a fresh instance: only look at the
    // most recent window (older mail predates this deployment/inbox
    // anyway, and ingest dedup makes any overlap harmless).
    const from = lastUid > 0 ? lastUid + 1 : Math.max(1, uidNext - FIRST_POLL_WINDOW);
    const mails: RawMailMessage[] = [];
    if (from < uidNext) {
      for await (const msg of client.fetch({ uid: `${from}:*` }, { uid: true, source: true }, { uid: true })) {
        if (msg.source) mails.push({ uid: msg.uid, source: Buffer.from(msg.source) });
        if (mails.length >= MAX_PER_POLL) break;
      }
    }
    // Retention sweep: delete mailbox copies of temp mail older than
    // the retention window (TempMail's DB rows are purged separately).
    // Only generated +tag mail is eligible — real mail stays put.
    let deletedCopies = 0;
    try {
      const cutoff = new Date(Date.now() - retentionMs);
      const oldUids = await client.search({ before: cutoff });
      if (Array.isArray(oldUids) && oldUids.length > 0) {
        const candidates: GmailCopyCandidate[] = [];
        for await (const msg of client.fetch(
          { uid: oldUids.slice(0, 250).join(',') },
          { uid: true, internalDate: true, envelope: true },
          { uid: true },
        )) {
          const env = msg.envelope;
          const recipients = [...(env?.to ?? []), ...(env?.cc ?? [])]
            .map((a) => a?.address ?? '')
            .filter(Boolean);
          const internalDate = msg.internalDate instanceof Date ? msg.internalDate : new Date(msg.internalDate ?? '');
          if (!Number.isNaN(internalDate.getTime())) candidates.push({ uid: msg.uid, internalDate, recipients });
        }
        for (const uid of findExpiredTempMailUids(candidates, cutoff, gmailLocalPart)) {
          try {
            if (await client.messageDelete(uid, { uid: true })) deletedCopies += 1;
          } catch {
            // One stubborn message must not block the rest.
          }
        }
      }
    } catch {
      // Mailbox-copy cleanup is best-effort; ingest already succeeded.
    }
    return { mails, uidNext, deletedCopies };
  } finally {
    lock.release();
  }
}

/**
 * Connect once and read every folder mail can land in (INBOX, Spam,
 * Trash, custom labels, ...). Per-folder UID watermarks live in the
 * map passed in (process-local; store dedup makes overlaps harmless).
 * A folder that errors is skipped so one odd mailbox (e.g. a virtual
 * label Gmail refuses to lock) never blocks the rest.
 */
async function fetchAllMailboxes(
  user: string,
  password: string,
  retentionMs: number,
  gmailLocalPart: string,
  watermarks: Map<string, number>,
): Promise<{ mails: RawMailMessage[]; deletedCopies: number }> {
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass: password },
    logger: false,
    socketTimeout: 30_000,
  });
  await client.connect();
  try {
    let targets: string[];
    try {
      targets = selectMailboxesToPoll(await client.list());
    } catch {
      targets = ['INBOX'];
    }
    if (!targets.includes('INBOX')) targets = ['INBOX', ...targets];
    const mails: RawMailMessage[] = [];
    let deletedCopies = 0;
    for (const mailbox of targets) {
      if (mails.length >= POLL_TOTAL_CAP) break;
      try {
        const lastUid = watermarks.get(mailbox) ?? 0;
        const r = await fetchFromMailbox(client, mailbox, lastUid, retentionMs, gmailLocalPart);
        mails.push(...r.mails);
        deletedCopies += r.deletedCopies;
        // Advance past everything fetched in this folder (ignored
        // personal mail included). If nothing was fetched, jump to the
        // current tail so the next poll only looks at genuinely new mail.
        const fetchedMax = r.mails.reduce((mx, m) => Math.max(mx, m.uid), 0);
        watermarks.set(mailbox, r.mails.length === 0 ? Math.max(lastUid, r.uidNext - 1) : fetchedMax);
      } catch {
        // Skip this folder this round; try the rest.
      }
    }
    return { mails, deletedCopies };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

// Process-local per-folder UID watermarks + single-flight guard. On
// serverless there may be several warm instances; each tracks its own
// watermarks and the store's dedup key keeps concurrent polls idempotent.
const lastUids = new Map<string, number>();
let inFlight: Promise<GmailPollResult> | null = null;

export function pollGmail(cfg: LoadedConfig, store: Store, hub?: SseHub): Promise<GmailPollResult> {
  if (inFlight) return inFlight;
  inFlight = (async (): Promise<GmailPollResult> => {
    const user = cfg.GMAIL_USER!;
    // App passwords are displayed in space-separated groups; strip
    // whitespace so copy/paste variants still authenticate.
    const password = cfg.GMAIL_APP_PASSWORD!.replace(/\s+/g, '');
    const { mails, deletedCopies } = await fetchAllMailboxes(user, password, cfg.messageRetentionMs, cfg.gmailLocalPart, lastUids);
    const result = await pollGmailOnce({
      fetchRaw: async () => mails,
      ingestOne: (p) => ingestParsed(p, store, cfg, hub),
      gmailLocalPart: cfg.gmailLocalPart,
      lastUid: 0,
    });
    result.gmailDeleted = deletedCopies;
    return result;
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
