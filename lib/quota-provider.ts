/**
 * Quota Provider — fetch subscription usage for the active pi provider.
 *
 * The visual footer owns presentation; provider-specific fetching and
 * normalization are delegated to the shared @juanbenjumea/pi-provider-usage-fetcher package.
 * Credentials come from existing pi auth/env sources and are never included in errors or logs.
 *
 * Supported providers: Claude, Codex, OpenCode Go, ClinePass, Umans,
 * GitHub Copilot, Google Gemini, Kimi Coding, Synthetic, z.ai / GLM, Grok,
 * Cursor, CommandCode, and Openference.
 */

import { createHash } from "node:crypto";
import {
  detectProvider as detectSharedProvider,
  fetchProviderUsage,
  PROVIDER_FETCHERS,
  fetchOpencodeGoUsage as fetchSharedOpencodeGoUsage,
  fetchUsageApi,
  fetchDashboardUsage,
  parseOpenCodeGoDashboard,
  buildOpencodeGoWindows,
  resolveAuthValue,
  formatResetTime,
  formatResetSeconds,
  clampPercent,
  normalizePercent,
  safeError,
  loadAuthJson,
  type QuotaSnapshot as SharedQuotaSnapshot,
  type QuotaWindow,
  type QuotaFetchOptions,
  type OpenCodeGoWindow,
} from "@juanbenjumea/pi-provider-usage-fetcher";
import { readOpencodeGoQuotaState } from "./opencode-go-integration.ts";
import { fetchCodexbarUsage, isCodexbarEnabled, readCodexbarEnabledProviders } from "./codexbar-quota.ts";
import { readCachedQuota, writeCachedQuota } from "./quota-cache.ts";
import { mergeProviderHeaderWindows } from "./provider-headers.ts";

export type { QuotaWindow, QuotaFetchOptions };

export interface QuotaSnapshot extends SharedQuotaSnapshot {
  source?: "builtin" | "codexbar" | "codex app-server";
  includesHeaderWindows?: boolean;
}

/**
 * Where quota numbers come from.
 *
 * `auto` asks the shared fetcher first and falls back to the CodexBar CLI for
 * providers it does not implement (it knows ~110, the fetcher ~16). On Linux
 * CodexBar's web strategies are macOS-only for several providers the fetcher
 * reads natively, which is why it is a fallback and not a replacement.
 */
export type UsageSource = "auto" | "builtin" | "codexbar";

/**
 * Fetch options owned by the footer, on top of the shared fetcher's.
 */
export interface FooterQuotaFetchOptions extends QuotaFetchOptions {
  /**
   * Bypass the read cache. The periodic refresh uses it so a tick never reads a
   * snapshot written moments earlier by a shorter-lived timer.
   */
  force?: boolean;
  /** Override PI_OBS_USAGE_SOURCE for one call. */
  source?: UsageSource;
  /**
   * The caller named this provider (an explicit `PI_OBS_USAGE_PROVIDERS`
   * entry), so CodexBar may be asked even when the provider is not enabled in
   * its config. Without it, `auto` only falls back for providers CodexBar
   * already watches: a provider it cannot meter must not grow an error bar.
   */
  explicit?: boolean;
}
const CLAUDE_CODE_PROVIDER = "claude-code";

/**
 * pi provider ids whose allowance is metered under another provider.
 *
 * Claude Code authenticates through its own login, so its id is not the shared
 * fetcher's `claude`. `vibe` is the Mistral Vibe ACP provider: its sessions draw
 * from the same Mistral account and the Mistral fetcher reports both of that
 * account's monthly budgets, so its id belongs to the same meter rather than to
 * an un-metered provider of its own.
 *
 * These are defaults, not the whole table: `providerAliases` in the footer
 * settings adds to them and wins on a collision, so the next pi extension that
 * registers an id of its own does not need a release to get a bar.
 */
export const PROVIDER_ALIASES: Record<string, string> = {
  [CLAUDE_CODE_PROVIDER]: "claude",
  vibe: "mistral",
  "vibe-acp": "mistral",
};

/**
 * Where user aliases come from. A source rather than a snapshot because the
 * footer loads settings after the first render and edits them while a session
 * runs; reading on each lookup keeps one copy of the truth.
 */
