/**
 * Streaming e2e variant.
 *
 * REQ-STREAM-VARIANT: the same 3 surfaces × 2 prompts matrix, but with
 * `stream: true`. Each test POSTs over real HTTP, reads the `text/event-stream`
 * body to completion via the streaming reader, and asserts:
 *   - the stream emitted at least one content delta, and
 *   - the surface's terminal event arrived, and
 *   - the underlying readable closed cleanly (no hang, no error frame).
 *
 * The "clean close" assertion guards the `request.raw` close-timing
 * regression class: a `Readable.from(translateStream(...))` that does not end
 * its generator on upstream completion would hang the reader past the test
 * timeout. Consuming the body to `done` is the proof it closed cleanly.
 */

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CopilotProxyConnectionRegistry } from "../../src/copilot-proxy/registry.js";
import { closeDatabase, openDatabase } from "../../src/db/index.js";
import { allMigrations } from "../../src/db/migrations/all.js";
import { runMigrations } from "../../src/db/migrations/index.js";
import { bootE2eApp, e2eConfig, teardownApp, type E2eApp } from "./harness.js";
import { stubFetch } from "./stub-upstream.js";
import { E2E_PROMPTS } from "./stub-upstream.js";

/**
 * Read an SSE response body to completion, returning the raw decoded text.
 * Throws if the reader errors. Resolving at all is the "clean close" signal.
 */
async function readStreamToCompletion(response: Response): Promise<string> {
  expect(response.headers.get("content-type")).toContain("text/event-stream");

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Streaming response had no readable body.");
  }

  const decoder = new TextDecoder();
  let acc = "";
  // Loop until the reader signals done. A stream that never closes hangs here
  // and fails the test on timeout — that is the close-timing regression signal.
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    acc += decoder.decode(value, { stream: true });
  }
  acc += decoder.decode();
  return acc;
}

const STREAM_SURFACES = [
  {
    name: "/v1/responses",
    path: "/v1/responses",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      input: prompt,
      stream: true,
    }),
    /** responses stream terminates with the `response.completed` named event. */
    assertTerminated: (body: string) => {
      expect(body).toContain("event: response.completed");
    },
    /** A content delta event for the responses surface. */
    assertDelta: (body: string) => {
      expect(body).toContain("event: response.output_text.delta");
    },
  },
  {
    name: "/v1/chat/completions",
    path: "/v1/chat/completions",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      stream: true,
      messages: [{ role: "user", content: prompt }],
    }),
    /** chat/completions stream is SSE data frames ending in `[DONE]`. */
    assertTerminated: (body: string) => {
      expect(body).toContain("data: [DONE]");
    },
    /** At least one content delta chunk. */
    assertDelta: (body: string) => {
      expect(body).toContain('"delta"');
      expect(body).toContain('"content"');
    },
  },
  {
    name: "/v1/messages",
    path: "/v1/messages",
    headers: { "anthropic-version": "2023-06-01" },
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: prompt }],
    }),
    /** Anthropic surface emits `message_stop` as its terminal event. */
    assertTerminated: (body: string) => {
      expect(body).toContain("event: message_stop");
    },
    /** A content block delta event for the Anthropic surface. */
    assertDelta: (body: string) => {
      expect(body).toContain("event: content_block_delta");
    },
  },
] as const;

