<template>
  <div class="flex h-full flex-col gap-4">
    <section class="flex flex-col gap-3 rounded-2xl border border-white/70 bg-white/80 px-5 py-4 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <h1 class="font-display text-xl font-bold tracking-tight text-slate-950 dark:text-white">Web AI Chat</h1>
        <p class="mt-0.5 text-sm text-slate-600 dark:text-slate-300">
          Chat with the gateway's configured model. Sessions persist across refresh.
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-3">
        <label class="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
          <span class="sr-only">Model</span>
          <select
            v-model="selectedModelId"
            class="chat-model-picker !w-auto !py-1.5 text-sm"
            :disabled="!hasGatewayCredential || modelsLoading || models.length === 0 || isSubmitting"
            aria-label="Active model"
          >
            <option v-for="model in models" :key="model.id" :value="model.id">
              {{ model.displayName }}
            </option>
          </select>
        </label>
        <div v-if="selectedModelCaps.length" class="hidden items-center gap-1 sm:flex">
          <span
            v-for="cap in selectedModelCaps"
            :key="cap.label"
            class="cap-chip"
            :class="cap.tone"
          >{{ cap.label }}</span>
        </div>
        <p class="hidden text-xs text-slate-500 dark:text-slate-400 lg:block">
          Enter sends · Shift+Enter newline
        </p>
      </div>
    </section>

    <div v-if="modelsError" role="alert" class="text-sm text-rose-600 dark:text-rose-400">
      <p>{{ modelsError }}</p>
      <UButton color="error" variant="subtle" size="xs" class="mt-2" @click="loadModels">
        Retry
      </UButton>
    </div>

    <UAlert
      v-if="!hasGatewayCredential"
      color="warning"
      variant="subtle"
      icon="i-lucide-shield-alert"
      title="Authentication required"
      description="No gateway auth credential is available. Sign in to start chatting."
    >
      <template #actions>
        <UButton color="warning" variant="solid" size="sm" icon="i-lucide-log-in" @click="navigateTo('/auth')">
          Sign in
        </UButton>
      </template>
    </UAlert>

    <section class="chat-shell flex-1 overflow-hidden rounded-3xl border border-white/70 bg-white/80 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5">
      <!-- Left rail: session history -->
      <aside class="flex w-full shrink-0 flex-col border-b border-slate-200/80 dark:border-white/10 md:w-72 md:border-b-0 md:border-r">
        <div class="flex items-center justify-between border-b border-slate-200/80 px-4 py-3 dark:border-white/10">
          <p class="text-sm font-semibold text-slate-700 dark:text-slate-200">
            {{ sessionView === "archived" ? "Archived" : "Sessions" }}
          </p>
          <div class="flex items-center gap-1">
            <UButton
              v-if="sessionView === 'archived'"
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-arrow-left"
              :disabled="!hasGatewayCredential || isSubmitting"
              aria-label="Back to active sessions"
              @click="switchSessionView('active')"
            />
            <UButton
              v-else
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-archive"
              :disabled="!hasGatewayCredential || isSubmitting"
              aria-label="View archived sessions"
              @click="switchSessionView('archived')"
            />
            <UButton
              color="primary"
              variant="soft"
              size="xs"
              icon="i-lucide-plus"
              :disabled="!hasGatewayCredential || isSubmitting"
              @click="startNewSession"
            >
              New chat
            </UButton>
          </div>
        </div>

        <div v-if="sessionMutationError" role="alert" class="px-4 py-2 text-sm text-rose-600 dark:text-rose-400">
          <p>{{ sessionMutationError }}</p>
          <UButton color="error" variant="subtle" size="xs" class="mt-2" @click="sessionMutationError = ''">
            Dismiss
          </UButton>
        </div>
        <div class="chat-log max-h-52 !px-2 !py-2 md:max-h-none">
          <div v-if="sessionsError" role="alert" class="px-2 py-2 text-sm text-rose-600 dark:text-rose-400">
            <p>{{ sessionsError }}</p>
            <UButton color="error" variant="subtle" size="xs" class="mt-2" @click="loadSessions(true)">
              Retry
            </UButton>
          </div>
          <!-- New chat pseudo-entry (active view only) -->
          <button
            v-if="!activeSessionId && sessionView === 'active'"
            type="button"
            class="flex w-full items-center gap-2 rounded-xl bg-teal-50 px-3 py-2.5 text-left text-sm font-medium text-teal-700 dark:bg-teal-500/10 dark:text-teal-200"
          >
            <UIcon name="i-lucide-square-pen" class="size-4 shrink-0" />
            <span class="truncate">New conversation</span>
          </button>

          <template v-if="sessionsLoading">
            <div class="chat-empty-state !min-h-16">
              <UIcon name="i-lucide-loader-circle" class="size-5 animate-spin text-slate-400" />
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Loading sessions…</p>
            </div>
          </template>
          <template v-else-if="sessions.length === 0 && !sessionsError">
            <div class="chat-empty-state !min-h-16">
              <UIcon name="i-lucide-inbox" class="size-5 text-slate-400" />
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">
                {{ sessionView === "archived" ? "No archived sessions." : "No sessions yet." }}
              </p>
            </div>
          </template>
          <template v-else>
            <div
              v-for="session in sessions"
              :key="session.sessionId"
              class="group flex flex-col items-start gap-0.5 rounded-xl px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-white/5"
              :class="activeSessionId === session.sessionId ? 'bg-teal-50 dark:bg-teal-500/10' : ''"
            >
              <div class="flex w-full items-center gap-1">
                <button
                  v-if="editingSessionId !== session.sessionId"
                  type="button"
                  :disabled="isSubmitting"
                  class="flex min-w-0 flex-1 items-center gap-1 text-left"
                  @click="openSession(session.sessionId)"
                >
                  <UIcon
                    v-if="session.archived"
                    name="i-lucide-archive"
                    class="size-3.5 shrink-0 text-slate-400 dark:text-slate-500"
                    aria-label="Archived"
                  />
                  <span
                    class="line-clamp-1 text-sm font-medium text-slate-800 dark:text-slate-100"
                    :class="session.archived ? 'italic text-slate-500 dark:text-slate-400' : ''"
                  >
                    {{ session.title || sessionPreview(session) }}
                  </span>
                </button>
                <UButton
                  v-if="editingSessionId !== session.sessionId"
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  icon="i-lucide-pencil"
                  class="opacity-0 transition group-hover:opacity-100"
                  :disabled="isSubmitting || renamingSessionId === session.sessionId"
                  aria-label="Rename session"
                  @click.stop="startRename(session)"
                />
                <UDropdownMenu
                  v-if="editingSessionId !== session.sessionId"
                  :items="sessionMenuItems(session)"
                  :content="{ align: 'end', sideOffset: 4 }"
                  :ui="{ content: 'w-44' }"
                >
                  <UButton
                    color="neutral"
                    variant="ghost"
                    size="xs"
                    icon="i-lucide-ellipsis-vertical"
                    class="opacity-0 transition group-hover:opacity-100"
                    :disabled="isSubmitting || lifecycleBusySessionId === session.sessionId"
                    aria-label="Session actions"
                  />
                </UDropdownMenu>
              </div>
              <input
                v-if="editingSessionId === session.sessionId"
                v-model="editingTitle"
                type="text"
                class="w-full rounded-md border border-teal-400 bg-white px-2 py-1 text-sm text-slate-900 dark:bg-slate-900 dark:text-slate-100"
                :disabled="renamingSessionId === session.sessionId"
                maxlength="120"
                @keydown.enter.prevent="commitRename(session)"
                @keydown.escape.prevent="cancelRename"
                @blur="commitRename(session)"
              >
              <span
                v-if="editingSessionId !== session.sessionId"
                class="text-xs text-slate-400 dark:text-slate-500"
              >
                {{ relativeTime(session.updatedAt) }}
              </span>
            </div>
          </template>

          <div v-if="sessionsHasMore" class="px-2 py-2">
            <UButton
              color="neutral"
              variant="ghost"
              size="xs"
              block
              icon="i-lucide-chevron-down"
              :loading="sessionsLoadingMore"
              @click="loadMoreSessions"
            >
              Load older sessions
            </UButton>
          </div>
        </div>
      </aside>

      <!-- Right pane: active session / new chat -->
      <div class="chat-pane min-w-0">
        <div ref="messageLogEl" class="chat-log" role="log" aria-live="polite">
          <template v-if="!activeSessionId && entries.length === 0">
            <div class="chat-empty-state">
              <UIcon name="i-lucide-message-circle-heart" class="size-8 text-teal-500" />
              <p class="mt-2 text-base font-semibold text-slate-900 dark:text-white">New conversation</p>
              <p class="mt-1 text-sm text-slate-500 dark:text-slate-400">
                Send a message below to start chatting with the gateway model.
              </p>
            </div>
          </template>
          <template v-else-if="messagesLoading && entries.length === 0">
            <div class="chat-empty-state">
              <UIcon name="i-lucide-loader-circle" class="size-5 animate-spin text-slate-400" />
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Loading messages…</p>
            </div>
          </template>
          <template v-else>
            <div
              v-for="entry in entries"
              :key="entry.id"
              class="chat-entry"
            >
              <div class="space-y-1">
                <p class="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  {{ entry.role === "user" ? "You" : "Assistant" }}
                  <template v-if="entry.model">· {{ entry.model }}</template>
                </p>
                <article
                  :class="[
                    'chat-bubble whitespace-pre-wrap',
                    entry.role === 'user' ? 'chat-bubble-user' : 'chat-bubble-assistant',
                    entry.status === 'failed' ? 'chat-bubble-failed' : '',
                  ]"
                >
                  <template v-if="entry.content.length > 0">
                    {{ entry.content }}<span v-if="entry.status === 'streaming'" class="stream-caret text-teal-500 dark:text-teal-400">▌</span>
                  </template>
                  <template v-else-if="entry.status === 'streaming'">
                    <span class="inline-flex items-center gap-2 text-slate-500 dark:text-slate-300">
                      <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />
                      Waiting for response…
                    </span>
                  </template>
                  <template v-else-if="entry.status === 'failed'">
                    Chat failed.
                  </template>

                  <div
                    v-if="entry.role === 'user' && entry.attachments.length > 0"
                    class="mt-2 flex flex-wrap gap-2"
                  >
                    <div
                      v-for="attachment in entry.attachments"
                      :key="attachment.id"
                      class="relative overflow-hidden rounded-lg border border-slate-200 dark:border-white/10"
                    >
                      <img
                        :src="attachment.dataUrl"
                        :alt="attachment.name ?? 'attached image'"
                        class="h-24 w-24 object-cover"
                      >
                    </div>
                  </div>
                </article>

                <UAlert
                  v-if="entry.role === 'assistant' && entry.status === 'failed' && entry.errorMessage"
                  color="error"
                  variant="subtle"
                  icon="i-lucide-triangle-alert"
                  :title="entry.errorTitle || 'Chat failed'"
                  :description="entry.errorMessage"
                >
                  <template v-if="entry.retryable && lastFailedMessage?.entryId === entry.id" #actions>
                    <UButton
                      color="error"
                      variant="subtle"
                      size="xs"
                      icon="i-lucide-rotate-ccw"
                      :disabled="isSubmitting"
                      @click="retryLastFailure"
                    >
                      Retry
                    </UButton>
                  </template>
                </UAlert>
                <div
                  v-if="entry.role === 'assistant' && (entry.requestId || entry.usage)"
                  class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400"
                >
                  <span v-if="entry.usage" class="inline-flex items-center gap-1">
                    <UIcon name="i-lucide-coins" class="size-3.5" />
                    <template v-if="entry.usage.totalTokens != null">
                      <span class="tabular-nums">{{ entry.usage.totalTokens }}</span> tokens
                      <span class="text-slate-400 dark:text-slate-500">(</span><span class="tabular-nums">{{ entry.usage.inputTokens ?? "?" }}</span> in · <span class="tabular-nums">{{ entry.usage.outputTokens ?? "?" }}</span> out<span class="text-slate-400 dark:text-slate-500">)</span>
                    </template>
                    <template v-else>
                      <span class="tabular-nums">{{ entry.usage.inputTokens ?? "?" }}</span> in ·
                      <span class="tabular-nums">{{ entry.usage.outputTokens ?? "?" }}</span> out
                    </template>
                  </span>
                  <span v-if="entry.requestId">
                    Request ID: <code>{{ entry.requestId }}</code>
                  </span>
                </div>
              </div>
            </div>
            <UButton
              v-if="messagesCursor && !messagesError"
              color="neutral"
              variant="ghost"
              size="xs"
              :disabled="messagesLoading || isSubmitting"
              :loading="messagesLoading"
              @click="loadMoreMessages"
            >
              Load newer messages
            </UButton>
            <div v-if="messagesError" role="alert" class="py-2 text-sm text-rose-600 dark:text-rose-400">
              <p>{{ messagesError }}</p>
              <UButton color="error" variant="subtle" size="xs" class="mt-2" @click="retryHistory">
                Retry
              </UButton>
            </div>
          </template>
        </div>

        <form class="chat-composer border-t border-slate-200/80 p-4 dark:border-white/10" @submit.prevent="sendMessage()">
          <textarea
            id="chat-prompt"
            v-model="prompt"
            class="chat-textarea"
            rows="3"
            :placeholder="activeSessionId ? 'Send a message…' : 'Send a message to start a new session…'"
            :disabled="!hasGatewayCredential"
            @keydown.enter.exact.prevent="sendMessage()"
            @keydown.enter.shift.exact.stop
          />

          <input
            ref="fileInputEl"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            class="hidden"
            data-testid="image-file-input"
            :disabled="attachmentLoading"
            @change="onFileSelected"
          >

          <div
            v-if="attachments.length > 0 || attachmentError || (!activeModelSupportsImage && hasGatewayCredential)"
            class="mt-2 flex flex-wrap items-center gap-2"
          >
            <div
              v-for="attachment in attachments"
              :key="attachment.id"
              class="group relative flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2 py-1.5 dark:border-white/10 dark:bg-white/5"
            >
              <img
                :src="attachment.dataUrl"
                :alt="attachment.name ?? 'attached image'"
                class="size-9 rounded-md object-cover"
              >
              <span class="max-w-[10rem] truncate text-xs text-slate-600 dark:text-slate-300">
                {{ attachment.name ?? "image" }}
              </span>
              <UButton
                color="neutral"
                variant="ghost"
                size="xs"
                icon="i-lucide-x"
                aria-label="Remove attachment"
                :disabled="isSubmitting"
                @click="removeAttachment(attachment.id)"
              />
            </div>

            <UButton
              v-if="activeModelSupportsImage && attachments.length < MAX_ATTACHMENTS && !isSubmitting"
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-image-plus"
              aria-label="Attach image"
              :disabled="attachmentLoading"
              @click="openFilePicker"
            >
              Add image
            </UButton>
          </div>

          <p
            v-if="attachmentError"
            class="mt-1 text-xs text-rose-600 dark:text-rose-400"
          >
            {{ attachmentError }}
          </p>

          <UAlert
            v-if="hasIncompatibleAttachment"
            color="warning"
            variant="subtle"
            icon="i-lucide-image-off"
            title="This model doesn't support images"
            description="Remove the attachment or switch to an image-capable model to send."
            class="mt-2"
          >
            <template #actions>
              <UButton
                color="warning"
                variant="soft"
                size="xs"
                icon="i-lucide-trash-2"
                :disabled="isSubmitting"
                @click="clearAttachments"
              >
                Remove attachment
              </UButton>
            </template>
          </UAlert>

          <div class="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p class="text-xs text-slate-500 dark:text-slate-400">
              {{ stateLabel }}
            </p>
            <div class="flex items-center gap-2">
              <UButton
                v-if="activeModelSupportsImage && attachments.length < MAX_ATTACHMENTS && !isSubmitting && hasGatewayCredential"
                type="button"
                color="neutral"
                variant="subtle"
                icon="i-lucide-paperclip"
                :disabled="!hasGatewayCredential || attachmentLoading"
                aria-label="Attach image"
                @click="openFilePicker"
              >
                <span class="hidden sm:inline">Image</span>
              </UButton>
              <UButton
                v-if="isSubmitting"
                type="button"
                color="warning"
                variant="subtle"
                icon="i-lucide-square"
                @click="stopGeneration"
              >
                Stop
              </UButton>
              <UButton
                v-if="lastFailedMessage && !isSubmitting"
                type="button"
                color="neutral"
                variant="ghost"
                icon="i-lucide-rotate-ccw"
                @click="retryLastFailure"
              >
                Retry
              </UButton>
              <UButton
                type="submit"
                color="primary"
                icon="i-lucide-send"
                :disabled="!canSend || isSubmitting || !prompt.trim()"
                :loading="isSubmitting"
              >
                Send
              </UButton>
            </div>
          </div>
        </form>
      </div>
    </section>

    <!-- Clear-messages confirmation -->
    <UModal
      v-model:open="confirmClearOpen"
      title="Clear all messages?"
      :description="confirmTargetSession ? `This removes every message in “${confirmTargetSessionTitle}”. The session itself (title and model) is kept. This cannot be undone.` : ''"
    >
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="confirmClearOpen = false">
            Cancel
          </UButton>
          <UButton
            color="warning"
            icon="i-lucide-eraser"
            :loading="lifecycleBusySessionId === confirmTargetSession"
            @click="confirmClear"
          >
            Clear messages
          </UButton>
        </div>
      </template>
    </UModal>

    <!-- Delete confirmation -->
    <UModal
      v-model:open="confirmDeleteOpen"
      title="Delete session?"
      :description="confirmTargetSession ? `This permanently deletes “${confirmTargetSessionTitle}” and all of its messages. This cannot be undone.` : ''"
    >
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton color="neutral" variant="ghost" @click="confirmDeleteOpen = false">
            Cancel
          </UButton>
          <UButton
            color="error"
            icon="i-lucide-trash-2"
            :loading="lifecycleBusySessionId === confirmTargetSession"
            @click="confirmDelete"
          >
            Delete session
          </UButton>
        </div>
      </template>
    </UModal>

    <p class="sr-only" aria-live="polite">{{ ariaAnnouncement }}</p>
  </div>
