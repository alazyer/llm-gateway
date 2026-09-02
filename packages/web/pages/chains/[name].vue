<template>
  <div class="space-y-6">
    <UButton to="/chains" variant="ghost" color="neutral" size="sm" icon="i-lucide-arrow-left" class="inline-flex">
      Back to chains
    </UButton>

    <!-- Loading -->
    <div v-if="loading" class="space-y-4">
      <USkeleton class="h-48 rounded-3xl" />
      <div class="grid gap-4 md:grid-cols-3">
        <USkeleton v-for="i in 3" :key="i" class="h-32 rounded-3xl" />
      </div>
      <USkeleton class="h-80 rounded-3xl" />
    </div>

    <template v-else-if="chain">
      <!-- Hero -->
      <section class="overflow-hidden rounded-3xl border border-white/70 bg-white/80 p-6 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5 sm:p-8">
        <div class="flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
          <div class="min-w-0">
            <div class="mb-3 flex flex-wrap items-center gap-2">
              <span class="status-badge" :class="statusBadgeClass(chain.status)">{{ chain.status }}</span>
              <span class="inline-flex items-center gap-1.5 rounded-full border border-slate-200/80 bg-slate-50/80 px-3 py-1 text-xs font-medium text-slate-500 dark:border-white/10 dark:bg-white/5 dark:text-slate-400">
                <UIcon name="i-lucide-route" class="size-3.5" />
                Fallback chain
              </span>
            </div>
            <h1 class="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-4xl">
              {{ chainName }}
            </h1>
            <p class="mt-3 max-w-3xl text-slate-600 dark:text-slate-300">
              {{ chain.status_reason || 'Ordered fallback routing across configured upstream models.' }}
            </p>
            <div class="mt-5 flex min-w-0 flex-col gap-2 rounded-2xl border border-slate-200/80 bg-slate-50/80 p-4 dark:border-white/10 dark:bg-white/5">
              <div class="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
                <UIcon name="i-lucide-layers" class="size-4" />
                Model membership
              </div>
              <p class="text-sm font-medium text-slate-900 dark:text-white">
                <span class="tabular-nums text-emerald-600 dark:text-emerald-400">{{ chain.active_models }}</span>
                <span class="text-slate-400 dark:text-slate-500"> / {{ chain.total_models }} active</span>
              </p>
              <p v-if="chain.updated_at" class="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                <UIcon name="i-lucide-clock-3" class="size-3.5" />
                Last modified {{ formatTimestamp(chain.updated_at) }}
              </p>
            </div>
          </div>
        </div>
      </section>

      <!-- Stat tiles -->
      <div class="grid gap-4 md:grid-cols-3">
        <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
          <div class="flex items-start justify-between gap-4">
            <div>
              <p class="text-sm text-slate-500 dark:text-slate-400">Timeout</p>
              <p class="font-display mt-2 text-2xl font-bold tabular-nums text-slate-950 dark:text-white">{{ chain.timeout_ms }}<span class="text-sm font-normal text-slate-400 dark:text-slate-500"> ms</span></p>
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Per-request ceiling</p>
            </div>
            <div class="rounded-2xl bg-blue-500/10 p-3 text-blue-500">
              <UIcon name="i-lucide-timer" class="size-5" />
            </div>
          </div>
        </UCard>
        <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
          <div class="flex items-start justify-between gap-4">
            <div>
              <p class="text-sm text-slate-500 dark:text-slate-400">Max retries</p>
              <p class="font-display mt-2 text-2xl font-bold tabular-nums text-slate-950 dark:text-white">{{ chain.max_retries }}</p>
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Per-step attempts</p>
            </div>
            <div class="rounded-2xl bg-teal-500/10 p-3 text-teal-500">
              <UIcon name="i-lucide-refresh-cw" class="size-5" />
            </div>
          </div>
        </UCard>
        <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
          <div class="flex items-start justify-between gap-4">
            <div>
              <p class="text-sm text-slate-500 dark:text-slate-400">Chain timeout</p>
              <p class="font-display mt-2 text-2xl font-bold tabular-nums text-slate-950 dark:text-white">{{ chain.chain_timeout_ms ?? '—' }}<span v-if="chain.chain_timeout_ms" class="text-sm font-normal text-slate-400 dark:text-slate-500"> ms</span></p>
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">Whole-chain ceiling</p>
            </div>
            <div class="rounded-2xl bg-indigo-500/10 p-3 text-indigo-500">
              <UIcon name="i-lucide-hourglass" class="size-5" />
            </div>
          </div>
        </UCard>
      </div>

      <!-- Model membership editor -->
      <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
        <template #header>
          <div class="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 class="font-display font-semibold text-slate-950 dark:text-white">Model membership</h2>
              <p class="text-sm text-slate-500 dark:text-slate-400">Drag rows to reorder. Remove models or append new ones.</p>
            </div>
            <span v-if="membershipDirty" class="status-badge status-badge--warning">Unsaved</span>
          </div>
        </template>

        <div class="space-y-2">
          <div
            v-for="(m, idx) in editableModels"
            :key="m.model_name + idx"
            class="chain-row group flex items-center gap-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3 transition hover:border-slate-300 hover:bg-slate-50 dark:border-white/10 dark:bg-white/5 dark:hover:border-white/20 dark:hover:bg-white/10"
            draggable="true"
            @dragstart="onDragStart(idx, $event)"
            @dragover.prevent
            @drop="onDrop(idx)"
          >
            <UIcon name="i-lucide-grip-vertical" class="size-4 shrink-0 cursor-grab text-slate-400 dark:text-slate-500" />
            <span class="font-display w-6 shrink-0 text-right text-sm font-semibold tabular-nums text-slate-400 dark:text-slate-500">{{ idx + 1 }}</span>
            <span class="status-badge shrink-0" :class="statusBadgeClass(m.status)">{{ m.status }}</span>
            <span class="min-w-0 flex-1 truncate text-sm font-medium text-slate-900 dark:text-white">{{ m.model_name }}</span>
            <div class="flex shrink-0 items-center gap-2">
              <label class="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                <UIcon name="i-lucide-timer" class="size-3.5" />
                <UInput
                  v-model.number="m.timeout_ms"
                  type="number"
                  :name="`model-${idx}-timeout-ms`"
                  :aria-label="`${m.model_name} timeout in milliseconds`"
                  placeholder="Timeout"
                  size="xs"
                  class="w-24"
                />
              </label>
              <label class="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                <UIcon name="i-lucide-refresh-cw" class="size-3.5" />
                <UInput
                  v-model.number="m.max_retries"
                  type="number"
                  :name="`model-${idx}-max-retries`"
                  :aria-label="`${m.model_name} max retries`"
                  placeholder="Retries"
                  size="xs"
                  class="w-20"
                />
              </label>
              <UButton
                icon="i-lucide-x"
                size="xs"
                variant="ghost"
                color="error"
                :aria-label="`Remove ${m.model_name} from chain`"
                @click="removeModel(idx)"
              />
            </div>
          </div>

          <!-- Add model row -->
          <div class="flex items-center gap-2 rounded-2xl border border-dashed border-slate-300 bg-transparent p-3 dark:border-white/15">
            <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-slate-400 dark:text-slate-500" />
            <USelect
              v-model="addModelName"
              :items="availableModels"
              placeholder="Add model…"
              size="sm"
              class="flex-1"
            />
            <UButton size="xs" icon="i-lucide-plus" :disabled="!addModelName" @click="addModel">Add</UButton>
          </div>
        </div>

        <div class="mt-4 flex justify-end gap-2">
          <UButton variant="ghost" color="neutral" icon="i-lucide-rotate-ccw" :disabled="!membershipDirty || saving" @click="resetModels">Reset</UButton>
          <UButton icon="i-lucide-save" :loading="saving" :disabled="!membershipDirty" @click="saveModels">Save membership</UButton>
        </div>
      </UCard>

      <!-- Chain config edit -->
      <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
        <template #header>
          <div class="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 class="font-display font-semibold text-slate-950 dark:text-white">Chain config</h2>
              <p class="text-sm text-slate-500 dark:text-slate-400">Tune timeout and retry behavior for the whole chain.</p>
            </div>
            <span v-if="configDirty" class="status-badge status-badge--warning">Unsaved</span>
          </div>
        </template>
        <UForm :state="editForm" class="grid gap-4 sm:grid-cols-3" @submit="onUpdateConfig">
          <UFormField label="Timeout (ms)" name="timeout_ms">
            <UInput v-model.number="editForm.timeout_ms" type="number" icon="i-lucide-timer" />
          </UFormField>
          <UFormField label="Max Retries" name="max_retries">
            <UInput v-model.number="editForm.max_retries" type="number" icon="i-lucide-refresh-cw" />
          </UFormField>
          <UFormField label="Chain Timeout (ms)" name="chain_timeout_ms">
            <UInput v-model.number="editForm.chain_timeout_ms" type="number" placeholder="Leave empty for null" icon="i-lucide-hourglass" />
          </UFormField>
          <div class="flex justify-end gap-2 sm:col-span-3">
            <UButton type="submit" icon="i-lucide-save" :loading="savingConfig" :disabled="!configDirty">Save config</UButton>
          </div>
        </UForm>
      </UCard>
    </template>

    <UAlert
      v-else
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="Could not load chain"
      description="The chain may have been removed or is unreachable."
    />
  </div>
