import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it, beforeEach, afterEach } from "vitest";

import { openDatabase, closeDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import type { ModelRow } from "../src/db/types.js";
import {
  insertModel,
  getModelsByNames,
  getModelStatusesByNames,
} from "../src/db/repository.js";

let tempDir: string;

function makeModel(overrides: Partial<ModelRow> & { name: string }): ModelRow {
  return {
    upstream_model: overrides.upstream_model ?? overrides.name,
    base_url: overrides.base_url ?? "https://api.example.com",
    api_key_env: overrides.api_key_env ?? "API_KEY",
    owned_by: overrides.owned_by ?? "llm-gateway",
    created: overrides.created ?? Math.floor(Date.now() / 1000),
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
    updated_at: overrides.updated_at ?? Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

beforeEach(async () => {
  await closeDatabase();
  tempDir = join(tmpdir(), `llm-gateway-chain-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "test.db") });
  await runMigrations(db, allMigrations);
});

afterEach(async () => {
  await closeDatabase();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("getModelsByNames", () => {
  it("returns all matching rows when all names exist", async () => {
    await insertModel(makeModel({ name: "gpt-4" }));
    await insertModel(makeModel({ name: "claude-3" }));
    await insertModel(makeModel({ name: "llama-2" }));

    const result = await getModelsByNames(["gpt-4", "claude-3", "llama-2"]);
    expect(result.length).toBe(3);

    const names = result.map((r) => r.name);
    expect(names).toContain("gpt-4");
    expect(names).toContain("claude-3");
    expect(names).toContain("llama-2");

    for (const row of result) {
      expect(row).toHaveProperty("name");
      expect(row).toHaveProperty("status");
    }
  });

  it("returns only existing rows for partial match (no null entries)", async () => {
    await insertModel(makeModel({ name: "gpt-4" }));

    const result = await getModelsByNames(["gpt-4", "nonexistent"]);
    expect(result.length).toBe(1);
    expect(result[0].name).toBe("gpt-4");
    expect(result.every((r) => r !== null)).toBe(true);
  });

  it("returns empty array when no names match", async () => {
    await insertModel(makeModel({ name: "gpt-4" }));

    const result = await getModelsByNames(["nonexistent-a", "nonexistent-b"]);
    expect(result.length).toBe(0);
  });

  it("returns empty array without querying for empty input", async () => {
    const result = await getModelsByNames([]);
    expect(result).toEqual([]);
  });

  it("returns each unique row once for duplicate names in input", async () => {
    await insertModel(makeModel({ name: "gpt-4" }));
    await insertModel(makeModel({ name: "claude-3" }));

    const result = await getModelsByNames(["gpt-4", "gpt-4", "claude-3"]);
    expect(result.length).toBe(2);

    const gptCount = result.filter((r) => r.name === "gpt-4").length;
    expect(gptCount).toBe(1);
  });
});

describe("getModelStatusesByNames", () => {
  it("returns correct name→status Map", async () => {
    await insertModel(makeModel({ name: "gpt-4", status: "active" }));
    await insertModel(makeModel({ name: "claude-3", status: "inactive" }));

    const map = await getModelStatusesByNames(["gpt-4", "claude-3"]);
    expect(map.get("gpt-4")).toBe("active");
    expect(map.get("claude-3")).toBe("inactive");
  });

  it("missing models are absent from Map (get returns undefined)", async () => {
    await insertModel(makeModel({ name: "gpt-4", status: "active" }));

    const map = await getModelStatusesByNames(["gpt-4", "nonexistent"]);
    expect(map.get("gpt-4")).toBe("active");
    expect(map.get("nonexistent")).toBeUndefined();
  });

  it("returns empty Map for empty input", async () => {
    const map = await getModelStatusesByNames([]);
    expect(map.size).toBe(0);
  });
});
