/**
 * Model-record builders for the `/models` listing endpoints (OpenAI-style and
 * Anthropic-style).
 *
 * Mechanically extracted verbatim from `responses.ts` — no logic change. Each
 * symbol is identical to its former inline version. The builders depend only on
 * the structural subset of `ResponsesRoutesOptions` they read (`config` and
 * `copilotProxyRegistry`), expressed here as {@link ModelRecordsOptions} so this
 * module has no import dependency back on `responses.ts` (which imports this
 * module — a one-way dependency, no cycle).
 */

import type { AppConfig, GatewayModelConfig } from "../config.js";
import type { ModelChainConfig } from "../contracts.js";
import type { RegisteredCopilotProxyModel } from "../copilot-proxy/registry.js";

/**
 * Structural subset of `ResponsesRoutesOptions` the model-record builders read.
 * Defined locally so this module does not import back from `responses.ts`
 * (avoiding a circular dependency); `ResponsesRoutesOptions` satisfies this
 * structurally.
 */
interface ModelRecordsOptions {
  config: AppConfig;
  copilotProxyRegistry?: { listModels(): readonly RegisteredCopilotProxyModel[] };
}

interface ModelRecord {
  id: string;
  display_name: string;
  object: "model";
  created: number;
  owned_by: string;
  permission: [];
  root: string;
  parent: null;
  capabilities: {
    input_modalities: Array<"text" | "image" | "audio" | "video">;
    output_modalities: Array<"text" | "image">;
    supports_responses_api: true;
    supports_streaming: boolean;
    supports_system_messages: true;
    supports_model_messages: true;
    supports_personality: true;
    supports_tool_calls: boolean;
    supports_parallel_tool_calls: boolean;
  };
  personality: "default";
  model_messages: [
    {
      role: "system";
      content: string;
    },
  ];
  base_instructions: string;
  status?: string;
  status_reason?: string | null;
  source?: string;
  active_models?: number;
  total_models?: number;
}

interface AnthropicModelRecord {
  id: string;
  type: "model";
  display_name: string;
  created_at: string;
  status?: string;
  status_reason?: string | null;
  source?: string;
  active_models?: number;
  total_models?: number;
}

/**
 * Intersect a chain's per-member modality lists: a modality is advertised only
 * when every member declares it. `text` is always present (every model accepts
 * text). Preserves the first member's declared order for stable output.
 */
function intersectChainModalities<T extends string>(memberLists: readonly (readonly T[])[]): T[] {
  if (memberLists.length === 0) {
    return ["text" as unknown as T];
  }
  const first = memberLists[0]!;
  const rest = memberLists.slice(1);
  const result: T[] = [];
  for (const modality of first) {
    if (result.includes(modality)) continue;
    if (rest.every((list) => list.includes(modality))) {
      result.push(modality);
    }
  }
  if (!result.includes("text" as unknown as T)) {
    result.unshift("text" as unknown as T);
  }
  return result;
}

function createModelRecord(model: GatewayModelConfig): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  const record: ModelRecord = {
    id: model.name,
    display_name: model.name,
    object: "model",
    created: model.created,
    owned_by: model.ownedBy,
    permission: [],
    root: model.name,
    parent: null,
    capabilities: {
      input_modalities: [...model.inputModalities],
      output_modalities: [...model.outputModalities],
      supports_responses_api: true,
      supports_streaming: model.supportsStreaming,
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: model.supportsTools,
      supports_parallel_tool_calls: model.supportsTools,
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
  };

  record.status = model.status ?? "active";
  record.status_reason = model.statusReason ?? null;
  record.source = "static";

  return record;
}

function createCopilotModelRecord(model: RegisteredCopilotProxyModel): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  return {
    id: model.id,
    display_name: model.name,
    object: "model",
    created: model.created,
    owned_by: "github-copilot",
    permission: [],
    root: model.id,
    parent: null,
    capabilities: {
      // Copilot proxy registrations do not declare non-text modalities today;
      // `persistRegistration` stores `input_modalities='text'` for every model.
      // Lift this to the registration capability shape when extensions declare it.
      input_modalities: ["text"],
      output_modalities: ["text"],
      supports_responses_api: true,
      supports_streaming: model.capabilities.supports_streaming,
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: model.capabilities.supports_tools,
      supports_parallel_tool_calls: model.capabilities.supports_tools,
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
    status: "active",
    status_reason: "Registered by VS Code Copilot proxy extension.",
    source: "copilot-proxy",
  };
}

