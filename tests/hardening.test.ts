import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  contextUsageColor,
  fmtTokens,
  rainbowText,
  shortenPath,
  thinkingColor,
} from "../lib/footer-engine/format.ts";
import { renderFooter, type FooterInput } from "../lib/footer-engine/index.ts";
import { builtinRenderers } from "../lib/footer-engine/segments.ts";
import { createDefaultSettings, updateSetting, validateSettings, validateSettingsOverride } from "../lib/settings/domain.ts";
import { toSettingsListItems } from "../lib/settings/tui.ts";
import { createMemoryBackend } from "../lib/storage/memory-backend.ts";
import { createFileBackend } from "../lib/storage/file-backend.ts";
import { createStorage, getAgentDir, normalizeAgentDirEnv } from "../lib/storage/index.ts";
import { getAgentDir as sharedGetAgentDir } from "@juanbenjumea/pi-provider-usage-fetcher/auth.ts";
import { createMemorySettingsStorage, loadScopedSettings, projectSettingsDir, saveSettings } from "../lib/settings/index.ts";
import { createFileStorage } from "../lib/storage/index.ts";
import { quotaProviderKey, detectProvider, fetchQuota, setProviderAliasSource } from "../lib/quota-provider.ts";
import { readCachedQuota, setQuotaCacheDir, writeCachedQuota } from "../lib/quota-cache.ts";
import { createQuotaPoller, isTransientQuotaError } from "../lib/quota-poll.ts";
import { formatQuotaReport } from "../lib/quota-report.ts";
import { codexbarConfigPath, codexbarProviderId, parseCodexbarOutput, piProviderFromCodexbar } from "../lib/codexbar-quota.ts";
import { formatRanking, matchModels, parseSwitchArgs, rankModels } from "../lib/model-switch.ts";
import {
  clearProviderHeaderSamples,
  mergeProviderHeaderWindows,
  providerHeaderSample,
  recordProviderResponseHeaders,
} from "../lib/provider-headers.ts";

const plainTheme = {
  fg: (_color: string, text: string) => text,
} as unknown as FooterInput["theme"];

function baseInput(overrides: Partial<FooterInput> = {}): FooterInput {
  return {
    model: "claude/sonnet",
    provider: "claude",
    thinkingLevel: "medium",
    runtimeMs: 1000,
    isStreaming: false,
    currentTurnStartTime: null,
    currentTurnFirstTokenTime: null,
    currentTurnUpdateCount: 0,
    lastTurnTps: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
    totalCacheRead: 0,
    currentTurnOutputTokens: 0,
    turnNumber: 0,
    fastModeSupported: false,
    fastModeEnabled: false,
    serviceTier: null,
    contextUsage: null,
    cwd: "/tmp/project",
    showFullPath: false,
    gitBranch: null,
    gitDiffAdded: 0,
    gitDiffRemoved: 0,
    settings: { segments: createDefaultSettings().segments, contextZones: createDefaultSettings().contextZones },
    theme: plainTheme,
    quotaUsage: null,
    ...overrides,
  };
}

test("format helpers handle max thinking, non-finite percentages, and Windows separators", () => {
  assert.equal(thinkingColor("max"), "thinkingXhigh");
  assert.equal(contextUsageColor(Number.NaN, 70, 85), "success");
  const home = homedir();
  assert.equal(shortenPath(`${home}/a`), "~/a");
  assert.equal(fmtTokens(Number.POSITIVE_INFINITY), "0");
  assert.equal(rainbowText("abc"), "abc");
});

test("segment renderers sanitize non-finite and negative counters", () => {
  const input = baseInput({
    totalCost: Number.NaN,
    totalInputTokens: -5,
    totalOutputTokens: Number.NaN,
    totalCacheRead: Number.NaN,
    gitBranch: "main",
    gitDiffAdded: Number.NaN,
    gitDiffRemoved: -2,
    turnNumber: 0,
  });
  assert.equal(builtinRenderers.cost!(input), "$0.00");
  assert.equal(builtinRenderers.tokens!(input), "↑0 ↓0");
  assert.equal(builtinRenderers.cache!(input), "");
  assert.equal(builtinRenderers.turnCount!(input), "");
  assert.equal(builtinRenderers.git!(input), "main");
});

test("usage bars sanitize provider tags and clamp percentages", () => {
  const input = baseInput({
    quotaUsage: {
      provider: "  My Provider!!  ",
      windows: [{ label: "5h", usedPercent: 140, resetsIn: "1h" }],
      fetchedAt: Date.now(),
    },
  });
  const rendered = builtinRenderers.usageBars!(input);
  assert.match(rendered, /^my-provider/);
  assert.match(rendered, /100%/);
});

test("renderFooter survives zero width and non-finite input", () => {
  const input = baseInput({ runtimeMs: Number.NaN, totalCost: Number.NaN });
  assert.deepEqual(renderFooter(input, 0), []);
  assert.doesNotThrow(() => renderFooter(input, 20));
});