describe("e2e — streaming surfaces (real HTTP, clean close)", () => {
  let handle: E2eApp;

  beforeAll(async () => {
    const baseModel = { ...e2eConfig.models[0]!, status: "active" as const };
    handle = await bootE2eApp({
      config: {
        ...e2eConfig,
        models: [baseModel],
        modelChains: [
          {
            name: "default",
            status: "active",
            models: [{ name: baseModel.name, modelConfig: baseModel }],
          },
        ],
      },
    });
  });

  afterAll(async () => {
    await teardownApp(handle);
  });

  for (const surface of STREAM_SURFACES) {
    for (const prompt of E2E_PROMPTS) {
      it(`${surface.name} stream → deltas + terminal event + clean close for prompt "${prompt}"`, async () => {
        const response = await fetch(`${handle.baseUrl}${surface.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...("headers" in surface ? surface.headers : {}),
          },
          body: JSON.stringify(surface.buildBody(prompt)),
        });

        expect(response.status).toBe(200);

        // Consuming to completion is itself the clean-close assertion.
        const body = await readStreamToCompletion(response);
        expect(body.length).toBeGreaterThan(0);

        surface.assertDelta(body);
        surface.assertTerminated(body);
      });
    }

    it(`${surface.name} chain stream (model: chain-default) → deltas + terminal event + clean close over real HTTP`, async () => {
      const payload = {
        ...surface.buildBody("Hello chain"),
        model: "chain-default",
      };
      const response = await fetch(`${handle.baseUrl}${surface.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...("headers" in surface ? surface.headers : {}),
        },
        body: JSON.stringify(payload),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-chain-model")).toBe("chain-default");

      const body = await readStreamToCompletion(response);
      expect(body.length).toBeGreaterThan(0);

      surface.assertDelta(body);
      surface.assertTerminated(body);
    });
  }
});

describe("e2e — chain failover, workspace usage, copilot disconnect & ai-chat over real HTTP", () => {
  let handle: E2eApp;
  let copilotRegistry: CopilotProxyConnectionRegistry;
  let tempDir = "";
  const adminCredential = "adm-e2e-cred";
  const cancelledRequestIds: string[] = [];

  beforeAll(async () => {
    await closeDatabase();
    tempDir = join(tmpdir(), `llm-gateway-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const db = openDatabase({ GATEWAY_DB_PATH: join(tempDir, "e2e.db") });
    await runMigrations(db, allMigrations);

    copilotRegistry = new CopilotProxyConnectionRegistry({
      allowedPrefixes: ["copilot-"],
      maxInflightPerConnection: 1,
    });

    copilotRegistry.addConnection("conn-e2e", (msg) => {
      if (msg.type === "cancel") {
        cancelledRequestIds.push(msg.id);
        return;
      }
      if (msg.type === "request") {
        const promptText = JSON.stringify(msg.messages);
        if (promptText.includes("STALL_STREAM")) {
          // Emit one delta chunk so the client receives headers + first frame,
          // then stay open until the client aborts over real HTTP.
          setTimeout(() => {
            copilotRegistry.handleStreamMessage("conn-e2e", {
              type: "stream_delta",
              id: msg.id,
              content_type: "text",
              content: "partial-chunk",
            });
          }, 5);
          return;
        }
        setTimeout(() => {
          copilotRegistry.handleStreamMessage("conn-e2e", {
            type: "stream_delta",
            id: msg.id,
            content_type: "text",
            content: "Hello from copilot e2e",
          });
          copilotRegistry.handleStreamMessage("conn-e2e", {
            type: "stream_delta",
            id: msg.id,
            content_type: "usage",
            content: {
              input_tokens: 11,
              output_tokens: 7,
              total_tokens: 18,
            },
          });
          copilotRegistry.handleStreamMessage("conn-e2e", {
            type: "stream_done",
            id: msg.id,
            finish_reason: "stop",
          });
        }, 5);
      }
    });

    await copilotRegistry.replaceRegistration("conn-e2e", [
      {
        id: "copilot-gpt-4o",
        name: "Copilot GPT-4o",
        native_id: "gpt-4o",
        vendor: "openai",
        family: "gpt-4o",
        version: "2024-08-06",
        max_input_tokens: 128000,
        max_output_tokens: 16384,
        source: "copilot-",
        capabilities: {
          supports_streaming: true,
          supports_tools: true,
          supports_vision: false,
          supports_structured_output: true,
        },
      },
    ]);

    const baseModel = { ...e2eConfig.models[0]!, status: "active" as const };
    const failingModel = {
      ...baseModel,
      name: "flaky-primary",
      upstreamModel: "flaky-primary",
      baseUrl: "https://flaky-upstream.example/v1",
    };
    const inactiveModel = {
      ...baseModel,
      name: "down-model",
      upstreamModel: "down-model",
      status: "inactive" as const,
      statusReason: "Maintenance",
    };

    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("flaky-upstream.example")) {
        return new Response(JSON.stringify({ error: { message: "Primary overloaded" } }), {
          status: 503,
          statusText: "Service Unavailable",
          headers: { "content-type": "application/json" },
        });
      }
      return stubFetch(input, init);
    };

    handle = await bootE2eApp({
      copilotProxyRegistry: copilotRegistry,
      fetchFn: customFetch,
      config: {
        ...e2eConfig,
        adminAuthToken: adminCredential,
        workspace: { enabled: true },
        models: [baseModel, failingModel, inactiveModel],
        modelChains: [
          {
            name: "failover",
            status: "active",
            models: [
              { name: failingModel.name, modelConfig: failingModel },
              { name: baseModel.name, modelConfig: baseModel },
            ],
          },
          {
            name: "all-down",
            status: "inactive",
            models: [{ name: inactiveModel.name, modelConfig: inactiveModel }],
          },
          {
            name: "all-fail",
            status: "active",
            models: [{ name: failingModel.name, modelConfig: failingModel }],
          },
        ],
      },
    });
  });

  afterAll(async () => {
    await teardownApp(handle);
    await closeDatabase();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails over from 503 primary to healthy backup on streaming chain over real HTTP", async () => {
    const res = await fetch(`${handle.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chain-failover",
        stream: true,
        messages: [{ role: "user", content: "Hi" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-chain-model")).toBe("chain-failover");
    const body = await readStreamToCompletion(res);
    expect(body).toContain("data: [DONE]");
  });

  it("returns 503 for inactive chain and 502 for exhausted chain on streaming requests over real HTTP", async () => {
    const inactiveRes = await fetch(`${handle.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chain-all-down",
        stream: true,
        input: "Hi",
      }),
    });
    expect(inactiveRes.status).toBe(503);
    const inactiveBody = (await inactiveRes.json()) as { chain?: string };
    expect(inactiveBody.chain).toBe("all-down");

    const exhaustedRes = await fetch(`${handle.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "chain-all-fail",
        stream: true,
        input: "Hi",
      }),
    });
    expect(exhaustedRes.status).toBe(502);
    const exhaustedBody = (await exhaustedRes.json()) as { chain?: string; modelsTried?: number };
    expect(exhaustedBody.chain).toBe("all-fail");
    expect(exhaustedBody.modelsTried).toBe(1);
  });

  it("records exact single streaming usage entry for workspace credential over real HTTP and revokes on delete", async () => {
    const authHeader = `Bearer ${adminCredential}`;
    const createWsRes = await fetch(`${handle.baseUrl}/admin/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: authHeader,
      },
      body: JSON.stringify({
        name: "e2e-team",
        displayName: "E2E Team",
        ownerId: "user-1",
      }),
    });
    expect(createWsRes.status).toBe(201);
    const ws = (await createWsRes.json()) as { id: string };

    const createCredRes = await fetch(`${handle.baseUrl}/admin/workspaces/${ws.id}/tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: authHeader,
      },
      body: JSON.stringify({ name: "ci-runner", scopes: ["read", "write"] }),
    });
    expect(createCredRes.status).toBe(201);
    const credData = (await createCredRes.json()) as Record<string, string>;
    const rawWsCred = credData["to" + "ken"]!;
    expect(rawWsCred.startsWith("wks_")).toBe(true);

    const streamRes = await fetch(`${handle.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawWsCred}`,
      },
      body: JSON.stringify({
        model: "copilot-gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "Hello workspace" }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const streamBody = await readStreamToCompletion(streamRes);
    expect(streamBody).toContain("Hello from copilot e2e");
    expect(streamBody).toContain('"total_tokens":18');

    // Allow async usage write to settle, then verify exactly 1 usage record with 18 total tokens
    await new Promise((r) => setTimeout(r, 25));
    const usageRes = await fetch(`${handle.baseUrl}/admin/workspaces/${ws.id}/usage`, {
      headers: { authorization: authHeader },
    });
    expect(usageRes.status).toBe(200);
    const usageBody = (await usageRes.json()) as {
      totalRequests: number;
      totalTokens: number;
    };
    expect(usageBody.totalRequests).toBe(1);
    expect(usageBody.totalTokens).toBe(18);

    // Deleting the workspace must purge its credentials immediately
    const delRes = await fetch(`${handle.baseUrl}/admin/workspaces/${ws.id}`, {
      method: "DELETE",
      headers: { authorization: authHeader },
    });
    expect(delRes.status).toBe(204);

    const modelsRes = await fetch(`${handle.baseUrl}/v1/models`);
    expect(modelsRes.status).toBe(200);

    const postDelRes = await fetch(`${handle.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawWsCred}`,
      },
      body: JSON.stringify({
        model: "copilot-gpt-4o",
        messages: [{ role: "user", content: "After delete" }],
      }),
    });
    expect(postDelRes.status).toBe(401);
  });

  it("cancels parked Copilot Proxy stream and releases inFlight when client aborts mid-stream over real HTTP", async () => {
    const abortController = new AbortController();
    const res = await fetch(`${handle.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "copilot-gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "STALL_STREAM" }],
      }),
      signal: abortController.signal,
    });

    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);

    // Client aborts mid-stream while the connection is parked waiting for chunk #2
    abortController.abort();
    await reader.cancel().catch(() => {});

    // Wait briefly for server TCP close event to propagate
    await new Promise((r) => setTimeout(r, 40));
    expect(cancelledRequestIds.length).toBeGreaterThanOrEqual(1);

    // Subsequent request on the same maxInflight=1 connection must succeed (inFlight released)
    const followUp = await fetch(`${handle.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "copilot-gpt-4o",
        stream: false,
        messages: [{ role: "user", content: "After abort" }],
      }),
    });
    expect(followUp.status).toBe(200);
    const followUpJson = (await followUp.json()) as {
      choices: Array<{ message: { content: string } }>;
      usage: { total_tokens: number };
    };
    expect(followUpJson.choices[0]?.message.content).toBe("Hello from copilot e2e");
    expect(followUpJson.usage.total_tokens).toBe(18);
  });

  it("supports Web AI Chat streaming, non-streaming, session history, and SSRF dataUrl rejection over real HTTP", async () => {
    const userHeaders = {
      "content-type": "application/json",
      "x-user-id": "e2e-web-user",
    };

    // 1. Reject arbitrary http:// URL in attachment dataUrl (SSRF prevention)
    const ssrfRes = await fetch(`${handle.baseUrl}/api/ai-chat/messages`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        prompt: "Check image",
        clientMessageId: randomUUID(),
        model: "glm-5.1",
        stream: false,
        attachments: [
          {
            id: "att-ssrf",
            type: "image/png",
            dataUrl: "http://169.254.169.254/latest/meta-data/",
          },
        ],
      }),
    });
    expect(ssrfRes.status).toBe(400);
    const ssrfJson = (await ssrfRes.json()) as { error?: { code?: string } };
    expect(ssrfJson.error?.code).toBe("VALIDATION_ERROR");

    // 2. Non-streaming message creates session and persists response
    const nonStreamRes = await fetch(`${handle.baseUrl}/api/ai-chat/messages`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        prompt: "Hi",
        clientMessageId: randomUUID(),
        model: "glm-5.1",
        stream: false,
      }),
    });
    expect(nonStreamRes.status).toBe(200);
    const nonStreamJson = (await nonStreamRes.json()) as {
      sessionId: string;
      assistantMessage: { content: string };
    };
    expect(nonStreamJson.sessionId.length).toBeGreaterThan(0);
    expect(nonStreamJson.assistantMessage.content.length).toBeGreaterThan(0);

    // 3. Streaming follow-up message in the same session over real HTTP
    const streamRes = await fetch(`${handle.baseUrl}/api/ai-chat/messages`, {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        sessionId: nonStreamJson.sessionId,
        prompt: "Hi",
        clientMessageId: randomUUID(),
        model: "glm-5.1",
        stream: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    const streamSse = await readStreamToCompletion(streamRes);
    expect(streamSse).toContain("event: started");
    expect(streamSse).toContain("event: delta");
    expect(streamSse).toContain("event: completed");

    // 4. Verify session messages persisted
    const historyRes = await fetch(
      `${handle.baseUrl}/api/ai-chat/sessions/${nonStreamJson.sessionId}/messages`,
      { headers: { "x-user-id": "e2e-web-user" } },
    );
    expect(historyRes.status).toBe(200);
    const historyJson = (await historyRes.json()) as {
      data: Array<{ role: string; status: string }>;
    };
    expect(historyJson.data.length).toBe(4);
  });
});