</template>

<script setup lang="ts">
import { reactive } from "vue";
import type {
  AiChatAttachment,
  AiChatChatModel,
  AiChatHistoryMessage,
  AiChatSessionSummary,
} from "~/composables/useGatewayApi";
import {
  GatewayApiError,
  composeMessagePages,
  composeSessionPages,
  resolveSelectedModel,
} from "~/composables/useGatewayApi";
import { classifyGatewayError } from "~/utils/chatErrorClassification";
import {
  MAX_ATTACHMENTS,
  canAddAttachment,
  validateImageAttachment,
} from "~/utils/attachments";
import {
  activeModelSupportsImage as computeActiveModelSupportsImage,
  canSend as computeCanSend,
  hasIncompatibleAttachment as computeHasIncompatibleAttachment,
} from "~/utils/composerGating";
import {
  historyMessageToEntry as mapHistoryMessageToEntry,
} from "~/utils/chatTimeline";

definePageMeta({ middleware: ["auth", "web-chat-validation"] });

type ChatStatus = "streaming" | "done" | "failed";

interface ChatMessageEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  attachments: AiChatAttachment[];
  status: ChatStatus;
  model: string | null;
  requestId?: string;
  errorTitle?: string;
  errorMessage?: string;
  retryable?: boolean;
  usage?: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
}

