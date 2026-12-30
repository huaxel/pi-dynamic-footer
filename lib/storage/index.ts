import { homedir } from "node:os";
import { join } from "node:path";

import { createFileBackend, type FileBackendOptions } from "./file-backend.js";
import { createJsonStore } from "./json-store.js";
import { createMemoryBackend } from "./memory-backend.js";
import type { JsonStoreOptions, RawBackend, Storage } from "./types.js";

export { createFileBackend, type FileBackendOptions } from "./file-backend.js";
export { createMemoryBackend } from "./memory-backend.js";
export type { JsonStore, JsonStoreOptions, RawBackend, Storage } from "./types.js";

export function createStorage(backend: RawBackend): Storage {
  return {
    json<T>(name: string, options?: JsonStoreOptions<T>) {
      return createJsonStore(backend, name, options);
    },
  };
}

/**
 * Resolve the pi agent data dir, honoring PI_CODING_AGENT_DIR the same way
 * pi's auth layer does. Observability settings live alongside auth.json so a
 * custom agent dir carries them too.
 */
export function getAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return join(homedir(), configured.slice(2));
  }
  return configured;
}

export function getDefaultObservabilityDir(): string {
  return join(getAgentDir(), "observability");
}

/**
 * Make PI_CODING_AGENT_DIR one resolved path for every consumer. The shared
 * usage fetcher resolves the env var literally, so a tilde path must be
 * expanded here before auth.json and settings disagree about where it lives.
 */
export function normalizeAgentDirEnv(): void {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return;
  const resolved = getAgentDir();
  if (resolved !== configured) process.env.PI_CODING_AGENT_DIR = resolved;
}

export function createFileStorage(options: { dir: string }): Storage {
  const backend = createFileBackend(options);
  return createStorage(backend);
}

export function createMemoryStorage(): Storage {
  const backend = createMemoryBackend();
  return createStorage(backend);
}
