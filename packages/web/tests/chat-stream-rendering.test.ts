// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { afterEach, expect, it, vi } from "vitest";

import Chat from "../pages/chat.vue";
import type { AiChatStreamCallbacks } from "../composables/useGatewayApi";

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(["load", "error"])("waits for the image read to finish (%s)", async (outcome) => {
  const readers: Array<{
    result: string;
    onload: (() => void) | null;
    onerror: (() => void) | null;
    onloadend: (() => void) | null;
  }> = [];
  class PendingFileReader {
    result = "data:image/png;base64,aW1hZ2U=";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onloadend: (() => void) | null = null;
    constructor() { readers.push(this); }
    readAsDataURL() {}
  }
  vi.stubGlobal("FileReader", PendingFileReader);
  const streamAiChatMessage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [
      { id: "vision", displayName: "Vision", inputModalities: ["text", "image"], supportsStreaming: true, supportsToolCalls: false },
    ],
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  const input = wrapper.get('[data-testid="image-file-input"]');
  Object.defineProperty(input.element, "files", {
    configurable: true, value: [new File(["image"], "photo.png", { type: "image/png" })],
  });
  await input.trigger("change");
  await wrapper.get("#chat-prompt").setValue("describe image");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).not.toHaveBeenCalled();
  expect(wrapper.text()).toContain("Loading image");
  expect(wrapper.findAll("button").find((button) => button.text() === "Send")?.attributes("disabled")).toBeDefined();
  await input.trigger("change");
  expect(readers).toHaveLength(1);

  if (outcome === "load") readers[0]!.onload?.();
  else readers[0]!.onerror?.();
  readers[0]!.onloadend?.();
  await nextTick();
  if (outcome === "error") expect(wrapper.text()).toContain("photo.png: could not read image");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(streamAiChatMessage).toHaveBeenCalledTimes(1);
  if (outcome === "load") expect(streamAiChatMessage.mock.calls[0]![0].attachments).toHaveLength(1);
  wrapper.unmount();
});

it("retries the original image without overwriting the current draft", async () => {
  const streamAiChatMessage = vi.fn()
    .mockRejectedValueOnce(new Error("Network unavailable"))
    .mockResolvedValueOnce(undefined);
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [
      { id: "vision", displayName: "Vision", inputModalities: ["text", "image"], supportsStreaming: true, supportsToolCalls: false },
      { id: "text", displayName: "Text", inputModalities: ["text"], supportsStreaming: true, supportsToolCalls: false },
    ],
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: { template: '<div><slot name="actions" /></div>' },
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  const file = new File(["image data"], "photo.png", { type: "image/png" });
  const input = wrapper.get('[data-testid="image-file-input"]');
  Object.defineProperty(input.element, "files", { configurable: true, value: [file] });
  await input.trigger("change");
  await vi.waitFor(() => expect(wrapper.text()).toContain("photo.png"));
  await wrapper.get("#chat-prompt").setValue("describe image");
  await wrapper.get("form.chat-composer").trigger("submit");
  await flushPromises();
  const originalAttachments = streamAiChatMessage.mock.calls[0]![0].attachments;
  expect(originalAttachments).toHaveLength(1);

  await wrapper.get("#chat-prompt").setValue("draft message");
  Object.defineProperty(input.element, "files", {
    configurable: true, value: [new File(["draft"], "draft.png", { type: "image/png" })],
  });
  await input.trigger("change");
  await vi.waitFor(() => expect(wrapper.text()).toContain("draft.png"));
  await wrapper.get('select[aria-label="Active model"]').setValue("text");
  await wrapper.get("form").findAll("button").find((button) => button.text() === "Retry")!.trigger("click");
  expect(streamAiChatMessage).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).toContain("Switch to an image-capable model to retry");
  await wrapper.get('select[aria-label="Active model"]').setValue("vision");
  await wrapper.get("form").findAll("button").find((button) => button.text() === "Retry")!.trigger("click");
  await flushPromises();
  expect(streamAiChatMessage).toHaveBeenCalledTimes(2);
  expect(streamAiChatMessage.mock.calls[1]![0]).toMatchObject({
    prompt: "describe image", attachments: originalAttachments,
  });
  expect((wrapper.get("#chat-prompt").element as HTMLTextAreaElement).value).toBe("draft message");
  expect(wrapper.text()).toContain("draft.png");
  wrapper.unmount();
});

it("offers retry only on the latest retryable failure", async () => {
  const streamAiChatMessage = vi.fn().mockRejectedValue(new Error("Network unavailable"));
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [],
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: { template: '<div><slot name="actions" /></div>' },
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  for (const prompt of ["first", "second"]) {
    await wrapper.get("#chat-prompt").setValue(prompt);
    await wrapper.get("form.chat-composer").trigger("submit");
    await flushPromises();
  }
  const retries = wrapper.get('[role="log"]').findAll("button").filter((button) => button.text() === "Retry");
  expect(retries).toHaveLength(1);
  await retries[0]!.trigger("click");
  await flushPromises();
  expect(streamAiChatMessage.mock.calls[2]![0].prompt).toBe("second");
  wrapper.unmount();
});

