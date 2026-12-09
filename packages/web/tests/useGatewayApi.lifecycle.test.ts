import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useGatewayApi } from "../composables/useGatewayApi";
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
