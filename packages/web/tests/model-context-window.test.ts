import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useGatewayApi } from "../composables/useGatewayApi";

/**
 * Context-window editing — web-side coverage for COM-513 (Stage 2).
 *
 * The backend already persists and returns `max_input_tokens`
 * (`src/routes/admin.ts:281`, summary at `:312`); `PUT /admin/models/:name`
 * accepts `max_input_tokens` via `updateModelSchema`
 * (`z.number().int().positive().nullable().optional()`, `src/routes/admin.ts:169`)
 * and persists it (`:577`). These tests cover the web wiring: the composable
 * forwards the field on the wire for PUT (set + clear) and exposes it on the
 * returned model for GET. Drift-guard: the field is part of the
 * `updateModel`/`createModel` body types — implicitly covered by this file
 * compiling against them.
 */
describe("model context window (max_input_tokens)", () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).useRuntimeConfig = () => ({
      public: { gatewayBaseUrl: "http://localhost:3000", webAiChatEnabled: true },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mockJson(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function callUrl(mock: ReturnType<typeof vi.fn>, index = 0): string {
    const arg = (mock.mock.calls[index] as unknown[])[0];
    return typeof arg === "string" ? arg : String(arg);
  }

  function callBody(mock: ReturnType<typeof vi.fn>, index = 0): Record<string, unknown> {
    const init = (mock.mock.calls[index] as unknown as [string, RequestInit])[1];
    return JSON.parse(init.body as string) as Record<string, unknown>;
  }

  it("getModel exposes max_input_tokens on the returned model", async () => {
    const fetchMock = vi.fn(async () => mockJson({
      model: {
        name: "gpt-4o",
        upstream_model: "gpt-4o",
        base_url: "https://api.openai.com/v1",
        api_key_env: "OPENAI_API_KEY",
        owned_by: "openai",
        created: 1,
        status: "active",
        status_reason: null,
        status_changed_at: null,
        supports_tools: true,
        supports_streaming: true,
        input_modalities: ["text"],
        output_modalities: ["text"],
        unknown_field_mode: "warn",
        unknown_field_window_requests: 100,
        upstream_surface: "responses",
        source: null,
        source_prefix: null,
        connection_id: null,
        capabilities_json: null,
        max_input_tokens: 128000,
        updated_at: 2,
      },
    }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    const res = await api.getModel("gpt-4o");

    expect(callUrl(fetchMock)).toContain("/admin/models/gpt-4o");
    // Typed access — fails to compile if max_input_tokens leaves the model type.
    expect(res.model.max_input_tokens).toBe(128000);
  });

  it("updateModel includes max_input_tokens in the PUT body when set", async () => {
    const fetchMock = vi.fn(async () => mockJson({ model: { name: "gpt-4o" } }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.updateModel("gpt-4o", { max_input_tokens: 128000 });

    expect(callUrl(fetchMock)).toContain("/admin/models/gpt-4o");
    const body = callBody(fetchMock);
    expect(body.max_input_tokens).toBe(128000);
  });

  it("updateModel sends null when the field is cleared (clears the window)", async () => {
    const fetchMock = vi.fn(async () => mockJson({ model: { name: "gpt-4o" } }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.updateModel("gpt-4o", { max_input_tokens: null });

    expect(callUrl(fetchMock)).toContain("/admin/models/gpt-4o");
    const body = callBody(fetchMock);
    // `null` on the wire — proves the "clear the window" path works end-to-end
    // at the JSON level; the backend's nullable() accepts it.
    expect(body.max_input_tokens).toBeNull();
  });

  it("createModel accepts max_input_tokens and sends it in the POST body", async () => {
    const fetchMock = vi.fn(async () => mockJson({ model: { name: "claude" } }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.createModel({
      name: "claude",
      upstream_model: "claude-3-5-sonnet",
      base_url: "https://api.anthropic.com/v1",
      api_key_env: "ANTHROPIC_API_KEY",
      max_input_tokens: 200000,
    });

    expect(callUrl(fetchMock)).toContain("/admin/models");
    const body = callBody(fetchMock);
    expect(body.max_input_tokens).toBe(200000);
  });
});
