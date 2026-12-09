/**
 * Shared model-resolution primitives.
 *
 * `resolveModel` exists under the same name in both `src/routes/responses.ts`
 * and `src/routes/ai-chat.ts`, but with materially different semantics: the
 * Responses surface supports `chain-` resolution and returns
 * `GatewayModelConfig | ChainDescriptor` (throwing `RouteError` 404 on a miss);
 * the ai-chat surface resolves an active model with session/client precedence
 * and returns `{ model, stampedModel }` (throwing `AiChatRouteError`
 * 503/400). Because a single shared `resolveModel` returning one type cannot
 * throw two different status codes for the same "unknown model" input, the
 * genuinely shared pieces are extracted here as neutral lookup primitives that
 * return a result WITHOUT throwing a surface-specific error. Each surface keeps
 * a thin `resolveModel` wrapper that calls these primitives and, on a no-match,
 * throws ITS OWN error type and status code.
 */

import type { AppConfig, GatewayModelConfig } from "../config.js";
import type { WorkspaceModelConfig } from "../workspace/entity.js";

/**
 * Resolve a model name through the workspace's alias map when present.
 * Uses `Object.hasOwn` so prototype properties (`toString`, `constructor`, etc.)
 * never match as aliases.
 */
export function resolveWorkspaceModelAlias(
  modelName: string,
  workspaceModelConfig?: WorkspaceModelConfig,
): string {
  const aliases = workspaceModelConfig?.aliases;
  if (aliases && Object.hasOwn(aliases, modelName)) {
    return aliases[modelName]!;
  }
  return modelName;
}

/**
 * Check whether a resolved model name is permitted by the workspace allow-list.
 * An absent config or empty `allowedModels` permits all globally configured models.
 */
export function isWorkspaceModelAllowed(
  modelName: string,
  workspaceModelConfig?: WorkspaceModelConfig,
): boolean {
  const allowed = workspaceModelConfig?.allowedModels;
  if (!allowed || allowed.length === 0) {
    return true;
  }
  return allowed.includes(modelName);
}

/**
 * Assert that a resolved model name is permitted by the workspace allow-list,
 * throwing the caller-supplied error (HTTP 403) when disallowed.
 */
export function ensureWorkspaceModelAllowed(
  modelName: string,
  workspaceModelConfig: WorkspaceModelConfig | undefined,
  errorFactory: (message: string) => Error,
): void {
  if (!isWorkspaceModelAllowed(modelName, workspaceModelConfig)) {
    throw errorFactory(`Model \`${modelName}\` is not allowed for this workspace.`);
  }
}

/**
 * Find a configured model by exact name. Returns `undefined` on a miss rather
 * than throwing, so the calling surface decides which error/status to raise.
 */
export function findConfiguredModel(
  config: AppConfig,
  name: string,
): GatewayModelConfig | undefined {
  return config.models.find((model) => model.name === name);
}

/**
 * Find a model chain by exact name. Returns `undefined` on a miss rather than
 * throwing, so the calling surface decides which error/status to raise.
 */
export function findChain(config: AppConfig, name: string) {
  return config.modelChains.find((candidate) => candidate.name === name);
}

/**
 * Filter `config.models` to the routable set: a model is routable unless it is
 * explicitly `inactive`. (The production loader defaults to "active";
 * unnormalized configs/tests may omit the field, so we exclude only explicit
 * "inactive" rather than require "active".)
 */
export function filterActiveModels(config: AppConfig): GatewayModelConfig[] {
  return config.models.filter((model) => model.status !== "inactive");
}

/**
 * Assert that a model has the runtime configuration (`baseUrl` and `apiKey`)
 * required to make an upstream request. The check itself is identical across
 * route surfaces; only the thrown error class differs (responses throws
 * `RouteError`, ai-chat throws `AiChatRouteError`), so the error is produced by
 * the caller-supplied `errorFactory` — preserving each surface's error class
 * and observable behavior. Throws the factory's error (status 500) when the
 * model is missing runtime configuration.
 */
export function ensureModelRuntimeReady(
  model: GatewayModelConfig,
  errorFactory: (message: string) => Error,
): asserts model is GatewayModelConfig & { apiKey: string } {
  if (!model.baseUrl || !model.apiKey) {
    throw errorFactory(`Model \`${model.name}\` is missing runtime configuration.`);
  }
}
