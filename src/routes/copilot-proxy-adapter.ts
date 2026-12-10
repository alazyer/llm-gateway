/**
 * Copilot-proxy adapter — the copilot-proxy → Chat-Completions pivot functions
 * used by the request pipeline.
 *
 * Mechanically extracted verbatim from `request-pipeline.ts` — no logic change.
 * Each symbol is identical to its former inline version. The adapter depends on
 * the pipeline's {@link getEffectiveRequestedModel} (resolved model selection)
 * and the {@link PipelineContext} type. The runtime import is one-way at call
 * time (the pipeline imports this adapter's functions, this adapter imports only
 * `getEffectiveRequestedModel` from the pipeline), so the ESM cycle resolves at
 * function-call time, not at module-eval time.
 */

import { randomUUID } from "node:crypto";

import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionUsage,
  ChatToolCallDelta,
} from "../contracts.js";
import type {
  CopilotProxyRequestHandle,
  CopilotProxyStreamMessage,
  RegisteredCopilotProxyModel,
} from "../copilot-proxy/registry.js";
import { flattenChatMessageContentToText } from "../shared.js";
import { RouteError } from "../errors.js";
import type { WorkspaceModelConfig } from "../workspace/entity.js";
import { ensureWorkspaceModelAllowed } from "./model-resolution.js";
import {
  getEffectiveRequestedModel,
  type PipelineContext,
} from "./request-pipeline.js";

function getAllowedCopilotPrefixes(ctx: PipelineContext): readonly string[] {
  return ctx.allowedPrefixes ?? ctx.config.copilotProxy?.allowedPrefixes ?? ["copilot-"];
}

function isAllowedCopilotProxyModel(modelName: string, ctx: PipelineContext): boolean {
  return getAllowedCopilotPrefixes(ctx).some((prefix) => modelName.startsWith(prefix));
}

function getCopilotProxyModelOrThrow(
  ctx: PipelineContext,
  requestedModel?: string,
  workspaceModelConfig?: WorkspaceModelConfig,
): RegisteredCopilotProxyModel | undefined {
  const effectiveModel = getEffectiveRequestedModel(ctx.config, requestedModel, workspaceModelConfig);
  if (!effectiveModel || !isAllowedCopilotProxyModel(effectiveModel, ctx)) {
    return undefined;
  }

  ensureWorkspaceModelAllowed(
    effectiveModel,
    workspaceModelConfig,
    (message) => new RouteError(403, message, { type: "permission_error" }),
  );

  const model = ctx.copilotProxyRegistry?.findModel(effectiveModel);
  if (!model) {
    throw new RouteError(
      503,
      "Copilot models unavailable — VS Code extension not connected.",
    );
  }

  return model;
}

function buildCopilotProxyRequest(
  model: RegisteredCopilotProxyModel,
  request: ChatCompletionRequest,
): import("@llm-gateway/shared").CopilotProxyRequestMessage {
  const proxyRequest: import("@llm-gateway/shared").CopilotProxyRequestMessage = {
    type: "request",
    id: randomUUID(),
    model: model.id,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: flattenChatMessageContentToText(message.content),
      ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    })),
  };

  const params: import("@llm-gateway/shared").CopilotProxyRequestParams = {};
  if (request.stream !== undefined) {
    params.stream = request.stream;
  }
  if (request.temperature !== undefined) {
    params.temperature = request.temperature;
  }
  if (request.top_p !== undefined) {
    params.top_p = request.top_p;
  }
  const maxTokens = normalizeCopilotMaxTokens(request.max_completion_tokens);
  if (maxTokens !== undefined) {
    params.max_tokens = maxTokens;
  }
  if (request.stop !== undefined) {
    params.stop = request.stop;
  }
  if (request.user !== undefined) {
    params.user = request.user;
  }
  if (request.metadata !== undefined) {
    params.metadata = request.metadata;
  }
  if (request.tool_choice !== undefined) {
    params.tool_choice = request.tool_choice;
  }

  if (Object.keys(params).length > 0) {
    proxyRequest.params = params;
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    proxyRequest.tools = request.tools;
  }

  return proxyRequest;
}

function dispatchCopilotProxyRequest(
  ctx: PipelineContext,
  model: RegisteredCopilotProxyModel,
  request: ChatCompletionRequest,
): CopilotProxyRequestHandle {
  const handle = ctx.copilotProxyRegistry?.dispatchRequest(
    buildCopilotProxyRequest(model, request),
  );

  if (!handle) {
    throw new RouteError(
      503,
      "Copilot models unavailable — VS Code extension not connected.",
    );
  }

  return handle;
}

export function translateCopilotUsage(
  usage: import("@llm-gateway/shared").CopilotProxyUsage | undefined,
): ChatCompletionUsage | undefined {
  if (!usage) {
    return undefined;
  }

  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    total_tokens: usage.total_tokens ?? usage.input_tokens + usage.output_tokens,
  };
}

