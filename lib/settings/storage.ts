import {
  createFileBackend,
  createMemoryBackend,
  createStorage,
  getDefaultObservabilityDir,
  type Storage,
} from "../storage/index.js";
import { migrateSettings } from "./domain.js";
import type { SettingsConfig } from "./types.js";

const DEFAULT_DIR = getDefaultObservabilityDir();

export function createSettingsStorage(options?: { dir?: string }): Storage {
  const dir = options?.dir ?? DEFAULT_DIR;
  const backend = createFileBackend({ dir });
  return createStorage(backend);
}

export function createMemorySettingsStorage(): Storage {
  const backend = createMemoryBackend();
  return createStorage(backend);
}

export async function loadSettings(
  storage: Storage,
  options?: { onCorrupt?: (backupName: string | null) => void },
): Promise<SettingsConfig> {
  const defaults = migrateSettings(undefined);
  const store = storage.json<SettingsConfig>("settings", {
    defaults,
    onCorrupt: options?.onCorrupt,
  });
  return migrateSettings(await store.load());
}

export async function saveSettings(config: SettingsConfig, storage: Storage): Promise<void> {
  const store = storage.json<SettingsConfig>("settings");
  await store.save(config);
}