const api = useGatewayApi();

// Auth-required UI state — chat submission is blocked while no credential.
const hasGatewayCredential = ref(api.hasGatewayCredential());

// Sessions
const sessionsLoading = ref(true);
const sessionsLoadingMore = ref(false);
const sessions = ref<AiChatSessionSummary[]>([]);
const sessionsCursor = ref<string | null>(null);
const sessionsError = ref("");
const sessionMutationError = ref("");
let sessionsRequestId = 0;
const sessionsHasMore = computed(() => sessionsCursor.value !== null);

// Active session + messages
const activeSessionId = ref<string | null>(null);
const messagesLoading = ref(false);
const messagesCursor = ref<string | null>(null);
const messagesError = ref("");
let historyRequestId = 0;

// Model picker — populated from GET /v1/models; the selected model is sent with
// each message and restored from the session on open.
const models = ref<AiChatChatModel[]>([]);
const modelsLoading = ref(true);
const modelsError = ref("");
const selectedModelId = ref("");

// Session rename inline-edit state.
const editingSessionId = ref<string | null>(null);
const editingTitle = ref("");
const renamingSessionId = ref<string | null>(null);

// Session lifecycle state — archive/unarchive/delete/clear. The session list
// view toggles between active and archived scopes (`?archived=false|true`);
// the lifecycle menu and confirm modals drive the mutations.
type SessionView = "active" | "archived";
const sessionView = ref<SessionView>("active");
const lifecycleBusySessionId = ref<string | null>(null);
const confirmClearOpen = ref(false);
const confirmDeleteOpen = ref(false);
// The session id targeted by whichever confirm modal is open. A single shared
// ref backs both modals because only one can be open at a time.
const confirmTargetSession = ref<string | null>(null);

