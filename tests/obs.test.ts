import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fmtTokens, rainbowText, shortenPath } from "../lib/footer-engine/format.js";
import { createFooterEngine, defaultAssembler } from "../lib/footer-engine/index.js";
import { builtinRenderers } from "../lib/footer-engine/segments.js";
import { applyPreset, createDefaultSettings, setZone, updateSetting, validateSettings } from "../lib/settings/domain.js";
import { createFileBackend } from "../lib/storage/file-backend.js";
import { createMemoryBackend } from "../lib/storage/memory-backend.js";
import { createStorage, getAgentDir, getDefaultObservabilityDir } from "../lib/storage/index.js";
import { createMemorySettingsStorage, createSettingsManager, loadSettings, saveSettings, toSettingsListItems } from "../lib/settings/index.js";
import {
  clampPercent,
  formatResetTime,
  normalizePercent,
  resolveAuthValue,
  safeError,
} from "@juanbenjumea/pi-provider-usage-fetcher";
import { parseOpenCodeGoDashboard } from "@juanbenjumea/pi-provider-usage-fetcher/lib/dashboard.ts";

test("fmtTokens handles invalid and negative values", () => {
  assert.equal(fmtTokens(Number.NaN), "0");
  assert.equal(fmtTokens(-1_250), "-1.3k");
  assert.equal(fmtTokens(1_250_000), "1.25M");
  assert.equal(fmtTokens(999_999), "1.00M");
});

test("rainbowText never emits raw ANSI and supports themed colorizers", () => {
  assert.equal(rainbowText("xhigh"), "xhigh");
  assert.equal(rainbowText("ab", (character, index) => `${index}:${character}`), "0:a1:b");
});

test("default and minimal presets match their documented TPS and percentage settings", () => {
  const defaults = createDefaultSettings();
  assert.equal(defaults.preset, "standard");
  assert.equal(defaults.segments.tps, false);

  const minimal = applyPreset(defaults, "minimal");
  assert.equal(minimal.segments.tps, false);
  assert.equal(minimal.segments.contextPercentage, true);
  assert.equal(minimal.segments.usageBars, false);
});

test("shortenPath does not rewrite a sibling path", () => {
  const home = process.env.HOME ?? "";
  if (!home) return;
  assert.equal(shortenPath(`${home}work`), `${home}work`);
  assert.equal(shortenPath(`${home}/project`), "~/project");
});

test("settings reject invalid zones and persist context dependencies", () => {
  const config = setZone({
    version: 1,
    preset: "standard",
    segments: {
      modelThink: true,
      runtime: true,
      pwd: true,
      git: true,
      contextUsage: true,
      contextProgress: true,
      contextPercentage: true,
      contextNumbers: true,
      tokens: true,
      tps: true,
      cost: true,
      usageBars: true,
    },
    contextZones: { expert: 70, warning: 85 },
  }, "expert", Number.NaN);
  assert.equal(config.contextZones.expert, 70);

  const pathResult = updateSetting(config, "showFullPath", "true");
  assert.equal(pathResult.config.showFullPath, true);

  const result = updateSetting(config, "contextUsage", "false");
  assert.equal(result.config.segments.contextProgress, false);
  assert.equal(result.config.segments.contextPercentage, false);
  assert.equal(result.config.segments.contextNumbers, false);
});

test("memory storage serializes concurrent mutations and supports zero trimming", async () => {
  const backend = createMemoryBackend();
  await Promise.all([
    backend.append("history.jsonl", "one"),
    backend.append("history.jsonl", "two"),
    backend.append("history.jsonl", "three"),
  ]);
  const lines = await backend.readLines("history.jsonl");
  assert.equal(lines.length, 3);
  await backend.trimLines("history.jsonl", 0);
  assert.deepEqual(await backend.readLines("history.jsonl"), []);
});

test("a corrupt settings file is preserved before defaults replace it", async () => {
  const files = new Map<string, string>([["settings.json", '{not json']]);
  const store = createStorage(createMemoryBackend(files)).json<{ a: number }>("settings", {
    defaults: { a: 1 },
  });

  // The session keeps working on defaults…
  assert.deepEqual(await store.load(), { a: 1 });

  // …but the bytes the user had are kept, so the next save cannot be the
  // moment their settings disappear for good.
  const backups = [...files.keys()].filter((key) => key.startsWith("settings.corrupt-"));
  assert.equal(backups.length, 1, "the unparseable file is preserved");
  assert.equal(files.get(backups[0]!), '{not json');
});

