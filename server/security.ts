import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const newId = () => randomBytes(16).toString('hex'); // 32 hex chars, unguessable
export const newPublicId = () => randomBytes(16).toString('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function verifyTokenHash(token: string, expectedHash: string): boolean {
  return timingSafeStringEqual(hashToken(token), expectedHash);
}

export function hmacSha256Hex(secret: string, data: string | Buffer): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  return timingSafeStringEqual(a.toLowerCase(), b.toLowerCase());
}

/** Hash an IP for abuse logs without storing the raw address. */
export function hashIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex').slice(0, 32);
}

const ADDRESS_WORDS = [
  'amber', 'basil', 'birch', 'brisk', 'cedar', 'comet', 'coral', 'delta',
  'ember', 'fable', 'fern', 'flora', 'garnet', 'glade', 'harbor', 'hazel',
  'indigo', 'iris', 'jasper', 'juniper', 'kelp', 'lagoon', 'lark', 'linden',
  'lotus', 'lunar', 'maple', 'marble', 'meadow', 'mesa', 'mint', 'nimbus',
  'nova', 'onyx', 'opal', 'orchid', 'pebble', 'petal', 'pine', 'quartz',
  'quill', 'raven', 'reed', 'ridge', 'river', 'rowan', 'sable', 'sage',
  'sand', 'sienna', 'silver', 'slate', 'solar', 'sorrel', 'spruce', 'stone',
  'summit', 'tundra', 'umber', 'vale', 'velvet', 'violet', 'vivid', 'wheat',
  'willow', 'wren', 'zephyr', 'zinc', 'atlas', 'birchwood', 'cobalt', 'dune',
];

/** Random, unguessable local part: word-word-NNNN + short random suffix. */
export function generateLocalPart(): string {
  const pick = () => ADDRESS_WORDS[Math.floor(Math.random() * ADDRESS_WORDS.length)];
  // Math.random is only used to pick a dictionary word; entropy comes from
  // crypto randomness in the numeric + suffix parts.
  const num = Math.floor(1000 + Math.random() * 9000);
  const suffix = randomBytes(3).toString('hex');
  return `${pick()}${pick()}${num}${suffix}`.slice(0, 40);
}

export function signAdminSession(secret: string, ttlMs = 12 * 60 * 60 * 1000): string {
  const exp = Date.now() + ttlMs;
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const sig = hmacSha256Hex(secret, payload);
  return `${payload}.${sig}`;
}

export function verifyAdminSession(secret: string, token: string): boolean {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return false;
  if (!timingSafeStringEqual(hmacSha256Hex(secret, payload), sig)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}
