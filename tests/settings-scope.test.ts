import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  mergeSettings,
  settingsToOverride,
  validateSettings,
  validateSettingsOverride,
  type SettingsOverride,
} from "../lib/settings/domain.ts";
import {
  createMemorySettingsStorage,
  hasProjectSettings,
  loadScopedSettings,
  projectSettingsDir,
  saveScopedSettings,
  saveSettings,
} from "../lib/settings/index.ts";
import { createFileStorage } from "../lib/storage/index.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-footer-scope."));
}

function globalConfig() {
  return validateSettings({
    segments: { tps: true, cost: false, git: true },
    contextZones: { expert: 60, warning: 90 },
    showFullPath: false,
    providerAliases: { vibe: "mistral" },
  });
}

/* ───── Merge semantics ───── */

test("a project file overrides only the keys it sets", () => {
  const merged = mergeSettings(globalConfig(), { segments: { cost: true } });
  assert.equal(merged.segments.cost, true);
  // Untouched segments keep following the global file.
  assert.equal(merged.segments.tps, true);
  assert.equal(merged.segments.git, true);
  assert.deepEqual(merged.contextZones, { expert: 60, warning: 90 });
  assert.deepEqual(merged.providerAliases, { vibe: "mistral" });
});

test("a preset applies first, and an explicit segment beside it wins", () => {
  const merged = mergeSettings(globalConfig(), { preset: "minimal", segments: { tps: true } });
  assert.equal(merged.preset, "minimal");
  // minimal turns git off; the project only asked for tps on top of that.
  assert.equal(merged.segments.git, false);
  assert.equal(merged.segments.tps, true);
});

test("project aliases add to the global ones instead of replacing them", () => {
  const merged = mergeSettings(globalConfig(), { providerAliases: { "my-claude": "claude" } });
  assert.deepEqual(merged.providerAliases, { vibe: "mistral", "my-claude": "claude" });
});

test("only project overrides accept null as an alias removal", () => {
  const raw = { providerAliases: { " Vibe ": null, custom: "Claude", invalid: false } };
  const override = validateSettingsOverride(raw);
  assert.deepEqual(override.providerAliases, { vibe: null, custom: "claude" });
  assert.deepEqual(validateSettings(raw).providerAliases, { custom: "claude" });

  const base = globalConfig();
  const merged = mergeSettings(base, override);
  assert.deepEqual(merged.providerAliases, { custom: "claude" });
  assert.deepEqual(base.providerAliases, { vibe: "mistral" });
  assert.deepEqual(settingsToOverride(base, merged).providerAliases, { vibe: null, custom: "claude" });
});

test("an overridden zone cannot cross the inherited one", () => {
  // Global says 60/90; a project asking for expert 95 is clamped to the warning.
  const high = mergeSettings(globalConfig(), { contextZones: { expert: 95 } });
  assert.deepEqual(high.contextZones, { expert: 90, warning: 90 });
  // The other direction clamps the warning up to the inherited expert.
  const low = mergeSettings(globalConfig(), { contextZones: { warning: 40 } });
  assert.deepEqual(low.contextZones, { expert: 60, warning: 60 });
});

test("unknown and ill-typed project keys are dropped, not merged", () => {
  const override = validateSettingsOverride({
    segments: { tps: false, notASegment: true, cost: "yes" },
    contextZones: { expert: "high", warning: 120 },
    showFullPath: "true",
    footerEnabled: false,
    providerAliases: { " My-Claude ": "Claude", same: "same" },
    nonsense: 42,
  });
  assert.deepEqual(override, {
    segments: { tps: false },
    contextZones: { warning: 100 },
    footerEnabled: false,
    providerAliases: { "my-claude": "claude" },
  });
});

test("a non-object project file yields no overrides at all", () => {
  assert.deepEqual(validateSettingsOverride(undefined), {});
  assert.deepEqual(validateSettingsOverride(null), {});
  assert.deepEqual(validateSettingsOverride([1, 2]), {});
  assert.deepEqual(validateSettingsOverride("minimal"), {});
});