test("settings validation ignores prototype keys and non-object documents", () => {
  assert.equal(validateSettings([]).preset, "standard");
  const override = validateSettingsOverride({
    segments: { constructor: true, toString: true, tps: true },
    contextZones: [],
    providerAliases: [],
  });
  assert.deepEqual(override, { segments: { tps: true } });
  assert.deepEqual(validateSettingsOverride({ contextZones: {}, providerAliases: {} }), {});
});

test("footer visibility is editable through the settings update path and list", () => {
  const config = createDefaultSettings();
  const result = updateSetting(config, "footerEnabled", "false");
  assert.equal(result.config.footerEnabled, false);
  const item = toSettingsListItems(result.config).find((entry) => entry.id === "footerEnabled");
  assert.ok(item);
  assert.equal(item.currentValue, "false");
});

test("zone updates reject partial numeric strings and keep the saved value", () => {
  const config = createDefaultSettings();
  const result = updateSetting(config, "expertZone", "70abc");
  assert.equal(result.config.contextZones.expert, config.contextZones.expert);
  assert.deepEqual(result.derivedUpdates, []);
});

test("settings list omits non-finite zone values from its choices", () => {
  const config = { ...createDefaultSettings(), contextZones: { expert: Number.NaN, warning: 85 } };
  const items = toSettingsListItems(config);
  const expert = items.find((entry) => entry.id === "expertZone")!;
  assert.equal(expert.values.includes("NaN"), false);
});

test("json defaults are cloned so caller mutation cannot poison later loads", async () => {
  const defaults = { nested: { count: 1 } };
  const store = createStorage(createMemoryBackend()).json<typeof defaults>("settings", { defaults });
  const first = await store.load();
  first.nested.count = 99;
  const second = await store.load();
  assert.equal(second.nested.count, 1);
});

test("json store refuses to save a value that does not serialize", async () => {
  const store = createStorage(createMemoryBackend()).json<undefined>("settings");
  await assert.rejects(store.save(undefined), /Cannot serialize/);
});

test("memory backend read waits for an un-awaited write", async () => {
  const backend = createMemoryBackend();
  const pending = backend.write("a.json", "value");
  assert.equal(await backend.read("a.json"), "value");
  await pending;
});

