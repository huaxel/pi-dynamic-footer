import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { validateSettings } from "../lib/settings/domain.ts";
import {
  effectiveShowFullPath,
  envOverrides,
  loadScopedSettings,
  projectSettingsDir,
  saveScopedSettings,
  saveSettings,
  createMemorySettingsStorage,
} from "../lib/settings/index.ts";
import { createFileStorage } from "../lib/storage/index.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-footer-env."));
}

function globalConfig(showFullPath = false) {
  return validateSettings({
    segments: { tps: true, cost: false },
    contextZones: { expert: 60, warning: 90 },
    showFullPath,
    providerAliases: { vibe: "mistral" },
  });
}

/* ───── Reading the environment ───── */

test("only the documented values turn the path override on", () => {
  for (const value of ["1", "true", "TRUE", " True "]) {
    assert.equal(envOverrides({ PI_OBS_SHOW_FULL_PATH: value }).showFullPath, true, value);
  }
  for (const value of [undefined, "", "0", "false", "yes", "on", "2"]) {
    assert.equal(
      envOverrides({ PI_OBS_SHOW_FULL_PATH: value }).showFullPath,
      false,
      String(value),
    );
  }
});

test("the effective path is the saved setting or this session's pin", () => {
  const off = envOverrides({});
  const on = envOverrides({ PI_OBS_SHOW_FULL_PATH: "1" });
  const saved = { showFullPath: false };
  const savedFull = { showFullPath: true };

  assert.equal(effectiveShowFullPath(saved, off), false);
  assert.equal(effectiveShowFullPath(saved, on), true);
  // A saved "full path" stands on its own once the pin is gone.
  assert.equal(effectiveShowFullPath(savedFull, off), true);
  assert.equal(effectiveShowFullPath(savedFull, on), true);
});

test("asking for the effective path never edits the config it reads", () => {
  const config = globalConfig(false);
  const before = structuredClone(config);
  assert.equal(effectiveShowFullPath(config, envOverrides({ PI_OBS_SHOW_FULL_PATH: "1" })), true);
  // The whole point: the pin is render-time, so the saved value is untouched.
  assert.deepEqual(config, before);
  assert.equal(config.showFullPath, false);
});

/* ───── The pin must not reach a settings file ───── */

test("a save triggered by another setting never writes the pinned path", async () => {
  const previous = process.env.PI_OBS_SHOW_FULL_PATH;
  process.env.PI_OBS_SHOW_FULL_PATH = "1";
  const dir = makeTempDir();
  try {
    const projectDir = projectSettingsDir(dir, ".pi");
    const globalStorage = createMemorySettingsStorage();
    await saveSettings(globalConfig(), globalStorage);
    const projectStorage = createFileStorage({ dir: projectDir });
    await projectStorage.json("settings").save({ segments: { cost: true } });

    const scoped = await loadScopedSettings({ globalStorage, projectDir });
    // This is what the footer renders with the pin set...
    assert.equal(effectiveShowFullPath(scoped.config, envOverrides()), true);
    // ...and this is what `/footer toggle` saves: the unchanged persisted config.
    await saveScopedSettings({ ...scoped.config, footerEnabled: false }, scoped);

    const written = await projectStorage.json<Record<string, unknown>>("settings").load();
    assert.deepEqual(written, { segments: { cost: true }, footerEnabled: false });
    assert.equal("showFullPath" in written, false);
  } finally {
    if (previous === undefined) delete process.env.PI_OBS_SHOW_FULL_PATH;
    else process.env.PI_OBS_SHOW_FULL_PATH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
