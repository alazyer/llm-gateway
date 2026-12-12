<template>
  <div class="space-y-8">
    <section class="overflow-hidden rounded-3xl border border-white/70 bg-white/80 p-6 shadow-xl shadow-slate-950/5 backdrop-blur dark:border-white/10 dark:bg-white/5 sm:p-8">
      <div class="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 class="font-display text-3xl font-bold tracking-tight text-slate-950 dark:text-white sm:text-4xl">Gateway Status</h1>
          <p class="mt-3 max-w-2xl text-slate-600 dark:text-slate-300">
            Monitor model availability, chain resilience, and the default routing posture from one place.
          </p>
        </div>
        <div class="flex flex-wrap gap-3">
          <UButton to="/models" icon="i-lucide-boxes" color="neutral" variant="subtle">Manage models</UButton>
          <UButton to="/chains" icon="i-lucide-route" color="primary">Review chains</UButton>
        </div>
      </div>
    </section>

    <div v-if="loading" class="grid gap-4 md:grid-cols-3">
      <USkeleton v-for="i in 3" :key="i" class="h-36 rounded-3xl" />
    </div>

    <UAlert
      v-else-if="error"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="Could not load gateway status"
      :description="error"
    />

    <template v-else-if="status">
      <div class="grid gap-4 md:grid-cols-3">
        <UCard v-for="(card, i) in summaryCards" :key="card.label" class="rise border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5" :style="{ animationDelay: `${i * 0.06}s` }">
          <div class="flex items-start justify-between gap-4">
            <div>
              <p class="text-sm text-slate-500 dark:text-slate-400">{{ card.label }}</p>
              <p v-if="card.isBadge" class="mt-2">
                <span class="status-badge" :class="card.badgeClass">{{ card.value }}</span>
              </p>
              <p v-else class="font-display mt-2 text-3xl font-bold text-slate-950 dark:text-white">{{ card.value }}</p>
              <p class="mt-2 text-sm text-slate-500 dark:text-slate-400">{{ card.caption }}</p>
            </div>
            <div :class="card.iconClass">
              <UIcon :name="card.icon" class="size-5" />
            </div>
          </div>
        </UCard>
      </div>

      <!-- Needs attention — surfaces the specific degraded chains / inactive
           default model by name, so the dashboard is a launchpad, not a dead end. -->
      <UCard
        v-if="needsAttention.length"
        class="rise border-amber-500/30 bg-amber-50/60 shadow-sm backdrop-blur dark:border-amber-500/20 dark:bg-amber-500/5"
        style="animation-delay: 0.18s"
      >
        <template #header>
          <div class="flex items-center gap-2">
            <span class="flex size-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-300">
              <UIcon name="i-lucide-triangle-alert" class="size-4" />
            </span>
            <div>
              <h2 class="font-display font-semibold text-slate-950 dark:text-white">Needs attention</h2>
              <p class="text-sm text-slate-500 dark:text-slate-400">{{ needsAttention.length }} item{{ needsAttention.length === 1 ? "" : "s" }} require a look.</p>
            </div>
          </div>
        </template>
        <ul class="space-y-2">
          <li v-for="item in needsAttention" :key="item.key">
            <NuxtLink
              v-if="item.to"
              :to="item.to"
              class="group flex items-start gap-3 rounded-2xl border border-amber-500/20 bg-white/70 p-3 transition hover:border-amber-500/40 hover:bg-amber-50 dark:border-amber-500/15 dark:bg-white/5 dark:hover:bg-amber-500/10"
            >
              <UIcon
                :name="item.severity === 'error' ? 'i-lucide-circle-alert' : 'i-lucide-triangle-alert'"
                class="mt-0.5 size-4 shrink-0"
                :class="item.severity === 'error' ? 'text-rose-500 dark:text-rose-400' : 'text-amber-500 dark:text-amber-400'"
              />
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-slate-950 dark:text-white">{{ item.label }}</p>
                <p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{{ item.detail }}</p>
              </div>
              <UIcon name="i-lucide-arrow-right" class="mt-0.5 size-4 shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-slate-600 dark:group-hover:text-slate-200" />
            </NuxtLink>
            <div v-else class="flex items-start gap-3 rounded-2xl border border-amber-500/20 bg-white/70 p-3 dark:border-amber-500/15 dark:bg-white/5">
              <UIcon
                :name="item.severity === 'error' ? 'i-lucide-circle-alert' : 'i-lucide-triangle-alert'"
                class="mt-0.5 size-4 shrink-0"
                :class="item.severity === 'error' ? 'text-rose-500 dark:text-rose-400' : 'text-amber-500 dark:text-amber-400'"
              />
              <div class="min-w-0 flex-1">
                <p class="text-sm font-medium text-slate-950 dark:text-white">{{ item.label }}</p>
                <p class="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{{ item.detail }}</p>
              </div>
            </div>
          </li>
        </ul>
      </UCard>

      <div class="grid gap-4 lg:grid-cols-2">
        <UCard class="rise border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5" style="animation-delay: 0.2s">
          <template #header>
            <div class="flex items-center justify-between">
              <div>
                <h2 class="font-display font-semibold text-slate-950 dark:text-white">Model fleet</h2>
                <p class="text-sm text-slate-500 dark:text-slate-400">Configured upstream model health.</p>
              </div>
              <UButton to="/models" variant="ghost" size="sm" trailing-icon="i-lucide-arrow-right">View all</UButton>
            </div>
          </template>
          <div class="grid grid-cols-3 gap-3">
            <MetricTile label="Total" :value="status.models.total" />
            <MetricTile label="Active" :value="status.models.active" tone="success" />
            <MetricTile label="Inactive" :value="status.models.inactive" tone="error" />
          </div>
        </UCard>

        <UCard class="rise border-white/70 bg-white/80 shadow-sm backdrop-blur dark:border-white/10 dark:bg-white/5" style="animation-delay: 0.26s">
          <template #header>
            <div class="flex items-center justify-between">
              <div>
                <h2 class="font-display font-semibold text-slate-950 dark:text-white">Fallback chains</h2>
                <p class="text-sm text-slate-500 dark:text-slate-400">Routing resilience across ordered model chains.</p>
              </div>
              <UButton to="/chains" variant="ghost" size="sm" trailing-icon="i-lucide-arrow-right">View all</UButton>
            </div>
          </template>
          <div class="grid grid-cols-4 gap-3">
            <MetricTile label="Total" :value="status.chains.total" />
            <MetricTile label="Active" :value="status.chains.active" tone="success" />
            <MetricTile label="Degraded" :value="status.chains.degraded" tone="warning" />
            <MetricTile label="Inactive" :value="status.chains.inactive" tone="error" />
          </div>
        </UCard>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