test("file backend read waits for an un-awaited write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-"));
  try {
    const backend = createFileBackend({ dir });
    const pending = backend.write("a.json", "value");
    assert.equal(await backend.read("a.json"), "value");
    await pending;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend recovers a stale lock once across concurrent writers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-"));
  try {
    const lockPath = join(dir, "a.json.lock");
    mkdirSync(lockPath);
    const ownerPath = join(lockPath, "owner");
    writeFileSync(ownerPath, "dead-owner");
    const stale = new Date(Date.now() - 60_000);
    utimesSync(ownerPath, stale, stale);

    const first = createFileBackend({ dir });
    const second = createFileBackend({ dir });
    await Promise.all([
      first.write("a.json", "one"),
      second.write("a.json", "two"),
    ]);
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(`${lockPath}.recover`), false);
    assert.ok(["one", "two"].includes(await first.read("a.json") ?? ""));
    assert.deepEqual(readdirSync(dir), ["a.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file backend removes its temp file when a write fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-"));
  try {
    const backend = createFileBackend({ dir });
    // A directory at the target path makes rename fail after the temp write.
    mkdirSync(join(dir, "a.json"));
    await assert.rejects(backend.write("a.json", "value"));
    assert.deepEqual(readdirSync(dir), ["a.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent dir expands a leading tilde", () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    assert.equal(getAgentDir(), join(homedir(), "custom-agent"));
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

test("agent dir normalization aligns local storage with the shared fetcher", () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    normalizeAgentDirEnv();
    assert.equal(getAgentDir(), join(homedir(), "custom-agent"));
    assert.equal(sharedGetAgentDir(), join(homedir(), "custom-agent"));
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});

test("a non-object project file is ignored rather than becoming the save target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-"));
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const projectStorage = createFileStorage({ dir: projectDir });
    await projectStorage.json("settings").save([1, 2, 3]);
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(createDefaultSettings(), globalStorage);
    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    assert.equal(scoped.scope, "global");
    assert.equal(scoped.fromProject, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("alias lookup ignores inherited object properties", () => {
  try {
    setProviderAliasSource(() => ({}) as Record<string, string>);
    assert.equal(detectProvider("constructor"), null);
    assert.equal(detectProvider("toString"), null);
    assert.equal(detectProvider("__proto__"), null);
    assert.equal(detectProvider(undefined as unknown as string), null);
    assert.equal(quotaProviderKey(undefined as unknown as string), "unknown");
    assert.equal(quotaProviderKey("   "), "unknown");
  } finally {
    setProviderAliasSource(undefined);
  }
});

test("quota disk cache rejects malformed windows and future timestamps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-cache-"));
  try {
    setQuotaCacheDir(dir);
    writeFileSync(join(dir, "quota-claude.json"), JSON.stringify({
      provider: "claude",
      windows: [{ label: "5h", usedPercent: "lots" }],
      fetchedAt: Date.now(),
    }));
    assert.equal(await readCachedQuota("claude"), null);
    writeFileSync(join(dir, "quota-claude.json"), JSON.stringify({
      provider: "claude",
      windows: [{ label: "5h", usedPercent: 10 }],
      fetchedAt: Date.now() + 10 * 60_000,
    }));
    assert.equal(await readCachedQuota("claude"), null);
  } finally {
    setQuotaCacheDir(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quota disk cache refuses malformed snapshots and separates sanitized ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-hardening-cache-"));
  try {
    setQuotaCacheDir(dir);
    await writeCachedQuota("bad", {
      provider: "bad",
      windows: [{ label: "5h", usedPercent: Number.NaN }],
      fetchedAt: Date.now(),
    });
    assert.equal(readdirSync(dir).length, 0);
    await writeCachedQuota("a/b", { provider: "a/b", windows: [{ label: "5h", usedPercent: 1 }], fetchedAt: Date.now() });
    await writeCachedQuota("a?b", { provider: "a?b", windows: [{ label: "5h", usedPercent: 2 }], fetchedAt: Date.now() });
    assert.equal(readdirSync(dir).length, 2);
    assert.equal((await readCachedQuota("a/b"))?.windows[0]?.usedPercent, 1);
    assert.equal((await readCachedQuota("a?b"))?.windows[0]?.usedPercent, 2);
  } finally {
    setQuotaCacheDir(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quota poller recognizes network-level transient failures", async () => {
  assert.equal(isTransientQuotaError("connect ECONNRESET 1.2.3.4:443"), true);
  assert.equal(isTransientQuotaError("HTTP 401"), false);
  assert.equal(isTransientQuotaError(undefined), false);
  const poll = createQuotaPoller(() => 0);
  const result = await poll("claude", async () => ({
    provider: "Claude",
    windows: [],
    error: "ETIMEDOUT",
    fetchedAt: 1,
  }));
  assert.match(result?.error ?? "", /ETIMEDOUT/);
});

test("quota report clamps invalid window percentages", () => {
  const report = formatQuotaReport({
    provider: "Claude",
    windows: [{ label: "5h", usedPercent: Number.NaN }, { label: "Week", usedPercent: 140 }],
    fetchedAt: 0,
  }, []);
  assert.match(report, /5h: 0% used/);
  assert.match(report, /Week: 100% used/);
});

test("codexbar parsing handles string errors, case-insensitive ids, and locale amounts", () => {
  const failed = parseCodexbarOutput("codex", JSON.stringify({ provider: "CODEX", error: "token expired" }));
  assert.equal(failed.error, "token expired");
  const credits = parseCodexbarOutput("openrouter", JSON.stringify({
    provider: "openrouter",
    usage: {
      details: [{ title: "Credits", rows: [
        { label: "Used", value: "1,234.50" },
        { label: "Total", value: "2 000,00" },
      ] }],
    },
  }));
  assert.equal(Math.round(credits.windows[0]!.usedPercent), 62);
  assert.equal(codexbarProviderId("__proto__"), null);
  assert.equal(piProviderFromCodexbar("__proto__"), "__proto__");
  assert.equal(codexbarConfigPath({ CODEXBAR_CONFIG: "~/cfg.json" }, "/home/u"), "/home/u/cfg.json");
  assert.equal(codexbarConfigPath({ CODEXBAR_CONFIG: "~other/cfg.json" }, "/home/u"), "~other/cfg.json");
});

test("model ranking ignores prototype keys and handles invalid limits", () => {
  const models = [{ provider: "__proto__", id: "m" }];
  const ranking = rankModels(models, {});
  assert.equal(ranking.unmetered.length, 1);
  assert.equal(ranking.ranked.length, 0);
  assert.deepEqual(formatRanking(ranking, 0).slice(0, 0), []);
  assert.deepEqual(formatRanking(ranking, Number.NaN), ["No meter: __proto__"]);
  assert.deepEqual(matchModels(models, "m", [undefined as unknown as string]).length, 1);
  assert.deepEqual(parseSwitchArgs(undefined), { query: "", dryRun: false, excludeProviders: [] });
});

test("header sampling ignores non-string values and keeps unique labels", () => {
  clearProviderHeaderSamples();
  try {
    const now = Date.now();
    recordProviderResponseHeaders(200, { "anthropic-ratelimit-unified-5h-utilization": 0.2 } as unknown as Record<string, string>, now);
    assert.equal(providerHeaderSample("claude"), undefined);
    recordProviderResponseHeaders(200, {
      "anthropic-ratelimit-unified-5h-utilization": "0.2",
      "anthropic-ratelimit-unified-5h-reset": String(Math.floor((now + 3600_000) / 1000)),
    }, now);
    assert.ok(providerHeaderSample("claude"));
    const merged = mergeProviderHeaderWindows("claude", {
      provider: "Claude",
      windows: [{ label: "5h", usedPercent: 10 }],
      fetchedAt: now,
    });
    assert.equal(merged?.windows.filter((w) => w.label === "5h").length, 1);
  } finally {
    clearProviderHeaderSamples();
  }
});

test("fetchQuota returns null for an empty provider id", async () => {
  assert.equal(await fetchQuota("   "), null);
});