</template>

<script setup lang="ts">
definePageMeta({ middleware: "auth" });

const route = useRoute();
const api = useGatewayApi();
const chainName = route.params.name as string;

const loading = ref(true);
const saving = ref(false);
const savingConfig = ref(false);

interface ChainModel {
  position: number;
  model_name: string;
  timeout_ms: number | null;
  max_retries: number | null;
  status: string;
}

const chain = ref<{
  name: string;
  status: string;
  status_reason: string | null;
  status_changed_at: number | null;
  active_models: number;
  total_models: number;
  timeout_ms: number;
  max_retries: number;
  chain_timeout_ms: number | null;
  models: ChainModel[];
  updated_at: number;
} | null>(null);

const editableModels = ref<ChainModel[]>([]);
const savedModelsSnapshot = ref<string>("");
const addModelName = ref("");

const editForm = reactive({
  timeout_ms: 30000,
  max_retries: 0,
  chain_timeout_ms: null as number | null,
});
const savedConfigSnapshot = ref<string>("");

const dragIdx = ref<number | null>(null);

const allModelNames = ref<string[]>([]);

// Map a status string to a status-badge tone class. Unknown/empty values
// resolve to neutral so we never render a bare word.
function statusBadgeClass(status: string): string {
  const s = (status || "").toLowerCase();
  if (["active", "ok"].includes(s)) return "status-badge--active";
  if (["inactive", "error", "failed"].includes(s)) return "status-badge--inactive";
  if (["degraded", "warning"].includes(s)) return "status-badge--degraded";
  return "status-badge--unknown";
}

