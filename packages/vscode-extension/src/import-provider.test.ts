import { beforeEach, describe, expect, it, vi } from "vitest";

const mockVSCode = {
  LanguageModelTextPart: class {
    constructor(public value: string) {}
  },
  LanguageModelToolCallPart: class {
    constructor(public callId: string, public name: string, public input: object) {}
  },
  LanguageModelToolResultPart: class {
    constructor(public callId: string, public content: unknown[]) {}
  },
  LanguageModelDataPart: class {
    static image(_data: Uint8Array, _mime: string) {
      return new (this as unknown as new () => unknown)();
    }
    static json(_value: unknown, _mime?: string) {
      return new (this as unknown as new () => unknown)();
    }
    static text(_value: string, _mime?: string) {
      return new (this as unknown as new () => unknown)();
    }
  },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  LanguageModelError: class LanguageModelError extends Error {
    static NotFound(message?: string) {
      const err = new LanguageModelError(message ?? "Not found");
      err.code = "NotFound";
      return err;
    }
    static NoPermissions(message?: string) {
      const err = new LanguageModelError(message ?? "No permissions");
      err.code = "NoPermissions";
      return err;
    }
    static Blocked(message?: string) {
      const err = new LanguageModelError(message ?? "Blocked");
      err.code = "Blocked";
      return err;
    }
    code = "Unknown";
  },
  EventEmitter: class {
    public listeners: Array<() => void> = [];
    event = (listener: () => void): { dispose: () => void } => {
      this.listeners.push(listener);
      return { dispose: () => {} };
    };
    fire() {
      for (const listener of this.listeners) {
        listener();
      }
    }
    dispose() {
      this.listeners = [];
    }
  },
  CancellationToken: class {
    get isCancellationRequested() {
      return false;
    }
    onCancellationRequested() {
      return { dispose: () => {} };
    }
  },
};

vi.mock("vscode", () => mockVSCode);

function makeModelInfo(overrides: Partial<{ id: string; name: string; supportsTools: boolean; supportsStreaming: boolean }> = {}) {
  return {
    id: "glm-5.1",
    name: "glm-5.1",
    family: "glm",
    version: "1",
    maxInputTokens: 8192,
    maxOutputTokens: 4096,
    capabilities: { toolCalling: true, imageInput: false },
    supportsStreaming: true,
    supportsTools: true,
    ...overrides,
  };
}

function makeRequestMessage(
  role: number,
  content: unknown[],
): { role: number; content: unknown[]; name: string | undefined } {
  return { role, content, name: undefined };
}

function makeSSEStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  setLevel: vi.fn(),
  show: vi.fn(),
  dispose: vi.fn(),
};

