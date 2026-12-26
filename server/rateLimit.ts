import type { NextFunction, Request, Response } from 'express';

/**
 * Fixed-window in-memory rate limiter keyed by client IP + bucket.
 * Correct for a single instance; for multi-instance deployments move counters
 * to Postgres/Redis (documented in docs/ARCHITECTURE.md). Hits are recorded
 * as system events for the admin abuse view.
 */
export class RateLimiter {
  private windows = new Map<string, { count: number; resetAt: number }>();
  constructor(private onLimit?: (key: string) => void) {}

  check(key: string, limit: number, windowMs = 60_000): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    let w = this.windows.get(key);
    if (!w || w.resetAt <= now) {
      w = { count: 0, resetAt: now + windowMs };
      this.windows.set(key, w);
    }
    w.count += 1;
    if (w.count > limit) {
      this.onLimit?.(key);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((w.resetAt - now) / 1000)) };
    }
    // opportunistic sweep to bound memory
    if (this.windows.size > 10000) {
      for (const [k, v] of this.windows) if (v.resetAt <= now) this.windows.delete(k);
    }
    return { allowed: true, retryAfterSec: 0 };
  }
}

export function clientIp(req: Request): string {
  // Only trust proxy headers when TRUST_PROXY is set by the platform config.
  const fwd = req.headers['x-forwarded-for'];
  if (process.env.TRUST_PROXY === 'true' && typeof fwd === 'string' && fwd) {
    return fwd.split(',')[0]!.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function rateLimitMiddleware(limiter: RateLimiter, bucket: string, limit: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const { allowed, retryAfterSec } = limiter.check(`${bucket}:${clientIp(req)}`, limit);
    if (!allowed) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({ error: { code: 'rate_limited', message: 'Too many requests. Please wait a moment and try again.' } });
    }
    return next();
  };
}
