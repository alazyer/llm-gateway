import { describe, expect, it } from "vitest";

/**
 * End-to-end streaming regression test — guards against the premature
 * client-disconnect abort that broke streaming on the merged `main`
 * (COM-434 verifier finding).
 *
 * Defect: the plain-model streaming routes registered a `request.raw`
 * `'close'` listener and then `await`ed the upstream stream. In Fastify,
 * `request.raw`'s `'close'` fires early once the request body is consumed —
 * before the upstream stream is established — so the shared
 * `AbortController.signal` was already aborted when the OpenAI SDK made its
 * upstream call, throwing `APIUserAbortError` → 502 on EVERY streaming
 * request (including Claude Code's `POST /v1/messages?beta=true` with
 * `stream: true`). Non-streaming was unaffected.
 *
 * This test talks to a **live** gateway and asserts that streaming returns a
 * non-502 SSE stream with real deltas — the only harness that reproduces the
 * real `request.raw` close timing (`app.inject` does not). It is opt-in via
 * `E2E_BASE_URL`; unset, the suite skips so `pnpm test` stays green in CI.
 *
 * Usage:
 *   PORT=3002 pnpm dev
 *   E2E_BASE_URL=http://localhost:3002 E2E_MODEL=glm-5.1 E2E_AUTH=<token> pnpm test e2e-streaming-regression
 */

const BASE_URL = process.env.E2E_BASE_URL;
const MODEL = process.env.E2E_MODEL ?? "glm-5.1";
const AUTH = process.env.E2E_AUTH;

const itLive = BASE_URL ? it : it.skip;

type EndpointSpec = {
  readonly endpoint: "/v1/responses" | "/v1/chat/completions" | "/v1/messages";
  readonly query?: string;
  readonly buildBody: (prompt: string) => string;
  // SSE line that a genuine streamed response MUST contain for this endpoint.
  readonly streamMarker: RegExp;
};

const ENDPOINTS: ReadonlyArray<EndpointSpec> = [
  {
    // The exact path Claude Code uses — `?beta=true` + stream:true.
    endpoint: "/v1/messages",
    query: "beta=true",
    buildBody: (prompt) =>
      JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 64,
        stream: true,
      }),
    streamMarker: /event: (message_start|content_block_delta|message_stop)|data: \{/,
  },
  {
    endpoint: "/v1/chat/completions",
    buildBody: (prompt) =>
      JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        stream: true,
      }),
    streamMarker: /data: \{|"choices"/,
  },
  {
    endpoint: "/v1/responses",
    buildBody: (prompt) =>
      JSON.stringify({ model: MODEL, input: prompt, stream: true }),
    streamMarker: /event: response\.|data: \{.*"type":"response\./,
  },
];

const PROMPT = "Hi";

function authHeaders(): Record<string, string> {
  if (!AUTH) return {};
  return { Authorization: `Bearer ${AUTH}` };
}

async function streamRequest(
  endpoint: string,
  body: string,
): Promise<{ status: number; text: string }> {
  const url = `${BASE_URL}${endpoint}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...authHeaders(),
    },
    body,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  return { status: response.status, text };
}

describe.each(ENDPOINTS)(
  "e2e streaming $endpoint",
  ({ endpoint, query, buildBody, streamMarker }) => {
    itLive(
      `streams a non-502 SSE response (regression: premature disconnect abort)`,
      { timeout: 60_000 },
      async () => {
        const path = query ? `${endpoint}?${query}` : endpoint;
        const { status, text } = await streamRequest(path, buildBody(PROMPT));

        // The defect surfaced as a 502 "Upstream request failed" /
        // "APIUserAbortError". A healthy streaming call must NOT 502 and must
        // carry a genuine SSE frame.
        expect(
          status,
          `expected non-502 for streaming ${path}; got 502 body: ${text.slice(0, 200)}`,
        ).not.toBe(502);
        expect(status, `expected 200 for streaming ${path}`).toBe(200);
        expect(
          streamMarker.test(text),
          `no SSE marker for streaming ${path}: ${text.slice(0, 200)}`,
        ).toBe(true);
      },
    );
  },
);