/* ───── Loading and the write target ───── */

test("without a project dir the global file governs", async () => {
  const globalStorage = createMemorySettingsStorage();
  await saveSettings(globalConfig(), globalStorage);

  const scoped = await loadScopedSettings({ globalStorage, projectDir: null });
  assert.equal(scoped.scope, "global");
  assert.equal(scoped.fromProject, false);
  assert.equal(scoped.storage, globalStorage);
  assert.equal(scoped.config.segments.tps, true);
});

test("a project file is laid over the global one, and saves go to it", async () => {
  const dir = makeTempDir();
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(globalConfig(), globalStorage);

    const projectStorage = createFileStorage({ dir: projectDir });
    await projectStorage.json("settings").save({ segments: { cost: true } });

    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    assert.equal(scoped.scope, "project");
    assert.equal(scoped.fromProject, true);
    assert.equal(scoped.config.segments.cost, true);
    assert.equal(scoped.config.segments.tps, true);

    // An edit belongs in the file that governs this session, or it looks lost.
    await saveScopedSettings({ ...scoped.config, showFullPath: true }, scoped);
    const reread = await loadScopedSettings({ globalStorage, projectDir });
    assert.equal(reread.config.showFullPath, true);
    assert.equal((await globalStorage.json<{ showFullPath?: boolean }>("settings").load()).showFullPath, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a save in a project writes the override, not a frozen copy", async () => {
  const dir = makeTempDir();
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(globalConfig(), globalStorage);

    const projectStorage = createFileStorage({ dir: projectDir });
    await projectStorage.json("settings").save({ segments: { cost: true } });

    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    await saveScopedSettings({ ...scoped.config, showFullPath: true }, scoped);

    // Only what this project actually changes is written: a merged snapshot
    // would pin every inherited key the moment the user toggles one setting.
    const written = await projectStorage.json<Record<string, unknown>>("settings").load();
    assert.deepEqual(written, { segments: { cost: true }, showFullPath: true });

    // The point of staying a delta: a later global change still reaches the project.
    await saveSettings(
      { ...globalConfig(), segments: { ...globalConfig().segments, git: false } },
      globalStorage,
    );
    const reread = await loadScopedSettings({ globalStorage, projectDir });
    assert.equal(reread.config.segments.git, false);
    assert.equal(reread.config.segments.cost, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project alias removals survive a save and later global alias changes", async () => {
  const dir = makeTempDir();
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(globalConfig(), globalStorage);
    const projectStorage = createFileStorage({ dir: projectDir });
    const providerAliases = { vibe: null, future: null };
    await projectStorage.json("settings").save({ providerAliases });

    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    assert.deepEqual(scoped.config.providerAliases, {});
    await saveScopedSettings({ ...scoped.config, showFullPath: true }, scoped);
    assert.deepEqual(await projectStorage.json("settings").load(), {
      showFullPath: true,
      providerAliases,
    });

    await saveSettings({
      ...globalConfig(),
      providerAliases: { vibe: "codex", future: "mistral", other: "claude" },
    }, globalStorage);
    const reread = await loadScopedSettings({ globalStorage, projectDir });
    assert.deepEqual(reread.config.providerAliases, { other: "claude" });
    assert.equal(reread.config.showFullPath, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable project file leaves the global config in charge", async () => {
  const dir = makeTempDir();
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(globalConfig(), globalStorage);
    // A half-written file is not a reason to lose the footer's settings.
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "settings.json"), "{ half");
    assert.equal(hasProjectSettings(projectDir), true);

    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    assert.equal(scoped.scope, "global");
    assert.equal(scoped.fromProject, false);
    assert.equal(scoped.config.segments.tps, true);
    assert.deepEqual(readdirSync(projectDir), ["settings.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hasProjectSettings is false for a project without the file", () => {
  const dir = makeTempDir();
  try {
    assert.equal(hasProjectSettings(projectSettingsDir(dir, ".pi")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ───── Round trip: what a save writes must reload to the same config ───── */

test("a segment the preset flips and the user flips back is still written", () => {
  const base = globalConfig(); // standard: git on
  const merged = mergeSettings(base, { preset: "minimal" }); // minimal turns git off
  const toggled = { ...merged, segments: { ...merged.segments, git: true } };

  // Diffing against the raw base would miss this: git matches the global value
  // even though reloading the file would put it back to the preset's `false`.
  const saved = settingsToOverride(base, toggled);
  assert.equal(saved.preset, "minimal");
  assert.equal(saved.segments?.git, true);

  const reread = validateSettingsOverride(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(mergeSettings(base, reread), toggled);
});

test("a save that changes nothing writes nothing", () => {
  const base = globalConfig();
  assert.deepEqual(settingsToOverride(base, base), {});
  // And diffing a merged config twice is stable.
  const merged = mergeSettings(base, { segments: { cost: true }, providerAliases: { mine: "grok" } });
  const once = settingsToOverride(base, merged);
  assert.deepEqual(settingsToOverride(base, mergeSettings(base, once)), once);
});

test("every merged config survives a save and a reload, across the setting space", () => {
  const presets: Array<SettingsOverride["preset"]> = [
    undefined,
    "minimal",
    "standard",
    "verbose",
    "performance",
  ];
  const segmentSets: Array<SettingsOverride["segments"]> = [
    undefined,
    { tps: true },
    { tps: false, cost: false },
    { git: false, tps: true, cost: true },
  ];
  const zoneSets: Array<SettingsOverride["contextZones"]> = [
    undefined,
    { expert: 95 },
    { warning: 40 },
    { expert: 80, warning: 80 },
    { expert: 20, warning: 30 },
    { expert: 85, warning: 85 },
  ];
  const bools: Array<boolean | undefined> = [undefined, true, false];
  const aliasSets: Array<SettingsOverride["providerAliases"]> = [
    undefined,
    { "my-claude": "claude" },
    { vibe: "codex" },
    { vibe: null, "my-claude": "claude" },
  ];

  let cases = 0;
  for (const preset of presets) {
    for (const segmentSet of segmentSets) {
      for (const zoneSet of zoneSets) {
        for (const showFullPath of bools) {
          for (const footerEnabled of bools) {
            for (const aliasSet of aliasSets) {
              const override: SettingsOverride = {};
              if (preset) override.preset = preset;
              if (segmentSet) override.segments = segmentSet;
              if (zoneSet) override.contextZones = zoneSet;
              if (showFullPath !== undefined) override.showFullPath = showFullPath;
              if (footerEnabled !== undefined) override.footerEnabled = footerEnabled;
              if (aliasSet) override.providerAliases = aliasSet;

              const base = globalConfig();
              const merged = mergeSettings(base, override);
              // Exactly what the save path does: diff, serialise, re-validate, re-merge.
              const saved = settingsToOverride(base, merged);
              const reread = mergeSettings(
                base,
                validateSettingsOverride(JSON.parse(JSON.stringify(saved))),
              );
              assert.deepEqual(
                reread,
                merged,
                `preset=${preset} segments=${JSON.stringify(segmentSet)} zones=${JSON.stringify(zoneSet)}`,
              );
              cases++;
            }
          }
        }
      }
    }
  }
  assert.equal(cases, presets.length * segmentSets.length * zoneSets.length * 9 * aliasSets.length);
});

test("a save with no project file still writes the whole config", async () => {
  const globalStorage = createMemorySettingsStorage();
  await saveSettings(globalConfig(), globalStorage);
  const scoped = await loadScopedSettings({ globalStorage, projectDir: null });

  await saveScopedSettings({ ...scoped.config, showFullPath: true }, scoped);
  const written = await globalStorage.json<Record<string, unknown>>("settings").load();
  // The global file is the base, not a delta: it must be complete.
  assert.equal(written.showFullPath, true);
  assert.equal(typeof written.segments, "object");
  assert.deepEqual(written.contextZones, { expert: 60, warning: 90 });
  assert.deepEqual(written.providerAliases, { vibe: "mistral" });
});