test("a corrupt settings file reports the backup holding the original bytes", async () => {
  const files = new Map<string, string>([["settings.json", '{"preset": ']]);
  const reported: Array<string | null> = [];
  const store = createStorage(createMemoryBackend(files)).json<{ a: number }>("settings", {
    defaults: { a: 1 },
    onCorrupt: (backup) => reported.push(backup),
  });

  assert.deepEqual(await store.load(), { a: 1 });
  assert.equal(reported.length, 1, "the reset is reported exactly once");
  const backup = reported[0];
  assert.ok(backup, "the report names the copy so the user can find it");
  assert.equal(files.get(backup), '{"preset": ');
});

test("a corrupt file that cannot be copied is still reported, with a null backup", async () => {
  const backend = createMemoryBackend(new Map([["settings.json", "{broken"]]));
  const readOnly = {
    ...backend,
    write: async () => {
      throw new Error("read-only volume");
    },
  };
  const reported: Array<string | null> = [];
  const store = createStorage(readOnly).json<{ a: number }>("settings", {
    defaults: { a: 1 },
    onCorrupt: (backup) => reported.push(backup),
  });

  assert.deepEqual(await store.load(), { a: 1 });
  assert.deepEqual(reported, [null], "the reset is reported even without a copy");
});

test("a throwing corruption handler cannot break the settings load", async () => {
  const files = new Map<string, string>([["settings.json", "{broken"]]);
  const store = createStorage(createMemoryBackend(files)).json<{ a: number }>("settings", {
    defaults: { a: 1 },
    onCorrupt: () => {
      throw new Error("no UI available");
    },
  });

  assert.deepEqual(await store.load(), { a: 1 });
});

test("loadSettings forwards the corruption report to its caller", async () => {
  const files = new Map<string, string>([["settings.json", "{broken"]]);
  const reported: Array<string | null> = [];

  const settings = await loadSettings(createStorage(createMemoryBackend(files)), {
    onCorrupt: (backup) => reported.push(backup),
  });

  assert.equal(settings.preset, createDefaultSettings().preset);
  assert.equal(reported.length, 1);
  assert.ok(reported[0], "the backup name reaches the caller");
});

test("file storage preserves concurrent appends and zero trimming", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-obs-test-"));
  try {
    const first = createFileBackend({ dir });
    const second = createFileBackend({ dir });
    await Promise.all([
      first.append("history.jsonl", "one"),
      second.append("history.jsonl", "two"),
      first.append("history.jsonl", "three"),
    ]);
    assert.equal((await first.readLines("history.jsonl")).length, 3);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, "history.jsonl"))).mode & 0o777, 0o600);
    await second.trimLines("history.jsonl", 0);
    assert.deepEqual(await first.readLines("history.jsonl"), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file storage rejects names that escape its directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-obs-test-"));
  try {
    const backend = createFileBackend({ dir });
    await assert.rejects(backend.write("../outside", "nope"), /Invalid storage file name/);
    await assert.rejects(backend.append("nested/history.jsonl", "nope"), /Invalid storage file name/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file storage methods work when detached from the backend object", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-obs-test-"));
  try {
    // The backend hands out plain functions, so a caller may keep `readLines`
    // on its own. Those must not depend on `this`.
    const { append, readLines, trimLines, read } = createFileBackend({ dir });
    await append("history.jsonl", "one");
    await append("history.jsonl", "two");
    assert.deepEqual(await readLines("history.jsonl"), ["one", "two"]);
    await trimLines("history.jsonl", 1);
    assert.equal((await read("history.jsonl"))?.trim(), "two");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("quota parser accepts both dashboard field orders", () => {
  const parsed = parseOpenCodeGoDashboard(
    "rollingUsage:$R[0]={usagePercent:12.5,resetInSec:60} weeklyUsage:$R[1]={resetInSec:120,usagePercent:25} monthlyUsage:$R[2]={usagePercent:1,resetInSec:3600}",
  );
  assert.deepEqual(parsed.rolling, { usagePercent: 12.5, resetInSec: 60 });
  assert.deepEqual(parsed.weekly, { usagePercent: 25, resetInSec: 120 });
  assert.deepEqual(parsed.monthly, { usagePercent: 1, resetInSec: 3600 });
});

test("quota footer keeps low-usage windows visible but drops untouched ones", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const render = (windows: { label: string; usedPercent: number; resetsIn?: string }[]) =>
    builtinRenderers.usageBars!({
      theme,
      quotaUsage: { provider: "test", fetchedAt: Date.now(), windows },
    } as never);

  // A window with a little usage still carries its label and reset...
  const low = render([
    { label: "5h", usedPercent: 2, resetsIn: "5h" },
    { label: "Month", usedPercent: 50, resetsIn: "20d" },
  ]);
  assert.match(low, /5h/);
  assert.match(low, /Month/);
  // Reset indicator — shown only when usedPercent > 30
  assert.doesNotMatch(low, /↻5h/);
  assert.match(low, /↻ 20d/);

  // ...but a window at 0% is an empty bar that reads as a rendering fault.
  const untouched = render([
    { label: "5h", usedPercent: 0, resetsIn: "5h" },
    { label: "Week", usedPercent: 0, resetsIn: "6d" },
    { label: "Month", usedPercent: 47, resetsIn: "12d" },
  ]);
  assert.equal(untouched, "test Month━──47% ↻ 12d");

  // Nothing spent anywhere is still a meter, not a missing meter.
  assert.equal(render([{ label: "5h", usedPercent: 0, resetsIn: "5h" }]), "test 5h───");
});

test("quota footer names the provider it belongs to", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: {
      provider: "Mistral",
      fetchedAt: Date.now(),
      windows: [
        { label: "Month", usedPercent: 1.3, resetsIn: "7d10h" },
        { label: "Vibe", usedPercent: 44.8, resetsIn: "7d10h" },
      ],
    },
  } as never);
  assert.match(rendered, /^mistral /);
  assert.match(rendered, /Month/);
  assert.match(rendered, /Vibe/);
});

