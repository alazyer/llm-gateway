<template>
  <div class="settings-page space-y-6">
    <!-- Hero -->
    <section class="hero-card overflow-hidden rounded-3xl border border-white/70 bg-white/80 p-6 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5 sm:p-8">
      <div class="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div class="mb-3 inline-flex items-center gap-2 rounded-full border border-teal-500/25 bg-teal-500/10 px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-teal-700 dark:border-teal-400/25 dark:bg-teal-400/10 dark:text-teal-300">
            <UIcon name="i-lucide-sliders-horizontal" class="size-3.5" />
            Admin console
          </div>
          <h1 class="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-4xl">Gateway Settings</h1>
          <p class="mt-3 max-w-2xl text-slate-600 dark:text-slate-300">
            Tune request limits, CORS, default routing, and Copilot proxy behavior from the SQLite-backed admin config.
          </p>
        </div>
        <div class="flex flex-col items-start gap-1 lg:items-end">
          <span
            class="status-pill inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold ring-1 transition"
            :class="isDirty
              ? 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/20'
              : 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-500/20'"
          >
            <span class="status-dot" :class="isDirty ? 'status-dot--dirty' : 'status-dot--clean'" />
            {{ isDirty ? 'Unsaved changes' : 'In sync' }}
          </span>
          <p class="text-xs text-slate-500 dark:text-slate-400">
            {{ dirtyCount }} of {{ totalFields }} fields changed
          </p>
        </div>
      </div>
    </section>

    <!-- Loading -->
    <div v-if="loading" class="grid gap-4 md:grid-cols-2">
      <USkeleton v-for="i in 4" :key="i" class="h-64 rounded-3xl" />
    </div>

    <!-- Error -->
    <UAlert
      v-else-if="error"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="Could not load gateway configuration"
      :description="error"
    />

    <!-- Loaded: section-nav + form -->
    <div v-else-if="config" class="grid gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <!-- Sticky section nav -->
      <nav class="settings-nav lg:sticky lg:top-24 lg:self-start">
        <p class="mb-3 px-1 text-xs font-semibold uppercase tracking-[0.18em] text-slate-400 dark:text-slate-500">Sections</p>
        <ul class="space-y-1">
          <li v-for="section in sections" :key="section.id">
            <a
              :href="`#${section.id}`"
              class="nav-link group flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition"
              :class="activeSection === section.id
                ? 'bg-slate-950 text-white shadow-sm dark:bg-white dark:text-slate-950'
                : 'text-slate-600 hover:bg-slate-100 hover:text-slate-950 dark:text-slate-300 dark:hover:bg-white/10 dark:hover:text-white'"
            >
              <UIcon :name="section.icon" class="size-4 shrink-0" />
              <span class="flex-1 font-medium">{{ section.label }}</span>
              <span
                v-if="sectionDirty(section.id)"
                class="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400"
              />
            </a>
          </li>
        </ul>
        <div class="mt-4 rounded-xl border border-amber-500/20 bg-amber-50/60 p-3 dark:border-amber-500/15 dark:bg-amber-500/5">
          <p class="flex items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
            <UIcon name="i-lucide-triangle-alert" class="size-3.5 shrink-0" />
            Restart required
          </p>
          <p class="mt-1 text-xs leading-relaxed text-amber-700/80 dark:text-amber-200/70">
            Gateway-level settings apply on the next gateway restart.
          </p>
        </div>
      </nav>

      <!-- Sections -->
      <UForm :state="editForm" class="settings-form space-y-6" @submit="onSave">
        <!-- Routing & Limits -->
        <section id="routing" class="settings-section scroll-mt-24">
          <div class="section-card rounded-3xl border border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
            <header class="section-head flex items-center gap-3 border-b border-slate-200/70 px-5 py-4 dark:border-white/10">
              <span class="flex size-10 items-center justify-center rounded-2xl bg-teal-500/12 text-teal-600 dark:bg-teal-400/12 dark:text-teal-300">
                <UIcon name="i-lucide-route" class="size-5" />
              </span>
              <div>
                <h2 class="font-semibold text-slate-950 dark:text-white">Routing &amp; Limits</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Default model, timeouts, body size, health probe.</p>
              </div>
            </header>
            <div class="grid gap-4 p-5 sm:grid-cols-2">
              <UFormField label="Default Model" name="default_model" description="Model id used when a request omits one.">
                <UInput v-model="editForm.default_model" placeholder="e.g. glm-5" icon="i-lucide-cpu" />
              </UFormField>
              <UFormField label="Request Timeout" name="request_timeout_ms" description="Max time (ms) for an upstream request.">
                <UInput v-model.number="editForm.request_timeout_ms" type="number" />
              </UFormField>
              <UFormField label="Max Retries" name="max_retries" description="Retry attempts on transient failure.">
                <UInput v-model.number="editForm.max_retries" type="number" />
              </UFormField>
              <UFormField label="Max Body Size" name="max_body_size_kb" description="Largest accepted request body (KB).">
                <UInput v-model.number="editForm.max_body_size_kb" type="number" />
              </UFormField>
              <div class="toggle-row sm:col-span-2">
                <div class="toggle-row__text">
                  <p class="font-medium text-slate-950 dark:text-white">Health probe</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Periodically ping upstreams to verify reachability.</p>
                </div>
                <USwitch v-model="editForm.health_probe_enabled" />
              </div>
            </div>
          </div>
        </section>

        <!-- Security & Auth -->
        <section id="security" class="settings-section scroll-mt-24">
          <div class="section-card rounded-3xl border border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
            <header class="section-head flex items-center gap-3 border-b border-slate-200/70 px-5 py-4 dark:border-white/10">
              <span class="flex size-10 items-center justify-center rounded-2xl bg-indigo-500/12 text-indigo-600 dark:bg-indigo-400/12 dark:text-indigo-300">
                <UIcon name="i-lucide-shield-check" class="size-5" />
              </span>
              <div>
                <h2 class="font-semibold text-slate-950 dark:text-white">Security &amp; Access</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Auth token, CORS, rate limit, workspace mode.</p>
              </div>
            </header>
            <div class="grid gap-4 p-5 sm:grid-cols-2">
              <UFormField label="Gateway Auth Token Env Var" name="gateway_auth_token_env" description="Environment variable holding the bearer token. Empty disables auth." class="sm:col-span-2">
                <UInput v-model="editForm.gateway_auth_token_env" placeholder="e.g. GATEWAY_AUTH_TOKEN (leave empty to disable auth)" icon="i-lucide-key-round" />
              </UFormField>
              <UFormField label="CORS Origin" name="cors_origin" description="Allowed origin for browser requests. * permits any.">
                <UInput v-model="editForm.cors_origin" placeholder="e.g. http://localhost:3000 or *" icon="i-lucide-globe" />
              </UFormField>
              <UFormField label="Rate Limit" name="rate_limit_rpm" description="Requests per minute. 0 disables limiting.">
                <UInput v-model.number="editForm.rate_limit_rpm" type="number" />
              </UFormField>
              <div class="toggle-row">
                <div class="toggle-row__text">
                  <p class="font-medium text-slate-950 dark:text-white">Workspace mode</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Scope model access per workspace.</p>
                </div>
                <USwitch v-model="editForm.workspace_enabled" />
              </div>
            </div>
          </div>
        </section>

        <!-- Copilot Proxy -->
        <section id="copilot-proxy" class="settings-section scroll-mt-24">
          <div class="section-card rounded-3xl border border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
            <header class="section-head flex items-center gap-3 border-b border-slate-200/70 px-5 py-4 dark:border-white/10">
              <span class="flex size-10 items-center justify-center rounded-2xl bg-violet-500/12 text-violet-600 dark:bg-violet-400/12 dark:text-violet-300">
                <UIcon name="i-lucide-radio-tower" class="size-5" />
              </span>
              <div>
                <h2 class="font-semibold text-slate-950 dark:text-white">Copilot Proxy</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Tunnel Copilot traffic through the gateway.</p>
              </div>
              <div class="ml-auto">
                <span
                  class="rounded-full px-2.5 py-0.5 text-[11px] font-semibold ring-1 transition"
                  :class="editForm.copilot_proxy_enabled
                    ? 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-500/20'
                    : 'bg-slate-100 text-slate-500 ring-slate-200 dark:bg-white/5 dark:text-slate-400 dark:ring-white/10'"
                >
                  {{ editForm.copilot_proxy_enabled ? 'Active' : 'Off' }}
                </span>
              </div>
            </header>
            <div class="grid gap-4 p-5 sm:grid-cols-2">
              <div class="toggle-row">
                <div class="toggle-row__text">
                  <p class="font-medium text-slate-950 dark:text-white">Enable proxy</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Expose the Copilot proxy endpoint.</p>
                </div>
                <USwitch v-model="editForm.copilot_proxy_enabled" />
              </div>
              <div class="toggle-row">
                <div class="toggle-row__text">
                  <p class="font-medium text-slate-950 dark:text-white">Require token auth</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Reject proxied requests without a valid token.</p>
                </div>
                <USwitch v-model="editForm.copilot_proxy_require_token_auth" />
              </div>
              <UFormField label="Token TTL (seconds)" name="copilot_proxy_token_ttl_seconds" description="Lifetime of an issued proxy token.">
                <UInput v-model.number="editForm.copilot_proxy_token_ttl_seconds" type="number" />
              </UFormField>
              <UFormField label="Max Inflight / Connection" name="copilot_proxy_max_inflight_per_connection" description="Concurrent requests per upstream connection.">
                <UInput v-model.number="editForm.copilot_proxy_max_inflight_per_connection" type="number" />
              </UFormField>
              <UFormField label="Heartbeat Interval (ms)" name="copilot_proxy_heartbeat_interval_ms" description="How often to send keepalive pings.">
                <UInput v-model.number="editForm.copilot_proxy_heartbeat_interval_ms" type="number" />
              </UFormField>
              <UFormField label="Heartbeat Timeout (ms)" name="copilot_proxy_heartbeat_timeout_ms" description="Fail a connection if no pong arrives.">
                <UInput v-model.number="editForm.copilot_proxy_heartbeat_timeout_ms" type="number" />
              </UFormField>
              <UFormField label="Allowed Prefixes (comma-separated)" name="copilot_proxy_allowed_prefixes" description="Only route model ids starting with these." class="sm:col-span-2">
                <UInput v-model="editForm.copilot_proxy_allowed_prefixes" placeholder="copilot-" icon="i-lucide-filter" />
              </UFormField>
            </div>
          </div>
        </section>

        <!-- Copilot Import -->
        <section id="copilot-import" class="settings-section scroll-mt-24">
          <div class="section-card rounded-3xl border border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5">
            <header class="section-head flex items-center gap-3 border-b border-slate-200/70 px-5 py-4 dark:border-white/10">
              <span class="flex size-10 items-center justify-center rounded-2xl bg-sky-500/12 text-sky-600 dark:bg-sky-400/12 dark:text-sky-300">
                <UIcon name="i-lucide-download-cloud" class="size-5" />
              </span>
              <div>
                <h2 class="font-semibold text-slate-950 dark:text-white">Copilot Import</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Pull Copilot-discovered models into the registry.</p>
              </div>
            </header>
            <div class="grid gap-4 p-5 sm:grid-cols-2">
              <div class="toggle-row sm:col-span-2">
                <div class="toggle-row__text">
                  <p class="font-medium text-slate-950 dark:text-white">Enable import</p>
                  <p class="text-xs text-slate-500 dark:text-slate-400">Run the Copilot model discovery importer.</p>
                </div>
                <USwitch v-model="editForm.copilot_import_enabled" />
              </div>
              <UFormField label="Filter — Include (comma-separated globs)" name="copilot_import_filter_include" description="Import only matching model ids. Empty = all." class="sm:col-span-2">
                <UInput v-model="editForm.copilot_import_filter_include" placeholder="e.g. copilot-,u0047928- (empty = all)" icon="i-lucide-filter-plus" />
              </UFormField>
              <UFormField label="Filter — Exclude (comma-separated globs)" name="copilot_import_filter_exclude" description="Skip matching model ids. Empty = none." class="sm:col-span-2">
                <UInput v-model="editForm.copilot_import_filter_exclude" placeholder="e.g. *-internal (empty = none)" icon="i-lucide-filter-x" />
              </UFormField>
            </div>
          </div>
        </section>

        <!-- Floating save bar -->
        <div class="save-bar sticky bottom-4 z-30 flex items-center justify-between gap-4 rounded-2xl border border-white/70 bg-white/85 px-5 py-3 shadow-lg shadow-slate-950/5 backdrop-blur-lg transition dark:border-white/10 dark:bg-slate-950/85" :class="{ 'save-bar--raised': isDirty }">
          <div class="flex items-center gap-2 text-sm">
            <UIcon
              :name="isDirty ? 'i-lucide-circle-dashed' : 'i-lucide-circle-check'"
              class="size-4"
              :class="isDirty ? 'text-amber-500 dark:text-amber-400' : 'text-emerald-500 dark:text-emerald-400'"
            />
            <span class="text-slate-600 dark:text-slate-300">
              {{ isDirty ? `${dirtyCount} unsaved change${dirtyCount === 1 ? '' : 's'}` : 'All changes saved' }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-lucide-rotate-ccw"
              :disabled="!isDirty || saving"
              @click="resetForm"
            >
              Discard
            </UButton>
            <UButton type="submit" icon="i-lucide-save" :loading="saving" :disabled="!isDirty">
              Save configuration
            </UButton>
            <transition name="saved-flash">
              <span v-if="saved" class="inline-flex items-center gap-1 text-sm font-medium text-emerald-600 dark:text-emerald-400">
                <UIcon name="i-lucide-check" class="size-4" />
                Saved
              </span>
            </transition>
          </div>
        </div>
      </UForm>
    </div>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ middleware: "auth" });

