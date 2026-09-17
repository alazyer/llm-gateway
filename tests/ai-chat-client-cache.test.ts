import { describe, expect, it } from "vitest";

import { upsertBoundedClientCache } from "../src/routes/ai-chat.js";

/**
 * Unit tests for the bounded `clientCache` cap + eviction used by `getClient`.
 *
 * `getClient` is a closure inside the `aiChatRoutes` plugin, so the cap +
 * eviction behaviour is exercised through the exported pure helper
 * `upsertBoundedClientCache` that `getClient` delegates to. This keeps the
 * tests deterministic (no Fastify app, no real `ChatCompletionsClient`, no
 * network) — the helper is generic over the cached value, so stub objects stand
 * in for real transports.
 */
describe("upsertBoundedClientCache", () => {
  it("returns the cached value on a cache hit (same instance)", () => {
    const cache = new Map<string, object>();
    const sentinel = { id: "a" };

    const first = upsertBoundedClientCache(cache, "k1", () => sentinel, 4);
    const second = upsertBoundedClientCache(cache, "k1", () => ({ id: "should-not-be-used" }), 4);

    expect(first).toBe(sentinel);
    expect(second).toBe(sentinel);
    expect(cache.size).toBe(1);
  });

  it("never exceeds the max-size cap — evicts the oldest entry on overflow", () => {
    const cache = new Map<string, { id: string }>();
    const maxEntries = 3;

    upsertBoundedClientCache(cache, "k1", () => ({ id: "v1" }), maxEntries);
    upsertBoundedClientCache(cache, "k2", () => ({ id: "v2" }), maxEntries);
    upsertBoundedClientCache(cache, "k3", () => ({ id: "v3" }), maxEntries);
    // At cap now (3). The next insert must evict the oldest (k1) to stay at 3.
    upsertBoundedClientCache(cache, "k4", () => ({ id: "v4" }), maxEntries);

    expect(cache.size).toBe(maxEntries);
    expect(cache.has("k1")).toBe(false);
    expect(Array.from(cache.keys())).toEqual(["k2", "k3", "k4"]);
  });

  it("does not evict the just-inserted entry", () => {
    const cache = new Map<string, { id: string }>();
    const maxEntries = 2;

    upsertBoundedClientCache(cache, "k1", () => ({ id: "v1" }), maxEntries);
    upsertBoundedClientCache(cache, "k2", () => ({ id: "v2" }), maxEntries);
    const v3 = upsertBoundedClientCache(cache, "k3", () => ({ id: "v3" }), maxEntries);

    // k1 (oldest) is evicted; the freshly-inserted k3 must survive.
    expect(cache.has("k3")).toBe(true);
    expect(cache.get("k3")).toBe(v3);
    expect(cache.has("k1")).toBe(false);
  });

  it("evicts in FIFO (insertion) order across multiple overflows", () => {
    const cache = new Map<string, number>();
    const maxEntries = 2;

    for (let i = 0; i < 5; i += 1) {
      upsertBoundedClientCache(cache, `k${i}`, () => i, maxEntries);
    }

    expect(cache.size).toBe(maxEntries);
    // After inserting k0..k4 with cap 2, only the last two survive.
    expect(Array.from(cache.keys())).toEqual(["k3", "k4"]);
  });

  it("honours a cap of 1 (evicts on every overflow)", () => {
    const cache = new Map<string, number>();

    upsertBoundedClientCache(cache, "k1", () => 1, 1);
    expect(cache.size).toBe(1);
    upsertBoundedClientCache(cache, "k2", () => 2, 1);

    expect(cache.size).toBe(1);
    expect(cache.has("k1")).toBe(false);
    expect(cache.get("k2")).toBe(2);
  });
});
