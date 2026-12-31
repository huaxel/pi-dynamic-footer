/**
 * Agent Observability Extension
 *
 * Replaces the default footer with a live observability bar showing:
 * - Session input/output tokens & cost
 * - Live TPS during streaming (chunk-based estimate)
 * - Session runtime
 * - Current model, thinking level, fast mode & git branch
 * - Git diff stats (added/removed lines)
 * - Context usage (current/max)
 *
 * It also prints the legacy TPS summary notification at the end of each
 * agent run, so the standalone TPS extension is no longer needed.
 *
 * Commands:
 *   /usage                  - Show subscription quota details
 *   /footer                 - Interactive footer action menu
 *   /footer menu            - Interactive footer action menu
 *   /footer toggle          - Toggle the observability footer on/off
 *   /footer path            - Toggle folder name/full path
 *   /footer settings        - Open footer settings

 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  SettingsList,
  truncateToWidth,
} from "@earendil-works/pi-tui";

import {
  createDefaultSettings,
  effectiveShowFullPath,
  envOverrides,
  hasProjectSettings,
  loadScopedSettings,
  projectSettingsDir,
  saveScopedSettings,
  updateSetting,
  toSettingsListItems,
  type ScopedSettings,
  type SettingsConfig,
} from "./lib/settings/index.js";

import { renderFooter, type FooterInput } from "./lib/footer-engine/index.js";

import {
  createFileStorage,
  getDefaultObservabilityDir,
  normalizeAgentDirEnv,
  type Storage,
} from "./lib/storage/index.js";
import {
  autoUsageProviders,
  detectProvider,
  fetchQuota,
  quotaProviderKey,
  resolveCodexSource,
  resolveUsageSource,
  type FooterQuotaFetchOptions,
  resolveExtraUsageProviders,
  setProviderAliasSource,
  visibleExtraUsage,
  safeError,
  loadAuthJson,
  type QuotaSnapshot,
} from "./lib/quota-provider.ts";
import { registerOpencodeGoRefresh } from "./lib/opencode-go-integration.ts";
import { createQuotaPoller, isTransientQuotaError, QUOTA_POLL_INTERVAL_MS } from "./lib/quota-poll.ts";
import { formatQuotaReport } from "./lib/quota-report.ts";
import { setQuotaCacheDir } from "./lib/quota-cache.ts";
import {
  mergeProviderHeaderWindows,
  providerHeaderSample,
  recordProviderResponseHeaders,
} from "./lib/provider-headers.ts";
import {
  formatRanking,
  formatRemaining,
  matchModels,
  modelKey,
  parseSwitchArgs,
  rankModels,
  type ProviderBudget,
  type SwitchModel,
} from "./lib/model-switch.ts";

/* ───── Types ───── */

/**
 * Evidence, not a feature: `PI_OBS_PROVIDER_HEADERS=1` appends the rate-limit
 * header names each provider response carried, so it can be confirmed on a real
 * login whether a provider publishes quota on the transport at all.
 *
 * Only names are written — no values, no credentials — and failures are
 * swallowed: a diagnostic must never break a session.
 */