const api = useGatewayApi();

const loading = ref(true);
const saving = ref(false);
const saved = ref(false);
const error = ref("");
const config = ref<Record<string, unknown> | null>(null);

const editForm = reactive({
  default_model: "",
  request_timeout_ms: 30000,
  max_retries: 0,
  max_body_size_kb: 1024,
  health_probe_enabled: false,
  cors_origin: "",
  copilot_proxy_enabled: false,
  copilot_proxy_require_token_auth: true,
  copilot_proxy_token_ttl_seconds: 86400,
  copilot_proxy_heartbeat_interval_ms: 30000,
  copilot_proxy_heartbeat_timeout_ms: 10000,
  copilot_proxy_max_inflight_per_connection: 4,
  copilot_proxy_allowed_prefixes: "copilot-",
  gateway_auth_token_env: "",
  workspace_enabled: false,
  rate_limit_rpm: 0,
  copilot_import_enabled: false,
  copilot_import_filter_include: "",
  copilot_import_filter_exclude: "",
});

// Snapshot of the last-saved form state, used for dirty tracking.
const savedSnapshot = ref<string>("");

const sections = [
  { id: "routing", label: "Routing & Limits", icon: "i-lucide-route" },
  { id: "security", label: "Security & Access", icon: "i-lucide-shield-check" },
  { id: "copilot-proxy", label: "Copilot Proxy", icon: "i-lucide-radio-tower" },
  { id: "copilot-import", label: "Copilot Import", icon: "i-lucide-download-cloud" },
] as const;