it.each(["session", "archived"])("clears a failed prompt when switching to %s", async (destination) => {
  const streamAiChatMessage = vi.fn().mockRejectedValue(new Error("Network unavailable"));
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "other", title: "Other chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listSessionMessages: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [],
    streamAiChatMessage,
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.get("#chat-prompt").setValue("private prompt");
  await wrapper.get("form.chat-composer").trigger("submit");
  await flushPromises();
  expect(wrapper.get("form").text()).toContain("Retry");

  if (destination === "session") {
    await wrapper.findAll("button").find((button) => button.text() === "Other chat")!.trigger("click");
  } else {
    await wrapper.get('button[aria-label="View archived sessions"]').trigger("click");
  }
  await flushPromises();
  expect(wrapper.get("form").text()).not.toContain("Retry");
  expect(streamAiChatMessage).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it("shows a new chat prompt and retryable failure before the stream starts", async () => {
  let rejectStream: ((error: Error) => void) | undefined;
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [],
    streamAiChatMessage: () => new Promise<void>((_resolve, reject) => { rejectStream = reject; }),
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: { props: ["description"], template: '<div><p>{{ description }}</p><slot name="actions" /></div>' },
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  expect(wrapper.get('[role="log"]').text()).toContain("hello");
  expect(wrapper.get('[role="log"]').text()).toContain("Waiting for response");
  rejectStream?.(new Error("Network unavailable"));
  await flushPromises();
  expect(wrapper.get('[role="log"]').text()).toContain("Chat failed");
  expect(wrapper.get('[role="log"]').text()).toContain("Network unavailable");
  expect(wrapper.get('[role="log"]').text()).toContain("Retry");
  wrapper.unmount();
});

it("renders each streamed delta before the response completes", async () => {
  let callbacks: AiChatStreamCallbacks | undefined;
  let finishStream: (() => void) | undefined;
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({ data: [], nextCursor: null }),
    listChatModels: async () => [],
    streamAiChatMessage: (options: { callbacks: AiChatStreamCallbacks }) => {
      callbacks = options.callbacks;
      return new Promise<void>((resolve) => { finishStream = resolve; });
    },
  }));
  const wrapper = mount(Chat, {
    global: { stubs: ["UAlert", "UButton", "UIcon", "UDropdownMenu", "UModal"] },
  });
  await flushPromises();
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  callbacks?.onStarted?.({ sessionId: "s1", messageId: "m1", model: null, requestId: "r1" });
  await nextTick();

  callbacks?.onDelta?.({ messageId: "m1", delta: "partial answer" });
  await nextTick();

  expect(wrapper.get('[role="log"]').text()).toContain("partial answer");
  callbacks?.onCompleted?.({ sessionId: "s1", messageId: "m1", usage: null, requestId: "r1", retryCount: 0 });
  finishStream?.();
  await flushPromises();
  wrapper.unmount();
});

it("prevents session navigation until streaming finishes", async () => {
  let callbacks: AiChatStreamCallbacks | undefined;
  let finishStream: (() => void) | undefined;
  vi.stubGlobal("useGatewayApi", () => ({
    hasGatewayCredential: () => true,
    listSessions: async () => ({
      data: [{ sessionId: "other", title: "Other chat", archived: false, updatedAt: Date.now() }],
      nextCursor: null,
    }),
    listChatModels: async () => [],
    streamAiChatMessage: (options: { callbacks: AiChatStreamCallbacks }) => {
      callbacks = options.callbacks;
      return new Promise<void>((resolve) => { finishStream = resolve; });
    },
  }));
  const wrapper = mount(Chat, {
    global: { stubs: {
      UAlert: true,
      UButton: { template: "<button><slot /></button>" },
      UIcon: true,
      UDropdownMenu: true,
      UModal: true,
    } },
  });
  await flushPromises();
  await wrapper.get("#chat-prompt").setValue("hello");
  await wrapper.get("form.chat-composer").trigger("submit");
  const newChat = wrapper.findAll("button").find((button) => button.text() === "New chat")!;
  const otherChat = wrapper.findAll("button").find((button) => button.text() === "Other chat")!;
  expect(newChat.attributes("disabled")).toBeDefined();
  expect(otherChat.attributes("disabled")).toBeDefined();
  expect(wrapper.get('button[aria-label="View archived sessions"]').attributes("disabled")).toBeDefined();
  await newChat.trigger("click");
  await otherChat.trigger("click");
  callbacks?.onStarted?.({ sessionId: "s1", messageId: "m1", model: null, requestId: "r1" });
  callbacks?.onDelta?.({ messageId: "m1", delta: "answer" });
  await nextTick();
  expect(wrapper.get('[role="log"]').text()).toContain("answer");

  callbacks?.onCompleted?.({ sessionId: "s1", messageId: "m1", usage: null, requestId: "r1", retryCount: 0 });
  finishStream?.();
  await flushPromises();
  expect(wrapper.findAll("button").find((button) => button.text() === "New chat")?.attributes("disabled")).toBeUndefined();
  expect(wrapper.findAll("button").find((button) => button.text() === "Other chat")?.attributes("disabled")).toBeUndefined();
  wrapper.unmount();
});