definePageMeta({ middleware: "auth" });

const api = useGatewayApi();
const loading = ref(true);
const error = ref("");

const status = ref<{
  status: string;
  models: { total: number; active: number; inactive: number };
  chains: { total: number; active: number; degraded: number; inactive: number };
  default_model: string | null;
  uptime_seconds: number;
} | null>(null);

// Lightweight fetch of chains + models so the dashboard can name the specific
// things that need attention (degraded chains, an inactive default model),
// rather than only showing aggregate counts.
const chains = ref<Array<{ name: string; status: string; status_reason: string | null; active_models: number; total_models: number }>>([]);
const modelStatuses = ref<Array<{ name: string; status: string }>>([]);

const degradedChains = computed(() => chains.value.filter((c) => c.status === "degraded" || c.status === "inactive"));

const defaultModelInactive = computed(() => {
  const dm = status.value?.default_model;
  if (!dm) return false;
  return modelStatuses.value.some((m) => m.name === dm && m.status !== "active");
});

const needsAttention = computed(() => {
  const items: Array<{ key: string; severity: "warning" | "error"; label: string; detail: string; to?: string }> = [];
  if (defaultModelInactive.value && status.value?.default_model) {
    items.push({
      key: "default-model",
      severity: "error",
      label: "Default model inactive",
      detail: `“${status.value.default_model}” is not active — requests with no model specified will fail.`,
      to: `/models/${status.value.default_model}`,
    });
  }
  for (const chain of degradedChains.value) {
    items.push({
      key: `chain-${chain.name}`,
      severity: chain.status === "inactive" ? "error" : "warning",
      label: `Chain “${chain.name}” ${chain.status}`,
      detail: chain.status_reason || `${chain.active_models} of ${chain.total_models} models active.`,
      to: `/chains/${chain.name}`,
    });
  }
  return items;
});

const summaryCards = computed(() => {
  if (!status.value) return [];
  const healthy = status.value.status === "ok";
  return [
    {
      label: "Uptime",
      value: formatUptime(status.value.uptime_seconds),
      caption: "Current gateway process",
      icon: "i-lucide-timer",
      iconClass: "rounded-2xl bg-blue-500/10 p-3 text-blue-500",
      isBadge: false,
    },
    {
      label: "Default model",
      value: status.value.default_model || "Not set",
      caption: "Primary route target",
      icon: "i-lucide-badge-check",
      iconClass: "rounded-2xl bg-teal-500/10 p-3 text-teal-500",
      isBadge: false,
    },
    {
      label: "Availability",
      value: healthy ? "Healthy" : "Attention",
      caption: `${status.value.models.active} active models · ${status.value.chains.active} active chains`,
      icon: healthy ? "i-lucide-heart-pulse" : "i-lucide-triangle-alert",
      iconClass: healthy
        ? "rounded-2xl bg-emerald-500/10 p-3 text-emerald-500"
        : "rounded-2xl bg-amber-500/10 p-3 text-amber-500",
      isBadge: true,
      badgeClass: healthy ? "status-badge--active" : "status-badge--degraded",
    },
  ];
});

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hrs = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

onMounted(async () => {
  try {
    status.value = await api.getStatus();
    // Fetch chains + model statuses in parallel — best-effort; a failure here
    // shouldn't fail the whole dashboard (the aggregate counts still render).
    const [chainRes, modelRes] = await Promise.allSettled([
      api.listChains(),
      api.listModels(),
    ]);
    if (chainRes.status === "fulfilled") chains.value = chainRes.value.chains;
    if (modelRes.status === "fulfilled") {
      modelStatuses.value = modelRes.value.models.map((m) => ({ name: m.name, status: m.status }));
    }
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : "Unexpected error while loading status.";
  } finally {
    loading.value = false;
  }
});
</script>