const sectionFields: Record<string, (keyof typeof editForm)[]> = {
  routing: ["default_model", "request_timeout_ms", "max_retries", "max_body_size_kb", "health_probe_enabled"],
  security: ["gateway_auth_token_env", "cors_origin", "rate_limit_rpm", "workspace_enabled"],
  "copilot-proxy": [
    "copilot_proxy_enabled",
    "copilot_proxy_require_token_auth",
    "copilot_proxy_token_ttl_seconds",
    "copilot_proxy_max_inflight_per_connection",
    "copilot_proxy_heartbeat_interval_ms",
    "copilot_proxy_heartbeat_timeout_ms",
    "copilot_proxy_allowed_prefixes",
  ],
  "copilot-import": ["copilot_import_enabled", "copilot_import_filter_include", "copilot_import_filter_exclude"],
};

const totalFields = computed(() => Object.values(sectionFields).flat().length);

const dirtyCount = computed(() => {
  if (!savedSnapshot.value) return 0;
  const current = JSON.stringify(editForm);
  const saved = JSON.parse(savedSnapshot.value) as typeof editForm;
  return Object.keys(editForm).reduce((count, key) => {
    const k = key as keyof typeof editForm;
    return editForm[k] === saved[k] ? count : count + 1;
  }, 0);
});