describe("GatewayImportProvider", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.clearAllMocks();
  });

  it("forwards requests to POST /v1/chat/completions with auth header and correct body shape", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "test-secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    fetchMock.mockResolvedValue({
      ok: true,
      body: makeSSEStream(["data: [DONE]\n\n"]),
    });

    const progress = { report: vi.fn() };
    const messages = [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("Hello")])];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo(),
      messages,
      { toolMode: 1 } as never,
      progress as never,
      new mockVSCode.CancellationToken() as never,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    expect(call[0]).toBe("http://gateway:3000/v1/chat/completions");
    expect(call[1].method).toBe("POST");
    expect(call[1].headers["Authorization"]).toBe("Bearer test-secret");
    expect(call[1].headers["Content-Type"]).toBe("application/json");

    const body = JSON.parse(call[1].body);
    expect(body.model).toBe("glm-5.1");
    expect(body.stream).toBe(true);
    expect(body.messages).toEqual([
      { role: "user", content: "Hello" },
    ]);
  });

  it("parses SSE stream into LanguageModelTextPart", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      "data: [DONE]\n\n",
    ];

    fetchMock.mockResolvedValue({
      ok: true,
      body: makeSSEStream(sseChunks),
    });

    const progress = { report: vi.fn() };
    await provider.provideLanguageModelChatResponse(
      makeModelInfo(),
      [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("Hi")])],
      { toolMode: 1 } as never,
      progress as never,
      new mockVSCode.CancellationToken() as never,
    );

    const reports = progress.report.mock.calls.map((c) => c[0]);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toBeInstanceOf(mockVSCode.LanguageModelTextPart);
    expect((reports[0] as { value: string }).value).toBe("Hello");
    expect((reports[1] as { value: string }).value).toBe(" world");
  });

  it("parses tool-call deltas into LanguageModelToolCallPart", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo({ supportsTools: true })]);

    const chunk1 = JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "get_weather", arguments: '{"city":' } }] } }],
    });
    const chunk2 = JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"SF"}' } }] } }],
    });
    const sseChunks = [
      `data: ${chunk1}\n\n`,
      `data: ${chunk2}\n\n`,
      "data: [DONE]\n\n",
    ];

    fetchMock.mockResolvedValue({
      ok: true,
      body: makeSSEStream(sseChunks),
    });

    const progress = { report: vi.fn() };
    await provider.provideLanguageModelChatResponse(
      makeModelInfo({ supportsTools: true }),
      [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("weather?")])],
      { tools: [{ name: "get_weather", description: "Get weather", inputSchema: {} }], toolMode: 1 } as never,
      progress as never,
      new mockVSCode.CancellationToken() as never,
    );

    const toolParts = progress.report.mock.calls
      .map((c) => c[0])
      .filter((p) => p instanceof mockVSCode.LanguageModelToolCallPart);
    expect(toolParts).toHaveLength(1);
    expect((toolParts[0] as { callId: string }).callId).toBe("call_1");
    expect((toolParts[0] as { name: string }).name).toBe("get_weather");
    expect((toolParts[0] as { input: object }).input).toEqual({ city: "SF" });
  });

  it("translates LanguageModelToolResultPart to tool-role messages with tool_call_id", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    fetchMock.mockResolvedValue({
      ok: true,
      body: makeSSEStream(["data: [DONE]\n\n"]),
    });

    const progress = { report: vi.fn() };
    const resultPart = new mockVSCode.LanguageModelToolResultPart("call_1", [
      new mockVSCode.LanguageModelTextPart("Sunny, 72F"),
    ]);
    const messages = [
      makeRequestMessage(2, [new mockVSCode.LanguageModelToolCallPart("call_1", "get_weather", { city: "SF" })]),
      makeRequestMessage(1, [resultPart]),
    ];

    await provider.provideLanguageModelChatResponse(
      makeModelInfo(),
      messages,
      { toolMode: 1 } as never,
      progress as never,
      new mockVSCode.CancellationToken() as never,
    );

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.messages[1]).toEqual({
      role: "tool",
      content: "Sunny, 72F",
      tool_call_id: "call_1",
    });
  });

  it("aborts the gateway HTTP request when cancellation token fires", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    let abortSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, opts: RequestInit) => {
      abortSignal = opts.signal;
      return Promise.resolve({
        ok: true,
        body: makeSSEStream(["data: [DONE]\n\n"]),
      });
    });

    const progress = { report: vi.fn() };
    const cancelEmitter = {
      listeners: [] as Array<() => void>,
      onCancellationRequested(cb: () => void) {
        this.listeners.push(cb);
        return { dispose: () => {} };
      },
      cancel() {
        for (const cb of this.listeners) cb();
      },
      get isCancellationRequested() {
        return false;
      },
    };

    const promise = provider.provideLanguageModelChatResponse(
      makeModelInfo(),
      [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("Hi")])],
      { toolMode: 1 } as never,
      progress as never,
      cancelEmitter as never,
    );

    cancelEmitter.cancel();
    await promise;

    expect(abortSignal?.aborted).toBe(true);
  });

  it("rejects image input with LanguageModelError and makes no HTTP call", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    const imagePart = mockVSCode.LanguageModelDataPart.image(new Uint8Array([1, 2, 3]), "image/png");
    const progress = { report: vi.fn() };

    await expect(
      provider.provideLanguageModelChatResponse(
        makeModelInfo(),
        [makeRequestMessage(1, [imagePart])],
        { toolMode: 1 } as never,
        progress as never,
        new mockVSCode.CancellationToken() as never,
      ),
    ).rejects.toThrow();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns Math.ceil(text.length / 4) estimate from provideTokenCount", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    const count = await provider.provideTokenCount(
      makeModelInfo(),
      "Hello world, this is a test!",
      new mockVSCode.CancellationToken() as never,
    );

    expect(count).toBe(Math.ceil("Hello world, this is a test!".length / 4));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("translates HTTP 404 to NotFound error", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    fetchMock.mockResolvedValue({
      ok: false,
      status: 404,
      body: null,
    });

    const progress = { report: vi.fn() };
    await expect(
      provider.provideLanguageModelChatResponse(
        makeModelInfo(),
        [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("Hi")])],
        { toolMode: 1 } as never,
        progress as never,
        new mockVSCode.CancellationToken() as never,
      ),
    ).rejects.toThrow(/not available/);
  });

  it("translates HTTP 500 to internal error", async () => {
    const { GatewayImportProvider } = await import("./import-provider.js");
    const provider = new GatewayImportProvider({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });
    provider.updateModels([makeModelInfo()]);

    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      body: null,
    });

    const progress = { report: vi.fn() };
    await expect(
      provider.provideLanguageModelChatResponse(
        makeModelInfo(),
        [makeRequestMessage(1, [new mockVSCode.LanguageModelTextPart("Hi")])],
        { toolMode: 1 } as never,
        progress as never,
        new mockVSCode.CancellationToken() as never,
      ),
    ).rejects.toThrow(/HTTP 500/);
  });
});