let aliasSource: (() => Record<string, string> | undefined) | undefined;

/** Point the alias lookup at the live settings. `undefined` restores the defaults. */
export function setProviderAliasSource(
  source: (() => Record<string, string> | undefined) | undefined,
): void {
  aliasSource = source;
}

export function detectProvider(providerId: string): string | null {
  if (typeof providerId !== "string") return null;
  const id = providerId.trim().toLowerCase();
  if (!id) return null;
  const configured = aliasSource?.();
  const userAlias = configured && Object.hasOwn(configured, id) ? configured[id] : undefined;
  const builtinAlias = Object.hasOwn(PROVIDER_ALIASES, id) ? PROVIDER_ALIASES[id] : undefined;
  const alias = typeof userAlias === "string" && userAlias.trim() ? userAlias : builtinAlias;
  if (alias) return alias;
  const detected = detectSharedProvider(providerId);
  return typeof detected === "string" && detected ? detected : null;
}

/**
 * Canonical identity for a snapshot's provider label: display labels such as
 * `Claude` or `opencode-go (Main)` must deduplicate against their plain key.
 */
export function quotaProviderKey(provider: string): string {
  if (typeof provider !== "string") return "unknown";
  const base = provider.trim().replace(/\s+\([^)]*\)\s*$/, "");
  if (!base) return "unknown";
  return detectProvider(base) ?? base.toLowerCase();
}

export {
  fetchProviderUsage,
  parseOpenCodeGoDashboard,
  resolveAuthValue,
  loadAuthJson,
  formatResetTime,
  clampPercent,
  normalizePercent,
  safeError,
};

type JsonObject = Record<string, any>;

/**
 * Fetch usage for opencode-go, honoring the multi-account failover extension
 * and its process-level cooldown/exhaustion coordination before falling back
 * to standard single-account resolution.
 */
async function fetchOpencodeGoUsage(options: QuotaFetchOptions = {}): Promise<QuotaSnapshot> {
  const loaded = loadAuthJson();
  const auth: JsonObject = loaded && typeof loaded === "object" && !Array.isArray(loaded) ? loaded : {};

  // Try multi-account failover config first.
  const failoverAccounts = Array.isArray(auth["opencode-go-failover"]?.accounts)
    ? auth["opencode-go-failover"].accounts
    : [];
  if (failoverAccounts.length > 0) {
    const results: Array<{
      label: string;
      rolling: OpenCodeGoWindow | null;
      weekly: OpenCodeGoWindow | null;
      monthly: OpenCodeGoWindow | null;
      error?: string;
    }> = [];
    const fallbackQuota = auth["quota-status"]?.["opencode-go"] ?? {};
    const fallbackWorkspaceId = resolveAuthValue(fallbackQuota.workspaceId) || "";
    const fallbackAuthCookie = resolveAuthValue(fallbackQuota.authCookie) || "";
    const fetched = await Promise.allSettled(
      failoverAccounts.map(async (acc: JsonObject) => {
        if (!acc || typeof acc !== "object") return null;
        const label = String(acc.label || "?");
        const key = resolveAuthValue(acc.key);
        // API-first: same key as chat completions, no cookie required.
        if (key) {
          const usage = await fetchUsageApi(key);
          if (!usage.rolling && !usage.weekly && !usage.monthly) return null;
          return { label, ...usage };
        }
        // Legacy cookie path for configs that predate the usage API.
        const workspaceId = (resolveAuthValue(acc.workspaceId) || fallbackWorkspaceId).trim();
        const authCookie = (resolveAuthValue(acc.authCookie) || fallbackAuthCookie).trim();
        if (!workspaceId || !authCookie) return null;
        const usage = await fetchDashboardUsage(workspaceId, authCookie);
        if (!usage.rolling && !usage.weekly && !usage.monthly) return null;
        return { label, ...usage };
      }),
    );
    // One bad account must not hide the readings of the healthy ones.
    for (const result of fetched) {
      if (result.status === "fulfilled" && result.value) results.push(result.value);
    }

    if (results.length > 0) {
      // Prefer the account the failover extension is actively using.
      const coordination = readOpencodeGoQuotaState();
      const active = coordination.activeLabel
        ? results.find((r) => r.label === coordination.activeLabel)
        : null;
      // Otherwise pick the account with the lowest rolling usage.
      const effectivePct = (w: OpenCodeGoWindow | null) => (w && Number.isFinite(w.usagePercent) ? w.usagePercent : Infinity);
      const chosen =
        active ??
        [...results].sort(
          (a, b) => effectivePct(a.rolling) - effectivePct(b.rolling),
        )[0]!;
      const windows = buildOpencodeGoWindows(chosen);

      // All accounts on cooldown: surface the failover extension's state as a
      // full Cooldown bar with the earliest reset countdown.
      const { allExhausted, earliestReset: earliest } = coordination;
      if (allExhausted && earliest !== undefined) {
        windows.push({
          label: "Cooldown",
          usedPercent: 100,
          resetsIn: formatResetSeconds(
            Math.max(0, Math.floor((earliest - Date.now()) / 1000)),
          ),
        });
      }

      return {
        provider: allExhausted
          ? "opencode-go (all exhausted)"
          : `opencode-go (${chosen.label})`,
        windows,
        fetchedAt: Date.now(),
      };
    }
  }

  // Fall back to standard single-account resolution from shared package.
  return fetchSharedOpencodeGoUsage(options);
}