function logProviderHeaders(status: number, headers: Record<string, string> | undefined): void {
  try {
    const names = Object.keys(headers ?? {})
      .filter((name) => /ratelimit|rate-limit|retry-after|quota/i.test(name))
      .sort();
    const dir = getDefaultObservabilityDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(dir, "provider-headers.log"),
      `${new Date().toISOString()}\t${status}\t${names.join(",") || "(none)"}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Diagnostics are best-effort.
  }
}

interface SessionState {
  startTime: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCost: number;
  lastTurnTps: number;
  currentTurnStartTime: number | null;
  currentTurnFirstTokenTime: number | null;
  currentTurnUpdateCount: number;
  currentTurnOutputTokens: number;
  totalCacheRead: number;
  turnNumber: number;
  agentStartTime: number | null;
  isStreaming: boolean;
  footerEnabled: boolean;
  fastModeSupported: boolean;
  fastModeEnabled: boolean;
  serviceTier: string | null;
  settings: SettingsConfig;
  quotaUsage: QuotaSnapshot | null;
  /** Additional providers from PI_OBS_USAGE_PROVIDERS, rendered after the active one. */
  extraQuotaUsage: QuotaSnapshot[];
}

interface RegistryModelLike {
  provider: string;
  id: string;
  cost?: { input?: number; output?: number };
  contextWindow?: number;
}

interface ModelRegistryLike {
  getApiKeyForProvider?(provider: string): Promise<unknown> | unknown;
  getAvailable?(): RegistryModelLike[];
  find?(provider: string, modelId: string): unknown;
}

/* ───── Helpers ───── */

function getStringProp(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const prop = (value as Record<string, unknown>)[key];
  return typeof prop === "string" ? prop : undefined;
}

function getServiceTierFromPayload(payload: unknown): string | null {
  const tier = getStringProp(payload, "service_tier") ?? getStringProp(payload, "serviceTier");
  return tier?.trim().toLowerCase() || null;
}

function isFastServiceTier(serviceTier: string | null): boolean {
  // OpenAI's actual fast/priority tier is `priority`. Older/local shims may
  // still emit `fast`, so keep accepting it for backwards-compatible display.
  return serviceTier === "priority" || serviceTier === "fast";
}

function supportsFastMode(ctx: ExtensionContext): boolean {
  const model = ctx.model;
  if (!model) return false;
  if (model.provider !== "openai" && model.provider !== "openai-codex") return false;
  return model.api === "openai-responses" || model.api === "openai-codex-responses";
}

/* ───── Extension ───── */

/**
 * Provider serving the current selection. For a virtual model (for example a
 * blended pool) the selection's own provider is the router, so the provider of
 * the latest successful assistant response is used instead; its quota is what
 * the bar must read.
 */
export function resolveActiveRoute(
  ctx: Pick<ExtensionContext, "model" | "sessionManager">,
): { provider: string | null; model: string | null } {
  const model = ctx.model;
  if (!model) return { provider: null, model: null };
  if (model.api !== "pi-virtual") return { provider: model.provider ?? null, model: model.id ?? null };
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!entry || entry.type !== "message") continue;
    const message = entry.message as { role?: unknown; provider?: unknown; model?: unknown; stopReason?: unknown } | undefined;
    if (!message || message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.stopReason === "aborted") continue;
    if (typeof message.provider === "string" && message.provider) {
      return { provider: message.provider, model: model.id ?? null };
    }
  }
  return { provider: null, model: model.id ?? null };
}

export default function (pi: ExtensionAPI) {
  // Keep local storage and the shared fetcher reading the same agent dir.
  normalizeAgentDirEnv();
  const storage: Storage = createFileStorage({
    dir: getDefaultObservabilityDir(),
  });

  // Quota snapshots are shared between sessions through a cache beside the
  // settings, so a second pane does not spawn CodexBar for numbers already read.
  setQuotaCacheDir(join(getDefaultObservabilityDir(), "cache"));

  // Session overrides are read once and applied at render time: folding them into
  // `state.settings` would write them to a settings file on the next save.
  const sessionEnv = envOverrides();

  // Which file the session's settings came from, and where an edit belongs.
  let settingsScope: ScopedSettings = {
    config: createDefaultSettings(),
    globalConfig: createDefaultSettings(),
    scope: "global",
    storage,
    fromProject: false,
  };

  const pollQuota = createQuotaPoller();
  function readQuota(provider: string, options: FooterQuotaFetchOptions) {
    const source = resolveUsageSource();
    const codexSource = resolveCodexSource();
    const credential = options.apiKey && createHash("sha256").update(options.apiKey).digest("hex");
    // Poller keys use the canonical provider so aliases share one in-flight
    // request and one backoff bucket ("anthropic" and "claude" are one meter).
    const canonical = quotaProviderKey(provider);
    const key = JSON.stringify([canonical, source, codexSource, !!options.explicit, credential]);
    return pollQuota(key, () => fetchQuota(provider, { ...options, source, codexSource }));
  }

  let quotaEpoch = 0;
  let requestFooterRender = () => {};

  const state: SessionState = {
    startTime: Date.now(),
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
    lastTurnTps: 0,
    currentTurnStartTime: null,
    currentTurnFirstTokenTime: null,
    currentTurnUpdateCount: 0,
    currentTurnOutputTokens: 0,
    totalCacheRead: 0,
    turnNumber: 0,
    agentStartTime: null,
    isStreaming: false,
    footerEnabled: true,
    fastModeSupported: false,
    fastModeEnabled: false,
    serviceTier: null,
    quotaUsage: null,
    extraQuotaUsage: [],
    settings: createDefaultSettings(),
  };

  /** Last successful snapshot per extra provider, so a failed refresh is not a vanishing bar. */
  const lastGoodExtras = new Map<string, QuotaSnapshot>();

  // `providerAliases` in settings extends the built-in table, so a pi extension
  // that registers a provider id of its own gets a bar without a release.
  setProviderAliasSource(() => state.settings.providerAliases);

  /**
   * Providers to track in addition to the active model's own.
   *
   * Default: nothing extra. The footer reports the meter the session is
   * actually spending, so other allowances only appear when asked for.
   * PI_OBS_USAGE_PROVIDERS names them (`mistral,grok`), `auto` adds every
   * provider pi or CodexBar has a credential for, and `none` opts out.
   */
  function extraUsageProviders(activeProvider: string | null): string[] {
    const configured = process.env.PI_OBS_USAGE_PROVIDERS;
    const wantsAuto = configured?.trim().toLowerCase();
    // Discovery reads auth.json and CodexBar's config; a named list never uses
    // it, so only pay for it when detection is what was asked for.
    const detected = wantsAuto === "auto" || wantsAuto === "all" ? autoUsageProviders(readAuthStore()) : [];
    return resolveExtraUsageProviders(configured, activeProvider, detected);
  }

  /**
   * Whether the extra providers were requested explicitly.
   *
   * An explicit list is a request, so its failures stay visible. Automatic
   * detection is a guess: a provider whose credential exists but whose fetch
   * fails (an expired Copilot token, say) must not put an error bar in the
   * footer the user never asked for.
   */
  function extrasRequestedExplicitly(): boolean {
    const configured = process.env.PI_OBS_USAGE_PROVIDERS?.trim().toLowerCase();
    // "auto" is a request, not a named provider: a guess that fails stays quiet.
    return Boolean(configured) && configured !== "auto" && configured !== "all";
  }

  /** The registry credential for providers that require one to be passed in. */
  async function providerApiKey(ctx: ExtensionContext, provider: string): Promise<string | undefined> {
    const canonical = detectProvider(provider) ?? provider.trim().toLowerCase();
    if (canonical !== "umans" && canonical !== "openference") return undefined;
    const registry = (ctx as ExtensionContext & { modelRegistry?: ModelRegistryLike }).modelRegistry;
    const candidates = provider.trim().toLowerCase() === canonical ? [provider] : [provider, canonical];
    for (const candidate of candidates) {
      try {
        const resolved = await registry?.getApiKeyForProvider?.(candidate);
        const key = typeof resolved === "string" ? resolved.trim() : "";
        if (key) return key;
      } catch {
        // The fetcher will fall back to environment/auth.json credentials.
      }
    }
    return undefined;
  }

  /** A malformed or missing auth store must not break the footer refresh. */
  function readAuthStore(): Record<string, unknown> {
    try {
      const loaded = loadAuthJson();
      return loaded && typeof loaded === "object" && !Array.isArray(loaded)
        ? loaded as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  function extraKey(provider: string): string {
    return quotaProviderKey(provider);
  }

  /**
   * Fold settled extra-provider fetches into a renderable list.
   *
   * An explicit list is a request, so its failures stay visible: a snapshot
   * that failed keeps the last good reading, and a provider the fetcher does
   * not know becomes an error bar rather than vanishing. Automatic detection
   * is a guess, so its failures are dropped.
   */
  function applyExtraResults(
    providers: readonly string[],
    settled: readonly PromiseSettledResult<QuotaSnapshot | null>[],
  ): void {
    const explicit = extrasRequestedExplicitly();
    const snapshots: QuotaSnapshot[] = [];
    settled.forEach((result, index) => {
      const key = providers[index] ?? "quota";
      let snapshot = result.status === "fulfilled" ? result.value : null;
      if (!snapshot) {
        // Unknown or unmetered provider. Silence is only correct when the user
        // did not name it; otherwise it would hide a typo.
        if (!explicit) return;
        const reason = result.status === "rejected" ? safeError(result.reason) : "unknown provider";
        snapshot = {
          provider: key,
          windows: [],
          error: reason,
          fetchedAt: Date.now(),
        };
      } else if (!snapshot.error) {
        lastGoodExtras.set(extraKey(snapshot.provider), snapshot);
      } else if (isTransientQuotaError(snapshot.error)) {
        // A transient refresh failure should not make a bar that was there a
        // moment ago disappear; a permanent one (401/403) must be shown.
        snapshot = lastGoodExtras.get(extraKey(snapshot.provider)) ?? snapshot;
      } else {
        lastGoodExtras.delete(extraKey(snapshot.provider));
      }
      snapshots.push(snapshot);
    });
    state.extraQuotaUsage = visibleExtraUsage(snapshots, explicit);
  }

  async function refreshQuota(
    ctx: ExtensionContext,
    options: { force?: boolean; provider?: string | null } = {},
  ): Promise<void> {
    const provider =
      options.provider !== undefined
        ? options.provider?.trim() || null
        : resolveActiveRoute(ctx).provider;
    const force = options.force === true;
    const epoch = ++quotaEpoch;

    if (!provider) {
      // No active model means no active-provider bar, but explicitly configured
      // extras are still worth fetching.
      if (epoch === quotaEpoch) state.quotaUsage = null;
      const extras = extraUsageProviders(null);
      if (extras.length === 0) {
        if (epoch === quotaEpoch) state.extraQuotaUsage = [];
      } else {
        const explicit = extrasRequestedExplicitly();
        const settled = await Promise.allSettled(
          extras.map(async (key) => {
            const apiKey = await providerApiKey(ctx, key);
            return readQuota(key, { force, explicit, apiKey });
          }),
        );
        if (epoch === quotaEpoch) applyExtraResults(extras, settled);
      }
      if (epoch === quotaEpoch) requestFooterRender();
      return;
    }

    const apiKey = await providerApiKey(ctx, provider);

    const extras = extraUsageProviders(provider);
    // An explicit list is a request, so CodexBar is asked even for providers it
    // is not watching; auto-detected ones only use it when it already is.
    const extraOptions = { force, explicit: extrasRequestedExplicitly() };
    const extraResults = Promise.allSettled(
      extras.map(async (key) => {
        const apiKey = await providerApiKey(ctx, key);
        return readQuota(key, { ...extraOptions, apiKey });
      }),
    );

    try {
      const snapshot = await readQuota(provider, { apiKey, force });
      if (epoch === quotaEpoch) state.quotaUsage = snapshot;
    } catch (error) {
      // Keep the failure visible: a blank segment cannot be told apart from a
      // provider that has no quota meter at all.
      if (epoch === quotaEpoch) {
        state.quotaUsage = {
          provider,
          windows: [],
          error: safeError(error),
          fetchedAt: Date.now(),
        };
      }
    }

    const settled = await extraResults;
    if (epoch === quotaEpoch) {
      applyExtraResults(extras, settled);
      requestFooterRender();
    }
  }

  /* ─── Lifecycle ─── */

  pi.on("session_start", async (_event, ctx) => {
    state.startTime = Date.now();
    state.totalInputTokens = 0;
    state.totalOutputTokens = 0;
    state.totalCost = 0;
    state.lastTurnTps = 0;
    state.currentTurnStartTime = null;
    state.currentTurnFirstTokenTime = null;
    state.currentTurnUpdateCount = 0;
    state.currentTurnOutputTokens = 0;
    state.totalCacheRead = 0;
    state.turnNumber = 0;
    state.agentStartTime = null;
    state.isStreaming = false;
    state.fastModeSupported = supportsFastMode(ctx);
    state.fastModeEnabled = false;
    state.serviceTier = null;
    // A project file is overrides on top of the global config, and only trusted
    // projects are read: a cloned repository must not reshape the footer.
    const projectDir = projectSettingsDir(ctx.cwd, CONFIG_DIR_NAME);
    const trustedProject = ctx.isProjectTrusted() && hasProjectSettings(projectDir)
      ? projectDir
      : null;
    try {
      settingsScope = await loadScopedSettings({
        globalStorage: storage,
        projectDir: trustedProject,
        // Defaults are returned rather than thrown, so this is the only place a
        // reset can be reported instead of happening quietly.
        onGlobalCorrupt: (backup) => {
          if (!ctx.hasUI) return;
          const where = backup
            ? `original kept as ${backup}`
            : "original could not be preserved";
          ctx.ui.notify(`Footer settings were unreadable; using defaults (${where})`, "warning");
        },
      });
      state.settings = settingsScope.config;
    } catch {
      settingsScope = {
        config: createDefaultSettings(),
        globalConfig: createDefaultSettings(),
        scope: "global",
        storage,
        fromProject: false,
      };
      state.settings = settingsScope.config;
      if (ctx.hasUI) ctx.ui.notify("Observability settings unavailable; using defaults", "warning");
    }
    state.quotaUsage = null;
    state.extraQuotaUsage = [];
    lastGoodExtras.clear();
    state.footerEnabled = state.settings.footerEnabled !== false;

    if (state.footerEnabled && ctx.mode === "tui") {
      setupFooter(ctx);
    }

    // Fire-and-forget quota fetch on session start
    void refreshQuota(ctx);
  });

  pi.on("agent_start", async () => {
    state.agentStartTime = Date.now();
  });

  pi.on("turn_start", async (_event, _ctx) => {
    state.currentTurnStartTime = Date.now();
    state.currentTurnFirstTokenTime = null;
    state.currentTurnUpdateCount = 0;
    state.currentTurnOutputTokens = 0;
    state.turnNumber++;
    state.isStreaming = true;
  });

  pi.on("model_select", async (_event, ctx) => {
    state.fastModeSupported = supportsFastMode(ctx);
    state.fastModeEnabled = false;
    state.serviceTier = null;

    // The old active reading must not be attributed to the newly selected model.
    state.quotaUsage = null;
    requestFooterRender();
    void refreshQuota(ctx);
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (!message || message.role !== "assistant") return;
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    if (ctx.model?.api !== "pi-virtual") return;
    // A virtual model routes each request to a physical provider; use the one
    // that answered so the provider segment and quota bar follow the route.
    const provider = message.provider;
    if (!provider || provider === resolveActiveRoute(ctx).provider) return;
    state.quotaUsage = null;
    requestFooterRender();
    void refreshQuota(ctx, { provider });
  });

  pi.on("before_provider_request", async (event, ctx) => {
    const previousTier = state.serviceTier;
    const previousFast = state.fastModeEnabled;
    state.serviceTier = getServiceTierFromPayload(event.payload);
    state.fastModeEnabled = isFastServiceTier(state.serviceTier);
    state.fastModeSupported = supportsFastMode(ctx) || state.fastModeEnabled;
    if (state.serviceTier !== previousTier || state.fastModeEnabled !== previousFast) {
      requestFooterRender();
    }
  });

  pi.on("after_provider_response", async (event, ctx) => {
    // Providers that publish subscription quota on their own responses answer
    // "how much is left" with no polling endpoint involved. Anthropic is the
    // one that does this today, on claude.ai logins only.
    const previousSample = providerHeaderSample("claude");
    recordProviderResponseHeaders(event.status, event.headers);
    if (process.env.PI_OBS_PROVIDER_HEADERS === "1") {
      logProviderHeaders(event.status, event.headers);
    }
    const sample = providerHeaderSample("claude");
    if (!sample || sample === previousSample) return;

    const applySample = (snapshot: QuotaSnapshot): QuotaSnapshot => {
      const merged = mergeProviderHeaderWindows("claude", snapshot) ?? snapshot;
      return merged === snapshot ? snapshot : { ...merged, includesHeaderWindows: true };
    };

    let updated = false;
    const activeProvider = ctx?.model?.provider;
    const activeKey = activeProvider ? detectProvider(activeProvider) : null;
    if (activeKey === "claude") {
      state.quotaUsage = state.quotaUsage
        ? applySample(state.quotaUsage)
        : {
            provider: "Claude",
            windows: sample.windows,
            fetchedAt: sample.observedAt,
            includesHeaderWindows: true,
          };
      updated = true;
    }

    let extrasChanged = false;
    const extras = state.extraQuotaUsage.map((snapshot) => {
      if (detectProvider(snapshot.provider) !== "claude") return snapshot;
      const next = applySample(snapshot);
      if (next !== snapshot) extrasChanged = true;
      return next;
    });
    if (extrasChanged) {
      state.extraQuotaUsage = extras;
      updated = true;
    }

    if (updated) requestFooterRender();
  });

  pi.on("message_update", async (event, _ctx) => {
    // Record the first streaming update as the generation start. Measuring from
    // here (rather than turn_start) excludes TTFT, prefill, and thinking time,
    // so the reported tok/s reflects actual generation speed.
    if (state.currentTurnFirstTokenTime === null) {
      state.currentTurnFirstTokenTime = Date.now();
    }
    state.currentTurnUpdateCount++;

    // Track actual output token count during streaming for live tok/s.
    // The event may carry partial usage from the accumulating assistant message.
    const msg = event.message as AssistantMessage | undefined;
    if (msg?.usage?.output !== undefined && Number.isFinite(msg.usage.output)) {
      state.currentTurnOutputTokens = Math.max(
        state.currentTurnOutputTokens,
        msg.usage.output,
      );
    }
  });

  pi.on("turn_end", async (event, ctx) => {
    const turnDuration = state.currentTurnStartTime ? Date.now() - state.currentTurnStartTime : 0;
    // Generation duration: first streaming token → turn end. Falls back to the
    // full turn duration when no tokens streamed (e.g. tool-only turn).
    const genDuration = state.currentTurnFirstTokenTime
      ? Date.now() - state.currentTurnFirstTokenTime
      : turnDuration;

    let inputTokens = 0;
    let outputTokens = 0;
    let cost = 0;

    const completedMessage = event.message as AssistantMessage | undefined;
    if (completedMessage?.role !== "assistant" || !completedMessage.usage) {
      state.isStreaming = false;
      state.currentTurnStartTime = null;
      state.currentTurnFirstTokenTime = null;
      state.currentTurnUpdateCount = 0;
      state.currentTurnOutputTokens = 0;
      return;
    }

    inputTokens = completedMessage.usage.input ?? 0;
    outputTokens = completedMessage.usage.output ?? 0;
    cost = completedMessage.usage.cost?.total ?? 0;

    const cacheRead = completedMessage.usage.cacheRead ?? 0;
    const safeCacheRead = Number.isFinite(cacheRead) ? Math.max(0, cacheRead) : 0;
    state.totalCacheRead += safeCacheRead;

    const safeInputTokens = Number.isFinite(inputTokens) ? Math.max(0, inputTokens) : 0;
    const safeOutputTokens = Number.isFinite(outputTokens) ? Math.max(0, outputTokens) : 0;
    const safeCost = Number.isFinite(cost) ? Math.max(0, cost) : 0;
    const safeGenDuration = Number.isFinite(genDuration) ? Math.max(0, genDuration) : 0;
    // tok/s reflects generation speed (first token → end), not wall-clock
    // turn time, so it isn't dragged down by TTFT/prefill/thinking.
    const tps = safeGenDuration > 0 ? safeOutputTokens / (safeGenDuration / 1000) : 0;

    state.totalInputTokens += safeInputTokens;
    state.totalOutputTokens += safeOutputTokens;
    state.totalCost += safeCost;
    state.lastTurnTps = tps;
    state.isStreaming = false;
    state.currentTurnStartTime = null;
    state.currentTurnFirstTokenTime = null;
    state.currentTurnUpdateCount = 0;
    state.currentTurnOutputTokens = 0;
  });

  pi.on("agent_end", async (event, ctx) => {
    state.isStreaming = false;

    if (ctx.mode !== "tui" || state.agentStartTime === null) {
      state.agentStartTime = null;
      return;
    }

    const elapsedMs = Date.now() - state.agentStartTime;
    state.agentStartTime = null;
    if (elapsedMs <= 0) return;

    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let totalTokens = 0;

    const addUsage = (value: number | undefined): number =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    for (const message of event.messages) {
      if (message.role !== "assistant") continue;
      input += addUsage(message.usage?.input);
      output += addUsage(message.usage?.output);
      cacheRead += addUsage(message.usage?.cacheRead);
      cacheWrite += addUsage(message.usage?.cacheWrite);
      totalTokens += addUsage(message.usage?.totalTokens);
    }

    if (output <= 0) return;

    const elapsedSeconds = elapsedMs / 1000;
    const tokensPerSecond = output / elapsedSeconds;
    ctx.ui.notify(
      `Run throughput ${tokensPerSecond.toFixed(1)} tok/s. out ${output.toLocaleString()}, in ${input.toLocaleString()}, cache r/w ${cacheRead.toLocaleString()}/${cacheWrite.toLocaleString()}, total ${totalTokens.toLocaleString()}, ${elapsedSeconds.toFixed(1)}s`,
      "info",
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.mode === "tui") teardownFooter(ctx);
  });

  /* ─── Footer ─── */

  function setupFooter(ctx: ExtensionContext) {
    ctx.ui.setFooter((tui, theme, footerData) => {
      requestFooterRender = () => tui.requestRender();
      let disposed = false;
      // Register re-fetch callback for failover account rotation.
      const unregisterQuotaRefresh = registerOpencodeGoRefresh(() => {
        void refreshQuota(ctx, { force: true }).finally(() => tui.requestRender());
      });
      let diffAdded = 0;
      let diffRemoved = 0;
      let gitDirty = false;

      let diffRefreshInFlight = false;
      async function refreshDiff() {
        if (diffRefreshInFlight || disposed) return;
        diffRefreshInFlight = true;
        try {
          const [diffResult, statusResult] = await Promise.all([
            // Bounded: a huge worktree or a stalled filesystem must not wedge
            // the refresh loop for the rest of the session.
            pi.exec("git", ["diff", "HEAD", "--numstat"], { cwd: ctx.cwd, timeout: 3_000 }),
            pi.exec("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
              cwd: ctx.cwd,
              timeout: 3_000,
            }),
          ]);
          let added = 0;
          let removed = 0;
          if (diffResult.code === 0 && diffResult.stdout) {
            for (const line of diffResult.stdout.split("\n")) {
              const parts = line.trim().split(/\s+/);
              if (parts.length >= 2) {
                const a = parseInt(parts[0], 10);
                const b = parseInt(parts[1], 10);
                if (Number.isFinite(a)) added += a;
                if (Number.isFinite(b)) removed += b;
              }
            }
          }
          const dirty = statusResult.code === 0 && statusResult.stdout.trim().length > 0;
          // Only redraw when git state actually moved: the 5s poll is otherwise
          // a no-op render on an idle session.
          const changed = added !== diffAdded || removed !== diffRemoved || dirty !== gitDirty;
          diffAdded = added;
          diffRemoved = removed;
          gitDirty = dirty;
          if (changed && !disposed) tui.requestRender();
        } catch {
          if (diffAdded !== 0 || diffRemoved !== 0 || gitDirty) {
            diffAdded = 0;
            diffRemoved = 0;
            gitDirty = false;
            if (!disposed) tui.requestRender();
          }
        } finally {
          diffRefreshInFlight = false;
        }
      }

      void refreshDiff();

      const unsubBranch = footerData.onBranchChange(() => {
        void refreshDiff();
      });

      const timer = setInterval(() => {
        void refreshDiff();
      }, 5_000);

      // Periodic quota refresh every 5 minutes. The fetch bypasses the cache so
      // the tick always observes a fresh reading instead of the snapshot a
      // previous request left behind.
      const quotaTimer = setInterval(() => {
        void refreshQuota(ctx, { force: true }).finally(() => tui.requestRender());
      }, QUOTA_POLL_INTERVAL_MS);

      return {
        dispose() {
          disposed = true;
          unregisterQuotaRefresh();
          unsubBranch();
          clearInterval(timer);
          clearInterval(quotaTimer);
          requestFooterRender = () => {};
        },
        invalidate() {},
        render(width: number): string[] {
          const route = resolveActiveRoute(ctx);
          const input: FooterInput = {
            model: ctx.model?.id ?? "no-model",
            provider: route.provider,
            thinkingLevel: pi.getThinkingLevel(),
            runtimeMs: Date.now() - state.startTime,
            isStreaming: state.isStreaming,
            currentTurnStartTime: state.currentTurnStartTime,
            currentTurnFirstTokenTime: state.currentTurnFirstTokenTime,
            currentTurnUpdateCount: state.currentTurnUpdateCount,
            currentTurnOutputTokens: state.currentTurnOutputTokens,
            totalCacheRead: state.totalCacheRead,
            turnNumber: state.turnNumber,
            lastTurnTps: state.lastTurnTps,
            totalInputTokens: state.totalInputTokens,
            totalOutputTokens: state.totalOutputTokens,
            totalCost: state.totalCost,
            fastModeSupported: state.fastModeSupported,
            fastModeEnabled: state.fastModeEnabled,
            serviceTier: state.serviceTier,
            contextUsage: ctx.getContextUsage() ?? null,
            cwd: ctx.cwd,
            showFullPath: effectiveShowFullPath(state.settings, sessionEnv),
            gitBranch: footerData.getGitBranch(),
            gitDirty,
            gitDiffAdded: diffAdded,
            gitDiffRemoved: diffRemoved,
            settings: state.settings,
            theme,
            quotaUsage: state.quotaUsage,
            extraUsage: state.extraQuotaUsage,
          };

          const footerLines = renderFooter(input, width);
          const extStatuses = footerData.getExtensionStatuses();
          if (extStatuses.size > 0) {
            const sorted = Array.from(extStatuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => text);
            const statusLine = sorted.join(theme.fg("dim", " · "));
            footerLines.push(truncateToWidth(statusLine, width));
          }
          return footerLines;
        },
      };
    });
  }

  function teardownFooter(ctx: ExtensionContext) {
    ctx.ui.setFooter(undefined);
  }

  /* ─── Commands ─── */

  const footerMenuOptions = [
    "Toggle footer",
    "Toggle path display",
    "Open settings",
  ];

  async function handleFooter(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const trimmed = args.trim();
    const action = trimmed.toLowerCase();
    if (!action || action === "menu") {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Footer menu requires interactive mode", "error");
        return;
      }
      const choice = await ctx.ui.select("Footer", footerMenuOptions);
      switch (choice) {
        case "Toggle footer":
          await handleToggle("", ctx);
          break;
        case "Toggle path display":
          await handleTogglePath("", ctx);
          break;
        case "Open settings":
          await handleSettings("", ctx);
          break;
      }
      return;
    }

    const verb = action.split(/\s+/)[0] ?? "";
    const rest = trimmed.slice(verb.length).trim();

    switch (verb) {
      case "toggle":
        await handleToggle("", ctx);
        return;
      case "path":
        await handleTogglePath("", ctx);
        return;
      case "settings":
        await handleSettings("", ctx);
        return;
      case "switch":
        await handleSwitch(rest, ctx);
        return;
      default:
        ctx.ui.notify("Usage: /footer [menu|toggle|path|settings|switch <query>]", "error");
    }
  }

  /**
   * `/footer switch [query] [--dry-run] [--exclude=provider]`.
   *
   * Rank the models the registry says are usable by how much allowance their
   * provider has left, then move to the winner. One quota read per provider, not
   * per model: the allowance belongs to the provider, and the disk cache means a
   * preview and the switch that follows it share the same numbers.
   */
  async function handleSwitch(raw: string, ctx: ExtensionCommandContext): Promise<void> {
    const { query, dryRun, excludeProviders } = parseSwitchArgs(raw);
    const registry = (ctx as ExtensionContext & { modelRegistry?: ModelRegistryLike }).modelRegistry;
    if (!registry?.getAvailable) {
      ctx.ui.notify("This session exposes no model registry", "error");
      return;
    }

    let available: RegistryModelLike[];
    try {
      available = registry.getAvailable();
    } catch (error) {
      ctx.ui.notify(`Could not list models: ${safeError(error)}`, "error");
      return;
    }
    if (!Array.isArray(available)) {
      ctx.ui.notify("The model registry returned no model list", "error");
      return;
    }
    const models: SwitchModel[] = available.map((model) => ({
      provider: model.provider,
      id: model.id,
      cost: model.cost,
      contextWindow: model.contextWindow,
    }));
    const candidates = matchModels(models, query, excludeProviders);
    if (candidates.length === 0) {
      ctx.ui.notify(`No model matches "${query}"`, "warning");
      return;
    }

    const providers = [...new Set(candidates.map((model) => model.provider))];
    const budgets: Record<string, ProviderBudget> = Object.create(null);
    await Promise.all(
      providers.map(async (provider) => {
        try {
          const apiKey = await providerApiKey(ctx, provider);
          const snapshot = await readQuota(provider, { apiKey });
          if (!snapshot) {
            budgets[provider] = {};
            return;
          }
          if (snapshot.error) {
            budgets[provider] = { error: snapshot.error };
            return;
          }
          const windows = snapshot.windows.filter((window) => Number.isFinite(window.usedPercent));
          if (windows.length === 0) {
            budgets[provider] = {};
            return;
          }
          // The tightest window is the one that would stop the session.
          budgets[provider] = {
            usedPercent: windows.reduce((worst, window) => Math.max(worst, window.usedPercent), 0),
          };
        } catch (error) {
          budgets[provider] = { error: safeError(error) };
        }
      }),
    );

    const ranking = rankModels(candidates, budgets);
    if (ranking.ranked.length === 0) {
      ctx.ui.notify(
        `No candidate has a quota reading.\n${formatRanking(ranking).join("\n")}`,
        "warning",
      );
      return;
    }

    if (dryRun) {
      ctx.ui.notify(formatRanking(ranking).join("\n"), "info");
      return;
    }

    const winner = ranking.ranked[0]!;
    const model = registry.find?.(winner.model.provider, winner.model.id);
    if (!model) {
      ctx.ui.notify(`Could not resolve ${modelKey(winner.model)}`, "error");
      return;
    }
    if (!(await pi.setModel(model as Parameters<typeof pi.setModel>[0]))) {
      ctx.ui.notify(`No credentials for ${modelKey(winner.model)}`, "error");
      return;
    }
    // Repaint now: the rows above still name the previous model until an event
    // arrives, and an idle session may not produce one for a while.
    requestFooterRender();
    ctx.ui.notify(`Switched to ${modelKey(winner.model)} — ${formatRemaining(winner)}`, "info");
  }

  async function handleToggle(_args: string, ctx: ExtensionCommandContext): Promise<void> {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Footer toggle requires interactive mode", "error");
        return;
      }
      state.footerEnabled = !state.footerEnabled;
      // Persist before reporting: the toggle already happened, so a failed save
      // must not look like the command did nothing.
      state.settings = { ...state.settings, footerEnabled: state.footerEnabled };
      settingsScope.config = state.settings;
      try {
        await saveScopedSettings(state.settings, settingsScope);
      } catch {
        ctx.ui.notify("Could not save footer visibility setting", "warning");
      }
      if (state.footerEnabled) {
        setupFooter(ctx);
        ctx.ui.notify("Observability footer enabled", "info");
      } else {
        teardownFooter(ctx);
        ctx.ui.notify("Observability footer disabled (default footer restored)", "info");
      }
  }

  async function handleTogglePath(_args: string, ctx: ExtensionCommandContext): Promise<void> {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Footer path toggle requires interactive mode", "error");
        return;
      }
      state.settings = {
        ...state.settings,
        showFullPath: state.settings.showFullPath !== true,
      };
      settingsScope.config = state.settings;
      try {
        await saveScopedSettings(state.settings, settingsScope);
      } catch {
        ctx.ui.notify("Could not save footer path setting", "warning");
      }
      const mode = state.settings.showFullPath ? "full path" : "folder name";
      // The saved value is what a later session uses; say so when this one is pinned.
      ctx.ui.notify(
        sessionEnv.showFullPath
          ? `Footer path saved as ${mode}; PI_OBS_SHOW_FULL_PATH pins full paths for this session`
          : `Footer path: ${mode}`,
        "info",
      );
  }

  async function handleSettings(_args: string, ctx: ExtensionCommandContext): Promise<void> {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("Settings UI requires interactive mode", "error");
        return;
      }
      // Say which file an edit lands in: a project file overrides the global one,
      // so otherwise a change can look global when it is not.
      if (settingsScope.fromProject) {
        ctx.ui.notify("Editing this project's footer settings", "info");
      }

      await ctx.ui.custom<void>((tui, theme, _kb, done) => {
        let config = state.settings;

        const settingsListTheme = {
          label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
          value: (text: string, selected: boolean) =>
            selected ? theme.fg("accent", text) : theme.fg("muted", text),
          description: (text: string) => theme.fg("dim", text),
          cursor: theme.fg("accent", "→ "),
          hint: (text: string) => theme.fg("dim", text),
        };

        let settingsList: InstanceType<typeof SettingsList> | null = null;

        function rebuildSettingsList() {
          settingsList = new SettingsList(
            toSettingsListItems(config),
            10,
            settingsListTheme,
            async (id, newValue) => {
              const result = updateSetting(config, id, newValue);
              config = result.config;
              state.settings = config;
              settingsScope.config = config;

              for (const u of result.derivedUpdates) {
                settingsList?.updateValue(u.id, u.value);
              }

              try {
                await saveScopedSettings(config, settingsScope);
              } catch {
                ctx.ui.notify("Could not save observability settings", "warning");
              }
              tui.requestRender();
            },
            done,
          );
        }

        rebuildSettingsList();

        return {
          invalidate() {
            settingsList?.invalidate();
          },
          handleInput(data: string) {
            if (matchesKey(data, Key.escape)) {
              done();
              return;
            }
            settingsList?.handleInput(data);
          },
          render(width: number): string[] {
            if (!settingsList) return [];
            // pi-tui 1.8 returns readonly rows; copy so the mutable signature
            // still satisfies hosts back to the 0.80 peer floor.
            return [...settingsList.render(width)];
          },
        };
      });
  }

  pi.registerCommand("usage", {
    description: "Show subscription quotas for the active provider and configured extras",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await refreshQuota(ctx);
      ctx.ui.notify(formatQuotaReport(state.quotaUsage, state.extraQuotaUsage), "info");
    },
  });

  pi.registerCommand("footer", {
    description: "Footer actions: menu, toggle, path, settings, switch",
    getArgumentCompletions: (prefix) => {
      const value = prefix.trim().toLowerCase();
      const options = ["menu", "toggle", "path", "settings", "switch"];
      return options
        .filter((option) => option.startsWith(value))
        .map((option) => ({ value: option, label: option }));
    },
    handler: handleFooter,
  });
}
