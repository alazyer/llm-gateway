import type { FastifyBaseLogger } from "fastify";
import type {
  CopilotProxyGatewayMessage,
  CopilotProxyModel,
  CopilotProxyRequestMessage,
  CopilotProxyStreamDeltaMessage,
  CopilotProxyStreamDoneMessage,
  CopilotProxyStreamErrorMessage,
} from "@llm-gateway/shared";
import type { ModelRow } from "../db/types.js";
import {
  reactivateOrInsertModel,
  updateModelStatus,
  updateModelConnection,
  getModelsByConnection,
  getChainsReferencingModel,
  recalculateChainStatus,
} from "../db/repository.js";

export interface RegisteredCopilotProxyModel extends CopilotProxyModel {
  connectionId: string;
  created: number;
}

export interface ChannelInfo {
  prefix: string;
  connectionCount: number;
  modelIds: string[];
}

interface CopilotProxyConnection {
  id: string;
  status: "healthy" | "unhealthy" | "closing";
  registeredAt: number;
  inFlight: number;
  models: Map<string, CopilotProxyModel>;
  sendMessage?: (message: CopilotProxyGatewayMessage) => void;
}

export type CopilotProxyStreamMessage =
  | CopilotProxyStreamDeltaMessage
  | CopilotProxyStreamDoneMessage
  | CopilotProxyStreamErrorMessage;

export interface CopilotProxyRequestHandle {
  connectionId: string;
  events: AsyncIterable<CopilotProxyStreamMessage>;
  readonly cancelled?: boolean;
  cancel(): void;
}

interface PendingCopilotProxyRequest {
  connectionId: string;
  queue: AsyncMessageQueue<CopilotProxyStreamMessage>;
}

class AsyncMessageQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiting: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;

  public push(value: T): void {
    if (this.closed) {
      return;
    }

    const waiter = this.waiting.shift();
    if (waiter) {
      waiter({ value, done: false });
      return;
    }

    this.values.push(value);
  }

  public close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    for (const waiter of this.waiting.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value) {
          return Promise.resolve({ value, done: false });
        }

        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }

        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiting.push(resolve);
        });
      },
    };
  }
}

export function findMatchingPrefix(modelId: string, allowedPrefixes: readonly string[]): string | undefined {
  return allowedPrefixes.find((prefix) => modelId.startsWith(prefix));
}

function assertValidModel(model: CopilotProxyModel, allowedPrefixes: readonly string[]): void {
  const matchingPrefix = findMatchingPrefix(model.id, allowedPrefixes);
  if (!matchingPrefix) {
    throw new Error(
      `Copilot proxy model id \`${model.id}\` does not match any allowed prefix: [${allowedPrefixes.join(", ")}].`,
    );
  }

  if (model.source !== matchingPrefix) {
    throw new Error(
      `Copilot proxy model \`${model.id}\` must use source \`${matchingPrefix}\` (got \`${model.source}\`).`,
    );
  }
}

export class CopilotProxyConnectionRegistry {
  private readonly connections = new Map<string, CopilotProxyConnection>();
  private readonly pendingRequests = new Map<string, PendingCopilotProxyRequest>();
  private readonly allowedPrefixes: readonly string[];
  private readonly persistenceEnabled: boolean;
  private readonly maxInflightPerConnection: number;
  private readonly logger: FastifyBaseLogger | undefined;

  public constructor(
    options: {
      allowedPrefixes?: readonly string[];
      persistenceEnabled?: boolean;
      maxInflightPerConnection?: number;
      logger?: FastifyBaseLogger;
    } = {},
  ) {
    this.allowedPrefixes = options.allowedPrefixes ?? ["copilot-"];
    this.persistenceEnabled = options.persistenceEnabled ?? false;
    this.maxInflightPerConnection = options.maxInflightPerConnection ?? 4;
    this.logger = options.logger;
  }

  public addConnection(
    connectionId: string,
    sendMessage?: (message: CopilotProxyGatewayMessage) => void,
    now: Date = new Date(),
  ): void {
    this.connections.set(connectionId, {
      id: connectionId,
      status: "healthy",
      registeredAt: Math.floor(now.getTime() / 1000),
      inFlight: 0,
      models: new Map(),
      ...(sendMessage ? { sendMessage } : {}),
    });
  }

  public async removeConnection(connectionId: string): Promise<void> {
    for (const [requestId, pending] of this.pendingRequests.entries()) {
      if (pending.connectionId === connectionId) {
        pending.queue.push({
          type: "stream_error",
          id: requestId,
          partial: true,
          error: {
            code: "copilot_proxy_connection_closed",
            message: "Copilot proxy extension disconnected before the request completed.",
            status: 503,
            retryable: true,
          },
        });
        pending.queue.close();
        this.pendingRequests.delete(requestId);
      }
    }

    // Mark models as inactive and recalculate affected chains (Phase 5).
    if (this.persistenceEnabled) {
      await this.persistDisconnect(connectionId);
    }

    this.connections.delete(connectionId);
  }

