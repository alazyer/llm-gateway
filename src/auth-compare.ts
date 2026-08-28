import { timingSafeEqual } from "node:crypto";

/**
 * Compare two tokens in constant time.
 *
 * Uses `crypto.timingSafeEqual` for the byte-level comparison so the comparison
 * time does not vary with the number of matching characters — preventing a
 * timing side-channel that could reveal the expected token byte-by-byte.
 *
 * `timingSafeEqual` throws a `RangeError` when the two buffers differ in
 * length, and that throw would itself leak the expected token's length via
 * timing/error behavior. The configured token's length is fixed per deployment
 * and is not a sensitive value (only its bytes are), so an explicit
 * equal-length guard precedes the constant-time compare: a length mismatch
 * returns `false` immediately, never invoking `timingSafeEqual`.
 *
 * Callers MUST short-circuit on a missing/empty provided token before calling
 * this helper — an empty token should never reach the constant-time path.
 */
export function constantTimeEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