// Composer + request state
const entries = ref<ChatMessageEntry[]>([]);
const prompt = ref("");
const isSubmitting = ref(false);
const currentAbort = ref<AbortController | null>(null);
const lastFailedMessage = ref<{ prompt: string; attachments: AiChatAttachment[]; entryId: string } | null>(null);
const ariaAnnouncement = ref("");

// Image-attachment composer state. Bounded to one image per message and a
// ~700 KB base64 cap so the request fits the default 1 MiB body limit.
// Validation rules live in `~/utils/attachments` so they are unit-testable.
const attachments = ref<AiChatAttachment[]>([]);
const attachmentLoading = ref(false);
const attachmentError = ref<string | null>(null);
const fileInputEl = ref<HTMLInputElement | null>(null);

// Whether the active model accepts image input. Drives the attach-control gate.
// Delegates to the pure helper in `~/utils/composerGating` (unit-tested there).
const activeModelSupportsImage = computed(() =>
  computeActiveModelSupportsImage(models.value, selectedModelId.value),
);

// A pending (unsent) image is incompatible with the active model — block Send
// rather than silently stripping the image (the backend would reject it).
const hasIncompatibleAttachment = computed(() =>
  computeHasIncompatibleAttachment(attachments.value, activeModelSupportsImage.value),
);

