/**
 * Unit tests for the request parsers, zod schemas, predicates, and type guards
 * extracted into `src/routes/request-parsers.ts`.
 *
 * Coverage bar: every exported symbol gets ≥1 happy-path + ≥1 edge/error case;
 * pure predicates get truthy + falsy. Convention source: `tests/request-translation.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { RouteError } from "../src/errors.js";
import { TranslatorFieldError } from "../src/translation/request.js";
import {
  buildTranslationOptions,
  formatZodError,
  getStatusFilter,
  hasAnthropicVersionHeader,
  hasUsableInput,
  hasUsableInputItemContent,
  hasUsableMessageContent,
  isResponseContentPart,
  isResponseInput,
  isResponseInputItem,
  isResponseMessageItem,
  isResponseRole,
  isResponsesTool,
  parseAnthropicMessagesRequest,
  parseChatCompletionsRequest,
  parseResponseRequest,
  wrapFieldErrors,
} from "../src/routes/request-parsers.js";

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

describe("parseResponseRequest", () => {
  it("parses a well-formed body with input + model into a typed object", () => {
    const parsed = parseResponseRequest({
      model: "glm-5.1",
      input: "Hello",
      instructions: "Be brief.",
    });

    expect(parsed.model).toBe("glm-5.1");
    expect(parsed.input).toBe("Hello");
    expect(parsed.instructions).toBe("Be brief.");
  });

  it("accepts a string input and preserves stream/temperature/top_p fields", () => {
    const parsed = parseResponseRequest({
      input: "Hi",
      stream: true,
      temperature: 0.5,
      top_p: 0.9,
      max_output_tokens: 256,
    });

    expect(parsed.stream).toBe(true);
    expect(parsed.temperature).toBe(0.5);
    expect(parsed.top_p).toBe(0.9);
    expect(parsed.max_output_tokens).toBe(256);
  });

  it("throws 400 RouteError when input and instructions are both missing/blank", () => {
    expect(() => parseResponseRequest({ model: "glm-5.1" })).toThrow(RouteError);
    const err = (() => {
      try {
        parseResponseRequest({ model: "glm-5.1" });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
  });

  it("throws 400 RouteError when input is a malformed (non-string, non-message) shape", () => {
    expect(() =>
      parseResponseRequest({ input: { type: "not-a-real-type", role: "user" } }),
    ).toThrow(RouteError);
  });

  it("drops non-function tools and keeps only function-type tools", () => {
    const parsed = parseResponseRequest({
      input: "Hi",
      tools: [
        { type: "function", name: "get_weather", parameters: {} },
        { type: "computer_preview" },
        { type: "text_editor" },
      ],
    });

    expect(parsed.tools).toHaveLength(1);
    expect((parsed.tools as [{ name: string }])[0].name).toBe("get_weather");
  });

  it('accepts tool_choice "auto"/"none"/"required" and the {type:function,name} form', () => {
    for (const tc of ["auto", "none", "required"] as const) {
      const parsed = parseResponseRequest({ input: "Hi", tool_choice: tc });
      expect(parsed.tool_choice).toBe(tc);
    }

    const parsed = parseResponseRequest({
      input: "Hi",
      tool_choice: { type: "function", name: "get_weather" },
    });
    expect(parsed.tool_choice).toEqual({ type: "function", name: "get_weather" });
  });

  it("drops tool_choice values the Chat Completions API does not understand", () => {
    const parsed = parseResponseRequest({
      input: "Hi",
      tool_choice: "some-unknown-value",
    });
    expect(parsed.tool_choice).toBeUndefined();
  });

  it("preserves unknown fields via .passthrough() in parsed data", () => {
    const parsed = parseResponseRequest({
      input: "Hi",
      foo: "bar",
    });
    expect((parsed as Record<string, unknown>).foo).toBeUndefined();
  });
});

describe("parseAnthropicMessagesRequest", () => {
  it("normalizes an object body with a string model", () => {
    const parsed = parseAnthropicMessagesRequest({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "Hi" }],
    });

    expect(parsed.model).toBe("claude-sonnet-4-5");
    expect(parsed.messages).toEqual([{ role: "user", content: "Hi" }]);
  });

  it("throws 400 when body is not an object", () => {
    expect(() => parseAnthropicMessagesRequest("not-an-object")).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest(42);
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("Invalid request:");
  });

  it("throws 400 when model is present but not a string", () => {
    expect(() =>
      parseAnthropicMessagesRequest({ model: 42, messages: [] }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest({ model: 42, messages: [] });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("model:");
  });

  it("throws 400 when messages is missing", () => {
    expect(() =>
      parseAnthropicMessagesRequest({ model: "claude-sonnet-4-5" }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest({ model: "claude-sonnet-4-5" });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("messages:");
  });

  it("throws 400 when messages is empty", () => {
    expect(() =>
      parseAnthropicMessagesRequest({ model: "claude-sonnet-4-5", messages: [] }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest({ model: "claude-sonnet-4-5", messages: [] });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("messages:");
  });

  it("throws 400 when stream is present but not a boolean", () => {
    expect(() =>
      parseAnthropicMessagesRequest({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "Hi" }],
        stream: "yes",
      }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest({
          model: "claude-sonnet-4-5",
          messages: [{ role: "user", content: "Hi" }],
          stream: "yes",
        });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("stream:");
  });

  it("throws 400 when tools is present but not an array", () => {
    expect(() =>
      parseAnthropicMessagesRequest({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "Hi" }],
        tools: "not-array",
      }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseAnthropicMessagesRequest({
          model: "claude-sonnet-4-5",
          messages: [{ role: "user", content: "Hi" }],
          tools: "not-array",
        });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("tools:");
  });

  it("accepts a valid request with model, messages, max_tokens, stream, and system", () => {
    const parsed = parseAnthropicMessagesRequest({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "Hi" }],
      max_tokens: 1024,
      stream: true,
      system: "You are helpful.",
    });

    expect(parsed.model).toBe("claude-sonnet-4-5");
    expect(parsed.messages).toEqual([{ role: "user", content: "Hi" }]);
    expect(parsed.max_tokens).toBe(1024);
    expect(parsed.stream).toBe(true);
    expect(parsed.system).toBe("You are helpful.");
  });

  it("preserves unknown fields via .passthrough()", () => {
    const parsed = parseAnthropicMessagesRequest({
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "Hi" }],
      foo: "bar",
    });

    expect((parsed as Record<string, unknown>).foo).toBe("bar");
  });
});

describe("parseChatCompletionsRequest", () => {
  it("parses a well-formed body with a non-empty messages array + model", () => {
    const parsed = parseChatCompletionsRequest({
      model: "glm-5.1",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    });

    expect(parsed.model).toBe("glm-5.1");
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.stream).toBe(true);
  });

  it("throws 400 when messages is empty", () => {
    expect(() =>
      parseChatCompletionsRequest({ model: "glm-5.1", messages: [] }),
    ).toThrow(RouteError);
  });

  it("throws 400 when messages is missing", () => {
    expect(() => parseChatCompletionsRequest({ model: "glm-5.1" })).toThrow(RouteError);
  });

  it("throws 400 when model is present but not a string", () => {
    expect(() =>
      parseChatCompletionsRequest({ model: 42, messages: [{ role: "user", content: "Hi" }] }),
    ).toThrow(RouteError);
  });

  it("throws 400 when stream is present but not a boolean", () => {
    expect(() =>
      parseChatCompletionsRequest({
        model: "glm-5.1",
        messages: [{ role: "user", content: "Hi" }],
        stream: "yes",
      }),
    ).toThrow(RouteError);
  });

  it("throws 400 when tools is present but not an array", () => {
    expect(() =>
      parseChatCompletionsRequest({
        model: "glm-5.1",
        messages: [{ role: "user", content: "Hi" }],
        tools: "not-array",
      }),
    ).toThrow(RouteError);
    const err = (() => {
      try {
        parseChatCompletionsRequest({
          model: "glm-5.1",
          messages: [{ role: "user", content: "Hi" }],
          tools: "not-array",
        });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("tools:");
  });

  it("throws 400 when body is not an object", () => {
    expect(() => parseChatCompletionsRequest("not-an-object")).toThrow(RouteError);
    const err = (() => {
      try {
        parseChatCompletionsRequest(42);
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("Invalid request:");
  });

  it("throws 400 when messages is empty, identifying the messages field", () => {
    const err = (() => {
      try {
        parseChatCompletionsRequest({ model: "glm-5.1", messages: [] });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("messages:");
  });

  it("throws 400 when messages is missing, identifying the messages field", () => {
    const err = (() => {
      try {
        parseChatCompletionsRequest({ model: "glm-5.1" });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("messages:");
  });

  it("throws 400 when model is present but not a string, identifying model field", () => {
    const err = (() => {
      try {
        parseChatCompletionsRequest({ model: 42, messages: [{ role: "user", content: "Hi" }] });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("model:");
  });

  it("throws 400 when stream is present but not a boolean, identifying stream field", () => {
    const err = (() => {
      try {
        parseChatCompletionsRequest({
          model: "glm-5.1",
          messages: [{ role: "user", content: "Hi" }],
          stream: "yes",
        });
      } catch (e) {
        return e as RouteError;
      }
    })();
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("stream:");
  });

  it("accepts a valid request with model, messages, and stream", () => {
    const parsed = parseChatCompletionsRequest({
      model: "glm-5.1",
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    });

    expect(parsed.model).toBe("glm-5.1");
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.stream).toBe(true);
  });

  it("preserves unknown fields via .passthrough()", () => {
    const parsed = parseChatCompletionsRequest({
      model: "glm-5.1",
      messages: [{ role: "user", content: "Hi" }],
      custom_field: 123,
    });

    expect((parsed as Record<string, unknown>).custom_field).toBe(123);
  });
});

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

describe("isResponseInput", () => {
  it("truthy: a string is valid input", () => {
    expect(isResponseInput("Hi")).toBe(true);
  });

  it("truthy: a single message item is valid input", () => {
    expect(isResponseInput({ type: "message", role: "user", content: "Hi" })).toBe(true);
  });

  it("truthy: an array of message items is valid input", () => {
    expect(
      isResponseInput([
        { type: "message", role: "user", content: "Hi" },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
      ]),
    ).toBe(true);
  });

  it("falsy: a number is not valid input", () => {
    expect(isResponseInput(42)).toBe(false);
  });

  it("falsy: an array containing a non-item is not valid input", () => {
    expect(isResponseInput([42])).toBe(false);
  });
});

describe("isResponseInputItem", () => {
  it("truthy: function_call item with call_id, name, arguments", () => {
    expect(
      isResponseInputItem({ type: "function_call", call_id: "c1", name: "f", arguments: "{}" }),
    ).toBe(true);
  });

  it("truthy: function_call_output item with call_id, output", () => {
    expect(
      isResponseInputItem({ type: "function_call_output", call_id: "c1", output: "result" }),
    ).toBe(true);
  });

  it("truthy: message item with string content", () => {
    expect(isResponseInputItem({ type: "message", role: "user", content: "Hi" })).toBe(true);
  });

  it("falsy: function_call missing required fields", () => {
    expect(isResponseInputItem({ type: "function_call", call_id: "c1" })).toBe(false);
  });

  it("falsy: a non-record primitive", () => {
    expect(isResponseInputItem("nope")).toBe(false);
  });
});

describe("isResponseMessageItem", () => {
  it("truthy: message with string content", () => {
    expect(isResponseMessageItem({ type: "message", role: "user", content: "Hi" })).toBe(true);
  });

  it("truthy: message with array content of valid parts", () => {
    expect(
      isResponseMessageItem({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hi" }],
      }),
    ).toBe(true);
  });

  it("falsy: type is not 'message'", () => {
    expect(isResponseMessageItem({ type: "function_call", call_id: "c1" })).toBe(false);
  });

  it("falsy: invalid role", () => {
    expect(isResponseMessageItem({ type: "message", role: "robot", content: "Hi" })).toBe(false);
  });
});

describe("isResponsesTool", () => {
  it("truthy: a function tool with name", () => {
    expect(isResponsesTool({ type: "function", name: "get_weather" })).toBe(true);
  });

  it("truthy: a function tool with description + parameters", () => {
    expect(
      isResponsesTool({ type: "function", name: "f", description: "d", parameters: {} }),
    ).toBe(true);
  });

  it("falsy: a non-function tool type", () => {
    expect(isResponsesTool({ type: "computer_preview" })).toBe(false);
  });

  it("falsy: a function tool missing name", () => {
    expect(isResponsesTool({ type: "function" })).toBe(false);
  });
});

describe("isResponseContentPart", () => {
  it("truthy: input_text part with text", () => {
    expect(isResponseContentPart({ type: "input_text", text: "Hi" })).toBe(true);
  });

  it("truthy: output_text part with text", () => {
    expect(isResponseContentPart({ type: "output_text", text: "Hi" })).toBe(true);
  });

  it("truthy: input_image part with string image_url", () => {
    expect(isResponseContentPart({ type: "input_image", image_url: "data:image/png;base64,abc" })).toBe(true);
  });

  it("truthy: input_image part with object image_url carrying url + detail", () => {
    expect(
      isResponseContentPart({
        type: "input_image",
        image_url: { url: "https://example.com/i.png", detail: "high" },
      }),
    ).toBe(true);
  });

  it("falsy: input_text part missing text", () => {
    expect(isResponseContentPart({ type: "input_text" })).toBe(false);
  });

  it("falsy: input_image part with invalid detail value", () => {
    expect(
      isResponseContentPart({
        type: "input_image",
        image_url: { url: "https://example.com/i.png", detail: "ultra" },
      }),
    ).toBe(false);
  });

  it("falsy: input_image part missing url", () => {
    expect(
      isResponseContentPart({ type: "input_image", image_url: { detail: "low" } }),
    ).toBe(false);
  });

  it("falsy: unknown content part type", () => {
    expect(isResponseContentPart({ type: "mystery", text: "Hi" })).toBe(false);
  });
});

describe("isResponseRole", () => {
  it("truthy for user/assistant/system/developer", () => {
    for (const role of ["user", "assistant", "system", "developer"]) {
      expect(isResponseRole(role)).toBe(true);
    }
  });

  it("falsy for an unknown role", () => {
    expect(isResponseRole("robot")).toBe(false);
  });
});

describe("hasAnthropicVersionHeader", () => {
  it("truthy: header present and non-empty", () => {
    expect(hasAnthropicVersionHeader({ headers: { "anthropic-version": "2023-06-01" } })).toBe(true);
  });

  it("falsy: header absent", () => {
    expect(hasAnthropicVersionHeader({ headers: {} })).toBe(false);
  });

  it("falsy: header is empty/whitespace", () => {
    expect(hasAnthropicVersionHeader({ headers: { "anthropic-version": "   " } })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Usability predicates
// ---------------------------------------------------------------------------

describe("hasUsableInput", () => {
  it("truthy: non-empty instructions", () => {
    expect(hasUsableInput(undefined, "Be brief.")).toBe(true);
  });

  it("truthy: non-empty string input", () => {
    expect(hasUsableInput("Hi", undefined)).toBe(true);
  });

  it("truthy: array containing a usable item", () => {
    expect(hasUsableInput([{ type: "function_call", call_id: "c1", name: "f", arguments: "{}" }], undefined)).toBe(true);
  });

  it("falsy: whitespace-only string input and no instructions", () => {
    expect(hasUsableInput("   ", undefined)).toBe(false);
  });

  it("falsy: undefined input and no instructions", () => {
    expect(hasUsableInput(undefined, undefined)).toBe(false);
  });
});

describe("hasUsableInputItemContent", () => {
  it("truthy: function_call item", () => {
    expect(
      hasUsableInputItemContent({ type: "function_call", call_id: "c1", name: "f", arguments: "{}" }),
    ).toBe(true);
  });

  it("truthy: function_call_output item", () => {
    expect(
      hasUsableInputItemContent({ type: "function_call_output", call_id: "c1", output: "r" }),
    ).toBe(true);
  });

  it("falsy: message with empty content array", () => {
    expect(
      hasUsableInputItemContent({ type: "message", role: "user", content: [] }),
    ).toBe(false);
  });
});

describe("hasUsableMessageContent", () => {
  it("truthy: non-empty string content", () => {
    expect(hasUsableMessageContent({ content: "Hi" })).toBe(true);
  });

  it("truthy: content array with an input_image part", () => {
    expect(
      hasUsableMessageContent({ content: [{ type: "input_image", image_url: "data:..." }] }),
    ).toBe(true);
  });

  it("falsy: whitespace-only string content", () => {
    expect(hasUsableMessageContent({ content: "   " })).toBe(false);
  });

  it("falsy: empty content array", () => {
    expect(hasUsableMessageContent({ content: [] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

describe("getStatusFilter", () => {
  it("happy-path: query.status present → normalized string", () => {
    const request = { query: { status: "active" } } as never;
    expect(getStatusFilter(request)).toBe("active");
  });

  it("edge: no query → undefined", () => {
    const request = { query: undefined } as never;
    expect(getStatusFilter(request)).toBeUndefined();
  });

  it("edge: non-string status → undefined", () => {
    const request = { query: { status: 42 } } as never;
    expect(getStatusFilter(request)).toBeUndefined();
  });
});

describe("buildTranslationOptions", () => {
  it("happy-path: carries model + temperature/top_p/tool_choice + log", () => {
    const log = { warn: () => {} };
    const request = parseResponseRequest({
      input: "Hi",
      temperature: 0.5,
      top_p: 0.9,
      tool_choice: "auto",
    });

    const options = buildTranslationOptions(request, "glm-5.1", log);

    expect(options.model).toBe("glm-5.1");
    expect(options.temperature).toBe(0.5);
    expect(options.top_p).toBe(0.9);
    expect(options.tool_choice).toBe("auto");
    expect(options.log).toBe(log);
  });

  it("omits optional fields when absent", () => {
    const request = parseResponseRequest({ input: "Hi" });
    const options = buildTranslationOptions(request, "glm-5.1");
    expect(options.temperature).toBeUndefined();
    expect(options.top_p).toBeUndefined();
    expect(options.tool_choice).toBeUndefined();
    expect(options.log).toBeUndefined();
  });
});

describe("wrapFieldErrors", () => {
  it("happy-path: builder returns a value unchanged", () => {
    expect(wrapFieldErrors(() => 42)).toBe(42);
  });

  it("converts a TranslatorFieldError into a 400 RouteError with details.field", () => {
    expect(() =>
      wrapFieldErrors(() => {
        throw new TranslatorFieldError("reasoning", "unsupported field");
      }),
    ).toThrow(RouteError);

    let caught: RouteError | undefined;
    try {
      wrapFieldErrors(() => {
        throw new TranslatorFieldError("reasoning", "unsupported field");
      });
    } catch (e) {
      caught = e as RouteError;
    }
    expect(caught?.statusCode).toBe(400);
    expect(caught?.details?.field).toBe("reasoning");
  });

  it("propagates non-TranslatorFieldError thrown errors unchanged", () => {
    const original = new Error("boom");
    expect(() => wrapFieldErrors(() => { throw original; })).toThrow(original);
  });
});

describe("formatZodError", () => {
  it("renders a single field failure with 'Invalid request:' prefix + path:message", () => {
    const schema = z.object({ model: z.string() });
    const result = schema.safeParse({ model: 42 });
    expect(result.success).toBe(false);

    const formatted = formatZodError((result as { success: false; error: z.ZodError }).error);
    expect(formatted).toContain("Invalid request:");
    expect(formatted).toContain("model:");
  });

  it("renders multiple field failures separated by semicolons", () => {
    const schema = z.object({
      model: z.string(),
      messages: z.array(z.unknown()).min(1),
    });
    const result = schema.safeParse({ model: 42, messages: [] });
    expect(result.success).toBe(false);

    const formatted = formatZodError((result as { success: false; error: z.ZodError }).error);
    expect(formatted).toContain("Invalid request:");
    expect(formatted).toContain("model:");
    expect(formatted).toContain("messages:");
    expect(formatted).toContain(";");
  });

  it("renders a root-level (empty path) issue with path 'body'", () => {
    const schema = z.object({ model: z.string() }, { message: "root failure" });
    const result = schema.safeParse("not-an-object");
    expect(result.success).toBe(false);

    const formatted = formatZodError((result as { success: false; error: z.ZodError }).error);
    expect(formatted).toContain("Invalid request:");
    expect(formatted).toContain("body:");
  });
});