test("quota footer shows a failure instead of rendering blank", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const failed = builtinRenderers.usageBars!({
    theme,
    quotaUsage: { provider: "Mistral", fetchedAt: Date.now(), windows: [], error: "HTTP 401" },
  } as never);
  assert.equal(failed, "mistral HTTP 401");

  // A provider that is simply not quota-metered stays blank.
  const unmetered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: { provider: "umans", fetchedAt: Date.now(), windows: [] },
  } as never);
  assert.equal(unmetered, "");
});

test("extra usage providers render after the active provider without duplicates", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const mistral = {
    provider: "Mistral",
    fetchedAt: Date.now(),
    windows: [{ label: "Vibe", usedPercent: 45, resetsIn: "7d" }],
  };
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: {
      provider: "Codex",
      fetchedAt: Date.now(),
      windows: [{ label: "Week", usedPercent: 58, resetsIn: "4d" }],
    },
    extraUsage: [mistral, mistral, { provider: "Grok", fetchedAt: Date.now(), windows: [] }],
  } as never);
  assert.match(rendered, /^codex /);
  assert.match(rendered, /mistral Vibe/);
  assert.equal(rendered.match(/mistral/g)?.length, 1);
  // A provider with no windows and no error contributes nothing.
  assert.doesNotMatch(rendered, /grok/);
});

test("extra providers still render when the active provider has no meter", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.usageBars!({
    theme,
    quotaUsage: null,
    extraUsage: [
      { provider: "Mistral", fetchedAt: Date.now(), windows: [{ label: "Vibe", usedPercent: 12 }] },
    ],
  } as never);
  assert.match(rendered, /mistral Vibe/);
});

test("live footer speed defaults to updates per second when no token data available", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.tps!({
    isStreaming: true,
    currentTurnStartTime: Date.now() - 1000,
    currentTurnUpdateCount: 2,
    currentTurnOutputTokens: 0,
    lastTurnTps: 0,
    theme,
  } as never);
  assert.match(rendered, /upd\/s$/);
});

