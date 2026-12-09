/**
 * In-memory sliding-window rate limiter.
 *
 * Reuses the exact pattern proven in `src/routes/ai-chat.ts`: a
 * `Map<string, number[]>` of request timestamps keyed on the client identifier,
 * filtered to the active window, counted against a cap, with `Retry-After`
 * derived from the oldest in-window timestamp. The key is the resolved client
 * identity (auth-token hash when authenticated, `request.ip` otherwise — see
 * `registerRateLimitHook` in `src/app.ts`) so every POST data endpoint behind
 * the global `onRequest` hook shares one per-client budget.
 *
 * The Map is size-bounded by {@link RateLimitOptions.maxEntries}: on overflow
 * (a new key arriving while the Map is at capacity) idle keys (empty in-window
 * arrays) are swept first, then the oldest key (by first timestamp) is evicted.
 * This bounds memory under key rotation (IPv6 pools, rotating proxies) while
 * keeping the hot path O(1) when the Map is in-bounds.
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
  /**
   * Maximum number of distinct keys (client identities) the in-memory Map
   * retains. On overflow, idle/empty keys are swept, then the oldest key is
   * evicted. Defaults to Infinity (unbounded) when unset, preserving the
   * original behavior for the ai-chat limiter which does not cap.
   */
  maxEntries?: number;
}

export interface RateLimitCheckResult {
  limited: boolean;
  retryAfterSeconds?: number;
}

export interface IpRateLimiter {
  /**
   * The underlying windows Map, exposed so tests can assert on the limiter's
   * keys (e.g. that the raw token is never a Map key — only its hash is).
   */
  readonly windows: Map<string, number[]>;
  /**
   * Record a request for `key` and report whether it exceeded the cap. When
   * limited, does NOT record the timestamp and returns the seconds remaining
   * until the oldest in-window request expires.
   */
  check(key: string, now: number): RateLimitCheckResult;
}

export function createIpRateLimiter(options: RateLimitOptions): IpRateLimiter {
  const { windowMs, maxRequests, maxEntries } = options;
  const windows = new Map<string, number[]>();

  /**
   * Bound the Map to `maxEntries` when a NEW key would overflow it. First sweep
   * idle keys (those whose in-window array is empty — no recent activity), then
   * if still at capacity evict the oldest key (by first timestamp). Runs ONLY
   * on overflow, so the hot path (Map in-bounds) stays O(1).
   */
  const evictIfOverflow = (now: number): void => {
    if (maxEntries === undefined || windows.size < maxEntries) {
      return;
    }
    const windowStart = now - windowMs;
    // Sweep idle/expired keys (empty arrays or all timestamps older than windowStart).
    for (const [key, timestamps] of windows) {
      const latest = timestamps[timestamps.length - 1];
      if (latest === undefined || latest < windowStart) {
        windows.delete(key);
      }
    }
    if (windows.size < maxEntries) {
      return;
    }
    // Still at capacity (all keys active): evict the oldest by first timestamp.
    let oldestKey: string | undefined;
    let oldestFirst = Number.POSITIVE_INFINITY;
    for (const [key, timestamps] of windows) {
      const first = timestamps[0] ?? now;
      if (first < oldestFirst) {
        oldestFirst = first;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      windows.delete(oldestKey);
    }
  };

  return {
    windows,
    check(key: string, now: number): RateLimitCheckResult {
      const windowStart = now - windowMs;
      const existing = windows.get(key) ?? [];
      const active = existing.filter((value) => value >= windowStart);

      if (active.length >= maxRequests) {
        const oldest = active[0] ?? now;
        const retryAfterMs = Math.max(0, windowMs - (now - oldest));
        windows.set(key, active);
        return {
          limited: true,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      // New key arriving while at capacity: evict before inserting so the Map
      // never grows beyond `maxEntries`. (An existing key already in the Map
      // does not trigger eviction — only a genuinely new key overflows.)
      if (maxEntries !== undefined && !windows.has(key) && windows.size >= maxEntries) {
        evictIfOverflow(now);
      }

      active.push(now);
      windows.set(key, active);
      return { limited: false };
    },
  };
}