// Capability chips for the currently-selected model — surfaced next to the
// picker so a user can see tools/stream/vision support before sending.
const selectedModelCaps = computed<{ label: string; tone: string }[]>(() => {
  const model = models.value.find((m) => m.id === selectedModelId.value);
  if (!model) return [];
  const caps: { label: string; tone: string }[] = [];
  if (model.supportsToolCalls) caps.push({ label: "tools", tone: "cap-tools" });
  if (model.supportsStreaming) caps.push({ label: "stream", tone: "cap-stream" });
  const nonText = model.inputModalities.filter((m) => m !== "text");
  for (const m of nonText) caps.push({ label: `${m} in`, tone: "cap-vision" });
  return caps;
});

// Message log element for auto-scroll.
const messageLogEl = ref<HTMLElement | null>(null);

// Sending is allowed when authenticated, a prompt is present (text part is
// mandatory per the backend `prompt.min(1)` invariant), and any pending
// attachment is compatible with the active model. The prompt-presence guard
// lives in `sendMessage`; `canSend` reflects only the gating state owned here.
const canSend = computed(() =>
  computeCanSend(hasGatewayCredential.value, hasIncompatibleAttachment.value)
  && !attachmentLoading.value && !messagesLoading.value && !messagesCursor.value && !messagesError.value && !lifecycleBusySessionId.value,
);

const stateLabel = computed(() => {
  if (!hasGatewayCredential.value) return "Sign in to chat.";
  if (hasIncompatibleAttachment.value) {
    return "Remove the attachment or switch to an image-capable model to send.";
  }
  if (attachmentLoading.value) return "Loading image…";
  if (messagesLoading.value) return "Loading messages…";
  if (messagesError.value) return "Retry loading messages before sending.";
  if (messagesCursor.value) return "Load newer messages before sending.";
  if (isSubmitting.value) return "Streaming response…";
  if (lifecycleBusySessionId.value) return "Session operation in progress.";
  if (!activeSessionId.value) return "Idle — ready for a new session.";
  return "Idle — ready for your next message.";
});

// Human-readable title for the session the confirm modal is asking about, so
// the destructive-action copy can name it. Falls back to a short id preview.
const confirmTargetSessionTitle = computed(() => {
  const id = confirmTargetSession.value;
  if (!id) return "";
  const session = sessions.value.find((s) => s.sessionId === id);
  return session?.title ?? sessionPreview({ sessionId: id } as AiChatSessionSummary);
});

// Auto-scroll the message log to the bottom whenever entries change (new
// message, streamed delta, or a freshly-opened session).
watch(
  () => entries.value.map((e) => `${e.id}:${e.content.length}:${e.status}`).join("|"),
  () => {
    nextTick(() => {
      const el = messageLogEl.value;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    });
  },
);

// When the active session changes, restore its stored model into the picker.
watch(activeSessionId, () => {
  const active = sessions.value.find((s) => s.sessionId === activeSessionId.value);
  if (active?.model && models.value.some((m) => m.id === active.model)) {
    selectedModelId.value = active.model;
  }
});

function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "—";
  }
}

