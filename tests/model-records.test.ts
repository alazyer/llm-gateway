/**
 * Unit tests for the model-record builders extracted into
 * `src/routes/model-records.ts`.
 *
 * Coverage bar: every exported symbol gets ≥1 happy-path + ≥1 edge case.
 * Convention source: `tests/request-translation.test.ts`.
 */
import { describe, expect, it } from "vitest";

import type { GatewayModelConfig } from "../src/config.js";
import type { ModelChainConfig } from "../src/contracts.js";
import type { RegisteredCopilotProxyModel } from "../src/copilot-proxy/registry.js";
import {
  createAnthropicModelsList,
  createModelsList,
  getAllModelRecords,
} from "../src/routes/model-records.js";

/** Minimal GatewayModelConfig with sensible defaults + overrides. */
function makeModel(overrides: Partial<GatewayModelConfig> & { name: string }): GatewayModelConfig {
  return {
    upstreamModel: overrides.upstreamModel ?? overrides.name,
    baseUrl: overrides.baseUrl ?? "https://api.example.com/v1",
    apiKey: overrides.apiKey ?? "secret",
    apiKeyEnv: overrides.apiKeyEnv ?? "API_KEY",
    ownedBy: overrides.ownedBy ?? "llm-gateway",
    created: overrides.created ?? 1_700_000_000,
    supportsTools: overrides.supportsTools ?? true,
    supportsStreaming: overrides.supportsStreaming ?? true,
    inputModalities: overrides.inputModalities ?? ["text", "image"],
    outputModalities: overrides.outputModalities ?? ["text"],
    unknownFieldMode: overrides.unknownFieldMode ?? "warn",
    unknownFieldWindowRequests: overrides.unknownFieldWindowRequests ?? 100,
    maxInputTokens: overrides.maxInputTokens ?? null,
    upstreamSurface: overrides.upstreamSurface ?? "chat-completions",
    status: overrides.status ?? "active",
    statusReason: overrides.statusReason ?? null,
    statusChangedAt: overrides.statusChangedAt ?? null,
    ...overrides,
  };
}

function makeCopilotModel(overrides: Partial<RegisteredCopilotProxyModel> & { id: string }): RegisteredCopilotProxyModel {
  return {
    name: overrides.name ?? overrides.id,
    nativeId: overrides.nativeId ?? overrides.id,
    source: overrides.source ?? "vscode-copilot",
    capabilities: overrides.capabilities ?? {
      supports_streaming: true,
      supports_tools: true,
      supports_usage: true,
      supports_progress: false,
    },
    connectionId: overrides.connectionId ?? "conn-1",
    created: overrides.created ?? 1_700_000_000,
    ...overrides,
  };
}

describe("createModelsList", () => {
  it("happy-path: builds an OpenAI-style list with one static ModelRecord of the full shape", () => {
    const model = makeModel({ name: "glm-5.1" });
    const list = createModelsList({ config: { models: [model], modelChains: [] } });

    expect(list.object).toBe("list");
    expect(list.data).toHaveLength(1);
    const record = list.data[0]!;
    expect(record.id).toBe("glm-5.1");
    expect(record.object).toBe("model");
    expect(record.display_name).toBe("glm-5.1");
    expect(record.owned_by).toBe("llm-gateway");
    expect(record.permission).toEqual([]);
    expect(record.root).toBe("glm-5.1");
    expect(record.parent).toBeNull();
    expect(record.capabilities.supports_responses_api).toBe(true);
    expect(record.capabilities.input_modalities).toEqual(["text", "image"]);
    expect(record.capabilities.output_modalities).toEqual(["text"]);
    expect(record.capabilities.supports_streaming).toBe(true);
    expect(record.capabilities.supports_tool_calls).toBe(true);
    expect(record.capabilities.supports_parallel_tool_calls).toBe(true);
    expect(record.personality).toBe("default");
    expect(record.base_instructions).toBeTruthy();
    expect(record.source).toBe("static");
    expect(record.status).toBe("active");
  });

  it("edge: status filter returns only matching records", () => {
    const models = [
      makeModel({ name: "active-one", status: "active" }),
      makeModel({ name: "inactive-one", status: "inactive", statusReason: "disabled" }),
    ];
    const list = createModelsList({ config: { models, modelChains: [] } }, "inactive");
    expect(list.data).toHaveLength(1);
    expect(list.data[0]!.id).toBe("inactive-one");
  });

  it("edge: absent status filter returns all records", () => {
    const models = [
      makeModel({ name: "a", status: "active" }),
      makeModel({ name: "b", status: "inactive" }),
    ];
    const list = createModelsList({ config: { models, modelChains: [] } });
    expect(list.data).toHaveLength(2);
  });
});