const isDirty = computed(() => dirtyCount.value > 0);

function sectionDirty(sectionId: string): boolean {
  if (!savedSnapshot.value) return false;
  const saved = JSON.parse(savedSnapshot.value) as typeof editForm;
  const fields = sectionFields[sectionId] ?? [];
  return fields.some((field) => editForm[field] !== saved[field]);
}

// Track which section is in view for the sticky nav highlight.
const activeSection = ref<string>("routing");

function onScroll() {
  const offset = 120; // account for sticky header
  for (const section of sections) {
    const el = document.getElementById(section.id);
    if (!el) continue;
    const top = el.getBoundingClientRect().top;
    if (top - offset <= 0) {
      activeSection.value = section.id;
    }
  }
}

onMounted(() => {
  loadConfig();
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
});

onBeforeUnmount(() => {
  window.removeEventListener("scroll", onScroll);
});

async function loadConfig() {
  loading.value = true;
  error.value = "";
  try {
    const res = await api.getDatabase();
    config.value = res.gateway_config as Record<string, unknown>;
    // Populate form from response
    editForm.default_model = String(res.gateway_config.default_model ?? "");
    editForm.request_timeout_ms = Number(res.gateway_config.request_timeout_ms ?? 30000);
    editForm.max_retries = Number(res.gateway_config.max_retries ?? 0);
    editForm.max_body_size_kb = Number(res.gateway_config.max_body_size_kb ?? 1024);
    editForm.health_probe_enabled = !!res.gateway_config.health_probe_enabled;
    editForm.cors_origin = String(res.gateway_config.cors_origin ?? "");
    editForm.copilot_proxy_enabled = !!res.gateway_config.copilot_proxy_enabled;
    editForm.copilot_proxy_require_token_auth = !!res.gateway_config.copilot_proxy_require_token_auth;
    editForm.copilot_proxy_token_ttl_seconds = Number(res.gateway_config.copilot_proxy_token_ttl_seconds ?? 86400);
    editForm.copilot_proxy_heartbeat_interval_ms = Number(res.gateway_config.copilot_proxy_heartbeat_interval_ms ?? 30000);
    editForm.copilot_proxy_heartbeat_timeout_ms = Number(res.gateway_config.copilot_proxy_heartbeat_timeout_ms ?? 10000);
    editForm.copilot_proxy_max_inflight_per_connection = Number(res.gateway_config.copilot_proxy_max_inflight_per_connection ?? 4);
    editForm.copilot_proxy_allowed_prefixes = Array.isArray(res.gateway_config.copilot_proxy_allowed_prefixes)
      ? res.gateway_config.copilot_proxy_allowed_prefixes.join(", ")
      : String(res.gateway_config.copilot_proxy_allowed_prefixes ?? "copilot-");
    editForm.gateway_auth_token_env = String(res.gateway_config.gateway_auth_token_env ?? "");
    editForm.workspace_enabled = !!res.gateway_config.workspace_enabled;
    editForm.rate_limit_rpm = Number(res.gateway_config.rate_limit_rpm ?? 0);
    editForm.copilot_import_enabled = !!res.gateway_config.copilot_import_enabled;
    const filter = res.gateway_config.copilot_import_model_filter ?? {};
    editForm.copilot_import_filter_include = Array.isArray(filter.include) ? filter.include.join(", ") : "";
    editForm.copilot_import_filter_exclude = Array.isArray(filter.exclude) ? filter.exclude.join(", ") : "";
    // Capture a clean snapshot now that the form mirrors the server state.
    savedSnapshot.value = JSON.stringify(editForm);
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : "Unexpected error while loading gateway configuration.";
  } finally {
    loading.value = false;
  }
}