function relativeTime(ms: number): string {
  const now = Date.now();
  const diff = Math.max(0, now - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return formatTimestamp(ms);
}

function sessionPreview(session: AiChatSessionSummary): string {
  return `Session ${session.sessionId.slice(0, 8)}`;
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function historyMessageToEntry(message: AiChatHistoryMessage): ChatMessageEntry {
  // Delegates to the pure helper in `~/utils/chatTimeline` (unit-tested there).
  // The local `ChatMessageEntry` is structurally identical to `ChatTimelineEntry`.
  return mapHistoryMessageToEntry(message) as ChatMessageEntry;
}

// ---- Models ----

async function loadModels(): Promise<void> {
  modelsLoading.value = true;
  modelsError.value = "";
  try {
    const discovered = await api.listChatModels();
    models.value = discovered;
    const active = sessions.value.find((session) => session.sessionId === activeSessionId.value);
    selectedModelId.value = resolveSelectedModel(discovered, active?.model ?? null, selectedModelId.value);
  } catch (error) {
    modelsError.value = error instanceof Error ? error.message : "Failed to load models.";
  } finally {
    modelsLoading.value = false;
  }
}

// ---- Session rename ----

function startRename(session: AiChatSessionSummary): void {
  if (isSubmitting.value) return;
  editingSessionId.value = session.sessionId;
  editingTitle.value = session.title ?? sessionPreview(session);
}

function cancelRename(): void {
  editingSessionId.value = null;
  editingTitle.value = "";
}

async function commitRename(session: AiChatSessionSummary): Promise<void> {
  if (editingSessionId.value !== session.sessionId) return;
  const title = editingTitle.value.trim();
  if (!title || renamingSessionId.value) {
    cancelRename();
    return;
  }
  if (title === (session.title ?? sessionPreview(session))) {
    cancelRename();
    return;
  }

  const previousTitle = session.title;
  sessionMutationError.value = "";
  renamingSessionId.value = session.sessionId;
  // Optimistic update.
  const idx = sessions.value.findIndex((s) => s.sessionId === session.sessionId);
  if (idx !== -1) {
    sessions.value[idx]!.title = title;
  }

  try {
    await api.renameSession({ sessionId: session.sessionId, title });
    // Refresh to pick up the new updated_at ordering.
    await loadSessions(true);
    ariaAnnouncement.value = "Session renamed.";
  } catch (error) {
    // Revert on failure.
    const revertIdx = sessions.value.findIndex((s) => s.sessionId === session.sessionId);
    if (revertIdx !== -1) {
      sessions.value[revertIdx]!.title = previousTitle;
    }
    const classified = classifyGatewayError(error);
    sessionMutationError.value = `${classified.title}: ${classified.message}`;
  } finally {
    renamingSessionId.value = null;
    cancelRename();
  }
}

// ---- Session lifecycle (archive / unarchive / delete / clear) ----

/**
 * Items for a session's kebab menu. The first entry toggles between Archive and
 * Unarchive depending on the session's current state; Clear and Delete open
 * confirmation modals (destructive). Each item carries the session id so the
 * single handler can route the action.
 */
function sessionMenuItems(session: AiChatSessionSummary): Array<Array<{
  label: string;
  icon: string;
  onSelect: () => void;
}>> {
  const archiveEntry = session.archived
    ? { label: "Unarchive", icon: "i-lucide-archive-restore", onSelect: () => { void toggleArchive(session); } }
    : { label: "Archive", icon: "i-lucide-archive", onSelect: () => { void toggleArchive(session); } };
  return [
    [archiveEntry],
    [
      { label: "Clear messages", icon: "i-lucide-eraser", onSelect: () => { requestClear(session); } },
      { label: "Delete", icon: "i-lucide-trash-2", onSelect: () => { requestDelete(session); } },
    ],
  ];
}

function resetActiveSession(): void {
  historyRequestId++;
  activeSessionId.value = null;
  messagesLoading.value = false;
  messagesError.value = "";
  entries.value = [];
  messagesCursor.value = null;
  lastFailedMessage.value = null;
}

function switchSessionView(view: SessionView): void {
  if (isSubmitting.value) return;
  if (sessionView.value === view) return;
  sessionView.value = view;
  // Reset cursor/pagination when switching scopes — the active session in the
  // other scope is not visible here, so reset to the empty/new-chat pane too.
  sessionsCursor.value = null;
  sessions.value = [];
  resetActiveSession();
  void loadSessions(true);
}

async function toggleArchive(session: AiChatSessionSummary): Promise<void> {
  if (isSubmitting.value || lifecycleBusySessionId.value) return;
  sessionMutationError.value = "";
  const targetArchived = !session.archived;
  const previousArchived = session.archived;
  const previousArchivedAt = session.archivedAt;
  lifecycleBusySessionId.value = session.sessionId;
  // Optimistic update so the row reflects the new state immediately.
  const idx = sessions.value.findIndex((s) => s.sessionId === session.sessionId);
  if (idx !== -1) {
    sessions.value[idx]!.archived = targetArchived;
    sessions.value[idx]!.archivedAt = targetArchived ? Date.now() : null;
  }
  try {
    await api.archiveSession({ sessionId: session.sessionId, archived: targetArchived });
    if (activeSessionId.value === session.sessionId && sessionView.value !== (targetArchived ? "archived" : "active")) {
      resetActiveSession();
    }
    ariaAnnouncement.value = targetArchived ? "Session archived." : "Session restored.";
    // The session moves between scopes; refresh to reflect the new membership.
    await loadSessions(true);
  } catch (error) {
    // Revert on failure.
    const revertIdx = sessions.value.findIndex((s) => s.sessionId === session.sessionId);
    if (revertIdx !== -1) {
      sessions.value[revertIdx]!.archived = previousArchived;
      sessions.value[revertIdx]!.archivedAt = previousArchivedAt;
    }
    const classified = classifyGatewayError(error);
    sessionMutationError.value = `${classified.title}: ${classified.message}`;
  } finally {
    lifecycleBusySessionId.value = null;
  }
}

function requestClear(session: AiChatSessionSummary): void {
  if (isSubmitting.value) return;
  confirmTargetSession.value = session.sessionId;
  confirmClearOpen.value = true;
}

function requestDelete(session: AiChatSessionSummary): void {
  if (isSubmitting.value) return;
  confirmTargetSession.value = session.sessionId;
  confirmDeleteOpen.value = true;
}

async function confirmClear(): Promise<void> {
  const sessionId = confirmTargetSession.value;
  if (!sessionId || isSubmitting.value || lifecycleBusySessionId.value) return;
  sessionMutationError.value = "";
  confirmClearOpen.value = false;
  lifecycleBusySessionId.value = sessionId;
  try {
    await api.clearSession({ sessionId });
    ariaAnnouncement.value = "Messages cleared.";
    if (activeSessionId.value === sessionId) {
      // Keep the session selected but show an empty timeline and advance the
      // cursor reset so a reload fetches the now-empty list.
      entries.value = [];
      messagesCursor.value = null;
      lastFailedMessage.value = null;
      await loadSessionMessages(sessionId, true);
    }
    // Clear bumps updated_at; refresh so the session reorders to the top.
    await loadSessions(true);
  } catch (error) {
    const classified = classifyGatewayError(error);
    sessionMutationError.value = `${classified.title}: ${classified.message}`;
  } finally {
    lifecycleBusySessionId.value = null;
    confirmTargetSession.value = null;
  }
}

async function confirmDelete(): Promise<void> {
  const sessionId = confirmTargetSession.value;
  if (!sessionId || isSubmitting.value || lifecycleBusySessionId.value) return;
  sessionMutationError.value = "";
  confirmDeleteOpen.value = false;
  lifecycleBusySessionId.value = sessionId;
  try {
    await api.deleteSession({ sessionId });
    ariaAnnouncement.value = "Session deleted.";
    // If the deleted session was active, clear active-session state so no stale
    // messages render; otherwise just drop it from the list.
    if (activeSessionId.value === sessionId) {
      resetActiveSession();
    }
    sessions.value = sessions.value.filter((s) => s.sessionId !== sessionId);
    // Refresh to settle ordering / nextCursor after removal.
    await loadSessions(true);
  } catch (error) {
    const classified = classifyGatewayError(error);
    sessionMutationError.value = `${classified.title}: ${classified.message}`;
  } finally {
    lifecycleBusySessionId.value = null;
    confirmTargetSession.value = null;
  }
}

// ---- Sessions ----

async function loadSessions(replace = true): Promise<void> {
  if (!hasGatewayCredential.value) {
    sessionsLoading.value = false;
    return;
  }
  const requestId = ++sessionsRequestId;
  sessionsError.value = "";
  if (replace) {
    sessionsLoading.value = true;
  } else {
    sessionsLoadingMore.value = true;
  }
  try {
    const result = await api.listSessions({
      limit: 20,
      archived: sessionView.value,
      ...(replace ? {} : { cursor: sessionsCursor.value ?? undefined }),
    });
    if (requestId !== sessionsRequestId) return;
    sessions.value = composeSessionPages(
      sessions.value,
      result.data,
      replace,
      (s) => s.sessionId,
    );
    sessionsCursor.value = result.nextCursor;
  } catch (error) {
    if (requestId !== sessionsRequestId) return;
    sessionsError.value = error instanceof Error ? error.message : "Failed to load sessions.";
  } finally {
    if (requestId === sessionsRequestId) {
      sessionsLoading.value = false;
      sessionsLoadingMore.value = false;
    }
  }
}

async function loadMoreSessions(): Promise<void> {
  if (!sessionsCursor.value || sessionsLoadingMore.value) return;
  await loadSessions(false);
}

// ---- Session messages ----

async function loadSessionMessages(sessionId: string, replace = true): Promise<void> {
  if (!hasGatewayCredential.value) return;
  const requestId = ++historyRequestId;
  const isCurrent = () => requestId === historyRequestId && activeSessionId.value === sessionId;
  messagesLoading.value = true;
  messagesError.value = "";
  try {
    const result = await api.listSessionMessages({
      sessionId,
      limit: 50,
      ...(replace ? {} : { cursor: messagesCursor.value ?? undefined }),
    });
    if (!isCurrent()) return;

    // Messages arrive oldest-first; load-more (nextCursor) yields the next
    // newer page, so additional pages append to the bottom deterministically
    // without skipping or duplicating messages.
    const mapped = result.data.map(historyMessageToEntry);
    entries.value = composeMessagePages(
      entries.value,
      mapped,
      replace,
      (m) => m.id,
    );
    messagesCursor.value = result.nextCursor;
  } catch (error) {
    if (!isCurrent()) return;
    const classified = classifyGatewayError(error);
    messagesError.value = classified.message;
  } finally {
    if (isCurrent()) messagesLoading.value = false;
  }
}

function loadMoreMessages(): void {
  if (!activeSessionId.value || !messagesCursor.value || messagesLoading.value || isSubmitting.value) return;
  void loadSessionMessages(activeSessionId.value, false);
}

function retryHistory(): void {
  if (!activeSessionId.value || messagesLoading.value || isSubmitting.value) return;
  void loadSessionMessages(activeSessionId.value, !messagesCursor.value);
}

async function openSession(sessionId: string): Promise<void> {
  if (isSubmitting.value) return;
  if (activeSessionId.value === sessionId && entries.value.length > 0) return;
  activeSessionId.value = sessionId;
  messagesCursor.value = null;
  entries.value = [];
  lastFailedMessage.value = null;
  await loadSessionMessages(sessionId, true);
}

function startNewSession(): void {
  if (isSubmitting.value) return;
  // Starting a new chat always returns to the active-sessions view.
  if (sessionView.value !== "active") {
    switchSessionView("active");
  } else {
    resetActiveSession();
  }
  // Reset the picker to the first available model for a fresh chat.
  if (models.value.length > 0 && !selectedModelId.value) {
    selectedModelId.value = models.value[0]!.id;
  }
}

// ---- Send message (stream) ----

function generateClientMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback UUID v4 — the field is a UUID per the backend schema.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ---- Attachments ----

function openFilePicker(): void {
  if (attachmentLoading.value || !activeModelSupportsImage.value || attachments.value.length >= MAX_ATTACHMENTS) {
    return;
  }
  fileInputEl.value?.click();
}

function onFileSelected(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = input.files ? Array.from(input.files) : [];
  // Reset the input so re-selecting the same file fires `change` again.
  input.value = "";
  if (attachmentLoading.value) return;
  attachmentError.value = null;

  if (files.length > 1) {
    attachmentError.value = "Only one image per message is supported.";
    return;
  }
  for (const file of files) {
    if (!canAddAttachment(attachments.value.length)) {
      attachmentError.value = "Only one image per message is supported.";
      break;
    }
    const rejection = validateImageAttachment(file);
    if (rejection) {
      attachmentError.value = rejection;
      continue;
    }
    const reader = new FileReader();
    attachmentLoading.value = true;
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        attachmentError.value = `${file.name}: could not read image.`;
        return;
      }
      attachments.value.push({
        id: makeId("att"),
        type: file.type,
        dataUrl,
        name: file.name,
        size: file.size,
      });
    };
    reader.onerror = () => {
      attachmentError.value = `${file.name}: could not read image.`;
    };
    reader.onabort = reader.onerror;
    reader.onloadend = () => { attachmentLoading.value = false; };
    try {
      reader.readAsDataURL(file);
    } catch (error) {
      attachmentLoading.value = false;
      attachmentError.value = `${file.name}: ${error instanceof Error ? error.message : "could not read image."}`;
    }
  }
}