/* ───── Caching and dispatch ───── */

const cache = new Map<string, QuotaSnapshot>();
const CACHE_TTL = 5 * 60_000;
const CACHE_MAX_ENTRIES = 64;

function evictStaleCache(): void {
  const cutoff = Date.now() - CACHE_TTL;
  for (const [key, snapshot] of cache) {
    if (snapshot.fetchedAt < cutoff) cache.delete(key);
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, snapshot] of cache) {
      if (snapshot.fetchedAt < oldest) {
        oldest = snapshot.fetchedAt;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    cache.delete(oldestKey);
  }
}

/**
 * Parse `PI_OBS_USAGE_SOURCE`. Unknown values keep the default (`auto`) rather
 * than failing a footer refresh over a typo.
 */
export function resolveUsageSource(raw: string | undefined = process.env.PI_OBS_USAGE_SOURCE): UsageSource {
  const value = raw?.trim().toLowerCase();
  return value === "builtin" || value === "codexbar" ? value : "auto";
}

/** Where Codex usage is read from: the HTTP endpoint, or the local CLI's app-server. */
export type CodexSource = "http" | "app-server";

/**
 * `PI_OBS_CODEX_SOURCE=app-server` opts into the local `codex` CLI, which
 * reports the credit balance and banked rate-limit resets that the HTTP
 * endpoint cannot express. Opt-in because it spawns a process.
 */
export function resolveCodexSource(raw: string | undefined = process.env.PI_OBS_CODEX_SOURCE): CodexSource {
  return raw?.trim().toLowerCase() === "app-server" ? "app-server" : "http";
}

/**
 * Providers CodexBar has enabled, as footer keys.
 *
 * CodexBar can hold credentials pi's auth store cannot see (browser cookies,
 * OAuth files), so its enabled list is the second source of "a bar should be
 * here". Reading its config is cheap and never spawns the CLI.
 */
export function codexbarUsageProviders(): string[] {
  return readCodexbarEnabledProviders();
}

/**
 * Everything worth an automatic bar: providers pi has a credential for, plus
 * providers CodexBar has enabled. Order is stable so the footer layout does not
 * reshuffle between refreshes, and duplicates are dropped by the union.
 */
export function autoUsageProviders(
  auth: Record<string, unknown> = {},
  source: UsageSource = resolveUsageSource(),
): string[] {
  const detected = authenticatedUsageProviders(auth);
  // Detection must not offer bars the configured source refuses to fetch.
  if (source === "builtin") return detected;
  for (const key of codexbarUsageProviders()) {
    if (!detected.includes(key)) detected.push(key);
  }
  return detected;
}

