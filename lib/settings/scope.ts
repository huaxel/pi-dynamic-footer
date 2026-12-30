/**
 * Settings scopes — a global file, plus an optional per-project one.
 *
 * A project that needs a different footer (a monorepo with its own segment set,
 * a repo whose provider id needs an alias) can carry
 * `<cwd>/.pi/observability/settings.json`. That file is *overrides*: only the
 * keys it sets are taken, everything else inherits from the global config, so it
 * stays small and keeps following a global change it never mentioned.
 *
 * Two rules keep it predictable:
 *
 * - Trust decides whether it is read at all. Pi already asks before trusting a
 *   project's dynamic config, and a footer setting is exactly the kind of thing
 *   a cloned repository should not be able to change on its own.
 * - Saves go to the file that governs the session. Editing the footer in a
 *   project that has its own file must change that file; writing to the global
 *   one would look like the edit did nothing.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { createFileStorage, type Storage } from "../storage/index.js";
import {
  mergeSettings,
  settingsToOverride,
  validateSettingsOverride,
  type SettingsOverride,
} from "./domain.js";
import { loadSettings, saveSettings } from "./storage.js";
import type { SettingsConfig } from "./types.js";

/** `<cwd>/<configDir>/observability`, matching where the global settings live. */
export function projectSettingsDir(cwd: string, configDir: string): string {
  return join(cwd, configDir, "observability");
}

/** Whether this project carries a settings file of its own. */
export function hasProjectSettings(dir: string): boolean {
  return existsSync(join(dir, "settings.json"));
}

export type SettingsScope = "global" | "project";

export interface ScopedSettings {
  config: SettingsConfig;
  /** The global config before the project layer, which a project save diffs against. */
  globalConfig: SettingsConfig;
  /** Retains explicit removals that may have no matching global alias yet. */
  projectAliases?: SettingsOverride["providerAliases"];
  scope: SettingsScope;
  /** Where a save belongs: the project storage when it governs, else global. */
  storage: Storage;
  /** True when a project file was read, so the UI can say which file it edits. */
  fromProject: boolean;
}

/**
 * Load the global config, then lay a project file over it when one applies.
 *
 * `projectDir` is null when the project is untrusted or has no file; the caller
 * decides that, so this stays free of pi's trust API and testable with a path.
 * An unreadable project file leaves the global config in charge rather than
 * making the session's settings depend on a file we could not parse.
 */
export async function loadScopedSettings(options: {
  globalStorage: Storage;
  projectDir: string | null;
  /** Reports a global file that could not be parsed, as `loadSettings` does. */
  onGlobalCorrupt?: (backupName: string | null) => void;
}): Promise<ScopedSettings> {
  const globalConfig = await loadSettings(options.globalStorage, {
    onCorrupt: options.onGlobalCorrupt,
  });
  if (!options.projectDir) {
    return {
      config: globalConfig,
      globalConfig,
      scope: "global",
      storage: options.globalStorage,
      fromProject: false,
    };
  }

  const projectStorage = createFileStorage({ dir: options.projectDir });
  let corrupt = false;
  let raw: unknown;
  try {
    raw = await projectStorage
      .json<unknown>("settings", {
        defaults: {},
        // A project file is read-only input here; an unreadable one is ignored,
        // not copied into the repository as a corrupt-file artifact.
        preserveCorrupt: false,
        onCorrupt: () => {
          corrupt = true;
        },
      })
      .load();
  } catch {
    return {
      config: globalConfig,
      globalConfig,
      scope: "global",
      storage: options.globalStorage,
      fromProject: false,
    };
  }
  if (corrupt) {
    return {
      config: globalConfig,
      globalConfig,
      scope: "global",
      storage: options.globalStorage,
      fromProject: false,
    };
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      config: globalConfig,
      globalConfig,
      scope: "global",
      storage: options.globalStorage,
      fromProject: false,
    };
  }

  const override: SettingsOverride = validateSettingsOverride(raw);
  return {
    config: mergeSettings(globalConfig, override),
    globalConfig,
    projectAliases: override.providerAliases,
    scope: "project",
    storage: projectStorage,
    fromProject: true,
  };
}

/**
 * Save into the scope that governs the session.
 *
 * A project file gets the override, not the merged config: writing everything
 * would pin every inherited key at its current global value the moment the user
 * toggles one setting, and the project would stop following the global file.
 */
export async function saveScopedSettings(
  config: SettingsConfig,
  scoped: ScopedSettings,
): Promise<void> {
  if (scoped.scope !== "project") {
    await saveSettings(config, scoped.storage);
    return;
  }
  await scoped.storage
    .json<SettingsOverride>("settings")
    .save(settingsToOverride(scoped.globalConfig, config, scoped.projectAliases));
}