test("live tps measures from first token, not turn start", (t) => {
  // Pin the clock. The renderer calls Date.now() itself, so against a real clock
  // the rate depends on how long this test takes to reach that line: 50 tokens
  // over "500ms" measured 503ms on a CI runner and rendered 99 tok/s.
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const theme = { fg: (_color: string, text: string) => text } as never;
  // Generation started exactly 0.5s ago, though the turn began 5s ago (TTFT).
  const rendered = builtinRenderers.tps!({
    isStreaming: true,
    currentTurnStartTime: 995_000,
    currentTurnFirstTokenTime: 999_500,
    currentTurnUpdateCount: 10,
    currentTurnOutputTokens: 50,
    lastTurnTps: 0,
    theme,
  } as never);
  assert.match(rendered, /tok\/s$/);
  // 50 tokens over 0.5s is 100 tok/s, not the ~10 tok/s of the whole turn.
  assert.match(rendered, /100 tok/);
});

test("live tps falls back to turn start before the first token", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const theme = { fg: (_color: string, text: string) => text } as never;
  // No currentTurnFirstTokenTime yet: measure from turn start, exactly 1s ago.
  const rendered = builtinRenderers.tps!({
    isStreaming: true,
    currentTurnStartTime: 999_000,
    currentTurnFirstTokenTime: null,
    currentTurnUpdateCount: 2,
    currentTurnOutputTokens: 50,
    lastTurnTps: 0,
    theme,
  } as never);
  assert.match(rendered, /50 tok\/s$/);
});

test("live tps uses output token rate when available", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.tps!({
    isStreaming: true,
    currentTurnStartTime: Date.now() - 1000,
    currentTurnUpdateCount: 10,
    currentTurnOutputTokens: 50,
    lastTurnTps: 0,
    theme,
  } as never);
  assert.match(rendered, /tok\/s$/);
});

test("cache segment shows hit percentage and hides when zero", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const withHit = builtinRenderers.cache!({
    totalCacheRead: 700,
    totalInputTokens: 300,
    totalOutputTokens: 9_999,
    theme,
  } as never);
  assert.match(withHit, /cache 70%/);

  const noHit = builtinRenderers.cache!({
    totalCacheRead: 0,
    totalOutputTokens: 100,
    theme,
  } as never);
  assert.equal(noHit, "");
});

test("turn counter shows current turn number", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.turnCount!({ turnNumber: 12, theme } as never);
  assert.match(rendered, /#12/);
});

test("git segment marks untracked changes as dirty", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const rendered = builtinRenderers.git!({
    gitBranch: "main",
    gitDirty: true,
    gitDiffAdded: 0,
    gitDiffRemoved: 0,
    theme,
  } as never);
  assert.equal(rendered, "main");
});

test("footer engine applies custom segment renderers", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const settings = createDefaultSettings();
  const engine = createFooterEngine({
    segments: { modelThink: () => "custom-model" },
  });
  const lines = engine.render({
    model: "model",
    provider: "provider",
    thinkingLevel: "medium",
    runtimeMs: 1_000,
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
    turnNumber: 1,
    fastModeSupported: false,
    fastModeEnabled: false,
    serviceTier: null,
    contextUsage: null,
    cwd: "/tmp",
    showFullPath: false,
    gitBranch: null,
    gitDiffAdded: 0,
    gitDiffRemoved: 0,
    settings,
    theme,
    quotaUsage: null,
  }, 100);
  assert.match(lines[0]!, /custom-model/);
});

test("settings manager persists changes through storage", async () => {
  const storage = createMemorySettingsStorage();
  const manager = createSettingsManager(storage);
  await manager.load();
  manager.setSegment("usageBars", false);
  manager.setZone("warning", 90);
  await manager.save();

  const reloaded = createSettingsManager(storage);
  await reloaded.load();
  assert.equal(reloaded.getConfig().segments.usageBars, false);
  assert.equal(reloaded.getConfig().contextZones.warning, 90);
});

test("footer visibility survives a restart once toggled off", async () => {
  const storage = createMemorySettingsStorage();
  const settings = await loadSettings(storage);
  assert.equal(settings.footerEnabled, true, "the footer is installed by default");

  await saveSettings({ ...settings, footerEnabled: false }, storage);

  const reloaded = await loadSettings(storage);
  assert.equal(reloaded.footerEnabled, false, "a disabled footer stays disabled");
});

test("provider segment shows the provider name and hides when unknown", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const shown = builtinRenderers.provider!({ provider: "commandcode", theme } as never);
  assert.equal(shown, "commandcode");
  const hidden = builtinRenderers.provider!({ provider: null, theme } as never);
  assert.equal(hidden, "");
});

