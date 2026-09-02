/**
 * Planner step 7.2 — `unknown_field_mode` applies on the passthrough path.
 *
 * The Responses-only unknown-field policy (`Surface.handleUnknownFields`, wired
 * to {@link handleResponsesUnknownFields}) operates on the INBOUND request body
 * INDEPENDENT of the model's `upstreamSurface` — including on a passthrough
 * `/v1/responses` request to a `responses`-native model (where surface ==
 * upstreamSurface and no pivot translation occurs).
 *
 * In `enforce` mode the policy MUST reject with HTTP 400 BEFORE the native
 * transport is called — passthrough does NOT bypass it. This is load-bearing:
 * without it, an unknown top-level field on a passthrough Responses request
 * would be forwarded verbatim to the upstream Responses API, where the gateway
 * loses the ability to warn/enforce consistently across surfaces.
 *
 * `handleResponsesUnknownFields` runs at the pipeline's direct-model call site
 * (`request-pipeline.ts`) BEFORE capability gating and BEFORE
 * `ctx.getClient(...)` selects the native transport, so the rejection surfaces
 * through `sendRouteError` in the gateway (Responses) error format. These
 * tests use the REAL hook (not a mock) so the policy behavior is verified
 * end-to-end through the pipeline seam.
 */
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig, GatewayModelConfig } from "../src/config.js";
import type { ResponseRequest } from "../src/contracts.js";
import {
  createRequestPipeline,
  handleResponsesUnknownFields,
  type Surface,
  type UnknownFieldCounters,
} from "../src/routes/request-pipeline.js";
import type { UpstreamTransport } from "../src/upstream/transport.js";

// ---------------------------------------------------------------------------
// Surface fixture — a Responses surface whose `handleUnknownFields` is the REAL
// policy hook (the same one `src/routes/responses.ts` wires), with identity
// passthrough translators for a `responses`-native model.
// ---------------------------------------------------------------------------

interface ParsedResponse {
  model?: string;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  input?: unknown;
}

function sseReadable(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
}

async function* passthroughStream(
  upstream: ReadableStream<Uint8Array>,
): AsyncIterable<string | Uint8Array> {
  const decoder = new TextDecoder();
  for await (const chunk of upstream as unknown as AsyncIterable<Uint8Array>) {
    yield decoder.decode(chunk, { stream: true });
  }
  yield decoder.decode();
}

const responsesSurface: Surface<ParsedResponse> = {
  format: "gateway",
  parse: (body) => body as ParsedResponse,
  translatorsFor: () => ({
    requestToCanonical: (parsed, upstreamModel) => ({ ...parsed, model: upstreamModel }),
    responseFromCanonical: (response) => response,
    streamFromCanonical: (upstream) => passthroughStream(upstream),
  }),
  // The REAL policy hook — not a mock. Verifies enforce/warn behavior through
  // the actual implementation wired in `src/routes/responses.ts`.
  handleUnknownFields: handleResponsesUnknownFields,
};

// ---------------------------------------------------------------------------
// Config + transport harness
// ---------------------------------------------------------------------------

function makeModel(
  overrides: Partial<GatewayModelConfig>,
): GatewayModelConfig {
  return {
    name: "responses-native",
    upstreamModel: "responses-native-upstream",
    baseUrl: "https://provider.example/v1",
    apiKey: "secret-key",
    apiKeyEnv: "PROVIDER_KEY",
    ownedBy: "native",
    created: 1_718_000_000,
    supportsTools: true,
    supportsStreaming: true,
    inputModalities: ["text"],
    outputModalities: ["text"],
    unknownFieldMode: "enforce",
    unknownFieldWindowRequests: 100,
    maxInputTokens: null,
    upstreamSurface: "responses",
    status: "active",
    statusReason: "Seeded",
    statusChangedAt: 1_718_000_000,
    ...overrides,
  };
}

function makeConfig(model: GatewayModelConfig): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3001,
    logLevel: "silent",
    upstreamBaseUrl: "https://provider.example/v1",
    defaultModel: model.name,
    requestTimeoutMs: 30_000,
    maxRetries: 0,
    maxBodySizeKb: 1024,
    healthProbeEnabled: false,
    models: [model],
  };
}

