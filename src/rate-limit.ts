/**
 * In-memory per-IP sliding-window rate limiter.
 *
 * Reuses the exact pattern proven in `src/routes/ai-chat.ts`: a
 * `Map<string, number[]>` of request timestamps keyed on the client identifier,
 * filtered to the active window, counted against a cap, with `Retry-After`
 * derived from the oldest in-window timestamp. Keyed on `request.ip` here so
 * every POST data endpoint behind the global `onRequest` hook shares one
 * per-client budget.
 *
 * The limiter state is in-memory and per-process; acceptable for the
 * single-process gateway (parity with the existing `ai-chat.ts` limiter). Not
 * shared across instances — documented as a known limitation, no Redis.
 */

export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Maximum number of requests allowed within the window. */
  maxRequests: number;
}

export interface RateLimitCheckResult {
  limited: boolean;
  retryAfterSeconds?: number;
}

export interface IpRateLimiter {
  /**
   * Record a request for `ip` and report whether it exceeded the cap. When
   * limited, does NOT record the timestamp and returns the seconds remaining
   * until the oldest in-window request expires.
   */
  check(ip: string, now: number): RateLimitCheckResult;
}

export function createIpRateLimiter(options: RateLimitOptions): IpRateLimiter {
  const { windowMs, maxRequests } = options;
  const windows = new Map<string, number[]>();

  return {
    check(ip: string, now: number): RateLimitCheckResult {
      const windowStart = now - windowMs;
      const existing = windows.get(ip) ?? [];
      const active = existing.filter((value) => value >= windowStart);

      if (active.length >= maxRequests) {
        const oldest = active[0] ?? now;
        const retryAfterMs = Math.max(0, windowMs - (now - oldest));
        windows.set(ip, active);
        return {
          limited: true,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      active.push(now);
      windows.set(ip, active);
      return { limited: false };
    },
  };
}