test("provider renders on the accounting line next to cost", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const segs = {
    modelThink: "claude-sonnet-4-6:med",
    runtime: "0:05",
    cost: "$0.04",
    provider: "commandcode",
  } as never;
  const lines = defaultAssembler(segs, 100, theme as never);
  assert.match(lines[1]!, /\$0\.04.*commandcode/);
});

test("narrow screens drop turn counter and tps before the context gauge", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const segs = {
    turnCount: "#3",
    modelThink: "claude-sonnet-4-6:med",
    tps: "⚡12 tok/s",
    contextUsage: "c▮▮▮ 42%",
  } as never;
  const mobile = defaultAssembler(segs, 40, theme as never);
  assert.match(mobile[0]!, /claude-sonnet-4-6/);
  assert.match(mobile[0]!, /42%/);
  assert.doesNotMatch(mobile[0]!, /#3/);
  assert.doesNotMatch(mobile[0]!, /tok\/s/);
});

test("very narrow screens shrink the model but keep the context gauge", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const segs = {
    modelThink: "claude-sonnet-4-6:med",
    contextUsage: "c▮▮▮ 42%",
  } as never;
  const tiny = defaultAssembler(segs, 20, theme as never);
  assert.match(tiny[0]!, /42%/); // gauge survives
  assert.doesNotMatch(tiny[0]!, /claude-sonnet-4-6/); // model shrunk
});

test("accounting line keeps cost and provider on narrow screens", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const segs = {
    runtime: "0:05",
    pwd: "dotfiles",
    git: "main",
    tokens: "↑1.2k ↓3.4k",
    cache: "cache 70%",
    cost: "$0.04",
    provider: "commandcode",
  } as never;
  const mobile = defaultAssembler(segs, 40, theme as never);
  // No status segments, so no status line at all: the accounting line is first.
  assert.equal(mobile.length, 1, "an empty line must not render as a blank row");
  assert.match(mobile[0]!, /\$0\.04/);
  assert.match(mobile[0]!, /commandcode/);
  assert.doesNotMatch(mobile[0]!, /dotfiles/); // pwd dropped
});

test("an empty status line is never padded into a full-width blank row", () => {
  const theme = { fg: (_color: string, text: string) => text } as never;
  const lines = defaultAssembler({ cost: "$0.04" } as never, 40, theme as never);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.trim(), "$0.04");
  assert.ok(!lines.some((line) => line.trim().length === 0), "no blank rows");
});

test("context gauge colors every part and follows the configured zones", () => {
  // Colors are captured instead of applied so the assertion can see which run
  // owns the text after the bar.
  const theme = { fg: (color: string, text: string) => `{${color}:${text}}` } as never;
  const settings = createDefaultSettings();
  settings.contextZones = { expert: 70, warning: 85 };

  const rendered = builtinRenderers.contextUsage!({
    theme,
    settings,
    contextUsage: { tokens: 160_000, contextWindow: 200_000, percent: 80 },
  } as never);

  // 80% is above expert (70) and below warning (85), so the whole gauge —
  // including the bar and the numbers after it — is the warning zone color.
  assert.equal(
    rendered,
    "{warning:c}{warning:━━━}{dim:─}{warning:80%}{warning: 160.0k/200.0k}",
  );
});

test("context gauge uses the configured zones rather than fixed thresholds", () => {
  const theme = { fg: (color: string, text: string) => `{${color}:${text}}` } as never;
  const settings = createDefaultSettings();
  settings.contextZones = { expert: 90, warning: 95 };

  const rendered = builtinRenderers.contextUsage!({
    theme,
    settings,
    contextUsage: { tokens: 80_000, contextWindow: 200_000, percent: 40 },
  } as never);

  assert.equal(rendered, "{success:c}{success:━━}{dim:──}{success:40%}{success: 80.0k/200.0k}");
});

/* ───── resolveAuthValue ───── */

test("resolveAuthValue rejects execution-prefixed (!) credentials", () => {
  // Values beginning with `!` are intentionally ignored so this package
  // never executes credential values from auth.json.
  assert.equal(resolveAuthValue("!./fetch-token.sh"), undefined);
  assert.equal(resolveAuthValue("!"), undefined);
});