function resetForm() {
  if (!savedSnapshot.value) return;
  const saved = JSON.parse(savedSnapshot.value) as typeof editForm;
  (Object.keys(editForm) as (keyof typeof editForm)[]).forEach((key) => {
    (editForm as Record<string, unknown>)[key] = saved[key];
  });
}

async function onSave() {
  saving.value = true;
  saved.value = false;
  try {
    const payload: Record<string, unknown> = {
      default_model: editForm.default_model || null,
      request_timeout_ms: editForm.request_timeout_ms,
      max_retries: editForm.max_retries,
      max_body_size_kb: editForm.max_body_size_kb,
      health_probe_enabled: editForm.health_probe_enabled,
      cors_origin: editForm.cors_origin || null,
      copilot_proxy_enabled: editForm.copilot_proxy_enabled,
      copilot_proxy_require_token_auth: editForm.copilot_proxy_require_token_auth,
      copilot_proxy_token_ttl_seconds: editForm.copilot_proxy_token_ttl_seconds,
      copilot_proxy_heartbeat_interval_ms: editForm.copilot_proxy_heartbeat_interval_ms,
      copilot_proxy_heartbeat_timeout_ms: editForm.copilot_proxy_heartbeat_timeout_ms,
      copilot_proxy_max_inflight_per_connection: editForm.copilot_proxy_max_inflight_per_connection,
      copilot_proxy_allowed_prefixes: editForm.copilot_proxy_allowed_prefixes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      gateway_auth_token_env: editForm.gateway_auth_token_env.trim() || null,
      workspace_enabled: editForm.workspace_enabled,
      rate_limit_rpm: editForm.rate_limit_rpm,
      copilot_import_enabled: editForm.copilot_import_enabled,
      copilot_import_model_filter: {
        include: editForm.copilot_import_filter_include
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        exclude: editForm.copilot_import_filter_exclude
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      },
    };
    await api.patchGatewayConfig(payload);
    savedSnapshot.value = JSON.stringify(editForm);
    saved.value = true;
    setTimeout(() => { saved.value = false; }, 3000);
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  border-radius: 0.75rem;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(241, 245, 249, 0.55);
  padding: 0.75rem 1rem;
}

.dark .toggle-row {
  border-color: rgba(148, 163, 184, 0.22);
  background: rgba(15, 23, 42, 0.4);
}

.toggle-row__text {
  min-width: 0;
}

/* Sync status pulse on the hero pill. */
.status-dot {
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 9999px;
}

.status-dot--clean {
  background: rgb(16 185 129);
  box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.5);
  animation: pulse-emerald 2.4s infinite;
}

