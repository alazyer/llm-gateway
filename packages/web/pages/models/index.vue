<template>
  <div class="space-y-6">
    <section class="rounded-3xl border border-white/70 bg-white/80 p-6 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5">
      <div class="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 class="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white">Models</h1>
          <p class="mt-2 max-w-2xl text-slate-600 dark:text-slate-300">
            Manage upstream model routes, capabilities, and activation status.
          </p>
        </div>
        <UButton icon="i-lucide-plus" size="lg" @click="showCreate = true">Add Model</UButton>
      </div>
    </section>

    <UCard class="border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
      <div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 class="font-semibold text-slate-950 dark:text-white">Configured upstreams</h2>
          <p class="text-sm text-slate-500 dark:text-slate-400">Filter by status or source, then click a row for details.</p>
        </div>

        <div class="flex flex-wrap gap-2">
          <USelect
            v-model="filterStatus"
            placeholder="All statuses"
            :items="['active', 'inactive']"
            class="w-40"
            @change="loadModels"
          />
          <USelect
            v-model="filterSource"
            placeholder="All sources"
            :items="['static', 'copilot-proxy']"
            class="w-44"
            @change="loadModels"
          />
          <UButton variant="ghost" size="sm" icon="i-lucide-x" v-if="filterStatus || filterSource" @click="clearFilters">
            Clear
          </UButton>
        </div>
      </div>

      <div v-if="loading" class="space-y-3">
        <USkeleton v-for="i in 5" :key="i" class="h-12 rounded-xl" />
      </div>

      <UAlert
        v-else-if="error"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        title="Could not load models"
        :description="error"
      />

      <UAlert
        v-else-if="models.length === 0"
        color="neutral"
        variant="subtle"
        icon="i-lucide-inbox"
        title="No models found"
        description="Create a model or adjust the filters to see configured upstreams."
      />

      <UTable v-else :data="models" :columns="columns" :on-select="onSelect">
        <template #status-cell="{ row }">
          <div class="flex flex-col gap-1">
            <span class="status-badge" :class="statusBadgeClass(row.original.status)">{{ row.original.status }}</span>
            <span v-if="row.original.status_changed_at" class="text-xs text-slate-400 dark:text-slate-500">{{ formatRelative(row.original.status_changed_at) }}</span>
          </div>
        </template>
        <template #capabilities-cell="{ row }">
          <div class="flex flex-wrap gap-1">
            <span
              v-for="chip in capabilityChips(row.original)"
              :key="chip.label"
              class="cap-chip"
              :class="chip.tone"
            >{{ chip.label }}</span>
            <span v-if="capabilityChips(row.original).length === 0" class="text-xs text-slate-400 dark:text-slate-500">text only</span>
          </div>
        </template>
        <template #actions-cell="{ row }">
          <div class="flex justify-end gap-1">
            <UButton
              v-if="row.original.status === 'inactive'"
              size="xs"
              color="success"
              variant="ghost"
              @click.stop="activateModel(row.original.name)"
            >Activate</UButton>
            <UButton
              v-if="row.original.status === 'active'"
              size="xs"
              color="error"
              variant="ghost"
              @click.stop="deactivateModel(row.original.name)"
            >Deactivate</UButton>
            <UButton
              size="xs"
              color="error"
              variant="ghost"
              icon="i-lucide-trash-2"
              :aria-label="`Delete ${row.original.name}`"
              @click.stop="confirmDelete(row.original.name)"
            />
          </div>
        </template>
      </UTable>
    </UCard>

    <!-- Create model modal -->
    <UModal v-if="showCreate" v-model:open="showCreate" unmount-on-hide>
      <template #content>
        <UCard>
          <template #header>
            <h2 class="font-semibold">Add Model</h2>
          </template>
          <UForm :state="createForm" @submit="onCreate">
            <UFormField label="Name" name="name" required>
              <UInput v-model="createForm.name" icon="i-lucide-tag" />
            </UFormField>
            <UFormField label="Upstream Model" name="upstream_model" required class="mt-3">
              <UInput v-model="createForm.upstream_model" icon="i-lucide-cpu" />
            </UFormField>
            <UFormField label="Base URL" name="base_url" required class="mt-3">
              <UInput v-model="createForm.base_url" placeholder="https://api.example.com" icon="i-lucide-link" />
            </UFormField>
            <div class="mt-3 grid gap-3 sm:grid-cols-2">
              <UFormField label="API Key Env Var" name="api_key_env" required>
                <UInput v-model="createForm.api_key_env" placeholder="MY_API_KEY" icon="i-lucide-key-round" />
              </UFormField>
              <UFormField label="Owned By" name="owned_by">
                <UInput v-model="createForm.owned_by" placeholder="llm-gateway" icon="i-lucide-building-2" />
              </UFormField>
            </div>
            <div class="mt-4 grid gap-4 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-white/10 dark:bg-white/5 sm:grid-cols-2">
              <UFormField label="Supports Tools" name="supports_tools">
                <USwitch v-model="createForm.supports_tools" />
              </UFormField>
              <UFormField label="Supports Streaming" name="supports_streaming">
                <USwitch v-model="createForm.supports_streaming" />
              </UFormField>
              <UFormField label="Input Modalities" name="input_modalities" hint="text is always included">
                <USelectMenu
                  v-model="createForm.input_modalities"
                  multiple
                  :items="inputModalityOptions"
                  value-key="value"
                  class="w-full"
                />
              </UFormField>
              <UFormField label="Output Modalities" name="output_modalities" hint="text is always included">
                <USelectMenu
                  v-model="createForm.output_modalities"
                  multiple
                  :items="outputModalityOptions"
                  value-key="value"
                  class="w-full"
                />
              </UFormField>
            </div>
            <div class="mt-4 flex justify-end gap-2">
              <UButton type="button" variant="ghost" @click="showCreate = false">Cancel</UButton>
              <UButton type="submit" icon="i-lucide-plus" :loading="creating">Create</UButton>
            </div>
          </UForm>
        </UCard>
      </template>
    </UModal>

    <!-- Delete confirmation modal -->
    <UModal v-if="showDelete" v-model:open="showDelete" unmount-on-hide>
      <template #content>
        <UCard>
          <template #header>
            <h2 class="font-semibold">Delete Model</h2>
          </template>
          <p>Are you sure you want to delete model <strong>{{ deleteTarget }}</strong>?</p>
          <UAlert
            v-if="deleteAffected.length"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            class="mt-3"
            :description="`Affected chains: ${deleteAffected.join(', ')}`"
          />
          <div class="mt-4 flex justify-end gap-2">
            <UButton type="button" variant="ghost" @click="showDelete = false">Cancel</UButton>
            <UButton type="button" color="error" :loading="deleting" @click="onDelete">Delete</UButton>
          </div>
        </UCard>
      </template>
    </UModal>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ middleware: "auth" });

