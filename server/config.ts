import { z } from 'zod';

const intFromString = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().positive());

const boolFromString = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

function csvList(v: string | undefined, def: string[]): string[] {
  if (!v || !v.trim()) return def;
  return v
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: intFromString(4000),
  APP_NAME: z.string().default('B0RN3R MA1L'),
  // Domains we generate addresses on. MUST be domains whose MX records point
  // at the configured inbound provider. Defaults to a clearly-local domain.
  EMAIL_DOMAINS: z.string().optional(),
  DEFAULT_TTL_MINUTES: intFromString(60),
  ALLOWED_TTL_MINUTES: z.string().optional(),
  MAX_TTL_MINUTES: intFromString(1440),
  MESSAGE_RETENTION_HOURS: intFromString(24),
  DATABASE_URL: z.string().optional(),
  // 'auto' = Postgres bytea when DATABASE_URL is set, in-memory otherwise.
  ATTACHMENT_STORE: z.enum(['auto', 'db', 'memory']).default('auto'),
  CORS_ORIGINS: z.string().optional(),
  // Inbound providers
  MAILGUN_SIGNING_KEY: z.string().optional(),
  POSTMARK_INBOUND_USERNAME: z.string().optional(),
  POSTMARK_INBOUND_PASSWORD: z.string().optional(),
  POSTMARK_WEBHOOK_SECRET: z.string().optional(),
  CLOUDFLARE_WEBHOOK_SECRET: z.string().optional(),
  // Gmail plus-addressing (no custom domain): mail to <user>+<random-tag>@gmail.com
  // is delivered into GMAIL_USER's inbox and polled via IMAP.
  GMAIL_USER: z.string().optional(),
  GMAIL_APP_PASSWORD: z.string().optional(),
  GMAIL_POLL_ON_READ: boolFromString.default('true'),
  // Dev-only local webhook + test delivery (never enable in production)
  ALLOW_LOCAL_WEBHOOK: boolFromString,
  LOCAL_WEBHOOK_SECRET: z.string().optional(),
  ALLOW_DEV_TEST_DELIVERY: boolFromString,
  // Admin
  ADMIN_TOKEN: z.string().optional(),
  ADMIN_SESSION_SECRET: z.string().optional(),
  CRON_SECRET: z.string().optional(),
  // Limits
  MAX_ATTACHMENT_BYTES: intFromString(10 * 1024 * 1024),
  MAX_MESSAGE_ATTACHMENTS_BYTES: intFromString(25 * 1024 * 1024),
  MAX_ATTACHMENTS_PER_MESSAGE: intFromString(10),
  RATE_LIMIT_CREATE_PER_MIN: intFromString(10),
  RATE_LIMIT_API_PER_MIN: intFromString(300),
  IP_HASH_SALT: z.string().default('change-me-ip-salt'),
  SERVE_STATIC: boolFromString.default('true'),
});

export type AppConfig = ReturnType<typeof loadConfig>;

export function loadConfig(overrides: Partial<z.infer<typeof envSchema>> = {}) {
  const parsed = envSchema.parse({ ...process.env, ...overrides });
  const gmailUser = (parsed.GMAIL_USER ?? '').trim().toLowerCase();
  const gmailLocalPart = gmailUser.includes('@') ? gmailUser.split('@')[0]! : '';
  const gmailConfigured = Boolean(gmailUser && parsed.GMAIL_APP_PASSWORD && gmailLocalPart);
  // Gmail mode takes precedence: generated addresses are plus-addresses on
  // gmail.com and EMAIL_DOMAINS is ignored until Gmail vars are removed.
  const domains = gmailConfigured ? ['gmail.com'] : csvList(parsed.EMAIL_DOMAINS, ['tempmail.local']);
  const allowedTtls = csvList(parsed.ALLOWED_TTL_MINUTES, ['10', '30', '60', '180', '720', '1440'])
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  return {
    ...parsed,
    // Brand is fixed in code: a stale APP_NAME env var (e.g. copied from
    // the old TempMail deployment into a new Vercel project) must never
    // override the wordmark shown in the UI.
    APP_NAME: 'B0RN3R MA1L',
    messageRetentionMs: Math.max(1, parsed.MESSAGE_RETENTION_HOURS) * 3600_000,
    domains,
    gmailLocalPart,
    allowedTtlMinutes: allowedTtls.length ? allowedTtls : [parsed.DEFAULT_TTL_MINUTES],
    isProduction: parsed.NODE_ENV === 'production',
    corsOrigins: csvList(parsed.CORS_ORIGINS, []),
    providers: {
      mailgun: Boolean(parsed.MAILGUN_SIGNING_KEY),
      postmark: Boolean(parsed.POSTMARK_INBOUND_PASSWORD || parsed.POSTMARK_WEBHOOK_SECRET),
      cloudflare: Boolean(parsed.CLOUDFLARE_WEBHOOK_SECRET),
      gmail: gmailConfigured,
      local: Boolean(parsed.ALLOW_LOCAL_WEBHOOK && parsed.LOCAL_WEBHOOK_SECRET),
    },
  };
}

export type LoadedConfig = ReturnType<typeof loadConfig>;

/** True when at least one real (non-local) inbound provider is configured. */
export function inboundConfigured(cfg: LoadedConfig): boolean {
  return cfg.providers.mailgun || cfg.providers.postmark || cfg.providers.cloudflare || cfg.providers.gmail;
}

/** Placeholder domains that cannot receive real mail. */
export function isPlaceholderDomain(domain: string): boolean {
  return domain === 'tempmail.local' || domain.endsWith('.example') || domain.endsWith('.local');
}