function removeAttachment(id: string): void {
  attachments.value = attachments.value.filter((a) => a.id !== id);
  if (attachments.value.length === 0) {
    attachmentError.value = null;
  }
}

function clearAttachments(): void {
  attachments.value = [];
  attachmentError.value = null;
}

async function sendMessage(retry?: { prompt: string; attachments: AiChatAttachment[] }): Promise<void> {
  if (!hasGatewayCredential.value) {
    ariaAnnouncement.value = "Authentication required to chat.";
    return;
  }
  if (isSubmitting.value) return;
  if (!retry && attachmentLoading.value) {
    ariaAnnouncement.value = "Loading image before sending.";
    return;
  }
  if (lifecycleBusySessionId.value) {
    ariaAnnouncement.value = "Session operation in progress.";
    return;
  }
  if (messagesLoading.value || messagesCursor.value || messagesError.value) {
    ariaAnnouncement.value = messagesError.value
      ? "Retry loading messages before sending."
      : "Load newer messages before sending.";
    return;
  }

  const userPrompt = (retry?.prompt ?? prompt.value).trim();
  if (!userPrompt) return;
  const sentAttachments = (retry?.attachments ?? attachments.value).slice();
  if (computeHasIncompatibleAttachment(sentAttachments, activeModelSupportsImage.value)) {
    if (retry) attachmentError.value = "Switch to an image-capable model to retry.";
    return;
  }

  const userEntry: ChatMessageEntry = {
    id: makeId("user"),
    role: "user",
    content: userPrompt,
    attachments: sentAttachments,
    status: "done",
    model: null,
  };
  const assistantEntry = reactive<ChatMessageEntry>({
    id: makeId("assistant"),
    role: "assistant",
    content: "",
    attachments: [],
    status: "streaming",
    model: null,
  });
  entries.value.push(userEntry, assistantEntry);

  if (!retry) {
    prompt.value = "";
    clearAttachments();
  } else {
    attachmentError.value = null;
  }
  lastFailedMessage.value = null;
  isSubmitting.value = true;
  ariaAnnouncement.value = "Chat request started.";

  const abortController = new AbortController();
  currentAbort.value = abortController;
  const clientMessageId = generateClientMessageId();

  try {
    await api.streamAiChatMessage({
      prompt: userPrompt,
      clientMessageId,
      ...(activeSessionId.value ? { sessionId: activeSessionId.value } : {}),
      ...(selectedModelId.value ? { model: selectedModelId.value } : {}),
      ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}),
      signal: abortController.signal,
      callbacks: {
        onStarted: (event) => {
          if (!activeSessionId.value) {
            activeSessionId.value = event.sessionId;
          }
          if (event.requestId) {
            assistantEntry.requestId = event.requestId;
          }
          if (event.model) {
            assistantEntry.model = event.model;
            selectedModelId.value = event.model;
          }
        },
        onDelta: (event) => {
          assistantEntry.content += event.delta;
        },
        onCompleted: (event) => {
          assistantEntry.status = "done";
          if (event.requestId) {
            assistantEntry.requestId = event.requestId;
          }
          // Surface the token accounting returned at stream completion.
          assistantEntry.usage = event.usage;
          lastFailedMessage.value = null;
          ariaAnnouncement.value = "Chat response completed.";
        },
        onError: (event) => {
          // Preserve already-rendered partial delta content; surface the typed
          // error code, retryability, and request id.
          assistantEntry.status = "failed";
          assistantEntry.retryable = event.retryable;
          assistantEntry.requestId = event.requestId || assistantEntry.requestId;
          const classification = classifyGatewayError(
            new GatewayApiError(event.message, 502, {
              code: event.code,
              requestId: event.requestId,
              retryable: event.retryable,
            }),
          );
          assistantEntry.errorTitle = classification.title;
          assistantEntry.errorMessage = classification.message;
          if (event.retryable) {
            lastFailedMessage.value = { prompt: userPrompt, attachments: sentAttachments, entryId: assistantEntry.id };
          }
          ariaAnnouncement.value = `${classification.title}: ${classification.message}`;
        },
      },
    });

    // A new session may have been created server-side; refresh the session list.
    if (activeSessionId.value) {
      void loadSessions(true);
    }
  } catch (error) {
    const classified = classifyGatewayError(error);
    assistantEntry.status = "failed";
    assistantEntry.errorTitle = classified.title;
    assistantEntry.errorMessage = classified.message;
    if (classified.requestId) {
      assistantEntry.requestId = classified.requestId;
    }
    assistantEntry.retryable = classified.retryable;
    if (classified.retryable) {
      lastFailedMessage.value = { prompt: userPrompt, attachments: sentAttachments, entryId: assistantEntry.id };
    }
    ariaAnnouncement.value = `${classified.title}: ${classified.message}`;
  } finally {
    isSubmitting.value = false;
    currentAbort.value = null;
  }
}

function stopGeneration(): void {
  if (!currentAbort.value) return;
  currentAbort.value.abort("cancelled_by_user");
}

function retryLastFailure(): void {
  if (!lastFailedMessage.value || isSubmitting.value) return;
  void sendMessage(lastFailedMessage.value);
}

// ---- Init ----

onMounted(() => {
  hasGatewayCredential.value = api.hasGatewayCredential();
  void loadSessions(true);
  void loadModels();
});
</script>