describe("createAnthropicModelsList", () => {
  it("happy-path: builds an Anthropic-style record distinct from the OpenAI record", () => {
    const model = makeModel({ name: "glm-5.1" });
    const list = createAnthropicModelsList({ config: { models: [model], modelChains: [] } });

    expect(list.object).toBe("list");
    expect(list.data).toHaveLength(1);
    const record = list.data[0]!;
    expect(record.id).toBe("glm-5.1");
    expect(record.type).toBe("model");
    expect(record.display_name).toBe("glm-5.1");
    expect(record.created_at).toBe(new Date(model.created * 1_000).toISOString());
    expect(record.source).toBe("static");
    expect(record.status).toBe("active");
    // Distinct from the OpenAI record: Anthropic records expose `type` + `created_at`
    // and lack `object` / `capabilities`.
    expect(record).not.toHaveProperty("object");
    expect(record).not.toHaveProperty("capabilities");
  });

  it("edge: status filter excludes non-matching records", () => {
    const models = [
      makeModel({ name: "a", status: "active" }),
      makeModel({ name: "b", status: "inactive" }),
    ];
    const list = createAnthropicModelsList({ config: { models, modelChains: [] } }, "inactive");
    expect(list.data).toHaveLength(1);
    expect(list.data[0]!.id).toBe("b");
  });
});

describe("getAllModelRecords", () => {
  it("happy-path: merges static + chain + copilot records", () => {
    const staticModel = makeModel({ name: "static-one" });
    const chainModel = makeModel({ name: "chain-member" });
    const chain: ModelChainConfig = {
      name: "my-chain",
      models: [{ name: "chain-member", modelConfig: chainModel, timeoutMs: 30_000, maxRetries: 0 }],
      timeoutMs: 30_000,
      maxRetries: 0,
      status: "active",
      statusReason: null,
      statusChangedAt: null,
      activeModels: 1,
      totalModels: 1,
    };
    const copilotModel = makeCopilotModel({ id: "copilot-glm" });
    const registry = { listModels: () => [copilotModel] };

    const records = getAllModelRecords({
      config: { models: [staticModel], modelChains: [chain] },
      copilotProxyRegistry: registry,
    });

    expect(records).toHaveLength(3);
    expect(records.map((r) => r.id)).toEqual(["static-one", "chain-my-chain", "copilot-glm"]);

    const copilotRecord = records[2]!;
    expect(copilotRecord.source).toBe("copilot-proxy");
    expect(copilotRecord.owned_by).toBe("github-copilot");
    expect(copilotRecord.capabilities.input_modalities).toEqual(["text"]);
  });

  it("edge: empty config (no models, no chains, no registry) → []", () => {
    expect(getAllModelRecords({ config: { models: [], modelChains: [] } })).toEqual([]);
  });

  it("edge: copilotProxyRegistry undefined → no throw, empty copilot contribution", () => {
    const records = getAllModelRecords({
      config: { models: [makeModel({ name: "only" })], modelChains: [] },
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.source).toBe("static");
  });

  it("chain with intersected modalities keeps only the common modality (plus text)", () => {
    const memberA = makeModel({ name: "a", inputModalities: ["text", "image"] });
    const memberB = makeModel({ name: "b", inputModalities: ["text", "audio"] });
    const chain: ModelChainConfig = {
      name: "intersect-chain",
      models: [
        { name: "a", modelConfig: memberA, timeoutMs: 30_000, maxRetries: 0 },
        { name: "b", modelConfig: memberB, timeoutMs: 30_000, maxRetries: 0 },
      ],
      timeoutMs: 30_000,
      maxRetries: 0,
      status: "active",
      statusReason: null,
      statusChangedAt: null,
      activeModels: 2,
      totalModels: 2,
    };

    const records = getAllModelRecords({ config: { models: [], modelChains: [chain] } });
    expect(records).toHaveLength(1);
    // image and audio disagree; only text survives the intersection.
    expect(records[0]!.capabilities.input_modalities).toEqual(["text"]);
    expect(records[0]!.source).toBe("chain");
    expect(records[0]!.active_models).toBe(2);
  });
});