function formatTimestamp(ts: number | null): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

async function fetchModelNames() {
  try {
    const res = await api.listModels();
    allModelNames.value = res.models.map((m) => m.name);
  } catch {
    // Silently ignore — dropdown will just be empty
  }
}

const availableModels = computed(() => {
  const used = new Set(editableModels.value.map((m) => m.model_name));
  return allModelNames.value.filter((name) => !used.has(name));
});

// Dirty tracking — compares the working copies against snapshots captured
// when the chain was loaded or last saved. Drives the "Unsaved" badge and
// the disabled state of each Save button.
const membershipDirty = computed(() => {
  if (!savedModelsSnapshot.value) return false;
  return JSON.stringify(editableModels.value) !== savedModelsSnapshot.value;
});

const configDirty = computed(() => {
  if (!savedConfigSnapshot.value) return false;
  return JSON.stringify({
    timeout_ms: editForm.timeout_ms,
    max_retries: editForm.max_retries,
    chain_timeout_ms: editForm.chain_timeout_ms,
  }) !== savedConfigSnapshot.value;
});

async function loadChain() {
  loading.value = true;
  try {
    const res = await api.getChain(chainName);
    chain.value = res.chain;
    resetModels();
    editForm.timeout_ms = res.chain.timeout_ms;
    editForm.max_retries = res.chain.max_retries;
    editForm.chain_timeout_ms = res.chain.chain_timeout_ms;
    savedConfigSnapshot.value = JSON.stringify({
      timeout_ms: editForm.timeout_ms,
      max_retries: editForm.max_retries,
      chain_timeout_ms: editForm.chain_timeout_ms,
    });
  } finally {
    loading.value = false;
  }
}

function resetModels() {
  if (chain.value) {
    editableModels.value = chain.value.models.map((m) => ({ ...m }));
    savedModelsSnapshot.value = JSON.stringify(editableModels.value);
  }
}

function removeModel(idx: number) {
  editableModels.value.splice(idx, 1);
}

function addModel() {
  if (!addModelName.value) return;
  editableModels.value.push({
    position: editableModels.value.length,
    model_name: addModelName.value,
    timeout_ms: null,
    max_retries: null,
    status: "unknown",
  });
  addModelName.value = "";
}

function onDragStart(idx: number, event: DragEvent) {
  dragIdx.value = idx;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
  }
}

function onDrop(targetIdx: number) {
  if (dragIdx.value === null || dragIdx.value === targetIdx) return;
  const item = editableModels.value.splice(dragIdx.value, 1)[0]!;
  editableModels.value.splice(targetIdx, 0, item);
  // Re-number positions
  editableModels.value.forEach((m, i) => {
    m.position = i;
  });
  dragIdx.value = null;
}

async function saveModels() {
  saving.value = true;
  try {
    await api.updateChain(chainName, {
      models: editableModels.value.map((m, idx) => ({
        model_name: m.model_name,
        timeout_ms: m.timeout_ms,
        max_retries: m.max_retries,
      })),
    });
    await loadChain();
  } finally {
    saving.value = false;
  }
}

async function onUpdateConfig() {
  savingConfig.value = true;
  try {
    await api.updateChain(chainName, {
      timeout_ms: editForm.timeout_ms,
      max_retries: editForm.max_retries,
      chain_timeout_ms: editForm.chain_timeout_ms,
    });
    await loadChain();
  } finally {
    savingConfig.value = false;
  }
}

onMounted(() => {
  loadChain();
  fetchModelNames();
});
</script>
