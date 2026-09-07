/**
 * Live (opt-in) e2e matrix — non-streaming.
 *
 * REQ-LIVE-RELOCATE: these tests target a REAL gateway (and therefore a real
 * upstream LLM) and are excluded from the default `pnpm test` gate. They only
 * run when `E2E_BASE_URL` is set (e.g. `http://localhost:3001`), via:
 *
 *   E2E_BASE_URL=http://localhost:3001 pnpm test:e2e:live
 *
 * Without `E2E_BASE_URL` the entire suite skips — no live LLM, no egress.
 */

import { describe, expect, it } from "vitest";

import { E2E_PROMPTS } from "../stub-upstream.js";

const baseUrl = process.env.E2E_BASE_URL;
const gate = baseUrl ? describe : describe.skip;

const MODEL = process.env.E2E_MODEL ?? "glm-5.1";

gate("live e2e — non-streaming surfaces (real gateway)", () => {
  const surfaces = [
    {
      name: "/v1/responses",
      path: "/v1/responses",
      buildBody: (prompt: string) => ({ model: MODEL, input: prompt }),
      extractText: (json: Record<string, unknown>) =>
        typeof json.output_text === "string" ? json.output_text : "",
    },
    {
      name: "/v1/chat/completions",
      path: "/v1/chat/completions",
      buildBody: (prompt: string) => ({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
      }),
      extractText: (json: Record<string, unknown>) => {
        const choices = json.choices as Array<{ message?: { content?: string } }> | undefined;
        return choices?.[0]?.message?.content ?? "";
      },
    },
    {
      name: "/v1/messages",
      path: "/v1/messages",
      headers: { "anthropic-version": "2023-06-01" },
      buildBody: (prompt: string) => ({
        model: MODEL,
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
      extractText: (json: Record<string, unknown>) => {
        const content = json.content as Array<{ type?: string; text?: string }> | undefined;
        const block = content?.find((b) => b.type === "text");
        return block?.text ?? "";
      },
    },
  ] as const;

  for (const surface of surfaces) {
    for (const prompt of E2E_PROMPTS) {
      it(`${surface.name} → 200 + non-empty text for prompt "${prompt}"`, async () => {
        const response = await fetch(`${baseUrl}${surface.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...("headers" in surface ? surface.headers : {}),
          },
          body: JSON.stringify(surface.buildBody(prompt)),
        });

        expect(response.status).toBe(200);

        const json = (await response.json()) as Record<string, unknown>;
        expect(surface.extractText(json).length).toBeGreaterThan(0);
      });
    }
  }
});
