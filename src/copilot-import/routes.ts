import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import type {
  AppConfig,
  CopilotImportConfig,
  CopilotImportModelFilter,
  GatewayModelConfig,
} from "../config.js";
import type { ModelChainConfig } from "../contracts.js";
import type { CopilotProxyConnectionRegistry } from "../copilot-proxy/registry.js";
import type { CopilotImportDiscoveryResponse, CopilotImportModel } from "@llm-gateway/shared";

export interface CopilotImportRoutesOptions {
  config: AppConfig;
  copilotProxyRegistry?: CopilotProxyConnectionRegistry;
  allowedPrefixes?: readonly string[];
}

function getAllowedCopilotPrefixes(options: CopilotImportRoutesOptions): readonly string[] {
  return options.allowedPrefixes ?? options.config.copilotProxy?.allowedPrefixes ?? ["copilot-"];
}

function isExportPrefixed(modelName: string, allowedPrefixes: readonly string[]): boolean {
  return allowedPrefixes.some((prefix) => modelName.startsWith(prefix));
}

function matchesGlob(id: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(id);
}

function passesFilter(
  modelId: string,
  filter: CopilotImportModelFilter,
): boolean {
  if (filter.include && filter.include.length > 0) {
    const included = filter.include.some((pattern) => matchesGlob(modelId, pattern));
    if (!included) {
      return false;
    }
  }

  if (filter.exclude && filter.exclude.length > 0) {
    const excluded = filter.exclude.some((pattern) => matchesGlob(modelId, pattern));
    if (excluded) {
      return false;
    }
  }

  return true;
}

function toImportModel(model: GatewayModelConfig): CopilotImportModel {
  const result: CopilotImportModel = {
    id: model.name,
    name: model.name,
    supports_streaming: model.supportsStreaming,
    supports_tools: model.supportsTools,
    input_modalities: model.inputModalities,
  };
  // Only surface the context window when actually known; omitting it lets the
  // extension apply its own default (spec: "max input tokens where available").
  if (model.maxInputTokens !== null && model.maxInputTokens !== undefined) {
    result.max_input_tokens = model.maxInputTokens;
  }
  return result;
}

function toImportModelFromChain(chain: ModelChainConfig): CopilotImportModel {
  const chainId = `chain-${chain.name}`;
  return {
    id: chainId,
    name: chainId,
    supports_streaming: true,
    supports_tools: chain.models.every((entry) => entry.modelConfig.supportsTools),
    input_modalities: ["text"],
  };
}

function buildDiscoveryResponse(options: CopilotImportRoutesOptions): CopilotImportDiscoveryResponse {
  const allowedPrefixes = getAllowedCopilotPrefixes(options);
  const importConfig: CopilotImportConfig = options.config.copilotImport ?? { enabled: false, modelFilter: {} };
  const filter = importConfig.modelFilter;

  const staticModels = options.config.models.filter((model) => {
    if (model.status !== "active") {
      return false;
    }
    if (isExportPrefixed(model.name, allowedPrefixes)) {
      return false;
    }
    return passesFilter(model.name, filter);
  });

  const chainModels = (options.config.modelChains ?? []).filter((chain) => {
    const chainId = `chain-${chain.name}`;
    if (chain.status !== "active") {
      return false;
    }
    if (isExportPrefixed(chainId, allowedPrefixes)) {
      return false;
    }
    return passesFilter(chainId, filter);
  });

  const models: CopilotImportModel[] = [
    ...staticModels.map(toImportModel),
    ...chainModels.map(toImportModelFromChain),
  ];

  return { models };
}

export const copilotImportRoutes: FastifyPluginAsync<CopilotImportRoutesOptions> = async (
  app: FastifyInstance,
  options: CopilotImportRoutesOptions,
): Promise<void> => {
  app.get("/v1/copilot-import/models", async (_request, reply) => {
    const response = buildDiscoveryResponse(options);
    return reply.code(200).send(response);
  });
};