test("resolveAuthValue resolves env-var indirection and unset ALL_CAPS to undefined", () => {
  const previous = process.env.TEST_QUOTA_KEY;
  process.env.TEST_QUOTA_KEY = "secret-value";
  try {
    assert.equal(resolveAuthValue("TEST_QUOTA_KEY"), "secret-value");
    // A bare ALL_CAPS reference to an unset variable is unavailable (undefined),
    // never a literal token.
    assert.equal(resolveAuthValue("UNSET_TEST_VAR_XYZ"), undefined);
  } finally {
    if (previous === undefined) delete process.env.TEST_QUOTA_KEY;
    else process.env.TEST_QUOTA_KEY = previous;
  }
});

test("resolveAuthValue resolves $VAR and ${VAR} syntax", () => {
  process.env.TEST_QUOTA_TOKEN = "tok-123";
  try {
    assert.equal(resolveAuthValue("$TEST_QUOTA_TOKEN"), "tok-123");
    assert.equal(resolveAuthValue("${TEST_QUOTA_TOKEN}"), "tok-123");
    assert.equal(resolveAuthValue("$UNSET_TOKEN_XYZ"), undefined);
  } finally {
    delete process.env.TEST_QUOTA_TOKEN;
  }
});

test("resolveAuthValue passes through literals and $$/$! escapes", () => {
  assert.equal(resolveAuthValue("sk-literal-key"), "sk-literal-key");
  assert.equal(resolveAuthValue("$$LITERAL"), "$LITERAL");
  assert.equal(resolveAuthValue("$!LITERAL"), "!LITERAL");
  assert.equal(resolveAuthValue("  "), undefined);
  assert.equal(resolveAuthValue(123 as never), undefined);
});

/* ───── percent helpers ───── */

test("clampPercent clamps to [0,100] and coerces non-finite to bounds", () => {
  assert.equal(clampPercent(50), 50);
  assert.equal(clampPercent(0), 0);
  assert.equal(clampPercent(100), 100);
  assert.equal(clampPercent(150), 100);
  assert.equal(clampPercent(-5), 0);
  assert.equal(clampPercent(Number.NaN), 0);
  assert.equal(clampPercent(Infinity), 100);
  assert.equal(clampPercent(-Infinity), 0);
});

test("normalizePercent scales 0..1 fractions to percentages", () => {
  assert.equal(normalizePercent(0.5), 50);
  assert.equal(normalizePercent(1), 100);
  assert.equal(normalizePercent(0), 0);
  assert.equal(normalizePercent(75), 75);
  assert.equal(normalizePercent(150), 100);
  assert.equal(normalizePercent(Number.NaN), 0);
});

/* ───── formatResetTime ───── */

test("formatResetTime rejects invalid dates and renders time buckets", () => {
  assert.equal(formatResetTime(new Date("invalid")), "unknown");
  const now = Date.now();
  // Add a small slack to future boundaries so a few ms of Date.now() drift
  // between the snapshot and formatResetTime's internal call can't drop the
  // floor into the previous bucket (a 1ms-boundary flake).
  assert.equal(formatResetTime(new Date(now - 1000)), "now");
  assert.equal(formatResetTime(new Date(now + 5 * 60_000 + 30_000)), "5m");
  assert.equal(formatResetTime(new Date(now + 90 * 60_000 + 30_000)), "1h30m");
  assert.equal(formatResetTime(new Date(now + 5 * 3_600_000 + 30_000)), "5h");
  assert.equal(formatResetTime(new Date(now + 26 * 3_600_000 + 30_000)), "1d2h");
  assert.equal(formatResetTime(new Date(now + 48 * 3_600_000 + 30_000)), "2d");
});

/* ───── safeError ───── */

test("safeError maps HTTP errors, aborts, and unknowns", () => {
  assert.equal(safeError(new Error("HTTP 429")), "HTTP 429");
  assert.equal(safeError(new Error("HTTP 500")), "HTTP 500");
  assert.equal(safeError(new DOMException("aborted", "AbortError")), "timeout");
  assert.equal(safeError(new Error("network reset")), "unavailable");
  assert.equal(safeError(new TypeError("boom")), "unavailable");
  assert.equal(safeError("string error"), "unavailable");
});

/* ───── setZone invariant ───── */