const api = useGatewayApi();

const loading = ref(true);
const error = ref("");
const models = ref<Array<{
  name: string;
  upstream_model: string;
  base_url: string;
  owned_by: string;
  status: string;
  status_reason: string | null;
  status_changed_at: number | null;
  supports_tools: boolean;
  supports_streaming: boolean;
  input_modalities: string[];
  output_modalities: string[];
}>>([]);

const inputModalityOptions = [
  { label: "Text", value: "text" },
  { label: "Image", value: "image" },
  { label: "Audio", value: "audio" },
  { label: "Video", value: "video" },
];

const outputModalityOptions = [
  { label: "Text", value: "text" },
  { label: "Image", value: "image" },
];

const filterStatus = ref("");
const filterSource = ref("");

const columns = [
  { accessorKey: "name", header: "Name" },
  { accessorKey: "upstream_model", header: "Upstream" },
  { accessorKey: "status", header: "Status" },
  { id: "capabilities", header: "Capabilities" },
  { accessorKey: "owned_by", header: "Owner" },
  { id: "actions", header: "" },
];

// Map a status string to a status-badge tone class (shared in main.css).
function statusBadgeClass(status: string): string {
  const s = (status || "").toLowerCase();
  if (["active", "ok"].includes(s)) return "status-badge--active";
  if (["inactive", "error", "failed"].includes(s)) return "status-badge--inactive";
  if (["degraded", "warning"].includes(s)) return "status-badge--degraded";
  return "status-badge--unknown";
}