function createChainModelRecord(chain: ModelChainConfig): ModelRecord {
  const baseInstructions =
    "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";

  return {
    id: `chain-${chain.name}`,
    display_name: `chain-${chain.name}`,
    object: "model",
    created: chain.statusChangedAt ?? Math.floor(Date.now() / 1000),
    owned_by: "llm-gateway-chain",
    permission: [],
    root: `chain-${chain.name}`,
    parent: null,
    capabilities: {
      // A chain advertises a modality only when ALL members support it — a
      // blind fallback would silently drop the content mid-request at whichever
      // member can't handle it. Stricter than the `some()` derivation used for
      // streaming/tools on purpose. `text` is always present (every model does).
      input_modalities: intersectChainModalities(chain.models.map((entry) => entry.modelConfig.inputModalities)),
      output_modalities: intersectChainModalities(chain.models.map((entry) => entry.modelConfig.outputModalities)),
      supports_responses_api: true,
      supports_streaming: chain.models.some((entry) => entry.modelConfig.supportsStreaming),
      supports_system_messages: true,
      supports_model_messages: true,
      supports_personality: true,
      supports_tool_calls: chain.models.some((entry) => entry.modelConfig.supportsTools),
      supports_parallel_tool_calls: chain.models.some((entry) => entry.modelConfig.supportsTools),
    },
    personality: "default",
    model_messages: [
      {
        role: "system",
        content: baseInstructions,
      },
    ],
    base_instructions: baseInstructions,
    status: chain.status,
    status_reason: chain.statusReason,
    source: "chain",
    active_models: chain.activeModels,
    total_models: chain.totalModels,
  };
}

function getAllModelRecords(options: ModelRecordsOptions): ModelRecord[] {
  const staticModels = options.config.models.map((model) => createModelRecord(model));
  const chainModels = (options.config.modelChains ?? []).map((chain) => createChainModelRecord(chain));
  const copilotModels = options.copilotProxyRegistry?.listModels().map((model) => createCopilotModelRecord(model)) ?? [];

  return [...staticModels, ...chainModels, ...copilotModels];
}

function filterModelRecords<T extends { status?: string }>(records: T[], status?: string): T[] {
  if (!status) {
    return records;
  }

  return records.filter((record) => (record.status ?? "active") === status);
}

function createModelsList(
  options: ModelRecordsOptions,
  status?: string,
): { object: "list"; data: ModelRecord[] } {
  return {
    object: "list",
    data: filterModelRecords(getAllModelRecords(options), status),
  };
}

function createAnthropicModelRecord(model: GatewayModelConfig): AnthropicModelRecord {
  const record: AnthropicModelRecord = {
    id: model.name,
    type: "model",
    display_name: model.name,
    created_at: new Date(model.created * 1_000).toISOString(),
  };

  record.status = model.status ?? "active";
  record.status_reason = model.statusReason ?? null;
  record.source = "static";

  return record;
}

function createAnthropicCopilotModelRecord(model: RegisteredCopilotProxyModel): AnthropicModelRecord {
  return {
    id: model.id,
    type: "model",
    display_name: model.name,
    created_at: new Date(model.created * 1_000).toISOString(),
    status: "active",
    status_reason: "Registered by VS Code Copilot proxy extension.",
    source: "copilot-proxy",
  };
}

function createAnthropicChainModelRecord(chain: ModelChainConfig): AnthropicModelRecord {
  return {
    id: `chain-${chain.name}`,
    type: "model",
    display_name: `chain-${chain.name}`,
    created_at: new Date((chain.statusChangedAt ?? Math.floor(Date.now() / 1000)) * 1_000).toISOString(),
    status: chain.status,
    status_reason: chain.statusReason,
    source: "chain",
    active_models: chain.activeModels,
    total_models: chain.totalModels,
  };
}

function createAnthropicModelsList(
  options: ModelRecordsOptions,
  status?: string,
): { object: "list"; data: AnthropicModelRecord[] } {
  const staticModels = options.config.models.map((model) => createAnthropicModelRecord(model));
  const chainModels = (options.config.modelChains ?? []).map((chain) => createAnthropicChainModelRecord(chain));
  const copilotModels = options.copilotProxyRegistry?.listModels().map((model) => createAnthropicCopilotModelRecord(model)) ?? [];

  return {
    object: "list",
    data: filterModelRecords([...staticModels, ...chainModels, ...copilotModels], status),
  };
}

export {
  createModelsList,
  createAnthropicModelsList,
  getAllModelRecords,
};
export type { ModelRecord, AnthropicModelRecord };