/**
 * Canonical providers pi has a stored credential for, so the footer can show
 * allowances the session is not currently using without any configuration.
 *
 * Only providers the fetcher maps from an auth-store key are detected: pi's
 * auth.json keys go through `detectProvider`, so an entry cannot be claimed
 * here when the fetcher could not fetch it. Providers whose credentials live
 * outside auth.json (Gemini OAuth files, web sessions) are left out on
 * purpose: including them would spend a network round trip per refresh and
 * surface an error bar for a provider the user never asked to watch.
 */
export function authenticatedUsageProviders(auth: Record<string, unknown> = {}): string[] {
  const canonical: string[] = [];
  for (const [piProvider, entry] of Object.entries(auth)) {
    // Claude Code owns its login; its Pi auth entry is only a marker.
    const rawProvider = detectSharedProvider(piProvider);
    const provider = typeof rawProvider === "string" && Object.hasOwn(PROVIDER_FETCHERS, rawProvider)
      ? rawProvider
      : null;
    if (!provider) continue;
    if (!hasStoredCredential(entry)) continue;
    if (!canonical.includes(provider)) canonical.push(provider);
  }
  return canonical;
}

function hasStoredCredential(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const block = entry as Record<string, unknown>;
  for (const field of ["apiKey", "api_key", "key", "token", "access", "accessToken", "refresh", "refreshToken"]) {
    const value = block[field];
    if (typeof value === "string" && resolveAuthValue(value)) return true;
  }
  return false;
}

/**
 * Extras to render.
 *
 * Automatic detection is a guess, so a detected provider whose fetch fails (an
 * expired token, a throttled endpoint) is dropped rather than rendered as an
 * error you never asked to see. An explicitly configured provider keeps its
 * error visible: there, silence would hide a typo or a broken credential.
 */
export function visibleExtraUsage(
  snapshots: readonly QuotaSnapshot[],
  explicit: boolean,
): QuotaSnapshot[] {
  return explicit ? [...snapshots] : snapshots.filter((snapshot) => !snapshot.error);
}

/**
 * Providers to render after the active one, resolved from
 * `PI_OBS_USAGE_PROVIDERS` into provider keys: blanks, aliases that resolve to
 * the active provider, and duplicates are dropped.
 *
 * The footer reports the selected model's provider: that is the meter the
 * session is spending, and it is the only one shown by default. `auto` adds
 * every provider pi holds a credential for, an explicit list adds exactly
 * those (unknown ids included, so a typo surfaces as a fetcher error), and
 * `none` is the same as leaving it unset. Kept pure and exported so the parsing
 * is testable without an extension runtime.
 */
export function resolveExtraUsageProviders(
  raw: string | undefined,
  activeProvider: string | null,
  authenticated: string[] = [],
): string[] {
  // Normalize the active provider too: pi reports "openai-codex" while the
  // configured entry may say "codex", and the duplicate would render twice.
  const activeName = activeProvider?.trim();
  const active = activeName ? detectProvider(activeName) ?? activeName.toLowerCase() : undefined;
  const trimmed = raw?.trim().toLowerCase();
  const entries = !trimmed || trimmed === "none"
    ? []
    : trimmed === "auto" || trimmed === "all"
      ? authenticated
      : trimmed.split(",");
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const entry of entries) {
    const candidate = entry.trim();
    if (!candidate) continue;
    const key = detectProvider(candidate) ?? candidate.toLowerCase();
    if (key === active || seen.has(key)) continue;
    seen.add(key);
    resolved.push(key);
  }
  return resolved;
}

/**
 * A quota snapshot for one pi provider, with any newer windows the provider
 * published on its own response headers laid over the polled reading.
 */
export async function fetchQuota(piProvider: string, options: FooterQuotaFetchOptions = {}): Promise<QuotaSnapshot | null> {
  if (typeof piProvider !== "string" || !piProvider.trim()) return null;
  const snapshot = await fetchQuotaForProvider(piProvider, options);
  const key = detectProvider(piProvider) ?? piProvider.trim().toLowerCase();
  const merged = mergeProviderHeaderWindows(key, snapshot);
  return merged && merged !== snapshot ? { ...merged, includesHeaderWindows: true } : snapshot;
}