.status-dot--dirty {
  background: rgb(245 158 11);
  box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.55);
  animation: pulse-amber 1.8s infinite;
}

@keyframes pulse-emerald {
  0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.5); }
  70% { box-shadow: 0 0 0 6px rgba(16, 185, 129, 0); }
  100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
}

@keyframes pulse-amber {
  0% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.55); }
  70% { box-shadow: 0 0 0 6px rgba(245, 158, 11, 0); }
  100% { box-shadow: 0 0 0 0 rgba(245, 158, 11, 0); }
}

/* Save bar lifts subtly when there is something to save. */
.save-bar {
  opacity: 0.92;
}

.save-bar--raised {
  opacity: 1;
  border-color: rgba(245, 158, 11, 0.35);
  box-shadow: 0 10px 30px -12px rgba(245, 158, 11, 0.4);
}

.dark .save-bar--raised {
  border-color: rgba(245, 158, 11, 0.3);
}

/* Saved confirmation flash. */
.saved-flash-enter-active,
.saved-flash-leave-active {
  transition: opacity 0.25s ease, transform 0.25s ease;
}

.saved-flash-enter-from,
.saved-flash-leave-to {
  opacity: 0;
  transform: translateY(4px);
}

/* Staggered section entrance. */
.settings-section {
  animation: section-rise 0.5s ease both;
}

.settings-section:nth-child(1) { animation-delay: 0.04s; }
.settings-section:nth-child(2) { animation-delay: 0.1s; }
.settings-section:nth-child(3) { animation-delay: 0.16s; }
.settings-section:nth-child(4) { animation-delay: 0.22s; }

@keyframes section-rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .status-dot--clean,
  .status-dot--dirty {
    animation: none;
  }
  .settings-section {
    animation: none;
  }
}

/* Mobile: stack the section nav above the form, hide it once scrolled past the hero. */
@media (max-width: 1023px) {
  .settings-nav {
    position: relative;
    top: 0;
  }
}
</style>
