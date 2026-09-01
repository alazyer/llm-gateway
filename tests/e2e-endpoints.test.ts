import { describe, expect, it } from "vitest";

/**
 * End-to-end matrix test for the three exposed chat endpoints.
 *
 * Codifies the COM-434 acceptance criteria: 2 prompts × 3 endpoints = 6
 * request/response pairs, all of which must return HTTP 200 with genuine
 * upstream LLM content (not empty 200s).
 *
 * Unlike the rest of the suite (which exercises `createApp` against a mocked
 * upstream), this test talks to a **live** gateway. It is opt-in: set
 * `E2E_BASE_URL` to the running instance and it runs; leave it unset and the
 * suite skips, so `pnpm test` stays green in CI without a gateway.
 *
 * Usage:
 *   PORT=3002 pnpm dev                                  # start the gateway
 *   E2E_BASE_URL=http://localhost:3002 E2E_MODEL=glm-5.1 pnpm test e2e-endpoints
 */

const BASE_URL = process.env.E2E_BASE_URL;
const MODEL = process.env.E2E_MODEL ?? "glm-5.1";
const AUTH = process.env.E2E_AUTH;

// Skip the entire file when no live gateway is targeted. CI never sets
// E2E_BASE_URL, so this suite is inert there by design.
const itLive = BASE_URL ? it : it.skip;

type EndpointSpec = {
  readonly endpoint: "/v1/responses" | "/v1/chat/completions" | "/v1/messages";
  readonly buildBody: (prompt: string) => string;
  // Marker that distinguishes a genuine upstream payload from an empty 200.
  readonly contentMarker: RegExp;
};

const ENDPOINTS: ReadonlyArray<EndpointSpec> = [
  {
    endpoint: "/v1/responses",
    buildBody: (prompt) =>
      JSON.stringify({ model: MODEL, input: prompt, stream: false }),
    contentMarker: /output|finish_reason|status/,
  },
  {
    endpoint: "/v1/chat/completions",
    buildBody: (prompt) =>
      JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
    contentMarker: /finish_reason|choices/,
  },
  {
    endpoint: "/v1/messages",
    // max_tokens kept low (128) so the longer "List all files" prompt returns
    // faster and the live suite is less latency-sensitive. The Anthropic-style
    // shape requires max_tokens, but the gateway only forwards it upstream.
    buildBody: (prompt) =>
      JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 128,
        stream: false,
      }),
    contentMarker: /stop_reason|content/,
  },
];

const PROMPTS = ["Hi", "List all files in the current directory"] as const;

function authHeaders(): Record<string, string> {
  if (!AUTH) return {};
  return { Authorization: `Bearer ${AUTH}` };
}

async function post(endpoint: string, body: string): Promise<Response> {
  return fetch(`${BASE_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body,
    // Node's fetch supports AbortSignal.timeout; keep a generous ceiling for
    // slow upstream models without hanging the suite forever.
    signal: AbortSignal.timeout(120_000),
  });
}

describe.each(ENDPOINTS)("e2e $endpoint", ({ endpoint, buildBody, contentMarker }) => {
  itLive.each(PROMPTS)(
    "responds 200 with content for prompt: %s",
    { timeout: 60_000 },
    async (prompt) => {
      // Live LLM latency for the longer "List all files" prompt lands at ~4s,
      // uncomfortably close to vitest's default 5000ms per-test budget. Raise
      // the per-test timeout well above observed latency (and under the 120s
      // fetch AbortSignal ceiling in post()) so a slow upstream draw doesn't
      // abort a healthy request. See COM-434 verifier finding.
      const response = await post(endpoint, buildBody(prompt));

      expect(response.status, `expected 200 for ${endpoint} prompt=${prompt}`).toBe(200);

      const text = await response.text();
      expect(
        text.length > 0 && contentMarker.test(text),
        `empty or marker-less body for ${endpoint} prompt=${prompt}: ${text.slice(0, 200)}`,
      ).toBe(true);
    },
  );
});