async function fetchQuotaForProvider(piProvider: string, options: FooterQuotaFetchOptions = {}): Promise<QuotaSnapshot | null> {
  const source = options.source ?? resolveUsageSource();
  const key = detectProvider(piProvider);
  const requested = piProvider.trim().toLowerCase();

  // Claude Code manages its own login, which can differ from Pi's Anthropic
  // account. Let enabled CodexBar supply the meter rather than asking Pi first.
  const preferClaudeCode = source === "auto" && requested === CLAUDE_CODE_PROVIDER &&
    (options.explicit || isCodexbarEnabled("claude"));
  if (source === "codexbar" || preferClaudeCode) {
    // Prefer CodexBar's numbers, but keep the shared fetcher as insurance: on
    // Linux some CodexBar strategies are macOS-only where the fetcher's API
    // reads work.
    // Only the CLI budget is forwarded: the footer's `timeoutMs` bounds an HTTP
    // fetch, and CodexBar's web sources legitimately take longer than that.
    const fromCodexbar = await fetchCodexbarCached(key ?? requested, options.force);
    if (fromCodexbar && !fromCodexbar.error && (!preferClaudeCode || fromCodexbar.windows.length > 0)) {
      return fromCodexbar;
    }
    const fromBuiltin = key ? await fetchBuiltinQuota(key, options) : null;
    return fromBuiltin ?? fromCodexbar;
  }

  const fromBuiltin = key ? await fetchBuiltinQuota(key, options) : null;
  if (fromBuiltin || source === "builtin") return fromBuiltin;

  const fallback = key ?? requested;
  if (!options.explicit && !isCodexbarEnabled(fallback)) return null;
  return fetchCodexbarCached(fallback, options.force);
}

/**
 * CodexBar through the cross-process cache.
 *
 * A snapshot another session already paid for is served from disk unless the
 * caller forces a refresh; a real reading is written back for the next session.
 * Errors are not written to disk; the refresh loop owns retry cooldowns.
 */
async function fetchCodexbarCached(
  provider: string,
  force: boolean | undefined,
): Promise<QuotaSnapshot | null> {
  if (!force) {
    const cached = await readCachedQuota(provider);
    if (cached) return { ...cached, source: "codexbar" };
  }
  const snapshot = await fetchCodexbarUsage(provider, { force });
  if (snapshot && !snapshot.error && snapshot.windows.length > 0) {
    await writeCachedQuota(provider, snapshot);
  }
  return snapshot && { ...snapshot, source: "codexbar" };
}

/** One provider through the shared fetcher, with its credential-keyed cache. */
async function fetchBuiltinQuota(key: string, options: FooterQuotaFetchOptions): Promise<QuotaSnapshot | null> {
  // Only cache requests whose effective credential is supplied by the caller.
  // Providers that resolve credentials internally may switch accounts while pi
  // is running, so a provider-only cache key could show another account's data.
  // The two Codex sources answer from different places (an HTTP endpoint and a
  // local process), so they must not share a cache entry.
  const codexSource = key === "codex" ? options.codexSource ?? resolveCodexSource() : undefined;
  const cacheKey = options.apiKey
    ? `${key}${codexSource ? `:${codexSource}` : ""}:${createHash("sha256").update(options.apiKey).digest("hex").slice(0, 16)}`
    : null;
  const cached = cacheKey && !options.force ? cache.get(cacheKey) : undefined;
  const source = codexSource === "app-server" ? "codex app-server" : "builtin";
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return { ...cached, source };

  evictStaleCache();

  let result: QuotaSnapshot | null;
  try {
    if (key === "opencode-go") {
      result = await fetchOpencodeGoUsage(options);
    } else if (codexSource) {
      result = await fetchProviderUsage(key, { ...options, codexSource });
    } else {
      result = await fetchProviderUsage(key, options);
    }
  } catch (error) {
    result = {
      provider: key,
      windows: [],
      error: safeError(error),
      fetchedAt: Date.now(),
    };
  }

  if (!result) return null;

  // A failure is not a reading; cooldowns are separate from the quota cache.
  if (cacheKey && !result.error) {
    cache.set(cacheKey, result);
    evictStaleCache();
  }
  return { ...result, source };
}

/** Number of cached quota snapshots — test-support read for cache eviction. */
export function quotaCacheSize(): number {
  return cache.size;
}
