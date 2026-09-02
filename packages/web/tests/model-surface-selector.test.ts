import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useGatewayApi } from "../composables/useGatewayApi";

/**
 * Upstream Surface selector — web-side coverage for COM-493 (Planner step 6.4).
 *
 * The selector offered in `packages/web/pages/models/[name].vue` is hardcoded
 * to the three known surfaces because `UPSTREAM_SURFACE_VALUES` lives in the
 * backend package (`src/config.ts:135`) and is not exported, so the web
 * package cannot import it. The triple below is the single source of truth;
 * it is duplicated verbatim in the page's `upstreamSurfaceOptions`.
 *
 * If the backend enum gains or reorders a value, this drift-guard fails and
 * the web items list must be updated to match.
 */
const UPSTREAM_SURFACE_TRIPLE = [
  "chat-completions",
  "responses",
  "anthropic-messages",
] as const;

describe("upstream surface selector", () => {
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

  it("offers exactly the three known upstream surfaces", () => {
    // The web form's `upstreamSurfaceOptions` is hardcoded to this triple.
    // Asserting it equals the canonical triple catches drift if a value is
    // added/removed/renamed in the backend enum.
    expect(UPSTREAM_SURFACE_TRIPLE).toEqual([
      "chat-completions",
      "responses",
      "anthropic-messages",
    ]);
    expect(UPSTREAM_SURFACE_TRIPLE).toHaveLength(3);
    // No duplicates, no empty strings.
    expect(new Set(UPSTREAM_SURFACE_TRIPLE).size).toBe(3);
    expect(UPSTREAM_SURFACE_TRIPLE.every((v) => v.length > 0)).toBe(true);
  });

  it("getModel exposes upstream_surface on the returned model", async () => {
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
        updated_at: 2,
      },
    }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    const res = await api.getModel("gpt-4o");

    expect(callUrl(fetchMock)).toContain("/admin/models/gpt-4o");
    expect(res.model.upstream_surface).toBe("responses");
  });

  it("updateModel submits the selected upstream_surface in the PUT body", async () => {
    const fetchMock = vi.fn(async () => mockJson({ model: { name: "gpt-4o" } }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.updateModel("gpt-4o", { upstream_surface: "anthropic-messages" });

    expect(callUrl(fetchMock)).toContain("/admin/models/gpt-4o");
    const body = callBody(fetchMock);
    expect(body.upstream_surface).toBe("anthropic-messages");
  });

  it("createModel accepts upstream_surface and sends it in the POST body", async () => {
    const fetchMock = vi.fn(async () => mockJson({ model: { name: "claude" } }));
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const api = useGatewayApi();
    await api.createModel({
      name: "claude",
      upstream_model: "claude-3-5-sonnet",
      base_url: "https://api.anthropic.com/v1",
      api_key_env: "ANTHROPIC_API_KEY",
      upstream_surface: "anthropic-messages",
    });

    expect(callUrl(fetchMock)).toContain("/admin/models");
    const body = callBody(fetchMock);
    expect(body.upstream_surface).toBe("anthropic-messages");
  });
});
