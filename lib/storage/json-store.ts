import { randomUUID } from "node:crypto";
import type { JsonStore, JsonStoreOptions, RawBackend } from "./types.js";

export function createJsonStore<T>(
  backend: RawBackend,
  name: string,
  options?: JsonStoreOptions<T>,
): JsonStore<T> {
  const fileName = `${name}.json`;
  const defaults = options?.defaults;

  /**
   * Keep the unparseable file before it is replaced by the next save.
   *
   * Falling back to defaults keeps the session usable, but a later save would
   * silently overwrite whatever the user had, so the original bytes are kept
   * next to it for recovery. Returns the copy's name so the caller can point at
   * it; null when the copy itself failed.
   */
  async function preserveCorruptFile(text: string): Promise<string | null> {
    const backup = `${name}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.json`;
    try {
      await backend.write(backup, text);
      console.error(`[storage] corrupt JSON in ${fileName}, preserved as ${backup}`);
      return backup;
    } catch (error) {
      console.error(`[storage] corrupt JSON in ${fileName}, could not preserve it:`, error);
      return null;
    }
  }

  /**
   * Report a reset without letting the reporter break the load: the caller is
   * UI code, and losing the settings twice over would be worse than a silent
   * fallback.
   */
  function reportCorrupt(backup: string | null): void {
    try {
      options?.onCorrupt?.(backup);
    } catch (error) {
      console.error(`[storage] onCorrupt handler failed for ${fileName}:`, error);
    }
  }

  function cloneDefaults(value: T): T {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }

  return {
    async load(): Promise<T> {
      const text = await backend.read(fileName);
      if (text === undefined) {
        if (defaults !== undefined) return cloneDefaults(defaults);
        throw new Error(`Missing file and no defaults for ${fileName}`);
      }
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        const backup = options?.preserveCorrupt === false ? null : await preserveCorruptFile(text);
        reportCorrupt(backup);
        if (defaults !== undefined) return cloneDefaults(defaults);
        throw err;
      }
    },

    async save(value: T): Promise<void> {
      const text = JSON.stringify(value, null, 2);
      if (typeof text !== "string") {
        throw new Error(`Cannot serialize ${fileName}`);
      }
      await backend.write(fileName, text);
    },
  };
}
