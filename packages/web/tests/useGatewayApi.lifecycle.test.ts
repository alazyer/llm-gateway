import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  composeMessagePages,
  composeSessionPages,
  consumeAiChatStream,
  useGatewayApi,
} from "../composables/useGatewayApi";
import { clearGatewayAuthToken, setDataAuthToken, setGatewayAuthToken } from "../utils/authToken";

describe("session lifecycle client functions", () => {
  beforeEach(() => {
    // `useGatewayApi()` reads the gateway base URL from the Nuxt runtime
    // config; stub it before constructing the client.
    (globalThis as Record<string, unknown>).useRuntimeConfig = () => ({
      public: { gatewayBaseUrl: "http://localhost:3000", webAiChatEnabled: true },
    });
  });

  afterEach(() => {
    clearGatewayAuthToken();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mockJson(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it.each(["https://gateway.example", "https://other.example"])(
    "uses the browser origin for same-origin gateway requests at %s",
    async (origin) => {
      vi.stubGlobal("window", { location: { origin } });
      vi.stubGlobal("useRuntimeConfig", () => ({
        public: { gatewayBaseUrl: "/", webAiChatEnabled: true },
      }));
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(mockJson({}))
        .mockResolvedValueOnce(mockJson({ data: [], nextCursor: null }))
        .mockResolvedValueOnce(new Response('event: completed\ndata: {}\n\n'));
      vi.stubGlobal("fetch", fetchMock);
      const api = useGatewayApi();
      await api.getStatus();
      await api.listSessions();
      await api.streamAiChatMessage({ prompt: "hello", clientMessageId: "c1", callbacks: {} });

      expect(callUrl(fetchMock, 0)).toBe(`${origin}/admin/status`);
      expect(callUrl(fetchMock, 1)).toBe(`${origin}/api/ai-chat/sessions?archived=false`);
      expect(callUrl(fetchMock, 2)).toBe(`${origin}/api/ai-chat/messages`);
    },
  );

  it("sends separate credentials to admin and chat endpoints", async () => {
    const fetchMock = vi.fn(async () => mockJson({}));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    setGatewayAuthToken("admin-secret");
    setDataAuthToken("data-secret");
    const api = useGatewayApi();

    await api.getStatus();
    await api.listSessions();
    fetchMock.mockImplementationOnce(async () => mockJson({ data: [] }));
    await api.listChatModels();
    expect(callUrl(fetchMock, 0)).toBe("http://localhost:3000/admin/status");
    expect(callUrl(fetchMock, 1)).toBe("http://localhost:3000/api/ai-chat/sessions?archived=false");
    expect((callInit(fetchMock, 0).headers as Record<string, string>).Authorization).toBe("Bearer admin-secret");
    expect((callInit(fetchMock, 1).headers as Record<string, string>).Authorization).toBe("Bearer data-secret");
    expect((callInit(fetchMock, 2).headers as Record<string, string>).Authorization).toBe("Bearer data-secret");
  });

  /** The fetch argument at the given call index, stringified. `listSessions`
   * passes a string; the lifecycle helpers pass a `URL` object. */
  function callUrl(mock: ReturnType<typeof vi.fn>, index = 0): string {
    const arg = (mock.mock.calls[index] as unknown[])[0];
    return typeof arg === "string" ? arg : String(arg);
  }

  function callInit(mock: ReturnType<typeof vi.fn>, index = 0): RequestInit {
    return (mock.mock.calls[index] as unknown as [string, RequestInit])[1];
  }

  it("parses CRLF stream frames split across chunks", async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: delta\r\ndata: {"messageId":"m1","delta":"hi"}\r\n\r'));
        controller.enqueue(encoder.encode('\nevent: completed\r\ndata: {"messageId":"m1"}\r\n\r\n'));
        controller.close();
      },
    });
    const onDelta = vi.fn();
    const onCompleted = vi.fn();

    await consumeAiChatStream(body, { onDelta, onCompleted });

    expect(onDelta).toHaveBeenCalledWith({ messageId: "m1", delta: "hi" });
    expect(onCompleted).toHaveBeenCalledOnce();
  });

  it("reports a truncated stream as retryable while preserving partial content and request ID", async () => {
    const body = 'event: started\ndata: {"sessionId":"s1","messageId":"m1","requestId":"r1"}\n\n'
      + 'event: delta\ndata: {"messageId":"m1","delta":"partial"}\n\n';
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    const onDelta = vi.fn();

    await expect(useGatewayApi().streamAiChatMessage({
      prompt: "hello",
      clientMessageId: "c1",
      callbacks: { onDelta },
    })).rejects.toMatchObject({
      code: "stream_interrupted",
      requestId: "r1",
      retryable: true,
    });
    expect(onDelta).toHaveBeenCalledWith({ messageId: "m1", delta: "partial" });
  });

  it.each([
    ["invalid JSON", "not-json"],
    ["invalid delta", '{"messageId":"m1","delta":42}'],
  ])("rejects a malformed stream delta (%s) instead of silently completing", async (_name, badData) => {
    const body = 'event: started\ndata: {"sessionId":"s1","messageId":"m1","requestId":"r1"}\n\n'
      + 'event: delta\ndata: {"messageId":"m1","delta":"partial"}\n\n'
      + `event: delta\ndata: ${badData}\n\n`
      + 'event: completed\ndata: {"messageId":"m1"}\n\n';
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(body));
    vi.stubGlobal("fetch", fetchMock);
    const onDelta = vi.fn();
    const onCompleted = vi.fn();

    await expect(useGatewayApi().streamAiChatMessage({
      prompt: "hello", clientMessageId: "c1", callbacks: { onDelta, onCompleted },
    })).rejects.toMatchObject({ code: "stream_invalid", retryable: true, requestId: "r1" });
    expect(onDelta).toHaveBeenCalledWith({ messageId: "m1", delta: "partial" });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("ignores unknown events but rejects malformed known events", async () => {
    const body = 'event: extension\ndata: not-json\n\n'
      + 'event: completed\ndata: not-json\n\n';
    const onCompleted = vi.fn();
    await expect(consumeAiChatStream(
      new Response(body).body!, { onCompleted },
    )).rejects.toMatchObject({ code: "stream_invalid", retryable: true });
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it.each(["completed", "error"])("accepts a terminal %s stream event", async (event) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`event: ${event}\ndata: {}\n\n`)));
    const onCompleted = vi.fn();
    const onError = vi.fn();

    await expect(useGatewayApi().streamAiChatMessage({
      prompt: "hello",
      clientMessageId: "c1",
      callbacks: { onCompleted, onError },
    })).resolves.toBeUndefined();
    expect(event === "completed" ? onCompleted : onError).toHaveBeenCalledOnce();
  });

  it.each([
    ["message", composeMessagePages],
    ["session", composeSessionPages],
  ])("deduplicates items within an appended %s page", (_name, composePages) => {
    const keyOf = (item: { id: string }) => item.id;
    expect(composePages(
      [{ id: "1" }],
      [{ id: "1" }, { id: "2" }, { id: "2" }],
      false,
      keyOf,
    )).toEqual([{ id: "1" }, { id: "2" }]);
  });

  it.each([
    ["send", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.sendMessage({ prompt: "hello", clientMessageId: "c1", signal })],
    ["stream", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.streamAiChatMessage({ prompt: "hello", clientMessageId: "c1", signal, callbacks: {} })],
    ["rename", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.renameSession({ sessionId: "s1", title: "title", signal })],
    ["archive", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.archiveSession({ sessionId: "s1", archived: true, signal })],
    ["delete", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.deleteSession({ sessionId: "s1", signal })],
    ["clear", (api: ReturnType<typeof useGatewayApi>, signal: AbortSignal) =>
      api.clearSession({ sessionId: "s1", signal })],
  ])("forwards an already aborted signal to %s", async (_name, operation) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new DOMException("Aborted", "AbortError");
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort();

    await expect(operation(useGatewayApi(), controller.signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("listSessions maps the archived scope to the ?archived= query param", async () => {
    const fetchMock = vi.fn(async () => mockJson({ data: [], nextCursor: null }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();

    // Default → active only (?archived=false).
    await api.listSessions();
    expect(callUrl(fetchMock, 0)).toContain("archived=false");

    // Archived scope → ?archived=true.
    await api.listSessions({ archived: "archived" });
    expect(callUrl(fetchMock, 1)).toContain("archived=true");

    // All scope → ?archived=all.
    await api.listSessions({ archived: "all" });
    expect(callUrl(fetchMock, 2)).toContain("archived=all");
  });

  it("archiveSession PATCHes the session with { archived } and returns the state", async () => {
    const fetchMock = vi.fn(async () => mockJson({
      sessionId: "s1",
      archived: true,
      archivedAt: 1234,
      updatedAt: 1234,
    }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    const result = await api.archiveSession({ sessionId: "s1", archived: true });

    expect(callUrl(fetchMock)).toContain("/api/ai-chat/sessions/s1");
    const init = callInit(fetchMock);
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ archived: true });
    expect(result).toEqual({ sessionId: "s1", archived: true, archivedAt: 1234, updatedAt: 1234 });
  });

  it("deleteSession issues DELETE and resolves on 204", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.deleteSession({ sessionId: "s2" });

    expect(callUrl(fetchMock)).toContain("/api/ai-chat/sessions/s2");
    expect(callInit(fetchMock).method).toBe("DELETE");
  });

  it("deleteSession surfaces a thrown error on non-204 failure", async () => {
    const fetchMock = vi.fn(async () => mockJson({
      error: { code: "FORBIDDEN", message: "no", retryable: false, requestId: "r1" },
    }, 403));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await expect(api.deleteSession({ sessionId: "s3" })).rejects.toThrow();
    expect(callInit(fetchMock).method).toBe("DELETE");
  });

  it("clearSession POSTs to .../clear and returns the refreshed updatedAt", async () => {
    const fetchMock = vi.fn(async () => mockJson({ sessionId: "s4", updatedAt: 99 }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    const result = await api.clearSession({ sessionId: "s4" });

    expect(callUrl(fetchMock)).toContain("/api/ai-chat/sessions/s4/clear");
    expect(callInit(fetchMock).method).toBe("POST");
    expect(result).toEqual({ sessionId: "s4", updatedAt: 99 });
  });

  it("all lifecycle functions carry the interim x-user-id header", async () => {
    const fetchMock = vi.fn(async () => mockJson({
      sessionId: "s",
      updatedAt: 1,
      archived: false,
      archivedAt: null,
    }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.archiveSession({ sessionId: "s", archived: false });
    await api.clearSession({ sessionId: "s" });

    const deleteMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", deleteMock as unknown as typeof fetch);
    await api.deleteSession({ sessionId: "s" });

    for (const init of [callInit(fetchMock), callInit(deleteMock)]) {
      expect((init.headers as Record<string, string>)["x-user-id"]).toBe("llm-gateway");
    }
  });
});