  public markHealthy(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.status = "healthy";
    }
  }

  public markUnhealthy(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.status = "unhealthy";
    }
  }

  public markClosing(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.status = "closing";
    }
  }

  public async replaceRegistration(connectionId: string, models: CopilotProxyModel[]): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) {
      throw new Error(`Copilot proxy connection \`${connectionId}\` is not registered.`);
    }

    const previousModelIds = new Set(connection.models.keys());
    const replacement = new Map<string, CopilotProxyModel>();
    for (const model of models) {
      assertValidModel(model, this.allowedPrefixes);
      replacement.set(model.id, model);
    }

    connection.models = replacement;
    connection.status = "healthy";

    // Persist model reactivation/insertion and removed-model deactivation (Phase 5).
    if (this.persistenceEnabled) {
      await this.persistRegistration(connectionId, models);
      const removedModelIds = [...previousModelIds].filter((id) => !replacement.has(id));
      if (removedModelIds.length > 0) {
        await this.persistRemovedModels(connectionId, removedModelIds);
      }
    }
  }

  public clearRegistration(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.models.clear();
    }
  }

  public listModels(): RegisteredCopilotProxyModel[] {
    const deduped = new Map<string, RegisteredCopilotProxyModel>();

    for (const connection of this.connections.values()) {
      if (connection.status !== "healthy") {
        continue;
      }

      for (const model of connection.models.values()) {
        if (!deduped.has(model.id)) {
          deduped.set(model.id, {
            ...model,
            connectionId: connection.id,
            created: connection.registeredAt,
          });
        }
      }
    }

    return [...deduped.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  public findModel(modelId: string): RegisteredCopilotProxyModel | undefined {
    return this.listModels().find((model) => model.id === modelId);
  }

  public selectConnectionForModel(modelId: string): string | undefined {
    const candidates = [...this.connections.values()].filter(
      (connection) =>
        connection.status === "healthy" &&
        connection.models.has(modelId) &&
        connection.inFlight < this.maxInflightPerConnection,
    );

    candidates.sort((left, right) => left.inFlight - right.inFlight);
    return candidates[0]?.id;
  }

  public incrementInFlight(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.inFlight += 1;
    }
  }

  public decrementInFlight(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection && connection.inFlight > 0) {
      connection.inFlight -= 1;
    }
  }

  public dispatchRequest(
    request: CopilotProxyRequestMessage,
  ): CopilotProxyRequestHandle | undefined {
    const connectionId = this.selectConnectionForModel(request.model);
    if (!connectionId) {
      return undefined;
    }

    const connection = this.connections.get(connectionId);
    if (!connection?.sendMessage) {
      return undefined;
    }

    if (connection.inFlight >= this.maxInflightPerConnection) {
      return undefined;
    }

    const queue = new AsyncMessageQueue<CopilotProxyStreamMessage>();
    this.pendingRequests.set(request.id, { connectionId, queue });
    this.incrementInFlight(connectionId);
    connection.sendMessage(request);

    let cancelled = false;
    return {
      connectionId,
      events: queue,
      get cancelled() {
        return cancelled;
      },
      cancel: () => {
        if (cancelled) {
          return;
        }
        cancelled = true;
        if (!this.pendingRequests.has(request.id)) {
          return;
        }
        connection.sendMessage?.({
          type: "cancel",
          id: request.id,
        });
        this.completePendingRequest(request.id);
      },
    };
  }

  public handleStreamMessage(
    connectionId: string,
    message: CopilotProxyStreamMessage,
  ): boolean {
    const pending = this.pendingRequests.get(message.id);
    if (!pending || pending.connectionId !== connectionId) {
      return false;
    }

    pending.queue.push(message);

    if (message.type === "stream_done" || message.type === "stream_error") {
      this.completePendingRequest(message.id);
    }

    return true;
  }

  public getChannelsInfo(): ChannelInfo[] {
    const prefixMap = new Map<string, { connectionCount: number; modelIds: Set<string> }>();

    for (const prefix of this.allowedPrefixes) {
      prefixMap.set(prefix, { connectionCount: 0, modelIds: new Set() });
    }

    for (const connection of this.connections.values()) {
      if (connection.status !== "healthy") {
        continue;
      }

      const connectionPrefixes = new Set<string>();
      for (const model of connection.models.values()) {
        const matchingPrefix = findMatchingPrefix(model.id, this.allowedPrefixes);
        if (matchingPrefix) {
          connectionPrefixes.add(matchingPrefix);
          prefixMap.get(matchingPrefix)?.modelIds.add(model.id);
        }
      }

      for (const prefix of connectionPrefixes) {
        const entry = prefixMap.get(prefix);
        if (entry) {
          entry.connectionCount += 1;
        }
      }
    }

    return [...prefixMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([prefix, info]) => ({
        prefix,
        connectionCount: info.connectionCount,
        modelIds: [...info.modelIds].sort(),
      }));
  }

  private completePendingRequest(requestId: string): void {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      return;
    }

    pending.queue.close();
    this.pendingRequests.delete(requestId);
    this.decrementInFlight(pending.connectionId);
  }

  /**
   * Persist model registration/reactivation to the database.
   * Called from `replaceRegistration` when persistence is enabled.
   */
  private async persistRegistration(connectionId: string, models: CopilotProxyModel[]): Promise<void> {
    const now = Math.floor(Date.now() / 1000);

    for (const model of models) {
      const modelRow: ModelRow = {
        name: model.id,
        upstream_model: model.native_id,
        base_url: "",
        api_key_env: "",
        owned_by: "copilot-proxy",
        created: now,
        supports_tools: model.capabilities.supports_tools ? 1 : 0,
        supports_streaming: model.capabilities.supports_streaming ? 1 : 0,
        // Copilot proxy registrations do not declare non-text modalities today;
        // default to text-only. `createCopilotModelRecord` reads these columns
        // when building discovery records (see src/routes/responses.ts).
        input_modalities: "text",
        output_modalities: "text",
        unknown_field_mode: "warn",
        unknown_field_window_requests: 100,
        source: "copilot-proxy",
        source_prefix: model.source,
        connection_id: connectionId,
        status: "active",
        status_reason: "Copilot proxy registered",
        status_changed_at: now,
        capabilities_json: JSON.stringify(model.capabilities),
        // Copilot proxy registrations do not carry a context window today; NULL
        // means "unknown" and the field is omitted from import discovery.
        max_input_tokens: null,
        // Copilot-registered models are reached via the proxy WebSocket, which
        // speaks Chat Completions internally (the canonical pivot); the
        // upstream_surface reflects that.
        upstream_surface: "chat-completions",
        updated_at: now,
      };

      try {
        await reactivateOrInsertModel(modelRow);

        // Recalculate chains that reference this model.
        const chainNames = await getChainsReferencingModel(model.id);
        for (const chainName of chainNames) {
          await recalculateChainStatus(chainName);
        }
      } catch (error) {
        if (this.logger) {
          this.logger.error(
            { modelId: model.id, error: error instanceof Error ? error.message : String(error) },
            "Failed to persist model registration",
          );
        } else {
          console.error(
            `[registry] Failed to persist model registration for ${model.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }

  private findHealthyFallbackConnection(
    excludedConnectionId: string,
    modelId: string,
  ): { connectionId: string; model: CopilotProxyModel } | undefined {
    for (const connection of this.connections.values()) {
      if (connection.id !== excludedConnectionId && connection.status === "healthy") {
        const model = connection.models.get(modelId);
        if (model) {
          return { connectionId: connection.id, model };
        }
      }
    }
    return undefined;
  }

  private async persistRemovedModels(connectionId: string, removedModelIds: string[]): Promise<void> {
    try {
      const affectedChains = new Set<string>();
      for (const modelId of removedModelIds) {
        const fallback = this.findHealthyFallbackConnection(connectionId, modelId);
        if (fallback) {
          await updateModelConnection(
            modelId,
            fallback.connectionId,
            JSON.stringify(fallback.model.capabilities),
          );
          continue;
        }

        await updateModelStatus(modelId, "inactive", "Copilot proxy model unregistered");
        const chainNames = await getChainsReferencingModel(modelId);
        for (const chainName of chainNames) {
          affectedChains.add(chainName);
        }
      }

      for (const chainName of affectedChains) {
        await recalculateChainStatus(chainName);
      }
    } catch (error) {
      if (this.logger) {
        this.logger.error(
          { connectionId, error: error instanceof Error ? error.message : String(error) },
          "Failed to persist unregistered models",
        );
      } else {
        console.error(
          `[registry] Failed to persist unregistered models for connection ${connectionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  /**
   * Mark all models belonging to a connection as inactive and
   * recalculate affected chain statuses.
   * Called from `removeConnection` when persistence is enabled.
   */
  private async persistDisconnect(connectionId: string): Promise<void> {
    try {
      const models = await getModelsByConnection(connectionId);
      const affectedChains = new Set<string>();

      for (const model of models) {
        // Only mark copilot-proxy models as inactive (not static models).
        if (model.source !== "copilot-proxy") {
          continue;
        }

        const fallback = this.findHealthyFallbackConnection(connectionId, model.name);
        if (fallback) {
          await updateModelConnection(
            model.name,
            fallback.connectionId,
            JSON.stringify(fallback.model.capabilities),
          );
          continue;
        }

        await updateModelStatus(model.name, "inactive", "Copilot proxy connection closed");

        // Collect chains that need recalculation.
        const chainNames = await getChainsReferencingModel(model.name);
        for (const chainName of chainNames) {
          affectedChains.add(chainName);
        }
      }

      // Recalculate all affected chains.
      for (const chainName of affectedChains) {
        await recalculateChainStatus(chainName);
      }
    } catch (error) {
      if (this.logger) {
        this.logger.error(
          { connectionId, error: error instanceof Error ? error.message : String(error) },
          "Failed to persist disconnect",
        );
      } else {
        console.error(
          `[registry] Failed to persist disconnect for connection ${connectionId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
}