export function getCopilotErrorStatus(message: CopilotProxyStreamMessage): number {
  return message.type === "stream_error" && message.error.status
    ? message.error.status
    : 502;
}

async function collectCopilotCompletion(
  handle: CopilotProxyRequestHandle,
  modelId: string,
): Promise<ChatCompletionResponse> {
  let content = "";
  let usage: ChatCompletionUsage | undefined;
  const toolCallStates = new Map<number, ChatToolCallDelta>();
  let settled = false;

  try {
    for await (const message of handle.events) {
      if (message.type === "stream_delta") {
        if (message.content_type === "text") {
          content += message.content;
        } else if (message.content_type === "tool_call") {
          const existing = toolCallStates.get(message.content.index) ?? {
            index: message.content.index,
          };
          if (message.content.id !== undefined) {
            existing.id = message.content.id;
          }
          if (message.content.type !== undefined) {
            existing.type = message.content.type;
          }
          if (message.content.function !== undefined) {
            existing.function = {
              name: `${existing.function?.name ?? ""}${message.content.function.name ?? ""}`,
              arguments: `${existing.function?.arguments ?? ""}${message.content.function.arguments ?? ""}`,
            };
          }
          toolCallStates.set(message.content.index, existing);
        } else if (message.content_type === "usage") {
          usage = translateCopilotUsage(message.content);
        }
        continue;
      }

      settled = true;
      if (message.type === "stream_done") {
        usage = translateCopilotUsage(message.usage) ?? usage;
        const toolCalls = [...toolCallStates.values()]
          .sort((left, right) => left.index - right.index)
          .map((toolCall, index) => ({
            id: toolCall.id ?? `call_${index}`,
            type: "function" as const,
            function: {
              name: toolCall.function?.name ?? "tool",
              arguments: toolCall.function?.arguments ?? "{}",
            },
          }));

        return {
          id: `chatcmpl_${randomUUID()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [
            {
              index: 0,
              finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
              message: {
                role: "assistant",
                content: content.length > 0 ? content : null,
                ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              },
            },
          ],
          ...(usage ? { usage } : {}),
        };
      }

      throw new RouteError(getCopilotErrorStatus(message), message.error.message);
    }

    throw new RouteError(502, "Copilot proxy extension closed the request without a response.");
  } finally {
    if (!settled) {
      handle.cancel();
    }
  }
}

export function createCopilotChatCompletionChunk(
  modelId: string,
  message: CopilotProxyStreamMessage,
  streamId: string,
  created: number,
): ChatCompletionResponse {
  const base = {
    id: streamId,
    object: "chat.completion.chunk",
    created,
    model: modelId,
  };

  if (message.type === "stream_done") {
    const usage = translateCopilotUsage(message.usage);
    return {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      ...(usage ? { usage } : {}),
    };
  }

  if (message.type === "stream_error") {
    throw new RouteError(getCopilotErrorStatus(message), message.error.message);
  }

  if (message.content_type === "text") {
    return {
      ...base,
      choices: [
        {
          index: 0,
          delta: { content: message.content },
          finish_reason: null,
        },
      ],
    };
  }

  if (message.content_type === "tool_call") {
    return {
      ...base,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [message.content] },
          finish_reason: null,
        },
      ],
    };
  }

  return {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: null }],
  };
}

export async function* createCopilotChatCompletionStream(
  handle: CopilotProxyRequestHandle,
  modelId: string,
): AsyncGenerator<string> {
  const streamId = `chatcmpl_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let latestUsage: import("@llm-gateway/shared").CopilotProxyUsage | undefined;
  let settled = false;

  try {
    for await (const message of handle.events) {
      if (message.type === "stream_delta") {
        if (message.content_type === "usage") {
          latestUsage = message.content;
          continue;
        }
        if (message.content_type === "progress") {
          continue;
        }
      } else {
        settled = true;
      }

      const effectiveMessage: CopilotProxyStreamMessage =
        message.type === "stream_done" && message.usage === undefined && latestUsage !== undefined
          ? { ...message, usage: latestUsage }
          : message;

      const chunk = createCopilotChatCompletionChunk(modelId, effectiveMessage, streamId, created);
      yield `data: ${JSON.stringify(chunk)}\n\n`;

      if (effectiveMessage.type === "stream_done") {
        yield "data: [DONE]\n\n";
        return;
      }
    }

    if (handle.cancelled) {
      settled = true;
      return;
    }

    throw new RouteError(502, "Copilot proxy extension closed the request without a response.");
  } finally {
    if (!settled) {
      handle.cancel();
    }
  }
}

function normalizeCopilotMaxTokens(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  return Math.max(16, value);
}

export {
  collectCopilotCompletion,
  dispatchCopilotProxyRequest,
  getAllowedCopilotPrefixes,
  getCopilotProxyModelOrThrow,
  isAllowedCopilotProxyModel,
};
