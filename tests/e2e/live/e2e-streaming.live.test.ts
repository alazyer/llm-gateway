/**
 * Live (opt-in) e2e matrix — streaming.
 *
 * REQ-LIVE-RELOCATE: companion to `e2e-endpoints.live.test.ts`. Targets a REAL
 * gateway and is excluded from the default `pnpm test` gate. Runs only when
 * `E2E_BASE_URL` is set:
 *
 *   E2E_BASE_URL=http://localhost:3001 pnpm test:e2e:live
 */

import { describe, expect, it } from "vitest";

import { E2E_PROMPTS } from "../stub-upstream.js";

const baseUrl = process.env.E2E_BASE_URL;
const gate = baseUrl ? describe : describe.skip;

const MODEL = process.env.E2E_MODEL ?? "glm-5.1";

async function readStreamToCompletion(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Live streaming response had no readable body.");
  }

  const decoder = new TextDecoder();
  let acc = "";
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

gate("live e2e — streaming surfaces (real gateway)", () => {
  const surfaces = [
    {
      name: "/v1/responses",
      path: "/v1/responses",
      buildBody: (prompt: string) => ({ model: MODEL, input: prompt, stream: true }),
      assertTerminated: (body: string) => expect(body).toContain("event: response.completed"),
      assertDelta: (body: string) => expect(body).toContain("event: response.output_text.delta"),
    },
    {
      name: "/v1/chat/completions",
      path: "/v1/chat/completions",
      buildBody: (prompt: string) => ({
        model: MODEL,
        stream: true,
        messages: [{ role: "user", content: prompt }],
      }),
      assertTerminated: (body: string) => expect(body).toContain("data: [DONE]"),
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
        model: MODEL,
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: prompt }],
      }),
      assertTerminated: (body: string) => expect(body).toContain("event: message_stop"),
      assertDelta: (body: string) => expect(body).toContain("event: content_block_delta"),
    },
  ] as const;

  for (const surface of surfaces) {
    for (const prompt of E2E_PROMPTS) {
      it(`${surface.name} stream → deltas + terminal event for prompt "${prompt}"`, async () => {
        const response = await fetch(`${baseUrl}${surface.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...("headers" in surface ? surface.headers : {}),
          },
          body: JSON.stringify(surface.buildBody(prompt)),
        });

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");

        const body = await readStreamToCompletion(response);
        expect(body.length).toBeGreaterThan(0);

        surface.assertDelta(body);
        surface.assertTerminated(body);
      });
    }
  }
});
