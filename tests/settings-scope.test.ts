import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  mergeSettings,
  validateSettings,
  validateSettingsOverride,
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
    assert.equal((await globalStorage.json("settings").load()).showFullPath, false);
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
