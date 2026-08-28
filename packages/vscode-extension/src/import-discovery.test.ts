import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  LanguageModelTextPart: class {
    constructor(public value: string) {}
  },
  LanguageModelToolCallPart: class {
    constructor(public callId: string, public name: string, public input: object) {}
  },
  LanguageModelToolResultPart: class {
    constructor(public callId: string, public content: unknown[]) {}
  },
  LanguageModelDataPart: class {},
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  LanguageModelError: class LanguageModelError extends Error {
    static NotFound(message?: string) {
      const err = new LanguageModelError(message ?? "Not found");
      err.code = "NotFound";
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
      for (const listener of this.listeners) listener();
    }
    dispose() {
      this.listeners = [];
    }
  },
}));

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  setLevel: vi.fn(),
  show: vi.fn(),
  dispose: vi.fn(),
};

describe("import-discovery", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.clearAllMocks();
  });

  it("calls GET /v1/copilot-import/models with auth header", async () => {
    const { discoverImportModels } = await import("./import-discovery.js");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ models: [] }),
    });

    await discoverImportModels({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "test-secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    expect(call[0]).toBe("http://gateway:3000/v1/copilot-import/models");
    expect(call[1].headers["Authorization"]).toBe("Bearer test-secret");
  });

  it("returns mapped model info from gateway response", async () => {
    const { discoverImportModels } = await import("./import-discovery.js");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          {
            id: "glm-5.1",
            name: "glm-5.1",
            supports_streaming: true,
            supports_tools: true,
            max_input_tokens: 32768,
            input_modalities: ["text"],
          },
        ],
      }),
    });

    const result = await discoverImportModels({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
    });

    expect(result.models).toHaveLength(1);
    expect(result.models[0]).toMatchObject({
      id: "glm-5.1",
      name: "glm-5.1",
      family: "glm",
      version: "1",
      maxInputTokens: 32768,
      maxOutputTokens: 4096,
      capabilities: { toolCalling: true, imageInput: false },
    });
  });

  it("throws on non-OK response", async () => {
    const { discoverImportModels } = await import("./import-discovery.js");
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });

    await expect(
      discoverImportModels({
        gatewayBaseUrl: "http://gateway:3000",
        authToken: "bad",
        logger: mockLogger as never,
        fetchFn: fetchMock as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 401/);
  });

  it("filters out export-prefixed models", async () => {
    const { filterExportPrefixed } = await import("./import-discovery.js");
    const models = [
      { id: "glm-5.1", name: "glm-5.1", family: "glm", version: "1", maxInputTokens: 8192, maxOutputTokens: 4096, capabilities: { toolCalling: true, imageInput: false }, supportsStreaming: true, supportsTools: true },
      { id: "copilot-gpt-5", name: "copilot-gpt-5", family: "copilot", version: "1", maxInputTokens: 8192, maxOutputTokens: 4096, capabilities: { toolCalling: true, imageInput: false }, supportsStreaming: true, supportsTools: true },
    ];
    const filtered = filterExportPrefixed(models, ["copilot-"]);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.id).toBe("glm-5.1");
  });

  it("fires onChange when model list changes", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");
    const onChange = vi.fn();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        models: [
          { id: "glm-5.1", name: "glm-5.1", supports_streaming: true, supports_tools: true, input_modalities: ["text"] },
        ],
      }),
    });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      onChange,
    });

    await manager.start();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(manager.getModels()).toHaveLength(1);

    manager.stop();
  });

  it("does not fire onChange when model list is unchanged", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");
    const onChange = vi.fn();

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { id: "glm-5.1", name: "glm-5.1", supports_streaming: true, supports_tools: true, input_modalities: ["text"] },
        ],
      }),
    });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      onChange,
    });

    await manager.start();
    expect(onChange).toHaveBeenCalledTimes(1);

    // Poll again - same data
    await manager.pollNow();
    expect(onChange).toHaveBeenCalledTimes(1);

    manager.stop();
  });

  it("fires onChange when model list grows", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");
    const onChange = vi.fn();

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { id: "glm-5.1", name: "glm-5.1", supports_streaming: true, supports_tools: true, input_modalities: ["text"] },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { id: "glm-5.1", name: "glm-5.1", supports_streaming: true, supports_tools: true, input_modalities: ["text"] },
            { id: "gpt-5", name: "gpt-5", supports_streaming: true, supports_tools: true, input_modalities: ["text"] },
          ],
        }),
      });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      onChange,
    });

    await manager.start();
    expect(onChange).toHaveBeenCalledTimes(1);

    // Force another poll; the second response has a grown model list.
    await manager.pollNow();
    expect(onChange).toHaveBeenCalledTimes(2);

    manager.stop();
  });

  it("schedules a bounded backoff retry when discovery fails", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");
    const onChange = vi.fn();
    const onError = vi.fn();

    // Inject fake timers so we can observe the backoff scheduling deterministically.
    const scheduled: Array<{ delay: number; fn: () => void }> = [];
    const setTimeoutFn = vi.fn((fn: () => void, delay: number) => {
      const entry = { delay, fn };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    });
    const clearTimeoutFn = vi.fn();
    const setIntervalFn = vi.fn(() => 0 as unknown as ReturnType<typeof setInterval>);
    const clearIntervalFn = vi.fn();

    // First poll fails (gateway unreachable); subsequent poll succeeds.
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable" })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ models: [] }),
      });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      setTimeoutFn: setTimeoutFn as typeof setTimeout,
      clearTimeoutFn: clearTimeoutFn as typeof clearTimeout,
      setIntervalFn: setIntervalFn as typeof setInterval,
      clearIntervalFn: clearIntervalFn as typeof clearInterval,
      onChange,
      onError,
    });

    await manager.start();

    // Initial failure surfaced via onError and no models registered.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(manager.getModels()).toHaveLength(0);

    // A bounded backoff retry is scheduled at the initial delay.
    expect(setTimeoutFn).toHaveBeenCalledTimes(1);
    expect(scheduled[0]!.delay).toBe(1000);

    // Fire the backoff timer; the retry succeeds (empty list, no onChange).
    await scheduled[0]!.fn();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(scheduled).toHaveLength(1);

    manager.stop();
  });

  it("doubles the backoff delay on consecutive failures and caps it", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");

    const scheduled: Array<{ delay: number; fn: () => void }> = [];
    const setTimeoutFn = vi.fn((fn: () => void, delay: number) => {
      const entry = { delay, fn };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    });

    // Every poll fails.
    fetchMock.mockResolvedValue({ ok: false, status: 503, statusText: "Service Unavailable" });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 4000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      setTimeoutFn: setTimeoutFn as typeof setTimeout,
      clearTimeoutFn: vi.fn(),
      setIntervalFn: vi.fn(() => 0 as unknown as ReturnType<typeof setInterval>),
      clearIntervalFn: vi.fn(),
      onChange: vi.fn(),
      onError: vi.fn(),
    });

    await manager.start(); // failure 1 -> delay 1000
    expect(scheduled[0]!.delay).toBe(1000);

    await scheduled[0]!.fn(); // failure 2 -> delay 2000
    expect(scheduled[1]!.delay).toBe(2000);

    await scheduled[1]!.fn(); // failure 3 -> delay 4000 (capped)
    expect(scheduled[2]!.delay).toBe(4000);

    await scheduled[2]!.fn(); // failure 4 -> still capped at 4000
    expect(scheduled[3]!.delay).toBe(4000);

    manager.stop();
  });

  it("resets the backoff delay after a successful discovery", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");

    const scheduled: Array<{ delay: number; fn: () => void }> = [];
    const setTimeoutFn = vi.fn((fn: () => void, delay: number) => {
      const entry = { delay, fn };
      scheduled.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    });

    // failure, then success, then failure.
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable" })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ models: [] }) })
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable" });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      setTimeoutFn: setTimeoutFn as typeof setTimeout,
      clearTimeoutFn: vi.fn(),
      setIntervalFn: vi.fn(() => 0 as unknown as ReturnType<typeof setInterval>),
      clearIntervalFn: vi.fn(),
      onChange: vi.fn(),
      onError: vi.fn(),
    });

    await manager.start(); // failure -> delay 1000
    expect(scheduled[0]!.delay).toBe(1000);

    await scheduled[0]!.fn(); // success -> backoff reset
    expect(scheduled).toHaveLength(1);

    // Trigger another failure; the delay should reset to the initial value.
    await manager.pollNow(); // failure -> delay 1000 (reset)
    expect(scheduled[1]!.delay).toBe(1000);

    manager.stop();
  });

  it("reports an empty model list without firing onChange with models", async () => {
    const { ImportDiscoveryManager } = await import("./import-discovery.js");
    const onChange = vi.fn();

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ models: [] }),
    });

    const manager = new ImportDiscoveryManager({
      gatewayBaseUrl: "http://gateway:3000",
      authToken: "secret",
      exportPrefixes: [],
      discoveryIntervalMs: 60000,
      reconnectInitialDelayMs: 1000,
      reconnectMaxDelayMs: 30000,
      logger: mockLogger as never,
      fetchFn: fetchMock as typeof fetch,
      onChange,
    });

    await manager.start();

    // Empty list is a change from the initial empty state (first poll), so
    // onChange fires once with an empty array and no models are registered.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([]);
    expect(manager.getModels()).toHaveLength(0);

    manager.stop();
  });
});
