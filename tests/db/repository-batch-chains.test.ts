/**
 * Unit tests for `getChainModelsForChains` — the batch fetch that eliminates the
 * N+1 in GET /admin/chains.
 *
 * Asserts the three guarantees the batch function must provide:
 *  (a) empty input short-circuits with no DB round trip,
 *  (b) N chains issue exactly one SQL query (not N),
 *  (c) the grouped result is correctly keyed by `chain_name` and preserves the
 *      per-chain `position` ordering.
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { openDatabase, closeDatabase } from "../../src/db/index.js";
import { getRawSqlClient } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrations/index.js";
import { allMigrations } from "../../src/db/migrations/all.js";
import type { ModelRow, ModelChainRow, ChainModelRow } from "../../src/db/types.js";
import {
  insertModel,
  insertChain,
  getChainModelsForChains,
} from "../../src/db/repository.js";

let tempDir: string;

function makeModel(overrides: Partial<ModelRow> & { name: string }): ModelRow {
  const now = Math.floor(Date.now() / 1000);
  return {
    upstream_model: overrides.upstream_model ?? overrides.name,
    base_url: overrides.base_url ?? "https://api.example.com",
    api_key_env: overrides.api_key_env ?? "API_KEY",
    owned_by: overrides.owned_by ?? "llm-gateway",
    created: overrides.created ?? now,
    supports_tools: overrides.supports_tools ?? 1,
    supports_streaming: overrides.supports_streaming ?? 1,
    input_modalities: overrides.input_modalities ?? "text",
    output_modalities: overrides.output_modalities ?? "text",
    unknown_field_mode: overrides.unknown_field_mode ?? "warn",
    unknown_field_window_requests: overrides.unknown_field_window_requests ?? 100,
    max_input_tokens: overrides.max_input_tokens ?? null,
    upstream_surface: overrides.upstream_surface ?? "chat-completions",
    source: overrides.source ?? null,
    source_prefix: overrides.source_prefix ?? null,
    connection_id: overrides.connection_id ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    capabilities_json: overrides.capabilities_json ?? null,
    updated_at: overrides.updated_at ?? now,
    ...overrides,
  };
}

function makeChain(overrides: Partial<ModelChainRow> & { name: string }): ModelChainRow {
  const now = Math.floor(Date.now() / 1000);
  return {
    timeout_ms: overrides.timeout_ms ?? 30000,
    max_retries: overrides.max_retries ?? 0,
    chain_timeout_ms: overrides.chain_timeout_ms ?? null,
    status: overrides.status ?? "active",
    status_reason: overrides.status_reason ?? null,
    status_changed_at: overrides.status_changed_at ?? null,
    updated_at: overrides.updated_at ?? now,
    ...overrides,
  };
}

function makeChainModel(
  overrides: Partial<ChainModelRow> & {
    chain_name: string;
    position: number;
    model_name: string;
  },
): ChainModelRow {
  return {
    timeout_ms: overrides.timeout_ms ?? null,
    max_retries: overrides.max_retries ?? null,
    ...overrides,
  };
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(
    tmpdir(),
    `llm-gateway-batch-chains-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("getChainModelsForChains", () => {
  it("short-circuits on empty input with no DB query and returns []", async () => {
    const raw = getRawSqlClient();
    const allSpy = vi.spyOn(raw, "all");

    const result = await getChainModelsForChains([]);

    expect(result).toEqual([]);
    expect(allSpy).not.toHaveBeenCalled();
  });

  it("issues exactly one SQL query for N chains (not N)", async () => {
    await insertModel(makeModel({ name: "model-a" }));
    await insertModel(makeModel({ name: "model-b" }));
    await insertModel(makeModel({ name: "model-c" }));

    await insertChain(makeChain({ name: "chain-1" }), [
      makeChainModel({ chain_name: "chain-1", position: 0, model_name: "model-a" }),
    ]);
    await insertChain(makeChain({ name: "chain-2" }), [
      makeChainModel({ chain_name: "chain-2", position: 0, model_name: "model-b" }),
      makeChainModel({ chain_name: "chain-2", position: 1, model_name: "model-c" }),
    ]);
    await insertChain(makeChain({ name: "chain-3" }), [
      makeChainModel({ chain_name: "chain-3", position: 0, model_name: "model-a" }),
    ]);

    const raw = getRawSqlClient();
    const allSpy = vi.spyOn(raw, "all");

    const rows = await getChainModelsForChains(["chain-1", "chain-2", "chain-3"]);

    // One batch query — not one per chain.
    expect(allSpy).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(4);
  });

  it("groups rows by chain_name and preserves per-chain position ordering", async () => {
    await insertModel(makeModel({ name: "model-a" }));
    await insertModel(makeModel({ name: "model-b" }));
    await insertModel(makeModel({ name: "model-c" }));

    // Insert positions out of order to verify the ORDER BY position holds.
    await insertChain(makeChain({ name: "alpha" }), [
      makeChainModel({ chain_name: "alpha", position: 2, model_name: "model-c" }),
      makeChainModel({ chain_name: "alpha", position: 0, model_name: "model-a" }),
      makeChainModel({ chain_name: "alpha", position: 1, model_name: "model-b" }),
    ]);
    await insertChain(makeChain({ name: "beta" }), [
      makeChainModel({ chain_name: "beta", position: 1, model_name: "model-c" }),
      makeChainModel({ chain_name: "beta", position: 0, model_name: "model-a" }),
    ]);

    const rows = await getChainModelsForChains(["alpha", "beta"]);

    // Group in memory exactly as the admin route does.
    const grouped = new Map<string, ChainModelRow[]>();
    for (const cm of rows) {
      const group = grouped.get(cm.chain_name);
      if (group) {
        group.push(cm);
      } else {
        grouped.set(cm.chain_name, [cm]);
      }
    }

    // Correctly keyed by chain_name.
    expect([...grouped.keys()].sort()).toEqual(["alpha", "beta"]);

    // Per-chain position ordering preserved.
    const alpha = grouped.get("alpha")!;
    expect(alpha.map((cm) => cm.position)).toEqual([0, 1, 2]);
    expect(alpha.map((cm) => cm.model_name)).toEqual(["model-a", "model-b", "model-c"]);

    const beta = grouped.get("beta")!;
    expect(beta.map((cm) => cm.position)).toEqual([0, 1]);
    expect(beta.map((cm) => cm.model_name)).toEqual(["model-a", "model-c"]);
  });

  it("returns an empty array for chains that have no models", async () => {
    await insertChain(makeChain({ name: "empty-chain" }), []);

    const rows = await getChainModelsForChains(["empty-chain"]);
    expect(rows).toEqual([]);
  });
});