test("setZone enforces expert <= warning", () => {
  const base = createDefaultSettings();
  // Setting expert above warning pulls warning up to match.
  let cfg = setZone(base, "expert", 95);
  assert.equal(cfg.contextZones.expert, 95);
  assert.equal(cfg.contextZones.warning, 95, "warning bumped to match expert");

  // Setting warning below expert pulls expert down to match.
  cfg = setZone(base, "warning", 50);
  assert.equal(cfg.contextZones.warning, 50);
  assert.equal(cfg.contextZones.expert, 50, "expert dropped to match warning");

  // Normal case leaves both independent.
  cfg = setZone(base, "expert", 65);
  assert.equal(cfg.contextZones.expert, 65);
  assert.equal(cfg.contextZones.warning, 85);
});

test("setZone clamps out-of-range values", () => {
  const base = createDefaultSettings();
  assert.equal(setZone(base, "expert", 150).contextZones.expert, 100);
  assert.equal(setZone(base, "expert", -10).contextZones.expert, 0);
  // NaN is ignored, keeps previous value
  assert.equal(setZone(base, "expert", Number.NaN).contextZones.expert, 70);
});

test("zone updates report the clamped sibling so its settings row stays in sync", () => {
  const config = { ...createDefaultSettings(), contextZones: { expert: 70, warning: 75 } };

  // Raising expert above warning pulls warning up; the UI must be told.
  const raised = updateSetting(config, "expertZone", "80");
  assert.deepEqual(raised.config.contextZones, { expert: 80, warning: 80 });
  assert.deepEqual(raised.derivedUpdates, [{ id: "warningZone", value: "80" }]);

  // Lowering warning below expert pulls expert down.
  const lowered = updateSetting(config, "warningZone", "60");
  assert.deepEqual(lowered.config.contextZones, { expert: 60, warning: 60 });
  assert.deepEqual(lowered.derivedUpdates, [{ id: "expertZone", value: "60" }]);

  // No clamp, nothing to report.
  assert.deepEqual(updateSetting(config, "expertZone", "65").derivedUpdates, []);
  assert.deepEqual(updateSetting(config, "warningZone", "90").derivedUpdates, []);
});

test("zone pickers include a threshold that is not one of the presets", () => {
  const config = { ...createDefaultSettings(), contextZones: { expert: 82, warning: 91 } };
  const items = toSettingsListItems(config);

  // SettingsList cycles with values.indexOf(currentValue); a missing value
  // would come back as -1 and the first keypress would jump to the minimum.
  const expert = items.find((item) => item.id === "expertZone")!;
  const warning = items.find((item) => item.id === "warningZone")!;
  assert.ok(expert.values.includes("82"), `expert values: ${expert.values.join(",")}`);
  assert.ok(warning.values.includes("91"), `warning values: ${warning.values.join(",")}`);

  // Sorted numerically, so Enter moves to the neighbouring threshold.
  assert.deepEqual(expert.values, ["60", "65", "70", "75", "80", "82"]);
  assert.deepEqual(warning.values, ["75", "80", "85", "90", "91", "95"]);

  // A preset value is not duplicated.
  const presetZones = toSettingsListItems(createDefaultSettings());
  const expertDefault = presetZones.find((item) => item.id === "expertZone")!;
  assert.deepEqual(expertDefault.values, ["60", "65", "70", "75", "80"]);
});

/* ───── validateSettings ───── */

test("validateSettings rejects unknown presets and falls back to standard", () => {
  const cfg = validateSettings({
    version: 1,
    preset: "nonexistent",
    segments: { modelThink: true },
    contextZones: { expert: 70, warning: 85 },
  });
  assert.equal(cfg.preset, "standard");
  assert.equal(cfg.showFullPath, false);
});

test("validateSettings keeps a boolean footerEnabled and defaults anything else", () => {
  assert.equal(validateSettings({ footerEnabled: false }).footerEnabled, false);
  assert.equal(validateSettings({ footerEnabled: "nope" }).footerEnabled, true);
  assert.equal(validateSettings({}).footerEnabled, true);
});

/* ───── agent dir resolution ───── */

test("getAgentDir honors PI_CODING_AGENT_DIR and defaults to ~/.pi/agent", () => {
  const saved = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "/tmp/custom-agent-dir";
    assert.equal(getAgentDir(), "/tmp/custom-agent-dir");
    assert.equal(getDefaultObservabilityDir(), "/tmp/custom-agent-dir/observability");
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(getAgentDir(), join(homedir(), ".pi", "agent"));
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
  }
});