/**
 * A mock native Responses transport that records every call. The enforce test
 * asserts it is NEVER invoked — the policy rejects before transport selection.
 */
function recordingTransport(): UpstreamTransport<unknown, unknown> & {
  callCount: () => number;
} {
  const calls = { count: 0 };
  return {
    callCount: () => calls.count,
    createCompletion: vi.fn(async () => {
      calls.count += 1;
      return { id: "resp_native", object: "response", status: "completed" };
    }),
    createCompletionStream: vi.fn(async () => {
      calls.count += 1;
      return sseReadable(['data: {"type":"response.created"}\n\n', "data: [DONE]\n\n"]);
    }),
  };
}

function buildApp(
  model: GatewayModelConfig,
  transport: UpstreamTransport<unknown, unknown>,
  unknownFieldCounters?: Map<string, UnknownFieldCounters>,
): FastifyInstance {
  const app = Fastify({ logger: false });
  const pipeline = createRequestPipeline({
    config: makeConfig(model),
    log: app.log,
    getClient: () => transport,
    unknownFieldCounters: unknownFieldCounters ?? new Map<string, UnknownFieldCounters>(),
  });
  app.post("/", async (request: FastifyRequest<{ Body: unknown }>, reply: FastifyReply) => {
    return pipeline.handle(responsesSurface, request, reply);
  });
  return app;
}

// ---------------------------------------------------------------------------
// 7.2 — unknown_field_mode on the passthrough path
// ---------------------------------------------------------------------------

describe("unknown_field_mode — applies on the passthrough path", () => {
  it("enforce mode rejects a passthrough /v1/responses request to a responses-native model with 400 before the native transport is called", async () => {
    const model = makeModel({ unknownFieldMode: "enforce" });
    const transport = recordingTransport();
    const app = buildApp(model, transport);

    try {
      // `bogus_field` is NOT in the Responses allowed top-level set, so enforce
      // mode must reject — even though the model is responses-native and the
      // request would otherwise passthrough untranslated to the upstream.
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: {
          model: "responses-native",
          input: "hi",
          bogus_field: "should-be-rejected",
        } as ResponseRequest,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: expect.stringContaining("Unknown /responses fields"),
        unknown_fields: ["bogus_field"],
      });
      // The native transport was never selected — the policy fired first.
      expect(transport.callCount()).toBe(0);
      expect(transport.createCompletion).not.toHaveBeenCalled();
      expect(transport.createCompletionStream).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("enforce mode rejects BEFORE a streaming request reaches the native transport", async () => {
    const model = makeModel({ unknownFieldMode: "enforce" });
    const transport = recordingTransport();
    const app = buildApp(model, transport);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: {
          model: "responses-native",
          stream: true,
          input: "hi",
          bogus_field: "should-be-rejected",
        } as ResponseRequest,
      });

      expect(response.statusCode).toBe(400);
      expect(transport.callCount()).toBe(0);
      expect(transport.createCompletionStream).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("warn mode forwards the passthrough request (policy logs, transport is called)", async () => {
    const model = makeModel({ unknownFieldMode: "warn" });
    const transport = recordingTransport();
    const counters = new Map<string, UnknownFieldCounters>();
    const app = buildApp(model, transport, counters);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: {
          model: "responses-native",
          input: "hi",
          bogus_field: "should-be-warned",
        } as ResponseRequest,
      });

      // Warn mode does NOT reject — the request passes through to the transport.
      expect(response.statusCode).toBe(200);
      expect(transport.callCount()).toBe(1);
      expect(transport.createCompletion).toHaveBeenCalledTimes(1);
      // The counter was incremented for the unknown field.
      expect(counters.get("responses-native")?.warn).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("enforce mode forwards a clean passthrough request (no unknown fields)", async () => {
    const model = makeModel({ unknownFieldMode: "enforce" });
    const transport = recordingTransport();
    const app = buildApp(model, transport);

    try {
      const response = await app.inject({
        method: "POST",
        url: "/",
        payload: {
          model: "responses-native",
          input: "hi",
          instructions: "be brief",
        } as ResponseRequest,
      });

      // All fields are allowed — enforce mode does not reject.
      expect(response.statusCode).toBe(200);
      expect(transport.callCount()).toBe(1);
      expect(transport.createCompletion).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