function formatRelative(ts: number | null): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Build the capability chips for a model row: tools / stream / vision / audio.
function capabilityChips(model: { supports_tools: boolean; supports_streaming: boolean; input_modalities: string[]; output_modalities: string[] }): { label: string; tone: string }[] {
  const chips: { label: string; tone: string }[] = [];
  if (model.supports_tools) chips.push({ label: "tools", tone: "cap-tools" });
  if (model.supports_streaming) chips.push({ label: "stream", tone: "cap-stream" });
  const nonTextIn = model.input_modalities.filter((m) => m !== "text");
  const nonTextOut = model.output_modalities.filter((m) => m !== "text");
  for (const m of nonTextIn) chips.push({ label: `${m} in`, tone: "cap-vision" });
  for (const m of nonTextOut) chips.push({ label: `${m} out`, tone: "cap-vision" });
  return chips;
}

// Create form
const showCreate = ref(false);
const creating = ref(false);
const createForm = reactive({
  name: "",
  upstream_model: "",
  base_url: "",
  api_key_env: "",
  owned_by: "llm-gateway",
  supports_tools: true,
  supports_streaming: true,
  input_modalities: ["text"] as string[],
  output_modalities: ["text"] as string[],
});

// Delete confirmation
const showDelete = ref(false);
const deleteTarget = ref("");
const deleteAffected = ref<string[]>([]);
const deleting = ref(false);

async function loadModels() {
  loading.value = true;
  error.value = "";
  try {
    const filters: { status?: string; source?: string } = {};
    if (filterStatus.value) filters.status = filterStatus.value;
    if (filterSource.value) filters.source = filterSource.value;
    const res = await api.listModels(filters);
    models.value = res.models;
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : "Unexpected error while loading models.";
  } finally {
    loading.value = false;
  }
}

function clearFilters() {
  filterStatus.value = "";
  filterSource.value = "";
  loadModels();
}

function onSelect(_event: Event, row: { original: { name: string } }) {
  navigateTo(`/models/${row.original.name}`);
}

async function activateModel(name: string) {
  await api.activateModel(name);
  await loadModels();
}

async function deactivateModel(name: string) {
  await api.deactivateModel(name);
  await loadModels();
}

function confirmDelete(name: string) {
  deleteTarget.value = name;
  deleteAffected.value = [];
  showDelete.value = true;
}

async function onDelete() {
  deleting.value = true;
  try {
    const res = await api.deleteModel(deleteTarget.value);
    deleteAffected.value = res.affected_chains;
    showDelete.value = false;
    await loadModels();
  } finally {
    deleting.value = false;
  }
}

async function onCreate() {
  creating.value = true;
  try {
    await api.createModel({
      name: createForm.name,
      upstream_model: createForm.upstream_model,
      base_url: createForm.base_url,
      api_key_env: createForm.api_key_env,
      owned_by: createForm.owned_by || undefined,
      supports_tools: createForm.supports_tools,
      supports_streaming: createForm.supports_streaming,
      input_modalities: createForm.input_modalities,
      output_modalities: createForm.output_modalities,
    });
    showCreate.value = false;
    // Reset form
    createForm.name = "";
    createForm.upstream_model = "";
    createForm.base_url = "";
    createForm.api_key_env = "";
    createForm.owned_by = "llm-gateway";
    createForm.supports_tools = true;
    createForm.supports_streaming = true;
    createForm.input_modalities = ["text"];
    createForm.output_modalities = ["text"];
    await loadModels();
  } finally {
    creating.value = false;
  }
}

onMounted(() => loadModels());
</script>
