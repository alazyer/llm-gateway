import * as vscode from "vscode";

import type { ExtensionLogger } from "./logger.js";

const VENDOR = "llm-gateway";
const PROVIDER_VERSION = "1";

export interface GatewayImportModelInfo extends vscode.LanguageModelChatInformation {
  supportsStreaming: boolean;
  supportsTools: boolean;
}

interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export interface ImportProviderOptions {
  gatewayBaseUrl: string;
  authToken: string;
  logger: ExtensionLogger;
  fetchFn?: typeof fetch;
}

export class GatewayImportProvider
  implements vscode.LanguageModelChatProvider<GatewayImportModelInfo>
{
  private readonly models = new Map<string, GatewayImportModelInfo>();
  private readonly _onDidChangeLanguageModelChatInformation =
    new vscode.EventEmitter<void>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly fetchFn: typeof fetch;

  public readonly onDidChangeLanguageModelChatInformation =
    this._onDidChangeLanguageModelChatInformation.event;

  public constructor(private readonly options: ImportProviderOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public updateModels(models: GatewayImportModelInfo[]): void {
    const oldIds = new Set(this.models.keys());
    const newIds = new Set(models.map((m) => m.id));

    this.models.clear();
    for (const model of models) {
      this.models.set(model.id, model);
    }

    let changed = oldIds.size !== newIds.size;
    if (!changed) {
      for (const id of newIds) {
        if (!oldIds.has(id)) {
          changed = true;
          break;
        }
      }
    }

    if (changed) {
      this._onDidChangeLanguageModelChatInformation.fire();
    }
  }

  public getRegisteredModels(): GatewayImportModelInfo[] {
    return Array.from(this.models.values());
  }

  public provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    _token: vscode.CancellationToken,
  ): GatewayImportModelInfo[] {
    return this.getRegisteredModels();
  }

  public async provideLanguageModelChatResponse(
    model: GatewayImportModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (!this.models.has(model.id)) {
      throw vscode.LanguageModelError.NotFound(
        `Model ${model.id} is not available.`,
      );
    }

    const hasImageInput = messages.some((msg) =>
      msg.content.some((part) => part instanceof vscode.LanguageModelDataPart),
    );
    if (hasImageInput) {
      throw vscode.LanguageModelError.NotFound(
        "Image input is not supported by llm-gateway import models.",
      );
    }

    if (options.tools && options.tools.length > 0 && !model.supportsTools) {
      throw vscode.LanguageModelError.NotFound(
        `Model ${model.id} does not support tool calling.`,
      );
    }

    const body = this.buildRequestBody(model, messages, options);
    const requestId = `${model.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const abortController = new AbortController();
    this.abortControllers.set(requestId, abortController);

    const disposable = token.onCancellationRequested(() => {
      abortController.abort();
    });

    try {
      const response = await this.fetchFn(
        `${this.options.gatewayBaseUrl}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.options.authToken}`,
          },
          body: JSON.stringify(body),
          signal: abortController.signal,
        },
      );

      if (!response.ok) {
        throw this.translateHttpError(response.status, model.id);
      }

      if (!response.body) {
        throw new vscode.LanguageModelError(
          "Gateway returned an empty response body.",
        );
      }

      await this.processStream(response.body, progress, requestId);
    } catch (error) {
      if (error instanceof vscode.LanguageModelError) {
        throw error;
      }
      if (abortController.signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger.error(`Import request ${requestId} failed: ${message}`);
      throw new vscode.LanguageModelError(
        `Gateway request failed: ${message}`,
      );
    } finally {
      this.abortControllers.delete(requestId);
      disposable.dispose();
    }
  }

  public async provideTokenCount(
    _model: GatewayImportModelInfo,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Promise<number> {
    const textContent =
      typeof text === "string" ? text : this.extractTextFromMessage(text);
    return Math.ceil(textContent.length / 4);
  }

  public cancelAllRequests(): void {
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
  }

  private buildRequestBody(
    model: GatewayImportModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
  ): Record<string, unknown> {
    const chatMessages = messages.map((msg) => this.translateMessage(msg));

    const body: Record<string, unknown> = {
      model: model.id,
      messages: chatMessages,
      stream: true,
    };

    if (options.tools && options.tools.length > 0) {
      body["tools"] = options.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          ...(tool.inputSchema ? { parameters: tool.inputSchema } : {}),
        },
      }));
    }

    return body;
  }

  private translateMessage(
    msg: vscode.LanguageModelChatRequestMessage,
  ): Record<string, unknown> {
    if (msg.role === vscode.LanguageModelChatMessageRole.Assistant) {
      const textParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const part of msg.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
          textParts.push(part.value);
        } else if (part instanceof vscode.LanguageModelToolCallPart) {
          toolCalls.push({
            id: part.callId,
            type: "function",
            function: {
              name: part.name,
              arguments: JSON.stringify(part.input),
            },
          });
        }
      }
      const result: Record<string, unknown> = {
        role: "assistant",
        content: textParts.join("") || null,
      };
      if (toolCalls.length > 0) {
        result["tool_calls"] = toolCalls;
      }
      return result;
    }

    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelToolResultPart) {
        const textContent = part.content
          .map((c) => (c instanceof vscode.LanguageModelTextPart ? c.value : String(c)))
          .join("");
        return {
          role: "tool",
          content: textContent,
          tool_call_id: part.callId,
        };
      }
    }

    const textParts: string[] = [];
    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        textParts.push(part.value);
      }
    }
    return {
      role: "user",
      content: textParts.join(""),
    };
  }

  private async processStream(
    body: ReadableStream<Uint8Array>,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    requestId: string,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const toolCallBuffers = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) {
            continue;
          }

          const data = trimmed.slice(6);
          if (data === "[DONE]") {
            this.flushToolCalls(toolCallBuffers, progress);
            return;
          }

          let chunk: ChatCompletionChunk;
          try {
            chunk = JSON.parse(data) as ChatCompletionChunk;
          } catch {
            continue;
          }

          const delta = chunk.choices?.[0]?.delta;
          if (!delta) {
            continue;
          }

          if (delta.content) {
            progress.report(new vscode.LanguageModelTextPart(delta.content));
          }

          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const existing = toolCallBuffers.get(tc.index);
              if (existing) {
                if (tc.function?.arguments) {
                  existing.arguments += tc.function.arguments;
                }
              } else {
                toolCallBuffers.set(tc.index, {
                  id: tc.id ?? `${requestId}-tool-${tc.index}`,
                  name: tc.function?.name ?? "",
                  arguments: tc.function?.arguments ?? "",
                });
              }
            }
          }
        }
      }
      this.flushToolCalls(toolCallBuffers, progress);
    } finally {
      reader.releaseLock();
    }
  }

  private flushToolCalls(
    toolCallBuffers: Map<number, { id: string; name: string; arguments: string }>,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
  ): void {
    for (const { id, name, arguments: args } of toolCallBuffers.values()) {
      let input: object;
      try {
        input = JSON.parse(args);
      } catch {
        input = {};
      }
      progress.report(new vscode.LanguageModelToolCallPart(id, name, input));
    }
    toolCallBuffers.clear();
  }

  private extractTextFromMessage(
    msg: vscode.LanguageModelChatRequestMessage,
  ): string {
    const parts: string[] = [];
    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        parts.push(part.value);
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        parts.push(part.name);
        parts.push(JSON.stringify(part.input));
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        for (const c of part.content) {
          if (c instanceof vscode.LanguageModelTextPart) {
            parts.push(c.value);
          }
        }
      }
    }
    return parts.join("");
  }

  private translateHttpError(
    status: number,
    modelId: string,
  ): vscode.LanguageModelError {
    if (status === 404 || status === 400) {
      return vscode.LanguageModelError.NotFound(
        `Model ${modelId} is not available (HTTP ${status}).`,
      );
    }
    return new vscode.LanguageModelError(
      `Gateway returned HTTP ${status} for model ${modelId}.`,
    );
  }
}

export function toImportModelInfo(
  model: {
    id: string;
    name: string;
    supports_streaming: boolean;
    supports_tools: boolean;
    max_input_tokens?: number;
    input_modalities: ("text" | "image" | "audio" | "video")[];
  },
): GatewayImportModelInfo {
  return {
    id: model.id,
    name: model.name,
    family: model.name.split(/[-_]/)[0] ?? model.name,
    version: PROVIDER_VERSION,
    maxInputTokens: model.max_input_tokens ?? 8192,
    maxOutputTokens: 4096,
    capabilities: {
      toolCalling: model.supports_tools,
      imageInput: false,
    },
    supportsStreaming: model.supports_streaming,
    supportsTools: model.supports_tools,
  };
}

export { VENDOR as IMPORT_VENDOR };
